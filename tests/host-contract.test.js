import test from 'node:test';
import assert from 'node:assert/strict';

import { createSnapshotRegistry } from '../src/persistent-snapshot.js';
import { createPersistentRegistry } from '../src/persistent.js';
import { resolveConfig } from '../src/config.js';
import { createRunTool, createStateTool, presentMeta } from '../src/tools.js';
import { PageStore } from '../src/pages.js';
import { renderRunResult } from '../src/render.js';

/**
 * Minimal host stubs: only the methods a plugin actually reads are present.
 * Anything missing must degrade to a coded error or a note, never a crash.
 */
function minimalCtx(services = {}) {
  return { logger: { info() {} }, get: (name) => services[name] };
}

function minimalShell(onExecute) {
  const calls = [];
  return {
    program: { dialect: 'bash', executable: 'bash' },
    calls,
    resolve(request) {
      const spec = { ...request, workdir: request.workdir ?? '/work', timeoutMs: request.timeoutMs ?? 120000, onExpiry: request.onExpiry ?? 'kill' };
      calls.push(spec);
      return spec;
    },
    async execute(spec) {
      calls.push({ execute: true });
      return { result: async () => onExecute(spec) };
    },
  };
}

test('snapshot registry runs with a minimal shell and degrades without one', async () => {
  const shell = minimalShell((spec) => ({
    exitCode: 0,
    signal: null,
    timedOut: false,
    aborted: false,
    timeoutMs: spec.timeoutMs,
    stdout: { text: `hi\n__DSH_GRACEFUL_SNAPSHOT_${spec.env.__DSH_GRACEFUL_NONCE}|/work/sub|X=1|0\n`, truncated: false },
    stderr: { text: '', truncated: false },
  }));
  const registry = createSnapshotRegistry(minimalCtx({ shell }), { config: resolveConfig({}), dialect: 'bash' });
  const owner = { id: 'agent' };
  const result = await registry.run(owner, 'pwd', { timeoutMs: 1000, cwd: '/work', sessionCwd: '/work' }, { signal: new AbortController().signal });
  assert.equal(result.ok, true);
  assert.equal(result.cwd, '/work/sub');
  assert.equal(result.mode, 'snapshot');
  assert.equal(registry.state(owner).cwd, '/work/sub');
  assert.deepEqual(JSON.parse(registry.envFor(owner).__DSH_GRACEFUL_STATE).env, { X: '1' });
  // No shell service: a coded error, not a crash.
  const noShell = createSnapshotRegistry(minimalCtx({}), { config: resolveConfig({}), dialect: 'bash' });
  await assert.rejects(
    () => noShell.run(owner, 'pwd', { timeoutMs: 1000 }, { signal: new AbortController().signal }),
    /shell executor service/,
  );
  // No jobs service: background persist is a coded error.
  await assert.rejects(
    () => registry.runBackground(owner, 'pwd', { timeoutMs: 1000 }, { signal: new AbortController().signal }),
    /background job registry/,
  );
  // No shell service: script persist is a coded error.
  await assert.rejects(
    () => noShell.runScript(owner, { language: 'python', script: 'print(1)' }, { timeoutMs: 1000 }, { signal: new AbortController().signal }),
    /shell executor service/,
  );
});

