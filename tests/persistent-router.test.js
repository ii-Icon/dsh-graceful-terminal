import test from 'node:test';
import assert from 'node:assert/strict';

import { resolveConfig } from '../src/config.js';
import { classifyPersistentCommand, createPersistentRouter, seedCommand } from '../src/persistent-router.js';
import { PageStore } from '../src/pages.js';
import { createRunTool, createStateTool } from '../src/tools.js';
import { renderRunResult, renderState } from '../src/render.js';

const agent = { id: 'session-v5' };

/**
 * Fake snapshot registry: records every call and commits a deterministic
 * state (one cwd and one exported variable) so routing is observable.
 * @returns {object} fake snapshot registry.
 */
function makeSnapshot() {
  const calls = { run: [], runScript: [], runBackground: [], reset: [] };
  const states = new Map();
  const registry = {
    calls,
    states,
    async run(owner, command, request) {
      calls.run.push(command);
      states.set(owner, { cwd: '/snap/cwd', env: { KEEP: 'yes' } });
      return {
        kind: 'foreground',
        ok: true,
        exit_code: 0,
        signal: null,
        timed_out: false,
        killed: false,
        duration_ms: 1,
        shell: 'bash',
        language: 'shell',
        cwd: '/snap/cwd',
        timeout_ms: request?.timeoutMs ?? 0,
        stdout: `snapshot:${command}`,
        stderr: '',
        persistent: true,
        mode: 'snapshot',
      };
    },
    async runScript(owner, args, request) {
      calls.runScript.push(args.language);
      return { kind: 'foreground', ok: true, exit_code: 0, signal: null, timed_out: false, killed: false, duration_ms: 1, shell: 'bash', language: args.language, cwd: '/snap/cwd', timeout_ms: request?.timeoutMs ?? 0, stdout: 'script', stderr: '', persistent: true, mode: 'snapshot' };
    },
    async runBackground(owner, command) {
      calls.runBackground.push(command);
      return { kind: 'background', ok: false, exit_code: null, signal: null, timed_out: false, killed: false, duration_ms: 0, shell: 'bash', language: 'shell', cwd: '/snap/cwd', timeout_ms: 1000, job_id: 'snap-job', note: 'use job_output', persistent: true, mode: 'snapshot' };
    },
    state: (owner) => {
      const state = states.get(owner);
      return state === undefined ? undefined : { session_id: 'snapshot', cwd: state.cwd };
    },
    raw: (owner) => states.get(owner),
    envFor: () => undefined,
    reset: async (owner, reason) => {
      calls.reset.push(reason);
      states.delete(owner);
    },
    mode: () => 'snapshot',
    dispose: async () => {},
  };
  return registry;
}

/**
 * Fake PTY registry: records every call, reports one session per agent.
 * @returns {object} fake PTY registry.
 */
function makePty() {
  const calls = { run: [], runScript: [], runBackground: [], reset: [] };
  const sessions = new Map();
  const registry = {
    calls,
    sessions,
    async run(owner, command, request) {
      calls.run.push(command);
      sessions.set(owner, { session_id: 'pty-1', cwd: '/pty/cwd' });
      return {
        kind: 'foreground',
        ok: true,
        exit_code: 0,
        signal: null,
        timed_out: false,
        killed: false,
        duration_ms: 1,
        shell: 'bash',
        language: 'shell',
        cwd: '/pty/cwd',
        timeout_ms: request?.timeoutMs ?? 0,
        stdout: `pty:${command}`,
        stderr: '',
        persistent: true,
      };
    },
    async runScript(owner, args) {
      calls.runScript.push(args.language);
      sessions.set(owner, { session_id: 'pty-1', cwd: '/pty/cwd' });
      return { kind: 'foreground', ok: true, exit_code: 0, signal: null, timed_out: false, killed: false, duration_ms: 1, shell: 'bash', language: args.language, cwd: '/pty/cwd', timeout_ms: 1000, stdout: 'pty-script', stderr: '', persistent: true };
    },
    async runBackground(owner, command) {
      calls.runBackground.push(command);
      return { kind: 'background', ok: false, exit_code: null, signal: null, timed_out: false, killed: false, duration_ms: 0, shell: 'bash', language: 'shell', cwd: '/pty/cwd', timeout_ms: 1000, job_id: 'pty-job', note: 'use job_output', persistent: true, mode: 'pty' };
    },
    state: (owner) => sessions.get(owner),
    reset: async (owner, reason) => {
      calls.reset.push(reason);
      sessions.delete(owner);
    },
    mode: () => 'pty',
    dispose: async () => {},
  };
  return registry;
}

