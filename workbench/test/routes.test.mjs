import test from 'node:test'
import assert from 'node:assert/strict'
import {
  ROUTES, matchRoute, segmentAllowed, methodEnabled, enabledMethods, upstreamPath,
} from '../fish/routes.mjs'

test('路由表本身没有重复路径，字段合法', () => {
  const seen = new Set()
  for (const route of ROUTES) {
    assert.equal(seen.has(route.path), false, `重复路径：${route.path}`)
    seen.add(route.path)
    assert.ok(['fish', 'bili'].includes(route.upstream), `${route.path} upstream`)
    const methods = Object.keys(route.methods ?? {})
    assert.ok(methods.length > 0, `${route.path} 没有方法`)
    for (const method of methods) {
      assert.ok(['P0', 'P1', 'P2'].includes(route.methods[method]), `${route.path} ${method} 阶段`)
    }
    if (route.maxBody !== undefined) assert.ok(route.maxBody > 0, `${route.path} maxBody`)
    if (route.timeoutMs !== undefined) assert.ok(route.timeoutMs > 0, `${route.path} timeout`)
  }
})

test('桌宠状态/动作两条 BFF 路由', () => {
  const byPath = Object.fromEntries(ROUTES.map((r) => [r.path, r]))
  assert.equal(byPath['pet/state'].methods.GET, 'P1')
  assert.equal(byPath['pet/state'].upstream, 'fish')
  assert.equal(byPath['pet/act'].methods.POST, 'P2')
  assert.equal(byPath['pet/act'].maxBody, 64 * 1024)
})

test('桌宠心跳/配置/轮换三条 BFF 路由', () => {
  const byPath = Object.fromEntries(ROUTES.map((r) => [r.path, r]))
  for (const p of ['pet/hello', 'pet/config', 'pet/rotate']) {
    assert.equal(byPath[p].methods.POST, 'P2', p)
    assert.equal(byPath[p].upstream, 'fish', p)
    assert.equal(byPath[p].maxBody, 64 * 1024, p)
  }
})

test('桌宠休息覆盖走 fish 上游的 P2 写路由', () => {
  const route = ROUTES.find((r) => r.path === 'pet/rest')
  assert.equal(route.methods.POST, 'P2')
  assert.equal(route.upstream, 'fish')
  assert.equal(route.maxBody, 64 * 1024)
})

test('P2 写路由的 body 上限与超时符合设计', () => {
  const byPath = Object.fromEntries(ROUTES.map((r) => [r.path, r]))
  assert.equal(byPath.say.maxBody, 12_000_000)
  assert.equal(byPath.avatar.maxBody, 4_000_000)
  assert.equal(byPath.import.maxBody, 200_000, '与上游 readBody 的 200_000 字节一致')
  assert.equal(byPath['backup/restore'].maxBody, 96_000_000)
  assert.equal(byPath['backup/restore'].timeoutMs, 300_000)
  assert.equal(byPath.wake.timeoutMs, 180_000)
  assert.equal(byPath['wx/scan'].methods.POST, 'P2')
})

test('P0 只开放 status 的 GET', () => {
  const enabled = ROUTES.filter((r) => enabledMethods(r, ['P0']).length > 0)
  assert.deepEqual(enabled.map((r) => r.path), ['status'])
  const status = ROUTES.find((r) => r.path === 'status')
  assert.equal(methodEnabled(status, 'GET', ['P0']), true)
  assert.equal(methodEnabled(status, 'POST', ['P0']), false)
})

test('写方法要 P2 才开放，只读方法 P1 开放', () => {
  const config = ROUTES.find((r) => r.path === 'config')
  assert.equal(methodEnabled(config, 'GET', ['P1']), true)
  assert.equal(methodEnabled(config, 'POST', ['P1']), false)
  assert.equal(methodEnabled(config, 'POST', ['P1', 'P2']), true)

  const status = ROUTES.find((r) => r.path === 'status')
  assert.equal(methodEnabled(status, 'GET', ['P0', 'P1']), true)
})

test('静态路径与多段路径精确匹配，多余段返回 null', () => {
  assert.equal(matchRoute('status').route.path, 'status')
  assert.equal(matchRoute('status/extra'), null)
  assert.equal(matchRoute('log/export').route.path, 'log/export')
  assert.equal(matchRoute('log').route.path, 'log')
  assert.equal(matchRoute(''), null)
  assert.equal(matchRoute('nope'), null)
})

