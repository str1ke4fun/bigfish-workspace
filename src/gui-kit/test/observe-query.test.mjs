import test from 'node:test'
import assert from 'node:assert/strict'

import { diff, find, snapshot, verify } from '../lib/observe.js'

/** A real `list_windows` row with a configurable window id. */
function windowOf(windowId, overrides = {}) {
  return {
    window_id: windowId,
    pid: 2,
    app_name: 'Code.exe',
    title: `Code ${windowId}`,
    bounds: { x: 0, y: 0, width: 800, height: 600 },
    is_on_screen: true,
    minimized: false,
    ...overrides,
  }
}

const WEIXIN_WINDOW = windowOf(2, { pid: 1, app_name: 'Weixin.exe', title: '微信' })

// Every window id is distinct so the module-level snapshot cache cannot leak
// state from one test into another.
const WINDOWS = [
  windowOf(5),
  windowOf(6, { minimized: true }),
  windowOf(77),
  windowOf(83),
  windowOf(84),
  windowOf(86),
  windowOf(87),
  windowOf(88),
  windowOf(89),
  windowOf(90),
  windowOf(91),
  windowOf(92),
  windowOf(94),
  windowOf(95),
  windowOf(96),
  WEIXIN_WINDOW,
]

// `tree_format:'elements'` rows. The text row carries content that `structure`
// must never hand back; the list row has an empty frame (not visible).
const ELEMENTS = [
  {
    element_token: 's1:1',
    role: 'button',
    label: 'Save',
    value: '',
    frame: { x: 1, y: 2, width: 40, height: 20 },
    actions: ['invoke'],
  },
  {
    element_token: 's1:2',
    role: 'button',
    label: 'Save As',
    value: '',
    frame: { x: 1, y: 30, width: 40, height: 20 },
    actions: ['invoke'],
  },
  {
    element_token: 's1:3',
    role: 'edit',
    label: 'Search',
    value: '',
    frame: { x: 1, y: 60, width: 120, height: 24 },
    enabled: true,
  },
  {
    element_token: 's1:4',
    role: 'text',
    label: '机密正文',
    value: '秘密内容',
    frame: { x: 1, y: 90, width: 80, height: 20 },
  },
  {
    element_token: 's1:5',
    role: 'list',
    label: 'Hidden',
    value: '',
    frame: { x: 0, y: 0, width: 0, height: 0 },
  },
]

const DIFF_ROWS = {
  added: [{ element_token: 's2:1', role: 'button', label: 'New', value: '', actions: ['invoke'] }],
  changed: [{ element_token: 's2:2', role: 'text', label: '变更', value: '新值' }],
  removed: [{ element_token: 's1:9', role: 'button', label: 'Gone', value: '' }],
}

const MANAGED_LEASE = {
  id: 'lse_query',
  mode: 'managed',
  apps: { allow: ['Code.exe'], deny: [] },
  detail: {},
  defaultDetail: 'structure',
  input: {},
  defaultInput: 'deny',
  budget: { maxActions: 40, maxActionsPer10s: 8, maxTypedChars: 5000 },
  displayScope: 'any',
}

function targetOf(windowId, pid = 2) {
  return { kind: 'window', pid, windowId }
}

/**
 * Driver double. `elements` may be an array or a getter so a test can mutate
 * the tree between snapshots. With `diffRows` set, a `since` read answers with
 * a diff payload rather than a full element list.
 */
function fakeDriver({
  windows = WINDOWS,
  elements = ELEMENTS,
  diffRows = null,
  windowResult,
  windowThrows = null,
} = {}) {
  const calls = []
  return {
    calls,
    async call(tool, args = {}) {
      calls.push({ tool, args })
      if (tool === 'list_windows') {
        return { structuredContent: { windows } }
      }
      if (tool === 'get_window_state') {
        if (windowThrows) throw windowThrows
        if (windowResult !== undefined) return windowResult
        if (diffRows && args.since !== undefined) {
          return { structuredContent: { snapshot_id: 's2', ...diffRows } }
        }
        const rows = typeof elements === 'function' ? elements() : elements
        return { structuredContent: { snapshot_id: 's1', elements: rows } }
      }
      throw new Error(`unexpected tool: ${tool}`)
    },
  }
}

function treeCalls(driver) {
  return driver.calls.filter((call) => call.tool === 'get_window_state')
}

