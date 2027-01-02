import test from 'node:test';
import assert from 'node:assert/strict';

import {
  PRESENTATION_META_FIELDS,
  PRESENTATION_META_VERSION,
  STATUS_META_FIELDS,
  STATUS_META_VERSION,
  checkMetaContract,
} from '../src/contract.js';
import { presentMeta } from '../src/tools.js';
import { terminalStatusMeta } from '../src/render.js';

test('contract constants are stable and versioned', () => {
  assert.equal(PRESENTATION_META_VERSION, 1);
  assert.equal(STATUS_META_VERSION, 1);
  assert.ok(PRESENTATION_META_FIELDS.includes('schema'));
  assert.ok(PRESENTATION_META_FIELDS.includes('headline'));
  assert.ok(PRESENTATION_META_FIELDS.includes('mode'));
  assert.deepEqual([...STATUS_META_FIELDS].sort(), ['env', 'jobs', 'persistent', 'reusable', 'run', 'schema', 'session_cwd', 'shell', 'terminals']);
});

test('presentMeta output satisfies the presentation contract', () => {
  const meta = presentMeta({
    kind: 'foreground', ok: true, exit_code: 0, signal: null, timed_out: false, killed: false, duration_ms: 1,
    shell: 'bash', language: 'shell', cwd: '/w', timeout_ms: 1000,
    stdout: { text: 'x', bytes: 1, truncated: true, cursor: null, spill_path: null },
    stderr: { text: '', bytes: 0, truncated: false, cursor: null, spill_path: null },
    persistent: true, mode: 'snapshot',
  }, true);
  const check = checkMetaContract('presentation', meta);
  assert.equal(check.ok, true);
  assert.deepEqual(check.unknown, []);
  assert.equal(check.version, PRESENTATION_META_VERSION);
  assert.equal(meta.schema, PRESENTATION_META_VERSION);
  assert.equal(meta.truncated, true);
  assert.equal(meta.mode, 'snapshot');
});

test('terminalStatusMeta output satisfies the status contract', () => {
  const status = terminalStatusMeta({
    shell: 'bash', session_cwd: '/w',
    persistent: { enabled: true, mode: 'snapshot', shell: { session_id: 'snapshot', cwd: '/w' } },
    jobs: [], terminals: [], env: { dsh: [], session: [] }, notes: [],
  }, []);
  const check = checkMetaContract('status', status);
  assert.equal(check.ok, true);
  assert.deepEqual(check.unknown, []);
  assert.equal(status.schema, STATUS_META_VERSION);
  assert.equal(checkMetaContract('status', { schema: 2, shell: null }).ok, false);
  assert.equal(checkMetaContract('status', { schema: 1, mystery: true }).ok, false);
  assert.deepEqual(checkMetaContract('status', { schema: 1, mystery: true }).unknown, ['mystery']);
});

test('status contract keeps version 1 and treats reusable as an additive field', () => {  const legacy = terminalStatusMeta({
    shell: 'bash', session_cwd: '/w',
    persistent: { enabled: false, mode: null, shell: null },
    jobs: [], terminals: [], env: { dsh: [], session: [] }, notes: [],
  }, []);
  assert.ok('reusable' in legacy);
  assert.deepEqual(legacy.reusable.persistent_shell, null);
  assert.equal(legacy.reusable.terminal_sessions, 0);
  assert.match(legacy.reusable.note, /No persistent shell is active/);
  assert.equal(checkMetaContract('status', legacy).ok, true);
  const interactive = terminalStatusMeta({
    shell: 'bash', session_cwd: '/w',
    persistent: { enabled: true, mode: 'interactive', shell: { session_id: 'interactive', cwd: '/w' } },
    jobs: [], terminals: [], env: { dsh: [], session: [] }, notes: [],
  }, []);
  assert.equal(interactive.reusable.persistent_shell, null);
  const pty = terminalStatusMeta({
    shell: 'bash', session_cwd: '/w',
    persistent: { enabled: true, mode: 'pty', shell: { session_id: 'pty-1', cwd: '/w' } },
    jobs: [], terminals: [], env: { dsh: [], session: [] }, notes: [],
  }, []);
  assert.equal(pty.reusable.persistent_shell, 'pty-1');
});