test('PTY registry degrades with a minimal terminal service and without one', async () => {
  const calls = { spawn: 0, send: 0, read: 0, kill: 0 };
  let scrollback = '';
  const terminals = {
    listBackends: () => ['shell'],
    async spawn() {
      calls.spawn += 1;
      return { sessionId: 'pty-1', status: { kind: 'running' }, cwd: '/work' };
    },
    startSend(_owner, _id, request) {
      calls.send += 1;
      if (request.text !== '' && request.text !== 'stty -echo; set +H') {
        const start = /__DSH_GRACEFUL_START_[^ ]*__/.exec(request.text)?.[0];
        const end = /__DSH_GRACEFUL_END_[^:]*:/.exec(request.text)?.[0];
        if (start && end) scrollback = `${start}\nhello\n${end}0\n__DSH_GRACEFUL_CWD:/work\n$ `;
      }
      return { done: Promise.resolve({ waitReason: 'stdin_read', sessionStatus: { kind: 'running' }, truncated: false }), cancel() {} };
    },
    read() {
      calls.read += 1;
      const totalLines = scrollback === '' ? 0 : scrollback.split('\n').length;
      return { text: scrollback, totalLines, lineBegin: totalLines, lineEnd: totalLines, truncated: false };
    },
    kill() { calls.kill += 1; return Promise.resolve(true); },
    list: () => [{ sessionId: 'pty-1', status: { kind: 'running' } }],
  };
  const registry = createPersistentRegistry(minimalCtx({ terminals }), { config: resolveConfig({}), dialect: 'bash' });
  const owner = { id: 'agent' };
  const result = await registry.run(owner, 'echo hello', { timeoutMs: 2000, cwd: '/work', sessionCwd: '/work' }, { signal: new AbortController().signal });
  assert.equal(result.ok, true);
  assert.equal(result.mode, undefined);
  assert.equal(result.stdout, 'hello');
  assert.ok(calls.spawn === 1 && calls.send >= 2 && calls.read >= 1);
  // No terminals service: a coded error, not a crash.
  const none = createPersistentRegistry(minimalCtx({}), { config: resolveConfig({}), dialect: 'bash' });
  await assert.rejects(
    () => none.run(owner, 'pwd', { timeoutMs: 1000 }, { signal: new AbortController().signal }),
    /terminal service \(ctx\.terminals\)/,
  );
  // No jobs service: background persist is a coded error.
  await assert.rejects(
    () => registry.runBackground(owner, 'pwd', { timeoutMs: 1000 }, { signal: new AbortController().signal }),
    /background job registry/,
  );
});

test('term_run and term_state degrade with a minimal host and report notes', async () => {
  const shell = minimalShell((spec) => ({
    exitCode: 0,
    signal: null,
    timedOut: false,
    aborted: false,
    timeoutMs: spec.timeoutMs,
    stdout: { text: `ok\n__DSH_GRACEFUL_SNAPSHOT_${spec.env.__DSH_GRACEFUL_NONCE}|/work|Y=2|0\n`, truncated: false },
    stderr: { text: '', truncated: false },
  }));
  const ctx = minimalCtx({ shell });
  const pages = new PageStore();
  const persistent = createSnapshotRegistry(ctx, { config: resolveConfig({}), dialect: 'bash' });
  const notes = ['systemPrompt service is not loaded; prompt guidance is skipped'];
  const runTool = createRunTool({ ctx, config: resolveConfig({}), pages, persistent, capabilityNotes: notes });
  const agent = { id: 'a', session: {} };
  const result = await runTool.execute({ description: 'Run one persisted command for the contract check', command: 'pwd', persist: true }, { agent, signal: new AbortController().signal });
  assert.equal(result.ok, true);
  assert.equal(result.mode, 'snapshot');
  assert.equal(presentMeta(result).mode, 'snapshot');
  assert.ok(renderRunResult(result).includes('persistent mode: snapshot'));
  const stateTool = createStateTool({ ctx, config: resolveConfig({}), pages, persistent, capabilityNotes: notes });
  const state = await stateTool.execute({}, { agent, signal: new AbortController().signal });
  assert.deepEqual(state.persistent, { enabled: true, mode: 'snapshot', shell: { session_id: 'snapshot', cwd: '/work' } });
  assert.ok(state.notes.includes(notes[0]));
  assert.ok(state.notes.some((note) => note.includes('background job registry')));
  assert.equal(state.status_meta.persistent.mode, 'snapshot');
});

test('presentMeta and terminalStatusMeta never throw on partial values', () => {
  const meta = presentMeta({ kind: 'foreground', ok: true, exit_code: 0, signal: null, timed_out: false, killed: false, duration_ms: 0, shell: 'bash', language: 'shell', cwd: '/w', timeout_ms: 0 });
  assert.equal(meta.schema, 1);
  assert.deepEqual(meta.stdout, { bytes: 0, truncated: false });
  assert.equal(meta.headline, 'bash · cwd /w · timeout 0ms');
});
