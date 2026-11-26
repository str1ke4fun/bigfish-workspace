// Shared error vocabulary for gui-kit (spec §8).
//
// Every code maps to an HTTP status and a default retryability. Callers pass
// the literal code string (or a key of CODES) to `fail`; the service maps it
// to an HTTP response through `httpStatusFor`.

const TABLE = [
  // 401 — missing/invalid lease or control token
  ['LEASE_REQUIRED', 401, false],
  ['LEASE_EXPIRED', 401, false],
  // 403 — capability, allowlist, input or detail denied
  ['MODE_DENIED', 403, false],
  ['APP_NOT_ALLOWED', 403, false],
  ['ORIGIN_NOT_ALLOWED', 403, false],
  ['INPUT_DENIED', 403, false],
  ['DETAIL_NONE', 403, false],
  ['CONTROL_DENIED', 403, false],
  // 404 — target/web surface missing or not ready
  ['TARGET_GONE', 404, false],
  ['WEB_NOT_READY', 404, true],
  ['WEB_BIND_FAILED', 404, false],
  ['NO_NEW_FRAME', 404, true],
  ['WATCH_NOT_FOUND', 404, false],
  ['UNKNOWN_CAPABILITY', 404, false],
  ['NOT_FOUND', 404, false],
  // 409 — busy, stale or unavailable delivery
  ['TARGET_BUSY', 409, true],
  ['BACKGROUND_UNAVAILABLE', 409, false],
  ['WINDOW_MINIMIZED', 409, false],
  // Assertions cannot be trusted against a partial (truncated) tree.
  ['SNAPSHOT_TRUNCATED', 409, true],
  // 400 — malformed capture request
  ['CAPTURE_REQUIRED', 400, false],
  ['CAPTURE_INVALID', 400, false],
  ['TOOL_NOT_ALLOWED', 400, false],
  // 429 — rate/budget pressure
  ['RATE_LIMITED', 429, true],
  ['ACTION_BUDGET', 429, false],
  // 500 — driver failures
  ['DRIVER_NOT_FOUND', 500, false],
  ['DRIVER_EXIT', 500, true],
  ['DRIVER_TOOLS_MISSING', 500, false],
  ['INTERNAL', 500, false],
  // 503 — driver not connected yet / gui-kit unreachable
  ['DRIVER_NOT_CONNECTED', 503, true],
  ['GUI_KIT_UNAVAILABLE', 503, true],
]

/**
 * Code metadata keyed by code name: `{ [code]: { status, retryable } }`.
 * Frozen so consumers cannot mutate the shared table.
 */
export const CODES = Object.freeze(
  Object.fromEntries(
    TABLE.map(([code, status, retryable]) => [code, Object.freeze({ status, retryable })]),
  ),
)

/** A coded error that carries retryability and structured details. */
export class GuiError extends Error {
  /**
   * @param {string} code One of the CODES keys (unknown codes are tolerated).
   * @param {string} [message]
   * @param {{ retryable?: boolean, details?: object, cause?: unknown }} [extra]
   */
  constructor(code, message, extra) {
    const options = extra ?? {}
    super(message || code, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'GuiError'
    this.code = code
    this.retryable = options.retryable ?? CODES[code]?.retryable ?? false
    this.details = options.details ?? {}
  }

  /** Wire shape used by HTTP/MCP responses: `{ ok:false, code, message, retryable }`. */
  toJSON() {
    const body = {
      ok: false,
      code: this.code,
      message: this.message,
      retryable: this.retryable,
    }
    if (Object.keys(this.details).length > 0) body.details = this.details
    return body
  }
}

/**
 * Throw a GuiError for the given code.
 * @param {string} code
 * @param {string} [message]
 * @param {{ retryable?: boolean, details?: object, cause?: unknown }} [extra]
 * @returns {never}
 */
export function fail(code, message, extra) {
  throw new GuiError(code, message, extra)
}

/** Map an error code to its HTTP status; unknown codes are client errors (400). */
export function httpStatusFor(code) {
  return CODES[code]?.status ?? 400
}
