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
  assert.deepEqual([...STATUS_META_FIELDS].sort(), ['env', 'jobs', 'persistent', 'run', 'schema', 'session_cwd', 'shell', 'terminals']);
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
