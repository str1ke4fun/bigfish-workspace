import test from 'node:test'
import assert from 'node:assert/strict'

import {
  checkBudget,
  isAppAllowed,
  isOriginAllowed,
  resolveDetail,
  resolveInput,
} from '../lib/policy.js'

test('isAppAllowed: deny wins, case-insensitive, ignores .exe, default deny', () => {
  assert.equal(isAppAllowed('Code.exe', { allow: ['code'] }), true)
  assert.equal(isAppAllowed('code', { allow: ['Code.exe'] }), true)
  assert.equal(isAppAllowed('  CODE.exe ', { allow: [' code '] }), true)
  assert.equal(isAppAllowed('Weixin.exe', { allow: ['Weixin.exe'], deny: ['weixin'] }), false)
  assert.equal(isAppAllowed('Weixin.exe', { allow: ['Weixin.exe'], deny: ['CODE.EXE'] }), true)
  assert.equal(isAppAllowed('Code.exe', { deny: ['Code.exe'] }), false)
  assert.equal(isAppAllowed('Code.exe', {}), false)
  assert.equal(isAppAllowed('Code.exe'), false)
  assert.equal(isAppAllowed('Code.exe', null), false)
  assert.equal(isAppAllowed('', { allow: [''] }), false)
  assert.equal(isAppAllowed(undefined, { allow: ['code'] }), false)
  // A malformed (non-array) list is default deny, never an accidental allow.
  assert.equal(isAppAllowed('Code.exe', { allow: 'Code.exe' }), false)
  // A malformed deny must fail closed rather than silently lose to allow.
  assert.equal(isAppAllowed('Code.exe', { allow: ['Code.exe'], deny: 'Code.exe' }), false)
  assert.equal(isAppAllowed('Code.exe', { allow: ['Code.exe'], deny: null }), false)
  assert.equal(isAppAllowed('Code.exe', { allow: ['Code.exe'], deny: {} }), false)
})

test('isOriginAllowed: exact http(s) origin match, no wildcards, default deny', () => {
  const origins = ['https://example.com', 'http://localhost:3000/']
  assert.equal(isOriginAllowed('https://example.com/path?q=1#frag', origins), true)
  assert.equal(isOriginAllowed('https://EXAMPLE.com/', origins), true)
  assert.equal(isOriginAllowed('https://example.com:443/', origins), true)
  assert.equal(isOriginAllowed('https://sub.example.com/', origins), false)
  assert.equal(isOriginAllowed('http://example.com/', origins), false)
  assert.equal(isOriginAllowed('http://localhost:3000/x', origins), true)
  assert.equal(isOriginAllowed('http://localhost:3001/', origins), false)

  assert.equal(isOriginAllowed('https://example.com/', []), false)
  assert.equal(isOriginAllowed('https://example.com/', undefined), false)
  assert.equal(isOriginAllowed('https://example.com/', ['*']), false)
  assert.equal(isOriginAllowed('https://example.com/', ['example.com']), false)
  assert.equal(isOriginAllowed('not a url', origins), false)
  assert.equal(isOriginAllowed('', origins), false)
  assert.equal(isOriginAllowed(undefined, origins), false)
  // Non-web schemes never count as an origin, even if listed verbatim.
  assert.equal(isOriginAllowed('javascript:alert(1)', ['javascript:alert(1)']), false)
  assert.equal(isOriginAllowed('file:///etc/passwd', ['file:///etc/passwd']), false)
  // A non-string entry is ignored, not coerced.
  assert.equal(isOriginAllowed('https://example.com/', [42, 'https://example.com']), true)
})

test('resolveDetail: per-app map, then default, then structure', () => {
  const lease = {
    detail: { 'Code.exe': 'full', 'chrome.exe': 'none' },
    defaultDetail: 'structure',
  }
  assert.equal(resolveDetail(lease, 'code'), 'full')
  assert.equal(resolveDetail(lease, ' code.exe '), 'full')
  assert.equal(resolveDetail(lease, 'chrome.exe'), 'none')
  assert.equal(resolveDetail(lease, 'notepad.exe'), 'structure')
  assert.equal(resolveDetail({ defaultDetail: 'full' }, 'anything'), 'full')
  assert.equal(resolveDetail({ detail: { 'x.exe': 'bogus' }, defaultDetail: 'bogus' }, 'x.exe'), 'structure')
  assert.equal(resolveDetail({}, 'anything'), 'structure')
  assert.equal(resolveDetail(null, 'anything'), 'structure')
  assert.equal(resolveDetail(undefined, 'anything'), 'structure')
})