/**
 * Build a plugin context serving a fake shell executor for the
 * non-persistent (stateless) term_run fast path.
 * @returns {object} context.
 */
function makeShellCtx() {
  const calls = { execute: 0 };
  const shell = {
    program: { dialect: 'bash' },
    calls,
    resolve(request) {
      return { ...request };
    },
    async execute(spec) {
      calls.execute += 1;
      return {
        result: async () => ({
          exitCode: 0,
          stdout: `oneshot:${spec.command}`,
          stderr: '',
          timedOut: false,
          signal: null,
          aborted: false,
        }),
      };
    },
  };
  return {
    calls,
    get(name) {
      if (name === 'shell') return shell;
      return undefined;
    },
  };
}

function makeExec(owner) {
  return { callId: 'call-v5', name: 'term_run', arguments: {}, agent: owner, signal: new AbortController().signal };
}

test('classifyPersistentCommand routes functions, aliases, sourcing, and interactive programs to the PTY', () => {
  assert.equal(classifyPersistentCommand('echo hi').needsPty, false);
  assert.equal(classifyPersistentCommand('cd sub').needsPty, false);
  assert.equal(classifyPersistentCommand('export FOO=bar').needsPty, false);
  assert.equal(classifyPersistentCommand('echo $env:HOME').needsPty, false);
  for (const command of ['alias ll="ls -l"', 'function f() { echo hi; }', 'source ./env.sh', 'f() { echo hi; }']) {
    const classification = classifyPersistentCommand(command, 'bash');
    assert.equal(classification.needsPty, true, command);
    assert.equal(classification.reason, 'shell function or alias definition');
  }
  assert.equal(classifyPersistentCommand('read -p "name? " x', 'bash').needsPty, true);
  assert.equal(classifyPersistentCommand('python -i', 'bash').needsPty, false);
  assert.equal(classifyPersistentCommand('sudo ls', 'bash').needsPty, true);
  assert.equal(classifyPersistentCommand('git status', 'bash').needsPty, false);
});

test('seedCommand carries the snapshot cwd and exported variables into both dialects', () => {
  assert.equal(seedCommand(undefined, 'bash'), undefined);
  assert.equal(seedCommand({ cwd: '', env: {} }, 'bash'), undefined);
  const bash = seedCommand({ cwd: "/snap/it's", env: { FOO: "a'b", 'BAD-NAME': 'x' } }, 'bash');
  assert.ok(bash.includes("cd -- $'/snap/it\\'s'"));
  assert.ok(bash.includes("export FOO=$'a\\'b'"));
  assert.ok(!bash.includes('BAD-NAME'));
  const pwsh = seedCommand({ cwd: 'C:\\work', env: { FOO: "a'b" } }, 'pwsh');
  assert.ok(pwsh.includes("Set-Location -LiteralPath 'C:\\work'"));
  assert.ok(pwsh.includes("$env:FOO = 'a''b'"));
});