import { capabilityNotes, probeHost, resolvePersistentMode } from '../src/host-adapter.js';
import { resolveConfig } from '../src/config.js';

/** Minimal host context exposing the given services through get(). */
function host(services) {
  return { on: () => {}, get: (name) => services[name] };
}

test('probeHost reports every optional service independently', () => {
  const services = {
    terminals: { listBackends: () => ['shell'] },
    shell: { resolve() {}, execute() {} },
    systemPrompt: {},
    jobs: {},
    shellEnv: {},
    workingDirectory: {},
    terminalController: {},
  };
  const all = probeHost(host(services));
  assert.equal(all.terminals, true);
  assert.deepEqual(all.terminalBackends, ['shell']);
  assert.equal(all.shell, true);
  assert.equal(all.systemPrompt, true);
  assert.equal(all.jobs, true);
  assert.equal(all.shellEnv, true);
  assert.equal(all.workingDirectory, true);
  assert.equal(all.terminalController, true);
  for (const name of Object.keys(services)) {
    const missing = probeHost(host({ ...services, [name]: undefined }));
    if (name === 'terminals') {
      assert.equal(missing.terminals, false);
      assert.deepEqual(missing.terminalBackends, []);
    } else {
      assert.equal(missing[name], false, name);
    }
  }
  // A terminals service without listBackends still counts as present.
  const noList = probeHost(host({ terminals: {} }));
  assert.equal(noList.terminals, true);
  assert.deepEqual(noList.terminalBackends, []);
  // A throwing listBackends degrades to an empty backend list.
  const throwing = probeHost(host({ terminals: { listBackends() { throw new Error('nope'); } } }));
  assert.equal(throwing.terminals, true);
  assert.deepEqual(throwing.terminalBackends, []);
});

test('resolvePersistentMode covers all combinations', () => {
  const auto = resolveConfig({});
  const cases = [
    [auto, { terminals: true, terminalBackends: ['shell'] }, 'pty'],
    [auto, { terminals: true, terminalBackends: ['pty'] }, 'snapshot'],
    [auto, { terminals: false, terminalBackends: [] }, 'snapshot'],
    [resolveConfig({ persistentMode: 'pty' }), { terminals: false, terminalBackends: [] }, 'pty'],
    [resolveConfig({ persistentMode: 'snapshot' }), { terminals: true, terminalBackends: ['shell'] }, 'snapshot'],
    [resolveConfig({ enablePersistent: false }), { terminals: true, terminalBackends: ['shell'] }, 'disabled'],
    [resolveConfig({ terminalBackendType: 'pty' }), { terminals: true, terminalBackends: ['shell', 'pty'] }, 'pty'],
    [resolveConfig({ terminalBackendType: 'pty' }), { terminals: true, terminalBackends: ['shell'] }, 'snapshot'],
  ];
  for (const [config, probe, expected] of cases) {
    assert.equal(resolvePersistentMode(config, probe), expected, `${config.persistentMode}/${config.terminalBackendType}/${config.enablePersistent}`);
  }
});

test('capabilityNotes emits one note per missing optional service', () => {
  const probe = probeHost(host({}));
  const notes = capabilityNotes(probe, { persistent: true, persistentMode: 'auto' });
  const joined = notes.join('\n');
  for (const fragment of ['shell executor', 'systemPrompt', 'background job registry', 'working directory', 'shell env registry', 'snapshot mode']) {
    assert.ok(joined.includes(fragment), fragment);
  }
  assert.equal(notes.length, 6);
  const ptyNotes = capabilityNotes(probe, { persistent: true, persistentMode: 'pty' });
  assert.ok(ptyNotes.join('\n').includes('persistent shell is unavailable'));
  const full = probeHost(host({
    terminals: { listBackends: () => ['shell'] },
    shell: { resolve() {}, execute() {} },
    systemPrompt: {}, jobs: {}, shellEnv: {}, workingDirectory: {},
  }));
  assert.deepEqual(capabilityNotes(full, { persistent: true, persistentMode: 'auto' }), []);
});

test('probeHost tolerates a ctx without get or on', () => {
  const bare = probeHost({});
  assert.equal(bare.terminals, false);
  assert.equal(bare.shell, false);
  assert.equal(bare.restrict, false);
  assert.equal(probeHost(undefined).shell, false);
});
