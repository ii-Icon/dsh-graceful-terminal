/**
 * L2 persistent shell compatibility entry: re-exports the PTY persistent
 * registry and its helpers from `persistent-pty.js`. The routing layer
 * (`persistent-router.js`) chooses between the PTY registry and the snapshot
 * registry, so consumers keep one import site.
 * @module dsh-graceful-terminal/persistent
 */

export {
  CWD_MARKER,
  RESET_MESSAGE,
  assertPersistentArgs,
  commandOutput,
  createPersistentRegistry,
  markers,
  partialOutput,
  quoteForBash,
  quoteForPwsh,
  retainedScrollback,
  startupLine,
  validatePersistentArgs,
  wrapPersistentCommand,
} from './persistent-pty.js';