test('router default preference keeps stateless calls on the snapshot and routes PTY-only commands to a seeded PTY', async () => {
  const snapshot = makeSnapshot();
  const pty = makePty();
  const router = createPersistentRouter({}, { config: resolveConfig({}), dialect: 'bash', snapshot, pty, resolved: 'pty' });
  assert.equal(router.mode(), 'router');
  assert.equal(router.noticeMode(), 'snapshot');

  const plain = await router.run(agent, 'echo hi', { timeoutMs: 1000 }, makeExec(agent));
  assert.equal(plain.mode, 'snapshot');
  assert.deepEqual(snapshot.calls.run, ['echo hi']);
  assert.deepEqual(pty.calls.run, []);

  const cd = await router.run(agent, 'cd sub', { timeoutMs: 1000 }, makeExec(agent));
  assert.equal(cd.mode, 'snapshot');
  assert.deepEqual(snapshot.calls.run, ['echo hi', 'cd sub']);
  assert.equal(router.state(agent).default_mode, 'snapshot');

  // The first PTY-only command seeds the PTY from the snapshot state (cwd + KEEP=yes), then runs.
  const alias = await router.run(agent, 'alias ll="ls -l"', { timeoutMs: 1000 }, makeExec(agent));
  assert.equal(alias.mode, undefined);
  assert.equal(alias.stdout, 'pty:alias ll="ls -l"');
  assert.ok(alias.note.startsWith('routed to the PTY persistent shell (shell function or alias definition)'));
  assert.equal(alias.routed, true);
  assert.equal(alias.routed_reason, 'shell function or alias definition');
  assert.equal(pty.calls.run.length, 2);
  assert.ok(pty.calls.run[0].includes('cd -- $') && pty.calls.run[0].includes('export KEEP=$'));
  assert.equal(pty.calls.run[1], 'alias ll="ls -l"');
  assert.equal(router.state(agent).default_mode, 'pty');
  assert.equal(router.state(agent).session_id, 'pty-1');

  // Later plain commands stay in the PTY once the agent lives there.
  const after = await router.run(agent, 'echo again', { timeoutMs: 1000 }, makeExec(agent));
  assert.equal(after.stdout, 'pty:echo again');
  assert.equal(after.routed, undefined);
  assert.equal(pty.calls.run.length, 3);
  assert.equal(snapshot.calls.run.length, 2);
});

test('router preference "pty" routes all calls to the PTY without seeding when there is no snapshot state', async () => {
  const snapshot = makeSnapshot();
  const pty = makePty();
  const router = createPersistentRouter({}, { config: resolveConfig({ persistentPreference: 'pty' }), dialect: 'bash', snapshot, pty, resolved: 'auto' });
  const result = await router.run(agent, 'echo hi', { timeoutMs: 1000 }, makeExec(agent));
  assert.equal(result.stdout, 'pty:echo hi');
  assert.equal(pty.calls.run.length, 1);
  assert.deepEqual(snapshot.calls.run, []);
  assert.equal(router.state(agent).default_mode, 'pty');
});

test('router preference "off" keeps the V4 composition-mode behavior', async () => {
  const snapshot = makeSnapshot();
  const pty = makePty();
  const router = createPersistentRouter({}, { config: resolveConfig({ persistentPreference: 'off' }), dialect: 'bash', snapshot, pty, resolved: 'pty' });
  const result = await router.run(agent, 'echo hi', { timeoutMs: 1000 }, makeExec(agent));
  assert.equal(result.stdout, 'pty:echo hi');
  assert.deepEqual(snapshot.calls.run, []);
});

test('router without a PTY degrades to the snapshot and reports the degraded mode', async () => {
  const snapshot = makeSnapshot();
  const router = createPersistentRouter({}, { config: resolveConfig({ persistentPreference: 'pty' }), dialect: 'bash', snapshot, pty: undefined, resolved: 'snapshot', probe: { terminals: false, terminalBackends: [] } });
  assert.equal(router.mode(), 'snapshot');
  assert.equal(router.noticeMode(), 'snapshot');
  const result = await router.run(agent, 'alias ll="ls"', { timeoutMs: 1000 }, makeExec(agent));
  assert.equal(result.stdout, 'snapshot:alias ll="ls"');
  assert.equal(router.state(agent).default_mode, 'snapshot');
});

test('router scripts follow the agent default backend; background routes like commands', async () => {
  const snapshot = makeSnapshot();
  const pty = makePty();
  const router = createPersistentRouter({}, { config: resolveConfig({}), dialect: 'bash', snapshot, pty, resolved: 'pty' });
  const script = await router.runScript(agent, { language: 'python', script: 'print(1)' }, { timeoutMs: 1000 }, makeExec(agent));
  assert.equal(script.stdout, 'script');
  assert.deepEqual(snapshot.calls.runScript, ['python']);
  assert.deepEqual(pty.calls.runScript, []);

  const bg = await router.runBackground(agent, 'echo bg', { timeoutMs: 1000 }, makeExec(agent));
  assert.equal(bg.job_id, 'snap-job');
  assert.deepEqual(snapshot.calls.runBackground, ['echo bg']);

  await router.run(agent, 'function f() { echo hi; }', { timeoutMs: 1000 }, makeExec(agent));
  const ptyScript = await router.runScript(agent, { language: 'node', script: 'console.log(1)' }, { timeoutMs: 1000 }, makeExec(agent));
  assert.equal(ptyScript.stdout, 'pty-script');
  assert.deepEqual(pty.calls.runScript, ['node']);
  const ptyBg = await router.runBackground(agent, 'alias x=y', { timeoutMs: 1000 }, makeExec(agent));
  assert.equal(ptyBg.job_id, 'pty-job');
  assert.deepEqual(pty.calls.runBackground, ['alias x=y']);
});