test('find filters by case-insensitive name substring and verify returns booleans', async () => {
  const driver = fakeDriver()
  const hits = await find({ driver, lease: MANAGED_LEASE, target: targetOf(5), query: 'Save' })

  assert.equal(hits.length, 2)
  assert.ok(hits.every((element) => /save/i.test(element.name)))
  assert.deepEqual(hits.map((element) => element.ref), ['s1:1', 's1:2'])

  const out = await verify({
    driver,
    lease: MANAGED_LEASE,
    target: targetOf(5),
    predicates: [{ kind: 'text', ref: hits[0].ref, text: 'Save' }],
  })
  assert.deepEqual(out, [{ kind: 'text', ok: true }])
})

test('find takes a fresh snapshot when the cache is empty and reuses it after', async () => {
  const driver = fakeDriver()
  const target = targetOf(77)

  assert.equal(treeCalls(driver).length, 0)
  const hits = await find({ driver, lease: MANAGED_LEASE, target, query: 'save' })
  assert.equal(hits.length, 2)
  assert.equal(treeCalls(driver).length, 1)

  await find({ driver, lease: MANAGED_LEASE, target, query: 'save' })
  assert.equal(treeCalls(driver).length, 1, 'cached tree must not be re-captured')
})

test('find matches roles and never returns content the detail would redact', async () => {
  const driver = fakeDriver()

  const byRole = await find({ driver, lease: MANAGED_LEASE, target: targetOf(83), query: 'edit' })
  assert.deepEqual(byRole.map((element) => element.ref), ['s1:3'])
  // `edit` is not a control role: its name is content.
  assert.equal(byRole[0].name, '[text:6]')

  const secret = await find({ driver, lease: MANAGED_LEASE, target: targetOf(83), query: '机密' })
  assert.equal(secret.length, 1)
  assert.equal(secret[0].name, '[text:4]')
  assert.equal(secret[0].value, '[text:4]')
  assert.equal(JSON.stringify(secret).includes('机密'), false)
  assert.equal(JSON.stringify(secret).includes('秘密'), false)

  // The same cached tree, now requested at `full`, returns verbatim content.
  const verbose = await find({
    driver,
    lease: { ...MANAGED_LEASE, defaultDetail: 'full' },
    target: targetOf(83),
    query: '机密',
  })
  assert.equal(verbose[0].name, '机密正文')
  assert.equal(verbose[0].value, '秘密内容')
})

test('verify answers each predicate with only kind/ok and maps unknown refs to TARGET_GONE', async () => {
  const driver = fakeDriver()
  const out = await verify({
    driver,
    lease: MANAGED_LEASE,
    target: targetOf(84),
    predicates: [
      { kind: 'exists', ref: 's1:1' },
      { kind: 'text', ref: 's1:4', text: '秘密' },
      { kind: 'enabled', ref: 's1:3' },
      { kind: 'enabled', ref: 's1:1' },
      { kind: 'visible', ref: 's1:1' },
      { kind: 'visible', ref: 's1:5' },
      { kind: 'exists', ref: 'nope' },
      { kind: 'text', ref: 's1:1', text: 'nope' },
    ],
  })

  assert.deepEqual(out, [
    { kind: 'exists', ok: true },
    { kind: 'text', ok: true },
    { kind: 'enabled', ok: true },
    { kind: 'enabled', ok: false },
    { kind: 'visible', ok: true },
    { kind: 'visible', ok: false },
    { kind: 'exists', ok: false, code: 'TARGET_GONE' },
    { kind: 'text', ok: false },
  ])
  // No predicate result may carry the matched text.
  assert.equal(JSON.stringify(out).includes('秘密'), false)

  // `full` detail still yields booleans only.
  const full = await verify({
    driver,
    lease: { ...MANAGED_LEASE, defaultDetail: 'full' },
    target: targetOf(84),
    predicates: [{ kind: 'text', ref: 's1:4', text: '秘密内容' }],
  })
  assert.deepEqual(full, [{ kind: 'text', ok: true }])
})

test('verify visible is false for a minimized window', async () => {
  const driver = fakeDriver()
  const out = await verify({
    driver,
    lease: MANAGED_LEASE,
    target: targetOf(6),
    predicates: [
      { kind: 'exists', ref: 's1:1' },
      { kind: 'visible', ref: 's1:1' },
    ],
  })
  assert.deepEqual(out, [
    { kind: 'exists', ok: true },
    { kind: 'visible', ok: false },
  ])
})

