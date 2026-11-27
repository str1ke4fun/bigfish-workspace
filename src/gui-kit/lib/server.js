/**
 * server.js —— the loopback HTTP control plane (spec §7.2).
 *
 * Only `127.0.0.1` is bound. Two authorities:
 *   - control endpoints require `X-Control-Token` (the agent never has it);
 *   - capability calls require `Authorization: Bearer <lease.secret>`.
 *
 * `GET /health` is unauthenticated. `GET /media/:id` requires a live lease.
 * Bodies are capped at 1 MB and request bodies are never logged.
 */

import { timingSafeEqual } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { createServer as createHttpServer } from 'node:http'
import { extname } from 'node:path'

import { GuiError, httpStatusFor } from './errors.js'

/** Maximum JSON/capability request body (spec §7.2). */
export const MAX_BODY_BYTES = 1024 * 1024

const MIME_TYPES = Object.freeze({
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
})

/** Constant-time string compare that also hides length mismatches. */
function tokensMatch(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string') return false
  const left = Buffer.from(provided, 'utf8')
  const right = Buffer.from(expected, 'utf8')
  if (left.length !== right.length) return false
  return timingSafeEqual(left, right)
}

function bearer(req) {
  const header = req.headers.authorization
  if (typeof header !== 'string') return ''
  const match = /^Bearer\s+(.+)$/i.exec(header.trim())
  return match ? match[1].trim() : ''
}

/** Decode a URL path segment, mapping malformed escapes to BAD_ARGS. */
function decodeSegment(value) {
  try {
    return decodeURIComponent(value)
  } catch {
    throw new GuiError('BAD_ARGS', 'invalid URL encoding')
  }
}

/**
 * Read a request body up to `limit` bytes. Oversized bodies are drained so the
 * client can read the 413 response instead of seeing a reset connection.
 */
function readBody(req, limit = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    let tooLarge = false

    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        tooLarge = true
        return
      }
      chunks.push(chunk)
    })
    req.on('error', reject)
    req.on('aborted', () => reject(new GuiError('BAD_ARGS', 'request aborted')))
    req.on('end', () => {
      if (tooLarge) {
        const error = new GuiError('BAD_ARGS', 'request body exceeds 1 MB')
        error.status = 413
        reject(error)
        return
      }
      resolve(Buffer.concat(chunks))
    })
  })
}

async function readJson(req) {
  const buffer = await readBody(req)
  const text = buffer.toString('utf8').trim()
  if (!text) return null
  try {
    return JSON.parse(text)
  } catch {
    throw new GuiError('BAD_ARGS', 'invalid JSON body')
  }
}

function sendJson(res, status, body) {
  if (res.writableEnded) return
  const data = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(data),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  })
  res.end(data)
}

function respondError(res, error) {
  if (res.headersSent) {
    try {
      res.end()
    } catch {
      // Ignore a connection that already went away.
    }
    return
  }
  if (error instanceof GuiError) {
    sendJson(res, Number(error.status) || httpStatusFor(error.code), error.toJSON())
    return
  }
  // Never leak an unexpected error's message over the wire.
  sendJson(res, httpStatusFor('INTERNAL'), {
    ok: false,
    code: 'INTERNAL',
    message: 'internal error',
    retryable: false,
  })
}

/** A non-enumerable `snapshotId` survives in memory but not JSON. */
function hiddenSnapshotId(value) {
  if (value === null || typeof value !== 'object') return ''
  const descriptor = Object.getOwnPropertyDescriptor(value, 'snapshotId')
  if (!descriptor || descriptor.enumerable !== false) return ''
  return typeof descriptor.value === 'string' ? descriptor.value : ''
}

/**
 * Create the HTTP server.
 *
 * @param {{
 *   service: object,
 *   token: string,
 *   port?: number,
 * }} options
 * @returns {{ url: string, listen(port?: number): Promise<object>, close(): Promise<void> }}
 */