test('router reset clears both backends and drops the PTY preference', async () => {
  const snapshot = makeSnapshot();
  const pty = makePty();
  const router = createPersistentRouter({}, { config: resolveConfig({}), dialect: 'bash', snapshot, pty, resolved: 'pty' });
  await router.run(agent, 'echo hi', { timeoutMs: 1000 }, makeExec(agent));
  await router.run(agent, 'alias a=b', { timeoutMs: 1000 }, makeExec(agent));
  assert.equal(router.state(agent).default_mode, 'pty');
  await router.reset(agent, 'test reset');
  assert.deepEqual(snapshot.calls.reset, ['test reset']);
  assert.deepEqual(pty.calls.reset, ['test reset']);
  assert.equal(router.state(agent), undefined);
});

test('term_state reports the per-agent default mode from the router', async () => {
  const snapshot = makeSnapshot();
  const pty = makePty();
  const router = createPersistentRouter({}, { config: resolveConfig({}), dialect: 'bash', snapshot, pty, resolved: 'pty' });
  const ctx = makeShellCtx();
  const stateTool = createStateTool({ ctx, config: resolveConfig({}), persistent: router });
  const before = await stateTool.execute({}, makeExec(agent));
  assert.deepEqual(before.persistent, { enabled: true, mode: 'snapshot', shell: null });
  await router.run(agent, 'echo hi', { timeoutMs: 1000 }, makeExec(agent));
  const after = await stateTool.execute({}, makeExec(agent));
  assert.equal(after.persistent.shell.cwd, '/snap/cwd');
  assert.equal(after.persistent.mode, 'snapshot');
  assert.equal(after.persistent.shell.default_mode, 'snapshot');
  assert.ok(renderState(after).includes('persistent shell: enabled (snapshot)'));
  await router.run(agent, 'alias ll="ls"', { timeoutMs: 1000 }, makeExec(agent));
  const ptyState = await stateTool.execute({}, makeExec(agent));
  assert.equal(ptyState.persistent.mode, 'pty');
  assert.equal(ptyState.persistent.shell.session_id, 'pty-1');
  assert.ok(renderState(ptyState).includes('persistent shell: enabled (pty)'));
});

test('term_run routes through the router: snapshot fast path, PTY-only command, persistent names honored', async () => {
  const snapshot = makeSnapshot();
  const pty = makePty();
  const router = createPersistentRouter({}, { config: resolveConfig({}), dialect: 'bash', snapshot, pty, resolved: 'pty' });
  const ctx = makeShellCtx();
  const pages = new PageStore();
  const tool = createRunTool({ ctx, config: resolveConfig({}), pages, persistent: router, capabilityNotes: [] });
  const exec = makeExec(agent);
  const plain = await tool.execute({ description: 'run a plain persistence check command now', command: 'echo hi', persist: true }, exec);
  assert.equal(plain.mode, 'snapshot');
  assert.equal(plain.stdout.text, 'snapshot:echo hi');
  const alias = await tool.execute({ description: 'define an alias in the persistent shell', command: 'alias ll="ls"', persist: true }, exec);
  assert.equal(alias.stdout.text, 'pty:alias ll="ls"');
  assert.ok(renderRunResult(alias).includes('persistent shell'));
});

test('config adds persistentPreference with validation and preset defaults', () => {
  assert.equal(resolveConfig({}).persistentPreference, 'snapshot');
  assert.equal(resolveConfig({ preset: 'full' }).persistentPreference, 'pty');
  assert.equal(resolveConfig({ preset: 'compat' }).persistentPreference, 'snapshot');
  assert.equal(resolveConfig({ persistentPreference: 'pty' }).persistentPreference, 'pty');
  assert.equal(resolveConfig({ persistentPreference: 'off' }).persistentPreference, 'off');
  assert.throws(() => resolveConfig({ persistentPreference: 'always' }), /persistentPreference must be "snapshot", "pty", or "off"/);
  assert.throws(() => resolveConfig({ unknownField: true }), /unknown config field "unknownField"/);
});
