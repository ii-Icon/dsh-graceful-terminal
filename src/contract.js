/**
 * Versioned metadata contract (V3 M6): one home for the schema version and
 * the field sets of `presentationMeta` (term_run) and `status_meta`
 * (term_state). The client reads `status_meta.schema`; a mismatch keeps the
 * panel empty instead of rendering unknown fields.
 * @module dsh-graceful-terminal/contract
 */

/** Version of the term_run `presentationMeta` payload. */
export const PRESENTATION_META_VERSION = 1;
/** Version of the term_state `status_meta` payload. */
export const STATUS_META_VERSION = 1;

/** Every field `presentMeta` may emit (optional fields are omitted when absent). */
export const PRESENTATION_META_FIELDS = Object.freeze([
  'kind', 'ok', 'exit_code', 'signal', 'timed_out', 'killed', 'duration_ms', 'shell', 'language', 'cwd', 'timeout_ms',
  'headline', 'schema', 'stdout', 'stderr', 'truncated', 'sandbox_denied', 'job_id', 'persistent', 'mode', 'reset',
  'escalation_available',
]);

/** Every top-level field `terminalStatusMeta` emits. */
export const STATUS_META_FIELDS = Object.freeze([
  'schema', 'shell', 'session_cwd', 'persistent', 'jobs', 'terminals', 'env', 'reusable', 'run',
]);

/**
 * Check one metadata object against the versioned field set.
 * @param {string} kind `presentation` or `status`.
 * @param {unknown} value metadata object.
 * @returns {{ ok: boolean, unknown: string[], version: number | undefined }} check result.
 */
export function checkMetaContract(kind, value) {
  const allowed = kind === 'status' ? STATUS_META_FIELDS : PRESENTATION_META_FIELDS;
  const expected = kind === 'status' ? STATUS_META_VERSION : PRESENTATION_META_VERSION;
  if (value === null || typeof value !== 'object') return { ok: false, unknown: [], version: undefined };
  const unknown = Object.keys(value).filter((key) => !allowed.includes(key));
  const version = typeof value.schema === 'number' ? value.schema : undefined;
  return { ok: unknown.length === 0 && (version === undefined || version === expected), unknown, version };
}