test('resolveInput: per-app map, then default, then deny; observe can never input', () => {
  const managed = { input: { 'Code.exe': 'allow' }, defaultInput: 'deny' }
  assert.equal(resolveInput(managed, 'code'), 'allow')
  assert.equal(resolveInput(managed, ' CODE.EXE '), 'allow')
  assert.equal(resolveInput(managed, 'chrome.exe'), 'deny')
  assert.equal(resolveInput({ defaultInput: 'allow' }, 'chrome.exe'), 'allow')
  assert.equal(resolveInput({ input: { x: 'bogus' }, defaultInput: 'bogus' }, 'x'), 'deny')
  assert.equal(resolveInput({}, 'anything'), 'deny')
  assert.equal(resolveInput(null, 'anything'), 'deny')

  // Defense in depth: even a hand-built observe lease cannot grant input.
  const observe = { mode: 'observe', input: { 'Code.exe': 'allow' }, defaultInput: 'allow' }
  assert.equal(resolveInput(observe, 'Code.exe'), 'deny')
  assert.equal(resolveInput(observe, 'notepad.exe'), 'deny')

  // spec §6.2: detail 'none' only exposes metadata and refuses input, even
  // when the input map/default says allow.
  const noneApp = {
    detail: { 'Code.exe': 'none' },
    input: { 'Code.exe': 'allow' },
    defaultInput: 'allow',
  }
  assert.equal(resolveInput(noneApp, 'Code.exe'), 'deny')
  assert.equal(resolveInput({ defaultDetail: 'none', defaultInput: 'allow' }, 'anything'), 'deny')
})

test('checkBudget rate-limits 8 actions per 10s and rejects the 9th', () => {
  const lease = {
    id: 'lse_rate',
    budget: { maxActions: 40, maxActionsPer10s: 8, maxTypedChars: 5000 },
  }
  const t = 1_000_000

  for (let i = 0; i < 8; i += 1) {
    assert.equal(checkBudget(lease, 'click', t + i), true)
  }
  assert.throws(
    () => checkBudget(lease, 'click', t + 8),
    (e) => e.code === 'RATE_LIMITED',
  )
  // Denied attempts do not consume budget: a second try is still limited.
  assert.throws(
    () => checkBudget(lease, 'click', t + 9),
    (e) => e.code === 'RATE_LIMITED',
  )
  // Exactly 10s after the first action the window has drained.
  assert.equal(checkBudget(lease, 'web.click', t + 10_000), true)
})

test('checkBudget enforces maxActions over the lease lifetime', () => {
  const lease = {
    id: 'lse_max',
    budget: { maxActions: 2, maxActionsPer10s: 8, maxTypedChars: 5000 },
  }
  const t = 5_000
  assert.equal(checkBudget(lease, 'key', t), true)
  assert.equal(checkBudget(lease, 'key', t + 11_000), true)
  assert.throws(
    () => checkBudget(lease, 'key', t + 22_000),
    (e) => e.code === 'ACTION_BUDGET',
  )
})

test('checkBudget charges typed chars for type actions only', () => {
  const lease = {
    id: 'lse_chars',
    budget: { maxActions: 40, maxActionsPer10s: 8, maxTypedChars: 5 },
  }
  const t = 9_000
  assert.equal(checkBudget(lease, { kind: 'type', text: 'abc' }, t), true)
  assert.equal(checkBudget(lease, { kind: 'web.type', text: 'de' }, t + 1), true)
  assert.throws(
    () => checkBudget(lease, { kind: 'type', text: 'f' }, t + 2),
    (e) => e.code === 'ACTION_BUDGET',
  )
  // A click does not add characters and passes the char budget.
  assert.equal(checkBudget(lease, 'click', t + 3), true)
})

test('checkBudget observation is free and leases do not share counters', () => {
  const a = { id: 'lse_obs_a', budget: { maxActions: 1, maxActionsPer10s: 8, maxTypedChars: 0 } }
  const b = { id: 'lse_obs_b', budget: { maxActions: 1, maxActionsPer10s: 8, maxTypedChars: 0 } }
  const t = 1

  for (let i = 0; i < 100; i += 1) {
    assert.equal(checkBudget(a, 'snapshot', t), true)
    assert.equal(checkBudget(a, 'observe.find', t), true)
    assert.equal(checkBudget(a, 'web.snapshot', t), true)
  }
  assert.equal(checkBudget(a, 'click', t), true)
  assert.throws(() => checkBudget(a, 'click', t + 1), (e) => e.code === 'ACTION_BUDGET')

  // b starts fresh even while a is exhausted.
  assert.equal(checkBudget(b, 'click', t), true)
  assert.throws(() => checkBudget(b, 'click', t + 1), (e) => e.code === 'ACTION_BUDGET')
})

test('checkBudget uses the injected now and rejects a missing lease id or clock', () => {
  const lease = { id: 'lse_clock', budget: { maxActions: 40, maxActionsPer10s: 8, maxTypedChars: 5000 } }
  assert.equal(checkBudget(lease, 'click', 100), true)
  assert.equal(checkBudget(lease, 'click', 200), true)
  // The same timestamps in a new lease's window are independent of when the
  // test itself runs (pure w.r.t. the injected now).
  assert.equal(checkBudget({ ...lease, id: 'lse_clock_2' }, 'click', 300), true)

  assert.throws(() => checkBudget(lease, 'click', Number.NaN), (e) => e.code === 'BAD_ARGS')
  assert.throws(() => checkBudget(lease, 'click', undefined), (e) => e.code === 'BAD_ARGS')
  assert.throws(() => checkBudget({}, 'click', 1), (e) => e.code === 'BAD_ARGS')
  assert.throws(() => checkBudget(null, 'click', 1), (e) => e.code === 'BAD_ARGS')
})

