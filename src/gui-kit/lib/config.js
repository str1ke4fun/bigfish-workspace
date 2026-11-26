// Configuration, filesystem paths, control token and driver-path resolution.
//
// Zero dependencies. All runtime state lives under a single root, by default
// `~/.gui-kit/` (spec §11).

import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'

/** Default configuration, merged with `~/.gui-kit/config.json` by loadConfig. */
export const DEFAULT_CONFIG = Object.freeze({
  port: 8791,
  driver: { exe: '' },
  audit: { titles: true },
  media: { retentionHours: 24 },
  observe: { defaultDetail: 'structure' },
})

const TOKEN_PATTERN = /^[0-9a-f]{64}$/

function defaultRoot() {
  return join(homedir(), '.gui-kit')
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function deepMerge(base, override) {
  if (!isPlainObject(base) || !isPlainObject(override)) return override
  const merged = { ...base }
  for (const [key, value] of Object.entries(override)) {
    merged[key] = isPlainObject(value) && isPlainObject(base[key])
      ? deepMerge(base[key], value)
      : value
  }
  return merged
}

/**
 * Resolve every fixed path from a single root. Pure: creates nothing.
 * @param {string} [root]
 */
export function createPaths(root = defaultRoot()) {
  return {
    root,
    configFile: join(root, 'config.json'),
    tokenFile: join(root, 'token'),
    auditDir: join(root, 'audit'),
    mediaDir: join(root, 'media'),
    logDir: join(root, 'logs'),
  }
}

/**
 * Read `<root>/config.json` and deep-merge it over DEFAULT_CONFIG.
 * A missing file yields defaults; a corrupt file throws so typos are not
 * silently ignored.
 * @param {string} [root]
 */
export function loadConfig(root = defaultRoot()) {
  const { configFile } = createPaths(root)
  let userConfig
  try {
    userConfig = JSON.parse(readFileSync(configFile, 'utf8'))
  } catch (err) {
    if (err.code === 'ENOENT') return structuredClone(DEFAULT_CONFIG)
    throw new Error(`invalid config file ${configFile}: ${err.message}`, { cause: err })
  }
  if (!isPlainObject(userConfig)) {
    throw new Error(`invalid config file ${configFile}: expected a JSON object`)
  }
  // Clone first: deepMerge only copies overridden branches, so merging onto
  // DEFAULT_CONFIG directly would leak its nested objects into callers.
  return deepMerge(structuredClone(DEFAULT_CONFIG), userConfig)
}

function readToken(tokenFile) {
  try {
    return readFileSync(tokenFile, 'utf8').trim()
  } catch (err) {
    if (err.code === 'ENOENT') return ''
    throw err
  }
}

/**
 * Return the control token, creating `<root>/token` with 32 random bytes as
 * hex and mode 0600 when it is absent (or unreadable as a valid token).
 * @param {string} [root]
 * @returns {Promise<string>} 64-character lowercase hex token
 */
export async function ensureToken(root = defaultRoot()) {
  const { tokenFile } = createPaths(root)
  mkdirSync(root, { recursive: true, mode: 0o700 })

  const existing = readToken(tokenFile)
  if (TOKEN_PATTERN.test(existing)) {
    chmodSync(tokenFile, 0o600)
    return existing
  }

  const token = randomBytes(32).toString('hex')
  writeFileSync(tokenFile, token, { mode: 0o600 })
  chmodSync(tokenFile, 0o600)
  return token
}

function readHostCuaExe() {
  const file = join(homedir(), '.dsh-fish', 'host-cua.json')
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'))
    return typeof data?.exe === 'string' ? data.exe.trim() : ''
  } catch {
    // Missing or corrupt legacy file: not an error, just no fallback.
    return ''
  }
}

/**
 * Resolve the driver executable: config -> GUI_KIT_DRIVER_EXE -> legacy
 * `~/.dsh-fish/host-cua.json`. Returns '' when nothing is configured.
 * @param {{ config?: object, env?: object, root?: string }} [options]
 */
export function resolveDriverExe({ config = {}, env = process.env } = {}) {
  const configured = config?.driver?.exe
  if (typeof configured === 'string' && configured.trim()) return configured.trim()

  const fromEnv = env?.GUI_KIT_DRIVER_EXE
  if (typeof fromEnv === 'string' && fromEnv.trim()) return fromEnv.trim()

  return readHostCuaExe()
}
