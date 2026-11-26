import test from 'node:test'
import assert from 'node:assert/strict'
import { CODES, GuiError, fail, httpStatusFor } from '../lib/errors.js'

test('fail throws a coded GuiError', () => {
  assert.throws(() => fail('LEASE_REQUIRED', 'no lease'), (e) => {
    assert.ok(e instanceof GuiError)
    assert.equal(e.code, 'LEASE_REQUIRED')
    assert.equal(e.retryable, false)
    return true
  })
  assert.equal(httpStatusFor('LEASE_REQUIRED'), 401)
  assert.equal(httpStatusFor('TARGET_BUSY'), 409)
  assert.equal(httpStatusFor('RATE_LIMITED'), 429)
})

test('CODES covers the spec §8 table and maps HTTP statuses', () => {
  const expected = {
    LEASE_REQUIRED: 401,
    LEASE_EXPIRED: 401,
    MODE_DENIED: 403,
    APP_NOT_ALLOWED: 403,
    ORIGIN_NOT_ALLOWED: 403,
    INPUT_DENIED: 403,
    DETAIL_NONE: 403,
    CONTROL_DENIED: 403,
    TARGET_BUSY: 409,
    SNAPSHOT_TRUNCATED: 409,
    TARGET_GONE: 404,
    CAPTURE_REQUIRED: 400,
    CAPTURE_INVALID: 400,
    TOOL_NOT_ALLOWED: 400,
    BACKGROUND_UNAVAILABLE: 409,
    WINDOW_MINIMIZED: 409,
    RATE_LIMITED: 429,
    ACTION_BUDGET: 429,
    DRIVER_NOT_FOUND: 500,
    DRIVER_EXIT: 500,
    DRIVER_TOOLS_MISSING: 500,
    INTERNAL: 500,
    DRIVER_NOT_CONNECTED: 503,
    GUI_KIT_UNAVAILABLE: 503,
    UNKNOWN_CAPABILITY: 404,
    NOT_FOUND: 404,
    WEB_NOT_READY: 404,
    WEB_BIND_FAILED: 404,
    NO_NEW_FRAME: 404,
    WATCH_NOT_FOUND: 404,
  }
  assert.deepEqual(Object.keys(CODES).sort(), Object.keys(expected).sort())
  for (const [code, status] of Object.entries(expected)) {
    assert.equal(httpStatusFor(code), status, code)
  }
  assert.equal(CODES.DRIVER_NOT_CONNECTED.retryable, true)
  assert.equal(CODES.GUI_KIT_UNAVAILABLE.retryable, true)
  assert.equal(CODES.TOOL_NOT_ALLOWED.retryable, false)
  assert.equal(CODES.UNKNOWN_CAPABILITY.retryable, false)
  assert.equal(CODES.CONTROL_DENIED.retryable, false)
  assert.equal(CODES.NOT_FOUND.retryable, false)
  assert.equal(CODES.INTERNAL.retryable, false)
})

test('GuiError carries details, retryability and a JSON form', () => {
  const err = new GuiError('TARGET_BUSY', 'busy', {
    retryable: true,
    details: { target: 'w1' },
  })
  assert.equal(err.code, 'TARGET_BUSY')
  assert.equal(err.retryable, true)
  assert.deepEqual(err.details, { target: 'w1' })
  assert.equal(err.name, 'GuiError')
  assert.deepEqual(err.toJSON(), {
    ok: false,
    code: 'TARGET_BUSY',
    message: 'busy',
    retryable: true,
    details: { target: 'w1' },
  })
})

test('fail tolerates an explicit null extra argument', () => {
  assert.throws(() => fail('TARGET_BUSY', 'busy', null), (e) => {
    assert.ok(e instanceof GuiError)
    assert.equal(e.code, 'TARGET_BUSY')
    assert.equal(e.retryable, true)
    assert.deepEqual(e.details, {})
    return true
  })
})

test('unknown codes fall back to 400 and are not retryable', () => {
  assert.equal(httpStatusFor('SOMETHING_ELSE'), 400)
  const err = new GuiError('SOMETHING_ELSE', 'odd')
  assert.equal(err.retryable, false)
  assert.deepEqual(err.details, {})
})