test('checkBudget falls back to defaults for a lease without a budget', () => {
  const lease = { id: 'lse_defaults' }
  const t = 42
  for (let i = 0; i < 8; i += 1) {
    assert.equal(checkBudget(lease, 'click', t), true)
  }
  assert.throws(() => checkBudget(lease, 'click', t), (e) => e.code === 'RATE_LIMITED')
})

test('every spec §7.3 input action is budgeted, including snake_case and driver names', () => {
  // Table-driven: each name must consume the lifetime budget. `maxActions: 1`
  // makes the second call fail with ACTION_BUDGET; if a name silently fell
  // through as "observation", both calls would return true.
  const names = [
    // Capability names.
    'act.click',
    'act.type',
    'act.key',
    'act.scroll',
    'act.drag',
    'act.menu',
    'act.set_value',
    'web.click',
    'web.type',
    'web.select',
    'web.upload',
    'web.dialog',
    // Bare and driver-style spellings.
    'click',
    'type_text',
    'press_key',
    'invoke_menu',
    'set_value',
    'setValue',
    'scroll',
    'drag',
  ]
  const typeNames = new Set(['type', 'typetext'])

  names.forEach((name, index) => {
    const last = name.split('.').pop().toLowerCase().replace(/[_-]+/g, '')
    const kind = typeNames.has(last) ? { kind: name, text: 'x' } : name
    const lease = {
      id: `lse_table_${index}`,
      budget: { maxActions: 1, maxActionsPer10s: 8, maxTypedChars: 10 },
    }
    assert.equal(checkBudget(lease, kind, 1000), true, name)
    assert.throws(
      () => checkBudget(lease, kind, 20_000),
      (e) => e.code === 'ACTION_BUDGET',
      name,
    )
  })
})

test('checkBudget fails closed on an unknown action name', () => {
  const lease = { id: 'lse_unknown', budget: { maxActions: 40, maxActionsPer10s: 8, maxTypedChars: 5000 } }
  for (const name of ['act.teleport', 'teleport', 'browser_set_input_files', '', '  ']) {
    assert.throws(
      () => checkBudget(lease, name, 1),
      (e) => e.code === 'BAD_ARGS',
      JSON.stringify(name),
    )
  }
  assert.throws(() => checkBudget(lease, {}, 1), (e) => e.code === 'BAD_ARGS')
  assert.throws(() => checkBudget(lease, 42, 1), (e) => e.code === 'BAD_ARGS')
})

test('checkBudget requires typed chars for type actions instead of silently charging 0', () => {
  const lease = { id: 'lse_bare_type', budget: { maxActions: 40, maxActionsPer10s: 8, maxTypedChars: 0 } }
  for (const name of ['type', 'web.type', 'type_text', 'act.type']) {
    assert.throws(
      () => checkBudget(lease, name, 1),
      (e) => e.code === 'BAD_ARGS',
      name,
    )
  }
  // An object without text/chars is equally ambiguous.
  assert.throws(() => checkBudget(lease, { kind: 'type' }, 1), (e) => e.code === 'BAD_ARGS')

  // An explicit empty text is known (0 chars) and therefore valid.
  const empty = { id: 'lse_empty_type', budget: { maxActions: 40, maxActionsPer10s: 8, maxTypedChars: 0 } }
  assert.equal(checkBudget(empty, { kind: 'type', text: '' }, 1), true)
  assert.equal(checkBudget(empty, { kind: 'press_key' }, 1), true)
})

test('checkBudget free actions stay free and never consume counters', () => {
  const lease = { id: 'lse_free', budget: { maxActions: 1, maxActionsPer10s: 1, maxTypedChars: 0 } }
  const free = [
    'observe.snapshot',
    'observe.find',
    'observe.verify',
    'observe.diff',
    'targets.list',
    'display.snapshot',
    'frames.start',
    'frames.next',
    'frames.stop',
    'web.prepare',
    'web.bind',
    'web.state',
    'web.snapshot',
    'web.navigate',
    'web.download',
    'workspace.launch',
    'workspace.place',
    'workspace.focus',
    'workspace.close',
    'workspace.browser',
    'session.start',
    'session.end',
    'record.start',
    'record.stop',
  ]
  for (const name of free) {
    assert.equal(checkBudget(lease, name, 1), true, name)
  }
  assert.equal(checkBudget(lease, 'click', 1), true)
  assert.throws(() => checkBudget(lease, 'click', 2), (e) => e.code === 'RATE_LIMITED')
})
