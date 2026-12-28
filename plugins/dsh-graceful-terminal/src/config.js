/**
 * Plugin configuration: validation and resolved defaults. `Config` is a
 * plain Standard Schema v1 validator object, so the host loader validates
 * cordis.yml values (and reports issues) without the plugin importing any
 * host package at runtime.
 * @module dsh-graceful-terminal/config
 */

const TOOL_NAME = /^[a-z][a-z0-9_]*$/;

/** @type {Readonly<{ defaultTimeoutMs: number, maxTimeoutMs: number, pageSizeBytes: number, guide: boolean, disableHostTools: readonly string[], pythonPath: string | undefined, nodePath: string | undefined, pumpIntervalMs: number, enableSessions: 'auto' | 'always' | 'never', enablePersistent: boolean, persistentMode: 'auto' | 'pty' | 'snapshot', persistentPreference: 'snapshot' | 'pty' | 'off', terminalBackendType: string }>} */
export const DEFAULT_CONFIG = Object.freeze({
  defaultTimeoutMs: 120000,
  maxTimeoutMs: 600000,
  pageSizeBytes: 16384,
  guide: true,
  disableHostTools: Object.freeze([]),
  pythonPath: undefined,
  nodePath: undefined,
  pumpIntervalMs: 250,
  enableSessions: 'auto',
  enablePersistent: true,
  persistentMode: 'auto',
  persistentPreference: 'snapshot',
  terminalBackendType: 'shell',
});

/**
 * Named configuration presets: one-line starting points for `preset` in
 * cordis.yml. Explicit fields win over the preset, so a preset can be tuned
 * per field. Each preset is a complete resolved configuration.
 * @type {Readonly<Record<'compat' | 'conservative' | 'standard' | 'full', Readonly<{ defaultTimeoutMs: number, maxTimeoutMs: number, pageSizeBytes: number, guide: boolean, disableHostTools: readonly string[], pythonPath: undefined, nodePath: undefined, pumpIntervalMs: number, enableSessions: 'auto' | 'always' | 'never', enablePersistent: boolean, persistentMode: 'auto' | 'pty' | 'snapshot', persistentPreference: 'snapshot' | 'pty' | 'off', terminalBackendType: string }>>>}
 */
export const PRESETS = Object.freeze({
  compat: Object.freeze({
    ...DEFAULT_CONFIG,
    disableHostTools: Object.freeze([]),
    enablePersistent: true,
    persistentMode: 'auto',
    persistentPreference: 'snapshot',
  }),
  conservative: Object.freeze({
    ...DEFAULT_CONFIG,
    disableHostTools: Object.freeze([]),
    enablePersistent: false,
    enableSessions: 'auto',
    persistentPreference: 'snapshot',
  }),
  standard: Object.freeze({
    ...DEFAULT_CONFIG,
    disableHostTools: Object.freeze(['bash', 'pwsh']),
    enablePersistent: true,
    enableSessions: 'auto',
    persistentPreference: 'snapshot',
  }),
  full: Object.freeze({
    ...DEFAULT_CONFIG,
    disableHostTools: Object.freeze(['bash', 'pwsh']),
    enablePersistent: true,
    enableSessions: 'always',
    persistentMode: 'pty',
    persistentPreference: 'pty',
  }),
});

/** Preset names accepted by `resolveConfig`. */
export const PRESET_NAMES = Object.freeze(Object.keys(PRESETS));

/**
 * Validate raw configuration and resolve defaults. A `preset` fills the
 * fields that are not given explicitly; explicit fields win. Throws with a
 * precise message on invalid input so a misconfiguration fails at load.
 * @param {unknown} raw configuration object from cordis.yml.
 * @returns {object} resolved configuration.
 */
