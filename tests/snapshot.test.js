import test from 'node:test';
import assert from 'node:assert/strict';

import { capabilityNotes, probeHost, resolvePersistentMode } from '../src/host-adapter.js';
import { SNAPSHOT_ENV, SNAPSHOT_NONCE_ENV, createSnapshotRegistry, parseSnapshotReport, wrapSnapshotCommand } from '../src/persistent-snapshot.js';
import { resolveConfig } from '../src/config.js';
import { createStateTool } from '../src/tools.js';
import { PageStore } from '../src/pages.js';

const DESCRIPTION = 'Run a snapshot persistence check';

/**
 * Fake one-shot shell executor driven by a responder. Records every request
 * and returns a host-shaped ShellRunResult.
 * @param {Function} respond responder(request) -> host result fields.
 * @returns {object} fake shell executor.
 */
function makeShell(respond) {
  const calls = [];
  const shell = {
    program: { dialect: 'bash', executable: 'bash' },
    calls,
    resolve(request) {
      const spec = { ...request, workdir: request.workdir ?? '/work', timeoutMs: request.timeoutMs ?? 120000, onExpiry: request.onExpiry ?? 'kill' };
      calls.push({ kind: 'resolve', spec });
      return spec;
    },
    async execute(spec) {
      calls.push({ kind: 'execute', spec });
      const fields = respond(spec) ?? {};
      return {
        sandbox: fields.sandbox,
        kill() {},
        result: async () => ({
          exitCode: 0,
          signal: null,
          timedOut: false,
          aborted: false,
          timeoutMs: spec.timeoutMs,
          stdout: { text: fields.stdout ?? '', truncated: false },
          stderr: { text: fields.stderr ?? '', truncated: false },
          ...fields,
        }),
      };
    },
  };
  return shell;
}

function makeCtx(services = {}) {
  return {
    logger: { info() {} },
    get(name) {
      return services[name];
    },
  };
}

test('probeHost reports optional services and terminal backends', () => {
  const empty = probeHost(makeCtx({}));
  assert.equal(empty.terminals, false);
  assert.equal(empty.shell, false);
  assert.equal(empty.systemPrompt, false);
  assert.equal(empty.jobs, false);
  assert.deepEqual(empty.terminalBackends, []);

  const full = probeHost({
    on: () => {},
    get(name) {
      if (name === 'terminals') return { listBackends: () => ['shell', 'pty'] };
      if (name === 'shell') return { resolve() {}, execute() {} };
      if (name === 'systemPrompt') return {};
      if (name === 'jobs') return {};
      if (name === 'shellEnv') return {};
      if (name === 'workingDirectory') return {};
      if (name === 'terminalController') return {};
      return undefined;
    },
  });
  assert.equal(full.terminals, true);
  assert.deepEqual(full.terminalBackends, ['shell', 'pty']);
  assert.equal(full.shell, true);
  assert.equal(full.systemPrompt, true);
  assert.equal(full.jobs, true);
  assert.equal(full.restrict, true);
});

test('resolvePersistentMode picks pty when available and snapshot otherwise', () => {
  const auto = resolveConfig({});
  assert.equal(resolvePersistentMode(auto, { terminals: true, terminalBackends: ['shell'] }), 'pty');
  assert.equal(resolvePersistentMode(auto, { terminals: false, terminalBackends: [] }), 'snapshot');
  assert.equal(resolvePersistentMode(auto, { terminals: true, terminalBackends: ['pty'] }), 'snapshot');
  assert.equal(resolvePersistentMode(resolveConfig({ persistentMode: 'pty' }), { terminals: false, terminalBackends: [] }), 'pty');
  assert.equal(resolvePersistentMode(resolveConfig({ persistentMode: 'snapshot' }), { terminals: true, terminalBackends: ['shell'] }), 'snapshot');
  assert.equal(resolvePersistentMode(resolveConfig({ enablePersistent: false }), { terminals: true, terminalBackends: ['shell'] }), 'disabled');
});

test('capabilityNotes explain every missing optional service', () => {
  const notes = capabilityNotes(probeHost(makeCtx({})), { persistent: true, persistentMode: 'auto' });
  assert.ok(notes.some((note) => note.includes('snapshot mode')));
  assert.ok(notes.some((note) => note.includes('systemPrompt')));
  assert.ok(notes.some((note) => note.includes('background job registry')));
  assert.ok(notes.some((note) => note.includes('working directory')));
  assert.ok(notes.some((note) => note.includes('shell env registry')));
  const ptyOnly = capabilityNotes(probeHost(makeCtx({})), { persistent: true, persistentMode: 'pty' });
  assert.ok(ptyOnly.some((note) => note.includes('persistent shell is unavailable')));
  const backendMissing = capabilityNotes({ ...probeHost(makeCtx({})), terminals: true, terminalBackends: ['pty'] }, { persistent: true, persistentMode: 'auto' });
  assert.ok(backendMissing.some((note) => note.includes('has no "shell" backend')));
  assert.deepEqual(capabilityNotes({ shell: true, systemPrompt: true, jobs: true, workingDirectory: true, shellEnv: true, terminals: true, terminalBackends: ['shell'], restrict: true }, { persistent: true, persistentMode: 'auto' }), []);
});

