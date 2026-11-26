import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createHostCua } from '../lib/host-cua.js'
import {
  DEFAULTS, loadConfig, normalizeConfig, updateConfig,
} from '../lib/settings.js'

function rootFor(t) {
  const root = mkdtempSync(join(tmpdir(), 'gui-kit-registration-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

function fakeClient(overrides = {}) {
  return {
    driverCalls: [],
    async setDriver(exe) {
      this.driverCalls.push(exe)
      return { ok: true, exe }
    },
    ...overrides,
  }
}

const STABLE_EXE = 'C:\\Users\\x\\AppData\\Local\\bigfish\\host-cua\\0.55.0\\cua-driver.exe'

test('registration is forwarded to gui-kit exactly once', async (t) => {
  const root = rootFor(t)
  const fake = fakeClient()
  const hc = createHostCua({
    root,
    config: { hostCua: { backend: 'gui-kit' } },
    createGuiKitClient: () => fake,
  })

  await hc.refreshRegistration({ version: '0.55.0', exe: STABLE_EXE })

  assert.equal(fake.driverCalls.length, 1)
  assert.equal(fake.driverCalls[0].endsWith('cua-driver.exe'), true)
  assert.match(fake.driverCalls[0], /^\/mnt\/c\//)
  assert.match(readFileSync(join(root, 'host-cua.json'), 'utf8'), /cua-driver\.exe/)
})

test('embedded backend persists registration without calling gui-kit', async (t) => {
  const root = rootFor(t)
  const hc = createHostCua({
    root,
    config: { hostCua: { backend: 'embedded' } },
    createGuiKitClient: () => { throw new Error('gui-kit client must not be created') },
  })

  const ok = await hc.refreshRegistration({ version: '0.55.0', exe: STABLE_EXE })

  assert.equal(ok, true)
  assert.match(readFileSync(join(root, 'host-cua.json'), 'utf8'), /cua-driver\.exe/)
})

test('a failed forward is logged and never rejects registration', async (t) => {
  const root = rootFor(t)
  const lines = []
  const hc = createHostCua({
    root,
    log: (line) => lines.push(line),
    config: { hostCua: { backend: 'gui-kit' } },
    createGuiKitClient: () => fakeClient({
      async setDriver() { throw new Error('boom') },
    }),
  })

  const ok = await hc.refreshRegistration({ version: '0.55.0', exe: STABLE_EXE })

  assert.equal(ok, true)
  assert.ok(lines.some((line) => /驱动注册转发失败/.test(line)))
})

test('guiKit.tokenFile supplies the control token when no inline token is set', async (t) => {
  const root = rootFor(t)
  // Keep the assertion independent of the developer's shell environment.
  const savedUrl = process.env.GUI_KIT_URL
  const savedToken = process.env.GUI_KIT_TOKEN
  delete process.env.GUI_KIT_URL
  delete process.env.GUI_KIT_TOKEN
  t.after(() => {
    if (savedUrl === undefined) delete process.env.GUI_KIT_URL
    else process.env.GUI_KIT_URL = savedUrl
    if (savedToken === undefined) delete process.env.GUI_KIT_TOKEN
    else process.env.GUI_KIT_TOKEN = savedToken
  })

  const tokenFile = join(root, 'gui-kit-token')
  writeFileSync(tokenFile, `${'a'.repeat(64)}\n`, { mode: 0o600 })
  let clientOptions = null
  const fake = fakeClient()
  const hc = createHostCua({
    root,
    config: {
      hostCua: {
        backend: 'gui-kit',
        guiKit: { url: DEFAULTS.hostCua.guiKit.url, token: '', tokenFile },
      },
    },
    createGuiKitClient: (options) => {
      clientOptions = options
      return fake
    },
  })

  await hc.refreshRegistration({ version: '0.55.0', exe: STABLE_EXE })

  assert.equal(clientOptions?.token, 'a'.repeat(64))
  assert.equal(clientOptions?.url, DEFAULTS.hostCua.guiKit.url)
})

test('a missing guiKit.tokenFile is logged once and does not break registration', async (t) => {
  const root = rootFor(t)
  const lines = []
  const fake = fakeClient()
  const hc = createHostCua({
    root,
    log: (line) => lines.push(line),
    config: {
      hostCua: {
        backend: 'gui-kit',
        guiKit: { tokenFile: join(root, 'does-not-exist') },
      },
    },
    createGuiKitClient: () => fake,
  })

  const ok = await hc.refreshRegistration({ version: '0.55.0', exe: STABLE_EXE })

  assert.equal(ok, true)
  const warnings = lines.filter((line) => /token 文件读取失败/.test(line))
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /does-not-exist/)
})

test('hostCua defaults keep the embedded backend and a loopback gui-kit URL', () => {
  const cfg = normalizeConfig({})
  assert.equal(cfg.hostCua.backend, 'embedded')
  assert.equal(cfg.hostCua.guiKit.url, 'http://127.0.0.1:8791')
  assert.equal(cfg.hostCua.guiKit.token, '')
  assert.equal(cfg.hostCua.guiKit.tokenFile, '')
  assert.equal(DEFAULTS.hostCua.backend, 'embedded')
})

test('hostCua gui-kit backend, URL and tokenFile are normalized; inline token is redacted', () => {
  const cfg = normalizeConfig({
    hostCua: {
      backend: 'gui-kit',
      guiKit: { url: '  http://127.0.0.1:9000  ', token: ' inline-secret ', tokenFile: ' /tmp/token ' },
    },
  })
  assert.equal(cfg.hostCua.backend, 'gui-kit')
  assert.equal(cfg.hostCua.guiKit.url, 'http://127.0.0.1:9000')
  // Config reads must never echo a secret back.
  assert.equal(cfg.hostCua.guiKit.token, '')
  assert.equal(cfg.hostCua.guiKit.tokenFile, '/tmp/token')
})

test('an inline guiKit.token is ignored; env and tokenFile still work', async (t) => {
  const root = rootFor(t)
  const savedToken = process.env.GUI_KIT_TOKEN
  delete process.env.GUI_KIT_TOKEN
  t.after(() => {
    if (savedToken === undefined) delete process.env.GUI_KIT_TOKEN
    else process.env.GUI_KIT_TOKEN = savedToken
  })

  let clientOptions = null
  const fake = fakeClient()
  const hc = createHostCua({
    root,
    config: {
      hostCua: {
        backend: 'gui-kit',
        guiKit: { url: DEFAULTS.hostCua.guiKit.url, token: 'inline-secret' },
      },
    },
    createGuiKitClient: (options) => {
      clientOptions = options
      return fake
    },
  })

  await hc.refreshRegistration({ version: '0.55.0', exe: STABLE_EXE })
  assert.equal(clientOptions?.token, '', 'an inline config token is never used')
})

test('an unknown persisted backend falls back to embedded instead of breaking reads', () => {
  const cfg = normalizeConfig({ hostCua: { backend: 'bogus' } })
  assert.equal(cfg.hostCua.backend, 'embedded')
  assert.equal(cfg.hostCua.guiKit.url, DEFAULTS.hostCua.guiKit.url)
})

test('updateConfig rejects an unknown hostCua.backend with a clear error and writes nothing', async (t) => {
  const root = rootFor(t)
  await assert.rejects(
    () => updateConfig({ hostCua: { backend: 'bogus' } }, root),
    (err) => /hostCua\.backend/.test(err.message) && /embedded/.test(err.message) && /gui-kit/.test(err.message),
  )
  const { config } = await loadConfig(root)
  assert.equal(config.hostCua.backend, 'embedded')
})

test('updateConfig rejects invalid guiKit url/token/tokenFile values', async (t) => {
  const root = rootFor(t)
  await assert.rejects(() => updateConfig({ hostCua: { guiKit: { url: '' } } }, root), /hostCua\.guiKit\.url/)
  await assert.rejects(() => updateConfig({ hostCua: { guiKit: { url: 42 } } }, root), /hostCua\.guiKit\.url/)
  await assert.rejects(() => updateConfig({ hostCua: { guiKit: { token: 42 } } }, root), /hostCua\.guiKit\.token/)
  await assert.rejects(() => updateConfig({ hostCua: { guiKit: { tokenFile: false } } }, root), /hostCua\.guiKit\.tokenFile/)
  const { config } = await loadConfig(root)
  assert.equal(config.hostCua.guiKit.url, DEFAULTS.hostCua.guiKit.url)
  assert.equal(config.hostCua.guiKit.token, '')
  assert.equal(config.hostCua.guiKit.tokenFile, '')
})