export function resolveConfig(raw) {
  if (raw !== undefined && raw !== null && (typeof raw !== 'object' || Array.isArray(raw))) {
    throw new Error('dsh-graceful-terminal: config must be an object');
  }
  const given = /** @type {Record<string, unknown>} */ (raw ?? {});
  const known = new Set([...Object.keys(DEFAULT_CONFIG), 'preset']);
  for (const key of Object.keys(given)) {
    if (!known.has(key)) throw new Error(`dsh-graceful-terminal: unknown config field "${key}"`);
  }
  const presetName = given.preset;
  let base = DEFAULT_CONFIG;
  if (presetName !== undefined) {
    if (typeof presetName !== 'string' || !(presetName in PRESETS)) {
      throw new Error(`dsh-graceful-terminal: preset must be one of ${PRESET_NAMES.map((name) => JSON.stringify(name)).join(', ')}, got ${JSON.stringify(presetName)}`);
    }
    base = PRESETS[/** @type {'conservative' | 'standard' | 'full'} */ (presetName)];
  }
  const input = { ...base, ...given };
  delete input.preset;
  const pickNumber = (field, min, integer) => {
    const value = input[field] ?? base[field];
    if (typeof value !== 'number' || !Number.isFinite(value) || value < min || (integer && !Number.isSafeInteger(value))) {
      throw new Error(`dsh-graceful-terminal: ${field} must be ${integer ? 'an integer' : 'a number'} >= ${min}, got ${JSON.stringify(value)}`);
    }
    return value;
  };
  const pickOptionalPath = (field) => {
    const value = input[field];
    if (value === undefined || value === null || value === '') return undefined;
    if (typeof value !== 'string') throw new Error(`dsh-graceful-terminal: ${field} must be a string path, got ${JSON.stringify(value)}`);
    return value;
  };
  const guide = input.guide ?? base.guide;
  if (typeof guide !== 'boolean') throw new Error(`dsh-graceful-terminal: guide must be a boolean, got ${JSON.stringify(guide)}`);
  const disableRaw = input.disableHostTools ?? base.disableHostTools;
  if (!Array.isArray(disableRaw) || disableRaw.some((name) => typeof name !== 'string')) {
    throw new Error(`dsh-graceful-terminal: disableHostTools must be an array of tool names, got ${JSON.stringify(disableRaw)}`);
  }
  const disableHostTools = [...new Set(disableRaw)];
  for (const name of disableHostTools) {
    if (!TOOL_NAME.test(name)) throw new Error(`dsh-graceful-terminal: disableHostTools entry "${name}" is not a valid tool name`);
    if (name === 'run_code' || name.startsWith('term_')) {
      throw new Error(`dsh-graceful-terminal: disableHostTools must not hide "${name}"; host and this plugin's own tools are off limits`);
    }
  }
  const defaultTimeoutMs = pickNumber('defaultTimeoutMs', 1, false);
  const maxTimeoutMs = pickNumber('maxTimeoutMs', 1, false);
  if (defaultTimeoutMs > maxTimeoutMs) {
    throw new Error(`dsh-graceful-terminal: defaultTimeoutMs (${defaultTimeoutMs}) exceeds maxTimeoutMs (${maxTimeoutMs})`);
  }
  const enableSessions = input.enableSessions ?? base.enableSessions;
  if (enableSessions !== 'auto' && enableSessions !== 'always' && enableSessions !== 'never') {
    throw new Error(`dsh-graceful-terminal: enableSessions must be "auto", "always", or "never", got ${JSON.stringify(enableSessions)}`);
  }
  const enablePersistent = input.enablePersistent ?? base.enablePersistent;
  if (typeof enablePersistent !== 'boolean') {
    throw new Error(`dsh-graceful-terminal: enablePersistent must be a boolean, got ${JSON.stringify(enablePersistent)}`);
  }
  const persistentMode = input.persistentMode ?? base.persistentMode;
  if (persistentMode !== 'auto' && persistentMode !== 'pty' && persistentMode !== 'snapshot') {
    throw new Error(`dsh-graceful-terminal: persistentMode must be "auto", "pty", or "snapshot", got ${JSON.stringify(persistentMode)}`);
  }
  const persistentPreference = input.persistentPreference ?? base.persistentPreference;
  if (persistentPreference !== 'snapshot' && persistentPreference !== 'pty' && persistentPreference !== 'off') {
    throw new Error(`dsh-graceful-terminal: persistentPreference must be "snapshot", "pty", or "off", got ${JSON.stringify(persistentPreference)}`);
  }
  const terminalBackendType = input.terminalBackendType ?? base.terminalBackendType;
  if (typeof terminalBackendType !== 'string' || !/^[a-z][a-z0-9_-]*$/.test(terminalBackendType)) {
    throw new Error(`dsh-graceful-terminal: terminalBackendType must be a terminal backend type name, got ${JSON.stringify(terminalBackendType)}`);
  }
  return {
    defaultTimeoutMs,
    maxTimeoutMs,
    pageSizeBytes: pickNumber('pageSizeBytes', 256, true),
    guide,
    disableHostTools,
    pythonPath: pickOptionalPath('pythonPath'),
    nodePath: pickOptionalPath('nodePath'),
    pumpIntervalMs: pickNumber('pumpIntervalMs', 10, true),
    enableSessions,
    enablePersistent,
    persistentMode,
    persistentPreference,
    terminalBackendType,
  };
}

/**
 * Standard Schema v1 validator object exported as `Config`.
 * @type {object}
 */
export const Config = Object.freeze({
  '~standard': Object.freeze({
    version: 1,
    vendor: 'dsh-graceful-terminal',
    /**
     * @param {unknown} value raw config value.
     * @returns {{ value: object } | { issues: Array<{ message: string, path: Array<string | number> }> }} validation result.
     */
    validate(value) {
      try {
        return { value: resolveConfig(value) };
      } catch (error) {
        return { issues: [{ message: error instanceof Error ? error.message : String(error), path: [] }] };
      }
    },
  }),
});