export function createServer({ service, token, port = 8791 } = {}) {
  if (!service || typeof service !== 'object') {
    throw new TypeError('server requires a service')
  }
  if (typeof token !== 'string' || token.length === 0) {
    throw new TypeError('server requires a control token')
  }

  const server = createHttpServer((req, res) => {
    handle(req, res).catch((error) => respondError(res, error))
  })

  const api = {
    url: '',
    listen,
    close,
  }

  function requireControl(req) {
    const provided = req.headers['x-control-token']
    if (!tokensMatch(provided, token)) {
      throw new GuiError('CONTROL_DENIED', 'a valid control token is required')
    }
  }

  async function handleCall(req, res) {
    const secret = bearer(req)
    if (!secret) throw new GuiError('LEASE_REQUIRED', 'a lease secret is required')
    const body = await readJson(req)
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new GuiError('BAD_ARGS', 'request body must be a JSON object')
    }
    const result = await service.call(body.name, body.args, secret)
    const envelope = { ok: true, result }
    // Copy observe.find/verify's hidden snapshotId into the wire envelope so
    // HTTP callers can detect a stale tree; JSON would otherwise drop it.
    const snapshotId = hiddenSnapshotId(result)
    if (snapshotId) envelope.snapshotId = snapshotId
    sendJson(res, 200, envelope)
  }

  async function handleMedia(req, res, id) {
    const secret = bearer(req)
    if (!secret) throw new GuiError('LEASE_REQUIRED', 'a lease secret is required')
    const lease = typeof service.verify === 'function' ? service.verify(secret) : null
    if (!lease) throw new GuiError('LEASE_REQUIRED', 'a valid lease is required')

    let path
    try {
      path = service.mediaPath(id)
    } catch (error) {
      if (error instanceof GuiError) throw error
      throw new GuiError('CAPTURE_INVALID', 'invalid media id')
    }

    let info
    try {
      info = await stat(path)
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
        throw new GuiError('TARGET_GONE', 'media not found')
      }
      throw error
    }
    if (!info.isFile()) throw new GuiError('TARGET_GONE', 'media not found')

    res.writeHead(200, {
      'Content-Type': MIME_TYPES[extname(path).toLowerCase()] ?? 'application/octet-stream',
      'Content-Length': info.size,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    })
    const stream = createReadStream(path)
    stream.on('error', () => {
      try {
        res.destroy()
      } catch {
        // Ignore.
      }
    })
    stream.pipe(res)
  }

  async function handle(req, res) {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const { pathname } = url

    if (req.method === 'GET' && pathname === '/health') {
      sendJson(res, 200, { ok: true })
      return
    }

    if (req.method === 'POST' && pathname === '/call') {
      await handleCall(req, res)
      return
    }

    if (req.method === 'POST' && pathname === '/control/leases') {
      requireControl(req)
      const body = await readJson(req)
      if (body !== null && (typeof body !== 'object' || Array.isArray(body))) {
        throw new GuiError('BAD_ARGS', 'lease spec must be a JSON object')
      }
      const created = await service.mintLease(body ?? {})
      sendJson(res, 200, created)
      return
    }

    const revoke = /^\/control\/leases\/([^/]+)\/revoke$/.exec(pathname)
    if (req.method === 'POST' && revoke) {
      requireControl(req)
      const id = decodeSegment(revoke[1])
      const revoked = service.revokeLease(id)
      sendJson(res, 200, { ok: true, revoked: Boolean(revoked) })
      return
    }

    if (req.method === 'POST' && pathname === '/control/config/driver') {
      requireControl(req)
      const body = await readJson(req)
      if (!body || typeof body !== 'object' || typeof body.exe !== 'string') {
        throw new GuiError('BAD_ARGS', 'driver exe is required')
      }
      const out = service.setDriver(body.exe)
      sendJson(res, 200, { ok: true, ...out })
      return
    }

    if (req.method === 'GET' && pathname === '/control/state') {
      requireControl(req)
      sendJson(res, 200, service.status())
      return
    }

    if (req.method === 'GET' && pathname === '/control/visual') {
      requireControl(req)
      sendJson(res, 200, { ok: true, ...service.visual() })
      return
    }

    const media = /^\/media\/(.+)$/.exec(pathname)
    if (req.method === 'GET' && media) {
      await handleMedia(req, res, decodeSegment(media[1]))
      return
    }

    sendJson(res, 404, {
      ok: false,
      code: 'NOT_FOUND',
      message: 'not found',
      retryable: false,
    })
  }

  /**
   * Bind the server on 127.0.0.1. `port: 0` asks the OS for a free port.
   * @param {number} [listenPort]
   */
  function listen(listenPort = port) {
    return new Promise((resolve, reject) => {
      const onError = (error) => reject(error)
      server.once('error', onError)
      server.listen({ host: '127.0.0.1', port: listenPort, exclusive: true }, () => {
        server.removeListener('error', onError)
        const address = server.address()
        const actualPort = address && typeof address === 'object' ? address.port : listenPort
        api.url = `http://127.0.0.1:${actualPort}`
        // Let `service.status()` report the port actually bound, not the
        // configured default (which may have been 0/occupied).
        service.setBoundPort?.(actualPort)
        resolve(api)
      })
    })
  }

  /** Close the listener; idempotent. */
  function close() {
    return new Promise((resolve, reject) => {
      if (!server.listening) {
        resolve()
        return
      }
      server.close((error) => (error ? reject(error) : resolve()))
      // Node keeps idle keep-alive sockets open; tests would otherwise hang.
      server.closeIdleConnections?.()
    })
  }

  return api
}
