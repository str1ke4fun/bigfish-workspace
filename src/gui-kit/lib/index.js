/**
 * gui-kit public surface.
 *
 * Re-exports the transport-facing modules and the shared error helpers.
 */

export { createCapabilities } from './capabilities.js'
export { createClient } from './client.js'
export { createServer } from './server.js'
export { createService } from './service.js'
export { CODES, GuiError, fail, httpStatusFor } from './errors.js'