test('snapshot wrapper and parser round-trip bash and pwsh reports', () => {
  const bash = wrapSnapshotCommand('cd /tmp; echo hi', 'abc', 'bash');
  assert.match(bash, /__DSH_GRACEFUL_SNAPSHOT_/);
  assert.match(bash, /'abc'/);
  const pwsh = wrapSnapshotCommand('Set-Location C:\\tmp; Write-Output hi', 'n1', 'pwsh');
  assert.match(pwsh, /__DSH_GRACEFUL_SNAPSHOT_/);
  assert.match(pwsh, /Invoke-Expression/);
  assert.match(pwsh, /Get-ChildItem Env:/);
  const report = parseSnapshotReport('hi\n__DSH_GRACEFUL_SNAPSHOT_abc|/tmp|FOO=bar\u0001BAZ=qux|0\n', 'abc');
  assert.equal(report.cwd, '/tmp');
  assert.deepEqual(report.env, { FOO: 'bar', BAZ: 'qux' });
  assert.equal(report.exitCode, 0);
  assert.equal(report.body, 'hi');
  assert.equal(parseSnapshotReport('no report here', 'abc'), undefined);
});

test('snapshot registry keeps cwd and exported env across runs and resets on failure', async () => {
  const shell = makeShell((spec) => {
    const nonce = spec.env?.[SNAPSHOT_NONCE_ENV];
    const command = spec.command;
    if (command.includes('boom')) {
      return { exitCode: 1, stdout: `oops\n__DSH_GRACEFUL_SNAPSHOT_${nonce}|/work|FOO=bar|1\n` };
    }
    if (command.includes('timeout')) return { exitCode: null, timedOut: true, signal: 'SIGKILL', stdout: '' };
    if (command.includes('cd sub')) {
      return { exitCode: 0, stdout: `moved\n__DSH_GRACEFUL_SNAPSHOT_${nonce}|/work/sub|FOO=bar\u0001NEW=1|0\n` };
    }
    return { exitCode: 0, stdout: `ok\n__DSH_GRACEFUL_SNAPSHOT_${nonce}|/work/sub|FOO=bar\u0001NEW=1|0\n` };
  });
  const ctx = makeCtx({ shell });
  const registry = createSnapshotRegistry(ctx, { config: resolveConfig({}), dialect: 'bash' });
  assert.equal(registry.mode(), 'snapshot');
  const owner = { id: 'agent-1' };
  const exec = { signal: new AbortController().signal };

  const first = await registry.run(owner, 'cd sub', { timeoutMs: 1000, cwd: '/work', sessionCwd: '/work' }, exec);
  assert.equal(first.ok, true);
  assert.equal(first.mode, 'snapshot');
  assert.equal(first.persistent, true);
  assert.equal(first.cwd, '/work/sub');
  assert.equal(first.stdout, 'moved');
  // V4-4: the snapshot fast path is one shell round trip per persist call.
  assert.equal(shell.calls.filter((call) => call.kind === 'execute').length, 1);
  assert.deepEqual(registry.state(owner), { session_id: 'snapshot', cwd: '/work/sub' });

  const second = await registry.run(owner, 'pwd', { timeoutMs: 1000, cwd: '/work', sessionCwd: '/work' }, exec);
  assert.equal(shell.calls.filter((call) => call.kind === 'execute').length, 2);
  const secondSpec = shell.calls.filter((call) => call.kind === 'execute')[1].spec;
  assert.equal(secondSpec.workdir, '/work/sub');
  assert.deepEqual(secondSpec.env, { FOO: 'bar', NEW: '1', [SNAPSHOT_NONCE_ENV]: secondSpec.env[SNAPSHOT_NONCE_ENV] });
  assert.equal(second.ok, true);

  const failing = await registry.run(owner, 'boom', { timeoutMs: 1000, cwd: '/work', sessionCwd: '/work' }, exec);
  assert.equal(failing.ok, false);
  assert.equal(failing.exit_code, 1);
  assert.equal(failing.cwd, '/work');
  assert.equal(failing.reset, undefined);
  // The failed run still reported a cwd and status, so the snapshot commits
  // the reported state (the PTY path keeps the shell for a non-zero exit).
  assert.equal(registry.state(owner).cwd, '/work');

  const timed = await registry.run(owner, 'timeout', { timeoutMs: 1000, cwd: '/work', sessionCwd: '/work' }, exec);
  assert.equal(timed.ok, false);
  assert.equal(timed.timed_out, true);
  assert.equal(timed.reset, true);
  assert.equal(timed.reset_reason, 'persistent shell command timed out');
  assert.equal(registry.state(owner), undefined);
});

test('snapshot registry marks an interactive prompt and keeps the snapshot', async () => {
  const shell = makeShell((spec) => ({ exitCode: 0, stdout: 'Password: ' }));
  const registry = createSnapshotRegistry(makeCtx({ shell }), { config: resolveConfig({}), dialect: 'bash' });
  const owner = { id: 'agent-2' };
  const result = await registry.run(owner, 'sudo something', { timeoutMs: 1000, cwd: '/work', sessionCwd: '/work' }, { signal: new AbortController().signal });
  assert.equal(result.ok, false);
  assert.match(result.note, /interactive prompt/);
  assert.equal(result.reset, undefined);
  assert.equal(result.cwd, '/work');
});