test('动态路径只接受一个合法段', () => {
  const ok = matchRoute('cover/BV1xx411c7mD')
  assert.equal(ok.route.path, 'cover')
  assert.equal(ok.suffix, '/BV1xx411c7mD')

  for (const bad of [
    'cover/BV1xx411c7mD/extra',
    'cover/..%2fsecret',
    'cover/BV1xx411c7mD%2f..',
    'cover/%2e%2e',
    'cover/BV1xx411c7mD\\x',
    'cover/short',
  ]) {
    assert.equal(matchRoute(bad), null, bad)
  }
  assert.equal(matchRoute('media/principle-a.svg').route.path, 'media')
  assert.equal(matchRoute('sheet/BV1xx411c7mD').route.upstream, 'bili')
})

test('segmentAllowed 拒绝编码与穿越', () => {
  const pattern = /^BV[0-9A-Za-z]{10}$/
  assert.equal(segmentAllowed('BV1xx411c7mD', pattern), true)
  assert.equal(segmentAllowed('BV1xx411c7m', pattern), false)
  assert.equal(segmentAllowed('BV1xx411c7mD%2f', pattern), false)
  assert.equal(segmentAllowed('..%2fBV1xx411c7mD', pattern), false)
  assert.equal(segmentAllowed('a/b', pattern), false)
  assert.equal(segmentAllowed('a\\b', pattern), false)
})

test('upstreamPath 按拆包前后前缀生成', () => {
  const status = ROUTES.find((r) => r.path === 'status')
  assert.equal(upstreamPath(status, '', ''), '/dsh-fish/status')
  const sheet = ROUTES.find((r) => r.path === 'sheet')
  assert.equal(upstreamPath(sheet, '/BV1xx411c7mD', '?x=1'), '/dsh-bili/sheet/BV1xx411c7mD?x=1')
  // BFF 叫 bili/status 是为了分组，dsh-bili 实际只注册 /status。
  const biliStatus = ROUTES.find((r) => r.path === 'bili/status')
  assert.equal(upstreamPath(biliStatus, '', ''), '/dsh-bili/status')
  // A2：B 站行全部改走 dsh-bili，非 B 行仍走 dsh-fish。
  for (const p of ['bili/status', 'browse', 'history', 'footprint', 'comment', 'comment-body', 'cover', 'risk', 'sheet', 'ledger', 'outings']) {
    const r = ROUTES.find((x) => x.path === p)
    assert.equal(r.upstream, 'bili', `${p} 应走 dsh-bili`)
  }
})

test('桌宠氛围策略走 fish 上游：GET P1、POST P2', () => {
  const route = ROUTES.find((r) => r.path === 'pet/ambient')
  assert.equal(route.methods.GET, 'P1')
  assert.equal(route.methods.POST, 'P2')
  assert.equal(route.upstream, 'fish')
  assert.equal(route.maxBody, 64 * 1024)
})

test('host-cua 路由只开状态/桌面读与模式/策略写', () => {
  const status = ROUTES.find((r) => r.path === 'host-cua/status')
  assert.equal(status.methods.GET, 'P1')
  assert.equal(status.upstream, 'fish')
  const mode = ROUTES.find((r) => r.path === 'host-cua/mode')
  assert.equal(mode.methods.POST, 'P2')
  assert.equal(mode.upstream, 'fish')
  assert.equal(mode.sideEffect, true)
  assert.equal(mode.maxBody, 64 * 1024)

  // 桌面只读：视觉快照与显示器列表都是 GET P1，不暴露写方法。
  for (const p of ['host-cua/visual', 'host-cua/displays']) {
    const route = ROUTES.find((r) => r.path === p)
    assert.ok(route, `${p} 应存在`)
    assert.deepEqual(route.methods, { GET: 'P1' }, `${p} methods`)
    assert.equal(route.upstream, 'fish', p)
    assert.equal(route.methods.POST, undefined, `${p} 不应开放 POST`)
  }

  // 策略写路由先占位 P2，等待 Task 7 接上游；保持同源校验与 body 上限。
  const policy = ROUTES.find((r) => r.path === 'host-cua/policy')
  assert.ok(policy, 'host-cua/policy 应存在')
  assert.deepEqual(policy.methods, { POST: 'P2' })
  assert.equal(policy.upstream, 'fish')
  assert.equal(policy.sideEffect, true)
  assert.equal(policy.maxBody, 64 * 1024)
})
