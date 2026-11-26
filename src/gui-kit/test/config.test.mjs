import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, statSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createPaths,
  ensureToken,
  loadConfig,
  resolveDriverExe,
  toHostDriverPath,
} from '../lib/config.js'

function makeRoot(t) {
  const root = mkdtempSync(join(tmpdir(), 'gui-kit-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

function withHome(t, home) {
  const previous = process.env.HOME
  process.env.HOME = home
  t.after(() => {
    if (previous === undefined) delete process.env.HOME
    else process.env.HOME = previous
  })
}

test('paths and driver resolution order', async (t) => {
  const root = makeRoot(t)
  const paths = createPaths(root)
  assert.equal(paths.tokenFile, join(root, 'token'))
  assert.equal(resolveDriverExe({ config: { driver: { exe: '/cfg/driver.exe' } }, env: { GUI_KIT_DRIVER_EXE: '/env/driver.exe' }, root }), '/cfg/driver.exe')
  assert.equal(resolveDriverExe({ config: {}, env: { GUI_KIT_DRIVER_EXE: '/env/driver.exe' }, root }), '/env/driver.exe')
  const token = await ensureToken(root)
  assert.equal(token.length, 64)
  assert.equal(statSync(paths.tokenFile).mode & 0o777, 0o600)
})

test('createPaths exposes every runtime path under root', (t) => {
  const root = makeRoot(t)
  assert.deepEqual(createPaths(root), {
    root,
    configFile: join(root, 'config.json'),
    tokenFile: join(root, 'token'),
    auditDir: join(root, 'audit'),
    mediaDir: join(root, 'media'),
    logDir: join(root, 'logs'),
  })
})

test('createPaths defaults the root to ~/.gui-kit', (t) => {
  const home = makeRoot(t)
  withHome(t, home)
  assert.equal(createPaths().root, join(home, '.gui-kit'))
})

test('loadConfig returns defaults when no config file exists', (t) => {
  const root = makeRoot(t)
  assert.deepEqual(loadConfig(root), {
    port: 8791,
    driver: { exe: '' },
    audit: { titles: true },
    media: { retentionHours: 24 },
    observe: { defaultDetail: 'structure' },
  })
})

test('loadConfig deep-merges user config over defaults', (t) => {
  const root = makeRoot(t)
  writeFileSync(join(root, 'config.json'), JSON.stringify({
    port: 9000,
    driver: { exe: '/opt/driver.exe' },
    media: { retentionHours: 1 },
  }))
  assert.deepEqual(loadConfig(root), {
    port: 9000,
    driver: { exe: '/opt/driver.exe' },
    audit: { titles: true },
    media: { retentionHours: 1 },
    observe: { defaultDetail: 'structure' },
  })
})

test('loadConfig isolates returned config from DEFAULT_CONFIG', (t) => {
  const root = makeRoot(t)
  const first = loadConfig(root)
  first.driver.exe = '/poisoned'
  first.audit.titles = false
  first.media.retentionHours = 999
  first.observe.defaultDetail = 'none'

  const second = loadConfig(root)
  assert.notEqual(second.driver, first.driver)
  assert.equal(second.driver.exe, '')
  assert.equal(second.audit.titles, true)
  assert.equal(second.media.retentionHours, 24)
  assert.equal(second.observe.defaultDetail, 'structure')
})

test('loadConfig rejects corrupt config loudly', (t) => {
  const root = makeRoot(t)
  writeFileSync(join(root, 'config.json'), '{not json')
  assert.throws(() => loadConfig(root), /invalid config file/)
})

test('ensureToken is stable and always 64 hex chars with mode 0600', async (t) => {
  const root = makeRoot(t)
  const first = await ensureToken(root)
  assert.match(first, /^[0-9a-f]{64}$/)
  assert.equal(await ensureToken(root), first)
  assert.equal(statSync(join(root, 'token')).mode & 0o777, 0o600)
})

test('driver resolution falls back to ~/.dsh-fish/host-cua.json', (t) => {
  const home = makeRoot(t)
  withHome(t, home)
  mkdirSync(join(home, '.dsh-fish'), { recursive: true })
  writeFileSync(join(home, '.dsh-fish', 'host-cua.json'), JSON.stringify({ exe: '/dsh/driver.exe' }))
  assert.equal(resolveDriverExe({ config: {}, env: {} }), '/dsh/driver.exe')
})

test('toHostDriverPath converts Windows drives for WSL and leaves the rest alone', () => {
  assert.equal(toHostDriverPath('C:\\Users\\x\\cua-driver.exe', 'linux'), '/mnt/c/Users/x/cua-driver.exe')
  assert.equal(toHostDriverPath('C:/Users/x/cua-driver.exe', 'linux'), '/mnt/c/Users/x/cua-driver.exe')
  assert.equal(toHostDriverPath('D:\\tools\\cua-driver.exe', 'linux'), '/mnt/d/tools/cua-driver.exe')
  // POSIX paths and win32 hosts are unchanged.
  assert.equal(toHostDriverPath('/usr/local/bin/cua-driver', 'linux'), '/usr/local/bin/cua-driver')
  assert.equal(toHostDriverPath('C:\\Users\\x\\cua-driver.exe', 'win32'), 'C:\\Users\\x\\cua-driver.exe')
  // UNC paths cannot be spawned from WSL without an explicit mount; unchanged.
  assert.equal(toHostDriverPath('\\\\server\\share\\cua-driver.exe', 'linux'), '\\\\server\\share\\cua-driver.exe')
  assert.equal(toHostDriverPath('', 'linux'), '')
})

test('resolveDriverExe converts Windows paths from config and env on WSL', () => {
  const linux = 'linux'
  assert.equal(
    resolveDriverExe({ config: { driver: { exe: 'C:\\Users\\x\\cua-driver.exe' } }, env: {}, platform: linux }),
    '/mnt/c/Users/x/cua-driver.exe',
  )
  assert.equal(
    resolveDriverExe({ config: { driver: { exe: 'C:/Users/x/cua-driver.exe' } }, env: {}, platform: linux }),
    '/mnt/c/Users/x/cua-driver.exe',
  )
  assert.equal(
    resolveDriverExe({ config: {}, env: { GUI_KIT_DRIVER_EXE: 'D:\\tools\\cua-driver.exe' }, platform: linux }),
    '/mnt/d/tools/cua-driver.exe',
  )
  // POSIX stays POSIX; win32 keeps its native spelling.
  assert.equal(
    resolveDriverExe({ config: { driver: { exe: '/opt/cua-driver' } }, env: {}, platform: linux }),
    '/opt/cua-driver',
  )
  assert.equal(
    resolveDriverExe({ config: { driver: { exe: 'C:\\Users\\x\\cua-driver.exe' } }, env: {}, platform: 'win32' }),
    'C:\\Users\\x\\cua-driver.exe',
  )
})

test('host-cua.json Windows paths are converted on WSL hosts', (t) => {
  const home = makeRoot(t)
  withHome(t, home)
  mkdirSync(join(home, '.dsh-fish'), { recursive: true })
  writeFileSync(
    join(home, '.dsh-fish', 'host-cua.json'),
    JSON.stringify({ exe: 'C:\\Users\\x\\AppData\\Local\\cua-driver.exe' }),
  )
  assert.equal(
    resolveDriverExe({ config: {}, env: {}, platform: 'linux' }),
    '/mnt/c/Users/x/AppData/Local/cua-driver.exe',
  )
})

test('driver resolution tolerates missing or corrupt host-cua.json', (t) => {
  const home = makeRoot(t)
  withHome(t, home)
  assert.equal(resolveDriverExe({ config: {}, env: {} }), '')
  mkdirSync(join(home, '.dsh-fish'), { recursive: true })
  writeFileSync(join(home, '.dsh-fish', 'host-cua.json'), '{not json')
  assert.equal(resolveDriverExe({ config: {}, env: {} }), '')
})