test('snapshot registry requires the shell executor and exposes envFor', async () => {
  const missing = createSnapshotRegistry(makeCtx({}), { config: resolveConfig({}), dialect: 'bash' });
  await assert.rejects(
    () => missing.run({ id: 'a' }, 'pwd', { timeoutMs: 1000 }, { signal: new AbortController().signal }),
    /shell executor service/,
  );
  const shell = makeShell((spec) => ({ exitCode: 0, stdout: `x\n__DSH_GRACEFUL_SNAPSHOT_${spec.env[SNAPSHOT_NONCE_ENV]}|/work|FOO=bar|0\n` }));
  const registry = createSnapshotRegistry(makeCtx({ shell }), { config: resolveConfig({}), dialect: 'bash' });
  const owner = { id: 'agent-3' };
  assert.equal(registry.envFor(owner), undefined);
  await registry.run(owner, 'export FOO=bar', { timeoutMs: 1000, cwd: '/work', sessionCwd: '/work' }, { signal: new AbortController().signal });
  assert.deepEqual(JSON.parse(registry.envFor(owner)[SNAPSHOT_ENV]), { cwd: '/work', env: { FOO: 'bar' } });
  await registry.dispose();
  assert.equal(registry.state(owner), undefined);
});

test('term_state reports the snapshot mode and capability notes', async () => {
  const shell = makeShell(() => ({ stdout: '' }));
  const ctx = makeCtx({ shell });
  const registry = createSnapshotRegistry(ctx, { config: resolveConfig({}), dialect: 'bash' });
  const stateTool = createStateTool({
    ctx,
    config: resolveConfig({}),
    pages: new PageStore(),
    persistent: registry,
    capabilityNotes: ['systemPrompt service is not loaded; prompt guidance is skipped'],
  });
  const state = await stateTool.execute({}, { agent: { id: 'a', session: {} }, signal: new AbortController().signal });
  assert.deepEqual(state.persistent, { enabled: true, mode: 'snapshot', shell: null });
  assert.equal(state.status_meta.persistent.mode, 'snapshot');
  assert.ok(state.notes.includes('systemPrompt service is not loaded; prompt guidance is skipped'));
});

test('snapshot registry supports background persist and script persist', async () => {
  const jobs = new Map();
  let counter = 0;
  const jobsService = {
    start(spec) {
      counter += 1;
      const id = `term_run-${counter}`;
      const record = { id, spec, view: { id, kind: spec.kind, label: spec.label, status: 'running' }, hooks: null };
      record.hooks = spec.run({ id, updateProgress() {}, append() {} });
      jobs.set(id, record);
      return id;
    },
    list: () => [...jobs.values()].map((job) => job.view),
    get: (id) => jobs.get(id)?.view,
    read: (id) => ({ chunks: [], lossy: false, job: jobs.get(id).view }),
    kill: () => 'requested',
    wait: async (id) => jobs.get(id).view,
    detach() {},
    remove(id) { jobs.delete(id); },
  };
  const shell = makeShell((spec) => {
    if (spec.command.includes('Invoke-Expression') || spec.command.includes('python')) {
      return { exitCode: 0, stdout: `py ok\n__DSH_GRACEFUL_SNAPSHOT_${spec.env[SNAPSHOT_NONCE_ENV]}|/work|PYVAR=1|0\n` };
    }
    return { exitCode: 0, stdout: `bg ok\n__DSH_GRACEFUL_SNAPSHOT_${spec.env[SNAPSHOT_NONCE_ENV]}|/work/bg|BGVAR=2|0\n` };
  });
  const ctx = makeCtx({ shell, jobs: jobsService });
  const registry = createSnapshotRegistry(ctx, { config: resolveConfig({}), dialect: 'bash' });
  const owner = { id: 'agent-4' };
  const exec = { signal: new AbortController().signal };
  const background = await registry.runBackground(owner, 'echo bg', { timeoutMs: 1000, cwd: '/work', sessionCwd: '/work' }, exec);
  assert.equal(background.kind, 'background');
  assert.equal(background.persistent, true);
  assert.equal(background.mode, 'snapshot');
  assert.match(background.job_id, /^term_run-/);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(registry.state(owner), { session_id: 'snapshot', cwd: '/work/bg' });

  const script = await registry.runScript(owner, { language: 'python', script: 'print("py ok")' }, { timeoutMs: 1000, cwd: '/work', sessionCwd: '/work' }, exec);
  assert.equal(script.ok, true);
  assert.equal(script.language, 'python');
  assert.equal(script.mode, 'snapshot');
  assert.equal(script.stdout, 'py ok');
  assert.deepEqual(JSON.parse(registry.envFor(owner)[SNAPSHOT_ENV]), { cwd: '/work', env: { PYVAR: '1' } });
});
