/**
 * Localized DSH error family. Mirrors `@deepseek-ai/dsh-error` (same `code`
 * field, same `name` derived from the subclass constructor name) so reports
 * and transcripts keep a stable machine-routable class without importing a
 * host package the plugin profile cannot resolve.
 * @module dsh-graceful-terminal/errors
 */

/** Base class for failures routed by stable `code`. */
export class HarnessError extends Error {
  /**
   * @param {string} message human-readable, actionable report.
   * @param {string} code stable failure class.
   * @param {ErrorOptions} [options] optional `cause`.
   */
  constructor(message, code, options) {
    super(message, options);
    this.code = code;
    this.name = new.target.name;
  }
}

/** Invalid tool arguments; raised before any executor work starts. */
export class ToolArgsError extends HarnessError {
  /**
   * @param {string[]} violations one line per invalid field.
   */
  constructor(violations) {
    super(`invalid arguments: ${violations.join('; ')}`, 'INVALID_ARGS');
    this.violations = violations;
  }
}

/** The tool was called without the execution context it requires. */
export class ToolContextUnavailableError extends HarnessError {
  /**
   * @param {string} message which context member is missing.
   * @param {ErrorOptions} [options] optional `cause`.
   */
  constructor(message, options) {
    super(message, 'TOOL_CONTEXT_UNAVAILABLE', options);
  }
}

/** The tool call was aborted by its caller; carries the abort name tools use. */
export class ToolAbortedError extends HarnessError {
  /**
   * @param {unknown} [reason] the abort signal reason.
   */
  constructor(reason) {
    super('tool call aborted', 'ABORTED', { cause: reason });
    this.name = 'AbortError';
  }
}

/** A paging cursor the plugin does not hold (expired, unknown, or after reload). */
export class CursorUnknownError extends HarnessError {
  /**
   * @param {string} cursor the rejected cursor token.
   */
  constructor(cursor) {
    super(`cursor is no longer available: ${cursor}`, 'CURSOR_UNKNOWN');
  }
}

/** A script runtime could not be located or launched. */
export class ScriptRuntimeUnavailableError extends HarnessError {
  /**
   * @param {string} message which runtime is missing and how the plugin looked for it.
   * @param {ErrorOptions} [options] optional `cause`.
   */
  constructor(message, options) {
    super(message, 'SCRIPT_RUNTIME_UNAVAILABLE', options);
  }
}

/** A `sandbox_permissions` escalation request that did not produce a grant; nothing ran. */
export class SandboxEscalationError extends HarnessError {
  /**
   * @param {string} message model-facing explanation and safe next step.
   * @param {'SANDBOX_ESCALATION_INVALID_ARGUMENT' | 'SANDBOX_ESCALATION_UNAVAILABLE' | 'SANDBOX_ESCALATION_REJECTED' | 'SANDBOX_ESCALATION_CANCELLED'} code failure class.
   */
  constructor(message, code) {
    super(message, code);
  }
}