test('diff forwards since and returns normalized, redacted added/changed/removed', async () => {
  const driver = fakeDriver({ diffRows: DIFF_ROWS })
  const out = await diff({ driver, lease: MANAGED_LEASE, target: targetOf(86), since: 's1' })

  assert.deepEqual(Object.keys(out).sort(), ['added', 'changed', 'removed'])
  assert.deepEqual(out.added.map((element) => element.name), ['New'])
  assert.deepEqual(out.changed.map((element) => element.name), ['[text:2]'])
  assert.equal(out.changed[0].value, '[text:2]')
  assert.deepEqual(out.removed.map((element) => element.name), ['Gone'])
  assert.equal(JSON.stringify(out).includes('变更'), false)

  const call = treeCalls(driver)[0]
  assert.equal(call.args.since, 's1')
  assert.equal(call.args.tree_format, 'elements')
  assert.equal(call.args.include_accessibility_tree, true)
  assert.equal(call.args.include_screenshot, false)
})

test('diff requires since unless a cached snapshot supplies the baseline', async () => {
  const driver = fakeDriver({ diffRows: DIFF_ROWS })
  const target = targetOf(87)

  await assert.rejects(
    () => diff({ driver, lease: MANAGED_LEASE, target }),
    (err) => err.code === 'BAD_ARGS',
  )
  assert.equal(driver.calls.length, 0, 'BAD_ARGS must precede any driver call')

  await snapshot({ driver, lease: MANAGED_LEASE, target, detail: 'structure' })
  driver.calls.length = 0

  // No explicit `since`: the cached snapshot id is the baseline.
  await diff({ driver, lease: MANAGED_LEASE, target })
  assert.equal(treeCalls(driver)[0].args.since, 's1')

  // An explicit `since` wins over the cache.
  driver.calls.length = 0
  await diff({ driver, lease: MANAGED_LEASE, target, since: 's0' })
  assert.equal(treeCalls(driver)[0].args.since, 's0')
})

test('diff refuses a tree-less lease with DETAIL_NONE', async () => {
  const driver = fakeDriver({ diffRows: DIFF_ROWS })
  await assert.rejects(
    () => diff({
      driver,
      lease: { ...MANAGED_LEASE, defaultDetail: 'none' },
      target: targetOf(88),
      since: 's1',
    }),
    (err) => err.code === 'DETAIL_NONE',
  )
  assert.equal(treeCalls(driver).length, 0)
})

test('verify compares String(ref) exactly, never coercing 0 or empty', async () => {
  const driver = fakeDriver({
    elements: [
      { element_token: 0, role: 'button', label: 'Zero', value: '' },
      { element_token: '1', role: 'button', label: 'One', value: '' },
      { element_token: '01', role: 'button', label: 'ZeroOne', value: '' },
      { element_token: '', role: 'text', label: 'NoRef', value: '' },
    ],
  })
  const target = targetOf(89)
  await snapshot({ driver, lease: MANAGED_LEASE, target, detail: 'structure' })

  const out = await verify({
    driver,
    lease: MANAGED_LEASE,
    target,
    predicates: [
      { kind: 'exists', ref: 0 },
      { kind: 'text', ref: 0, text: 'Zero' },
      { kind: 'text', ref: 0, text: 'NoRef' },
      { kind: 'text', ref: '1', text: 'One' },
      { kind: 'text', ref: '1', text: 'ZeroOne' },
      { kind: 'text', ref: '01', text: 'ZeroOne' },
      { kind: 'exists', ref: '00' },
    ],
  })
  assert.deepEqual(out, [
    { kind: 'exists', ok: true },
    { kind: 'text', ok: true },
    { kind: 'text', ok: false },
    { kind: 'text', ok: true },
    { kind: 'text', ok: false },
    { kind: 'text', ok: true },
    { kind: 'exists', ok: false, code: 'TARGET_GONE' },
  ])

  // An empty ref is a malformed predicate, not a match on the empty-ref row.
  await assert.rejects(
    () => verify({ driver, lease: MANAGED_LEASE, target, predicates: [{ kind: 'exists', ref: '' }] }),
    (err) => err.code === 'BAD_ARGS',
  )
})

