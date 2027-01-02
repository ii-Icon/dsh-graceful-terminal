import test from 'node:test';
import assert from 'node:assert/strict';
import { Config, DEFAULT_CONFIG, PRESETS, PRESET_NAMES, resolveConfig } from '../src/config.js';

test('resolveConfig fills defaults from an empty config', () => {
  assert.deepEqual(resolveConfig({}), { ...DEFAULT_CONFIG });
  assert.equal(DEFAULT_CONFIG.enablePersistent, true);
  assert.equal(DEFAULT_CONFIG.enableSessions, 'auto');
});

test('presets fill omitted fields and explicit fields win', () => {
  assert.deepEqual(PRESET_NAMES, ['compat', 'conservative', 'standard', 'full']);
  assert.deepEqual(resolveConfig({ preset: 'compat' }).disableHostTools, []);
  assert.equal(resolveConfig({ preset: 'compat' }).enablePersistent, true);
  assert.equal(resolveConfig({ preset: 'compat' }).persistentMode, 'auto');
  assert.equal(resolveConfig({ preset: 'conservative' }).enablePersistent, false);
  assert.equal(resolveConfig({ preset: 'conservative' }).enableSessions, 'auto');
  assert.deepEqual(resolveConfig({ preset: 'standard' }).disableHostTools, ['bash', 'pwsh']);
  assert.equal(resolveConfig({ preset: 'standard' }).enablePersistent, true);
  assert.equal(resolveConfig({ preset: 'standard' }).enableSessions, 'auto');
  assert.equal(resolveConfig({ preset: 'full' }).enableSessions, 'always');
  assert.equal(resolveConfig({ preset: 'full' }).enablePersistent, true);
  assert.equal(resolveConfig({ preset: 'full' }).persistentMode, 'pty');
  assert.deepEqual(resolveConfig({ preset: 'full' }).disableHostTools, ['bash', 'pwsh']);
  // Explicit fields override the preset.
  const tuned = resolveConfig({ preset: 'full', enableSessions: 'auto', pageSizeBytes: 1024 });
  assert.equal(tuned.enableSessions, 'auto');
  assert.equal(tuned.pageSizeBytes, 1024);
  assert.equal(tuned.enablePersistent, true);
  assert.equal(PRESETS.full.enableSessions, 'always');
  assert.throws(() => resolveConfig({ preset: 'yolo' }), /preset must be one of "compat", "conservative", "standard", "full"/);
  assert.throws(() => resolveConfig({ preset: 1 }), /preset must be one of/);
  assert.throws(() => resolveConfig({ persistentMode: 'magic' }), /persistentMode must be "auto", "pty", or "snapshot"/);
});

test('resolveConfig accepts valid overrides', () => {
  const resolved = resolveConfig({
    defaultTimeoutMs: 5000,
    maxTimeoutMs: 5000,
    pageSizeBytes: 1024,
    guide: false,
    disableHostTools: ['bash', 'bash', 'pwsh'],
    pythonPath: 'C:\\Python312\\python.exe',
    nodePath: '',
    pumpIntervalMs: 50,
    enableSessions: 'always',
    terminalBackendType: 'pty',
  });
  assert.equal(resolved.defaultTimeoutMs, 5000);
  assert.equal(resolved.maxTimeoutMs, 5000);
  assert.equal(resolved.pageSizeBytes, 1024);
  assert.equal(resolved.guide, false);
  assert.deepEqual(resolved.disableHostTools, ['bash', 'pwsh']);
  assert.equal(resolved.pythonPath, 'C:\\Python312\\python.exe');
  assert.equal(resolved.nodePath, undefined);
  assert.equal(resolved.pumpIntervalMs, 50);
  assert.equal(resolved.enableSessions, 'always');
  assert.equal(resolved.terminalBackendType, 'pty');
});

test('resolveConfig rejects invalid values with readable messages', () => {
  assert.throws(() => resolveConfig({ mystery: true }), /unknown config field "mystery"/);
  assert.throws(() => resolveConfig({ defaultTimeoutMs: 0 }), /defaultTimeoutMs must be a number >= 1/);
  assert.throws(() => resolveConfig({ defaultTimeoutMs: 100, maxTimeoutMs: 50 }), /defaultTimeoutMs \(100\) exceeds maxTimeoutMs \(50\)/);
  assert.throws(() => resolveConfig({ pageSizeBytes: 128 }), /pageSizeBytes must be an integer >= 256/);
  assert.throws(() => resolveConfig({ pageSizeBytes: 300.5 }), /pageSizeBytes must be an integer >= 256/);
  assert.throws(() => resolveConfig({ guide: 'yes' }), /guide must be a boolean/);
  assert.throws(() => resolveConfig({ disableHostTools: 'bash' }), /disableHostTools must be an array of tool names/);
  assert.throws(() => resolveConfig({ disableHostTools: ['Bash'] }), /is not a valid tool name/);
  assert.throws(() => resolveConfig({ disableHostTools: ['run_code'] }), /host and this plugin's own tools are off limits/);
  assert.throws(() => resolveConfig({ disableHostTools: ['term_run'] }), /host and this plugin's own tools are off limits/);
  assert.throws(() => resolveConfig({ pythonPath: 42 }), /pythonPath must be a string path/);
  assert.throws(() => resolveConfig({ pumpIntervalMs: 5 }), /pumpIntervalMs must be an integer >= 10/);
  assert.throws(() => resolveConfig({ enableSessions: 'sometimes' }), /enableSessions must be "auto", "always", or "never"/);
  assert.throws(() => resolveConfig({ terminalBackendType: 'Shell' }), /terminalBackendType must be a terminal backend type name/);
  assert.throws(() => resolveConfig({ terminalBackendType: '' }), /terminalBackendType must be a terminal backend type name/);
});

test('Config implements the Standard Schema contract', () => {
  const standard = Config['~standard'];
  assert.equal(standard.version, 1);
  assert.equal(standard.vendor, 'dsh-graceful-terminal');
  const ok = standard.validate({ disableHostTools: [] });
  assert.equal('value' in ok, true);
  assert.deepEqual(ok.value.disableHostTools, []);
  const bad = standard.validate({ pageSizeBytes: 1 });
  assert.equal('issues' in bad, true);
  assert.match(bad.issues[0].message, /pageSizeBytes/);
});