test('a new tree snapshot replaces the cached one', async () => {
  let current = ELEMENTS
  const driver = fakeDriver({ elements: () => current })
  const target = targetOf(90)

  await snapshot({ driver, lease: MANAGED_LEASE, target, detail: 'structure' })
  assert.equal((await find({ driver, lease: MANAGED_LEASE, target, query: 'save' })).length, 2)

  current = [{ element_token: 's9:1', role: 'button', label: 'Only', value: '' }]
  await snapshot({ driver, lease: MANAGED_LEASE, target, detail: 'structure' })

  assert.deepEqual(await find({ driver, lease: MANAGED_LEASE, target, query: 'save' }), [])
  const hits = await find({ driver, lease: MANAGED_LEASE, target, query: 'only' })
  assert.deepEqual(hits.map((element) => element.ref), ['s9:1'])
})

test('tree-less detail never captures a tree for find or verify', async () => {
  for (const [windowId, detail] of [[91, 'none'], [95, 'image']]) {
    const driver = fakeDriver()
    const lease = { ...MANAGED_LEASE, defaultDetail: detail }
    const target = targetOf(windowId)

    assert.deepEqual(await find({ driver, lease, target, query: 'Save' }), [])
    assert.deepEqual(
      await verify({ driver, lease, target, predicates: [{ kind: 'exists', ref: 's1:1' }] }),
      [{ kind: 'exists', ok: false, code: 'TARGET_GONE' }],
    )
    assert.equal(treeCalls(driver).length, 0)
  }
})

test('bad arguments are BAD_ARGS before any driver work', async () => {
  const driver = fakeDriver()
  const target = targetOf(92)

  for (const query of [undefined, '', '   ', 5]) {
    await assert.rejects(
      () => find({ driver, lease: MANAGED_LEASE, target, query }),
      (err) => err.code === 'BAD_ARGS',
    )
  }
  assert.equal(driver.calls.length, 0)

  for (const predicates of ['nope', [{ kind: 'nope', ref: 'a' }], [{ kind: 'text', ref: 'a' }], [{ kind: 'exists' }]]) {
    await assert.rejects(
      () => verify({ driver, lease: MANAGED_LEASE, target, predicates }),
      (err) => err.code === 'BAD_ARGS',
    )
  }
  // An empty predicate list is trivially satisfied and needs no snapshot.
  assert.deepEqual(await verify({ driver, lease: MANAGED_LEASE, target, predicates: [] }), [])
  assert.equal(driver.calls.length, 0)

  await assert.rejects(() => find({ lease: MANAGED_LEASE, target, query: 'x' }), (err) => err.code === 'BAD_ARGS')
  await assert.rejects(() => verify({ lease: MANAGED_LEASE, target, predicates: [] }), (err) => err.code === 'BAD_ARGS')
  await assert.rejects(() => diff({ lease: MANAGED_LEASE, target, since: 's1' }), (err) => err.code === 'BAD_ARGS')
})

test('lease policy and target identity errors match snapshot semantics', async () => {
  const driver = fakeDriver()

  for (const run of [
    () => find({ driver, lease: MANAGED_LEASE, target: targetOf(2, 1), query: 'x' }),
    () => verify({ driver, lease: MANAGED_LEASE, target: targetOf(2, 1), predicates: [{ kind: 'exists', ref: 'a' }] }),
    () => diff({ driver, lease: MANAGED_LEASE, target: targetOf(2, 1), since: 's1' }),
  ]) {
    await assert.rejects(run, (err) => err.code === 'APP_NOT_ALLOWED')
  }
  assert.equal(treeCalls(driver).length, 0, 'APP_NOT_ALLOWED must precede capture')

  await assert.rejects(
    () => find({ driver, lease: MANAGED_LEASE, target: targetOf(999), query: 'x' }),
    (err) => err.code === 'TARGET_GONE',
  )
})

test('driver failures keep the snapshot error mapping for query helpers', async () => {
  const gone = fakeDriver({
    windowResult: { isError: true, structuredContent: { error_code: 'window_not_found' } },
    windows: [windowOf(96)],
  })
  await assert.rejects(
    () => find({ driver: gone, lease: MANAGED_LEASE, target: targetOf(96), query: 'x' }),
    (err) => err.code === 'TARGET_GONE',
  )

  const broken = fakeDriver({
    windowThrows: new Error('pipe closed'),
    windows: [windowOf(94)],
  })
  await assert.rejects(
    () => diff({ driver: broken, lease: MANAGED_LEASE, target: targetOf(94), since: 's1' }),
    (err) => err.code === 'DRIVER_EXIT' && err.retryable === true,
  )
})
