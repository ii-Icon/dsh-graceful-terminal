import test from 'node:test';
import assert from 'node:assert/strict';

import { CWD_MARKER, commandOutput, createPersistentRegistry, markers, partialOutput, quoteForBash, quoteForPwsh, retainedScrollback, startupLine, wrapPersistentCommand } from '../src/persistent.js';
import { Config, resolveConfig } from '../src/config.js';
import { ToolAbortedError, ToolArgsError, ToolContextUnavailableError } from '../src/errors.js';
import { PageStore } from '../src/pages.js';
import { createRunTool, createStateTool, presentMeta, runParameters, validateRunArgs } from '../src/tools.js';
import { renderRunResult, renderState } from '../src/render.js';

const DESCRIPTION = 'Run a persistence check command';

/**
 * Fake host terminal service driven by a send script.
 *
 * Each `startSend` call consumes one script entry (or `{}` when the script is
 * exhausted). An entry may be:
 * - `{ error }`: thrown from `startSend`;
 * - `{ scrollback }`: the retained scrollback text set before the send resolves;
 * - `{ waitReason, sessionStatus, truncated }`: the wait result.
 *
 * The send queue is flat: the registry's empty write, the initialization
 * write, and every command write all consume entries in order.
 *
 * @param {Array<object>} script responses.
 * @returns {object} fake terminal service.
 */
function makeTerminals(script = []) {
  const calls = { spawn: [], send: [], read: [], kill: [], list: [], listBackends: [] };
  const sessions = new Map();
  let sendIndex = 0;
  let scrollback = '';
  const preserve = script.preserve === true;
  const terminals = {
    preserve: false,
    calls,
    sessions,
    /** Test helper: replace the retained scrollback text. */
    setScrollback(text) {
      scrollback = text;
    },
    /** Test helper: mark a session exited. */
    exit(sessionId, exitCode = 0) {
      const session = sessions.get(sessionId);
      if (session !== undefined) session.status = { kind: 'exited', exitCode, signal: null };
    },
    /** Test helper: remaining script entries. */
    remaining() {
      return script.length - sendIndex;
    },
    listBackends() {
      calls.listBackends.push(true);
      return ['shell'];
    },
    spawn(owner, request, signal) {
      calls.spawn.push({ owner, request, signal });
      const session = { sessionId: `t-${sessions.size + 1}`, type: request.type, cwd: request.cwd ?? '/work/project', status: { kind: 'running' }, motd: '' };
      sessions.set(session.sessionId, session);
      return Promise.resolve(session);
    },
    startSend(owner, id, request) {
      calls.send.push({ owner, id, request });
      const entry = script[sendIndex] ?? {};
      sendIndex += 1;
      if (entry.error !== undefined) throw entry.error;
      if (entry.scrollback !== undefined && (entry.scrollback !== '' || !terminals.preserve)) scrollback = entry.scrollback;
      return {
        done: Promise.resolve({
          viewport: entry.viewport ?? '',
          waitReason: entry.waitReason ?? 'stdin_read',
          sessionStatus: entry.sessionStatus ?? { kind: 'running' },
          truncated: entry.truncated ?? false,
        }),
        readOutput() {
          return { delta: entry.delta ?? entry.viewport ?? '', truncated: false };
        },
      };
    },
    read(owner, id, request = {}) {
      calls.read.push({ owner, id, request });
      const text = scrollback;
      const totalLines = text.length === 0 ? 0 : text.split('\n').length;
      return { text, totalLines, lineBegin: totalLines, lineEnd: totalLines, truncated: false };
    },
    kill(owner, id, reason) {
      calls.kill.push({ owner, id, reason });
      const session = sessions.get(id);
      if (session === undefined || session.status.kind === 'exited') return Promise.resolve(false);
      session.status = { kind: 'exited', exitCode: 0, signal: null };
      return Promise.resolve(true);
    },
    list(owner) {
      calls.list.push(owner);
      return [...sessions.values()];
    },
  };
  return terminals;
}

/**
 * Extract the start and end markers from a wrapped command line.
 * @param {string} text wrapped command.
 * @returns {{ start: string, end: string }} markers.
 */
function markersFrom(text) {
  const start = /__DSH_GRACEFUL_START_[^ ]*__/.exec(text)?.[0];
  const end = /__DSH_GRACEFUL_END_[^:]*:/.exec(text)?.[0];
  if (start === undefined || end === undefined) throw new Error(`no markers in wrapped command: ${text}`);
  return { start, end };
}

/**
 * Build a plugin context with the services the persistent registry reads.
 * @param {object | undefined} terminals fake terminal service.
 * @returns {object} context.
 */
function makeCtx(terminals) {
  return {
    logger: { info() {} },
    get(service) {
      if (service === 'terminals') return terminals;
      return undefined;
    },
  };
}

/**
 * Build a tool execution context for one agent.
 * @param {object} agent owner.
 * @param {AbortController} [controller] abort controller.
 * @returns {object} execution context.
 */
function makeExec(agent, controller = new AbortController()) {
  return { callId: 'call-1', name: 'term_run', arguments: {}, agent, signal: controller.signal, controller };
}


/**
 * Start a fake send where the scrollback gets the marker block for the wrapped
 * command and the result reports the given wait reason.
 * @param {object} terminals fake terminal service.
 * @param {string} waitReason wait reason.
 * @param {string} body captured body.
 * @param {number} exitCode exit status printed after the end marker.
 * @param {string} [cwd] persistent shell working directory printed after the status.
 * @returns {Function} replacement startSend.
 */
function wrapWithMarkers(terminals, _waitReason, body, exitCode, cwd) {
  const original = terminals.startSend;
  return (owner, id, request) => {
    const operation = original(owner, id, request);
    if (request.text !== '' && request.text !== startupLine('bash')) {
      const marker = markersFrom(request.text);
      const cwdLine = cwd === undefined ? `${CWD_MARKER}/work/project\n` : `${CWD_MARKER}${cwd}\n`;
      terminals.setScrollback(`${marker.start}\n${body}\n${marker.end}${exitCode}\n${cwdLine}$ `);
    }
    return operation;
  };
}

const agent = { id: 'session-1' };
const MARKER = { start: '__DSH_GRACEFUL_START_x__', end: '__DSH_GRACEFUL_END_x:' };

test('wrapPersistentCommand brackets the command and prints its exit status in both dialects', () => {
  const bash = wrapPersistentCommand('echo hi', MARKER, 'bash');
  assert.ok(bash.includes(MARKER.start));
  assert.ok(bash.includes('eval --'));
  assert.ok(bash.includes(MARKER.end));
  assert.ok(bash.includes('$__dsh_graceful_status'));
  assert.ok(quoteForBash("a'b\nc").startsWith("$'"));
  const pwsh = wrapPersistentCommand('Get-Location', MARKER, 'pwsh');
  assert.ok(pwsh.includes(`Write-Output '${MARKER.start}'`));
  assert.ok(pwsh.includes('Invoke-Expression "Get-Location"'));
  assert.ok(pwsh.includes('$LASTEXITCODE'));
  assert.ok(pwsh.includes('$__dsh_graceful_ok'));
  assert.ok(pwsh.includes(`'${MARKER.end}' + $__dsh_graceful_status`));
  assert.ok(bash.includes(CWD_MARKER) && bash.includes('$PWD'));
  assert.ok(pwsh.includes(CWD_MARKER) && pwsh.includes('Get-Location'));
  assert.equal(pwsh.split('\n').length, 1);
  const quoted = wrapPersistentCommand('it\'s $x "y" `z`', MARKER, 'pwsh');
  assert.ok(quoted.includes('Invoke-Expression "it\'s `$x `"y`" ``z``"'));
  assert.ok(wrapPersistentCommand("a\nb", MARKER, 'pwsh').includes('Invoke-Expression "a`nb"'));
  assert.equal(quoteForPwsh("it's"), "'it''s'");
  assert.equal(startupLine('bash'), 'stty -echo; set +H');
  assert.equal(startupLine('pwsh'), "$ProgressPreference = 'SilentlyContinue'");
});

test('commandOutput extracts the body and exit status and flags a dropped start marker', () => {
  const text = `noise\n${MARKER.start}\nhello\nworld\n${MARKER.end}3\n`;
  assert.deepEqual(commandOutput(text, MARKER), { text: 'hello\nworld', incomplete: false, complete: false, exitCode: 3 });
  assert.deepEqual(commandOutput(`${MARKER.start}\nhi\n${MARKER.end}0\n${CWD_MARKER}/new/dir\n$ `, MARKER), { text: 'hi', incomplete: false, complete: true, exitCode: 0, cwd: '/new/dir' });
  // The cwd line without the shell prompt is a half-rendered screen.
  assert.deepEqual(commandOutput(`${MARKER.start}\nhi\n${MARKER.end}0\n${CWD_MARKER}/new/dir\n`, MARKER), { text: 'hi', incomplete: false, complete: false, exitCode: 0, cwd: '/new/dir' });
  assert.deepEqual(commandOutput(`${MARKER.start}\n\n${MARKER.end}2\n${CWD_MARKER}/elsewhere\r\nPS> `, MARKER), { text: '', incomplete: false, complete: true, exitCode: 2, cwd: '/elsewhere' });
  assert.deepEqual(commandOutput(`${MARKER.end}3  \n`, MARKER), { text: '', incomplete: true, complete: false, exitCode: 3 });
  assert.equal(commandOutput(`noise\n${MARKER.end}0\n`, MARKER)?.incomplete, true);
  assert.equal(commandOutput('no end marker', MARKER), undefined);
  assert.equal(commandOutput(`${MARKER.end}not-a-number`, MARKER), undefined);
  assert.deepEqual(partialOutput(`noise\n${MARKER.start}\nwaiting...`, MARKER, ''), { text: 'waiting...', incomplete: false });
  assert.equal(partialOutput('nothing here', MARKER, '').incomplete, true);
  assert.equal(partialOutput('nothing here', MARKER, `${MARKER.start}\nfrom delta`).text, 'from delta');
});

test('retainedScrollback walks pages oldest first', () => {
  const pages = [
    { text: 'oldest', totalLines: 3, lineBegin: 1, lineEnd: 2, truncated: false },
    { text: 'newest', totalLines: 3, lineBegin: 0, lineEnd: 1, truncated: false },
  ];
  const terminals = {
    read(_owner, _id, request) {
      return pages.find((page) => page.lineBegin === request.offset) ?? { text: '', totalLines: 3, lineBegin: request.offset, lineEnd: request.offset, truncated: false };
    },
  };
  const latest = { text: 'newest', totalLines: 3, lineBegin: 0, lineEnd: 1, truncated: false };
  const result = retainedScrollback(terminals, agent, 't-1', latest);
  assert.equal(result.text, 'oldest\nnewest');
  assert.equal(result.truncated, false);
});

test('persistent registry runs commands in one shell per agent and keeps state across calls', async () => {
  // Send sequence: init, command 1, empty write, command 2.
  const terminals = makeTerminals([{ scrollback: '' }, { scrollback: '' }, { scrollback: '' }, { scrollback: '' }, { scrollback: '' }]);
  const registry = createPersistentRegistry(makeCtx(terminals), { config: resolveConfig({ enablePersistent: true }), dialect: 'bash' });
  terminals.startSend = wrapWithMarkers(terminals, 'stdin_read', 'hello', 0);
  // The grace poll rereads the scrollback; the script still serves the first command's result.
  const first = await registry.run(agent, 'echo hello', { timeoutMs: 1000 }, makeExec(agent));
  assert.equal(first.ok, true);
  assert.equal(first.exit_code, 0);
  assert.equal(first.stdout, 'hello');
  assert.equal(first.persistent, true);
  assert.equal(first.shell, 'bash');
  assert.equal(terminals.calls.spawn.length, 1);
  assert.equal(terminals.calls.send[0].request.text, startupLine('bash'));
  assert.equal(terminals.calls.send[2].request.text.includes('echo hello'), true);
  assert.deepEqual(registry.state(agent), { session_id: 't-1', cwd: '/work/project' });
  // The empty write before each command is the marker-clearing write.
  const firstCommand = await registry.run(agent, 'echo again', { timeoutMs: 1000 }, makeExec(agent));
  assert.equal(firstCommand.ok, true);
  assert.equal(firstCommand.stdout, 'hello');
  assert.equal(terminals.calls.spawn.length, 1);
  assert.equal(terminals.calls.send.filter((call) => call.request.text === '').length, 2);
  await registry.dispose();
  assert.equal(terminals.calls.kill.length, 1);
  assert.equal(terminals.calls.kill[0].reason, 'plugin disposed');
  assert.equal(registry.state(agent), undefined);
});

test('persistent shell cwd marker becomes the reported cwd and is stripped from stdout', async () => {
  const terminals = makeTerminals([{ scrollback: '' }, { scrollback: '' }, { scrollback: '' }, { scrollback: '' }, { scrollback: '' }]);
  const registry = createPersistentRegistry(makeCtx(terminals), { config: resolveConfig({ enablePersistent: true }), dialect: 'bash' });
  terminals.startSend = wrapWithMarkers(terminals, 'stdin_read', 'cd output', 0, '/work/project/sub');
  const result = await registry.run(agent, 'cd sub', { timeoutMs: 1000 }, makeExec(agent));
  assert.equal(result.ok, true);
  assert.equal(result.cwd, '/work/project/sub');
  assert.equal(result.stdout, 'cd output');
  assert.equal(result.note, undefined);
  assert.deepEqual(registry.state(agent), { session_id: 't-1', cwd: '/work/project/sub' });
  const info = await registry.run(agent, 'echo ok', { timeoutMs: 1000 }, makeExec(agent));
  assert.equal(info.stdout, 'cd output');
  assert.equal(info.cwd, '/work/project/sub');
  await registry.dispose();
});

test('persistent registry resets the shell on timeout, abort, send failure and shell exit', async () => {
  // Timeout: the command never reaches its end marker.
  {
    const terminals = makeTerminals([{ scrollback: '' }, { scrollback: '' }, { scrollback: '' }, { scrollback: '' }, { scrollback: '' }, {}]);
    terminals.preserve = true;
    const registry = createPersistentRegistry(makeCtx(terminals), { config: resolveConfig({ enablePersistent: true }), dialect: 'bash' });
    const original = terminals.startSend;
    let marked = false;
    terminals.startSend = (owner, id, request) => {
      const operation = original(owner, id, request);
      if (request.text !== '' && request.text !== startupLine('bash') && !marked) {
        marked = true;
        const marker = markersFrom(request.text);
        terminals.setScrollback(`${marker.start}\npartial`);
      }
      return operation;
    };
    const result = await registry.run(agent, 'sleep 99', { timeoutMs: 30 }, makeExec(agent));
    assert.equal(result.timed_out, true);
    assert.equal(result.reset, true);
    assert.equal(result.reset_reason, 'persistent shell command timed out');
    assert.equal(result.stdout, 'partial');
    assert.equal(result.ok, false);
    assert.equal(registry.state(agent), undefined);
    assert.ok(terminals.calls.kill.some((call) => call.reason === 'persistent shell command timed out'));
  }
  // Abort while the command runs.
  {
    const terminals = makeTerminals([{ scrollback: '' }, { scrollback: '' }, { scrollback: '' }, { scrollback: '' }, { scrollback: '' }]);
    const registry = createPersistentRegistry(makeCtx(terminals), { config: resolveConfig({ enablePersistent: true }), dialect: 'bash' });
    const controller = new AbortController();
    const exec = makeExec(agent, controller);
    const running = registry.run(agent, 'sleep 99', { timeoutMs: 5000, signal: exec.signal }, exec);
    setTimeout(() => controller.abort(new Error('user cancelled')), 10);
    await assert.rejects(running, (error) => error instanceof ToolAbortedError && error.code === 'ABORTED');
    assert.equal(registry.state(agent), undefined);
  }
  // Shell exits mid-command.
  {
    const terminals = makeTerminals([
      { scrollback: '' },
      { scrollback: '' },
      { scrollback: '' },
      { scrollback: '' },
      { waitReason: 'session_exit', sessionStatus: { kind: 'exited', exitCode: 2, signal: 'SIGKILL' } },
      { waitReason: 'session_exit', sessionStatus: { kind: 'exited', exitCode: 2, signal: 'SIGKILL' } },
    ]);
    const originalSend = terminals.startSend;
    terminals.startSend = (owner, id, request) => {
      const operation = originalSend(owner, id, request);
      if (request.text !== '' && request.text !== startupLine('bash')) terminals.exit('t-1', 2);
      return operation;
    };
    const registry = createPersistentRegistry(makeCtx(terminals), { config: resolveConfig({ enablePersistent: true }), dialect: 'bash' });
    const result = await registry.run(agent, 'exit 2', { timeoutMs: 1000 }, makeExec(agent));
    assert.equal(result.reset, true);
    assert.equal(result.reset_reason, 'persistent shell exited');
    assert.equal(result.signal, null);
    assert.equal(result.ok, false);
    assert.match(result.note, /exited with code 2 and was reset/);
    assert.equal(registry.state(agent), undefined);
  }
  // Send throws an uncoded host error.
  {
    const terminals = makeTerminals([{ scrollback: '' }, { scrollback: '' }, { scrollback: '' }, { scrollback: '' }, { error: new Error('terminal busy') }]);
    terminals.startSend = (owner, id, request) => {
      if (request.text === '' || request.text === startupLine('bash')) {
        return { done: Promise.resolve({ viewport: '', waitReason: 'stdin_read', sessionStatus: { kind: 'running' }, truncated: false }), readOutput: () => ({ delta: '', truncated: false }) };
      }
      throw new Error('terminal busy');
    };
    const registry = createPersistentRegistry(makeCtx(terminals), { config: resolveConfig({ enablePersistent: true }), dialect: 'bash' });
    await assert.rejects(() => registry.run(agent, 'pwd', { timeoutMs: 1000 }, makeExec(agent)), (error) => error.code === 'TERMINAL_OPERATION_FAILED');
    assert.equal(registry.state(agent), undefined);
  }
});

test('persistent registry strips the echoed pwsh wrapper and keeps the command output', async () => {
  const terminals = makeTerminals([{ scrollback: '' }, { scrollback: '' }, { scrollback: '' }, { scrollback: '' }, { scrollback: '' }]);
  terminals.preserve = true;
  const registry = createPersistentRegistry(makeCtx(terminals), { config: resolveConfig({ enablePersistent: true }), dialect: 'pwsh' });
  const original = terminals.startSend;
  let marked = false;
  terminals.startSend = (owner, id, request) => {
    const operation = original(owner, id, request);
    if (request.text !== '' && request.text !== startupLine('pwsh') && !marked) {
      marked = true;
      const marker = markersFrom(request.text);
      terminals.setScrollback(`${request.text}\r\n${marker.start}\r\nhello from pwsh\r\n${marker.end}0 \r\n${CWD_MARKER}C:\\work\\pwsh\r\nPS C:\\work\\pwsh> `);
    }
    return operation;
  };
  const result = await registry.run(agent, 'Write-Output hello', { timeoutMs: 1000 }, makeExec(agent));
  assert.equal(result.ok, true);
  assert.equal(result.stdout, 'hello from pwsh');
  assert.equal(result.cwd, 'C:\\work\\pwsh');
  assert.equal(result.shell, 'pwsh');
  assert.equal(terminals.calls.send[0].request.text, startupLine('pwsh'));
  await registry.dispose();
});

test('persistent shell completes on markers even when the host send reports stdin_read with no viewport', async () => {
  // Reproduces a finished command whose send hit the host's prompt-silence
  // threshold: waitReason is stdin_read, viewport is empty, and the markers
  // are only visible in the terminal screen read after the send settles.
  const terminals = makeTerminals([
    { scrollback: '' },
    { scrollback: '' },
    { scrollback: '', waitReason: 'stdin_read', viewport: '' },
    {},
  ]);
  const registry = createPersistentRegistry(makeCtx(terminals), { config: resolveConfig({ enablePersistent: true }), dialect: 'pwsh' });
  const original = terminals.startSend;
  let commandIndex = 0;
  terminals.startSend = (owner, id, request) => {
    const operation = original(owner, id, request);
    if (request.text !== '' && request.text !== startupLine('pwsh')) {
      commandIndex += 1;
      const marker = markersFrom(request.text);
      terminals.setScrollback(`${request.text}\r\n${marker.start}\r\nD:\\Work\\scratch\r\n${marker.end}0\r\n${CWD_MARKER}D:\\Work\\scratch\r\nPS D:\\Work\\scratch> `);
    }
    return operation;
  };
  const result = await registry.run(agent, 'Set-Location scratch; pwd', { timeoutMs: 1000 }, makeExec(agent));
  assert.equal(result.ok, true);
  assert.equal(result.exit_code, 0);
  assert.equal(result.stdout, 'D:\\Work\\scratch');
  assert.equal(result.cwd, 'D:\\Work\\scratch');
  assert.equal(commandIndex, 1);
  assert.deepEqual(registry.state(agent), { session_id: 't-1', cwd: 'D:\\Work\\scratch' });
  await registry.dispose();
});

test('persistent registry keeps the shell on an interactive prompt and tells the model', async () => {
  const terminals = makeTerminals([{ scrollback: '' }, { scrollback: '' }, { scrollback: '' }, { scrollback: '' }, { scrollback: '', waitReason: 'stdin_read' }]);
  terminals.preserve = true;
  const registry = createPersistentRegistry(makeCtx(terminals), { config: resolveConfig({ enablePersistent: true }), dialect: 'bash' });
  const original = terminals.startSend;
  let marked = false;
  terminals.startSend = (owner, id, request) => {
    const operation = original(owner, id, request);
    if (request.text !== '' && request.text !== startupLine('bash') && !marked) {
      marked = true;
      const marker = markersFrom(request.text);
      terminals.setScrollback(`${marker.start}\nEnter password: `);
    }
    return operation;
  };
  const result = await registry.run(agent, 'sudo true', { timeoutMs: 1000 }, makeExec(agent));
  assert.equal(result.ok, false);
  assert.equal(result.timed_out, false);
  assert.equal(result.reset, undefined);
  assert.equal(result.stdout, 'Enter password: ');
  assert.match(result.note, /interactive prompt/);
  assert.equal(terminals.calls.kill.length, 0);
  assert.notEqual(registry.state(agent), undefined);
});

test('reports the timeout deadline as a timeout reset even when the host send rejects', async () => {
  const terminals = makeTerminals([{ scrollback: '' }, { scrollback: '' }, { scrollback: '' }]);
  const registry = createPersistentRegistry(makeCtx(terminals), { config: resolveConfig({ enablePersistent: true }), dialect: 'bash' });
  const originalSend = terminals.startSend;
  let commandSent = false;
  terminals.startSend = (owner, id, request) => {
    const operation = originalSend(owner, id, request);
    if (request.text !== '' && request.text !== startupLine('bash')) {
      commandSent = true;
      const controller = new AbortController();
      const timerSignal = request.signal;
      timerSignal?.addEventListener('abort', () => controller.abort(), { once: true });
      return {
        done: new Promise((_resolve, reject) => {
          controller.signal.addEventListener('abort', () => reject(new Error('host wait cancelled')), { once: true });
        }),
        cancel() { controller.abort(); },
      };
    }
    return operation;
  };
  const result = await registry.run(agent, 'sleep 99', { timeoutMs: 40 }, makeExec(agent));
  assert.equal(commandSent, true);
  assert.equal(result.timed_out, true);
  assert.equal(result.killed, true);
  assert.equal(result.ok, false);
  assert.equal(result.reset, true);
  assert.equal(result.reset_reason, 'persistent shell command timed out');
  assert.match(result.note, /was reset/);
  assert.equal(registry.state(agent), undefined);
  assert.ok(terminals.calls.kill.some((call) => call.reason === 'persistent shell command timed out'));
});

test('persistent registry rejects a missing terminal service and a missing shell backend', async () => {
  const registry = createPersistentRegistry(makeCtx(undefined), { config: resolveConfig({ enablePersistent: true }), dialect: 'bash' });
  await assert.rejects(
    () => registry.run(agent, 'pwd', { timeoutMs: 1000 }, makeExec(agent)),
    (error) => error instanceof ToolContextUnavailableError && error.code === 'TOOL_CONTEXT_UNAVAILABLE',
  );
  const noBackend = makeTerminals([]);
  noBackend.listBackends = () => [];
  const registry2 = createPersistentRegistry(makeCtx(noBackend), { config: resolveConfig({ enablePersistent: true }), dialect: 'bash' });
  await assert.rejects(
    () => registry2.run(agent, 'pwd', { timeoutMs: 1000 }, makeExec(agent)),
    (error) => error instanceof ToolContextUnavailableError && error.code === 'TOOL_CONTEXT_UNAVAILABLE',
  );
});

test('persistent registry spawns the configured backend type', async () => {
  const terminals = makeTerminals([{ scrollback: '' }, { scrollback: '' }, { scrollback: '' }, { scrollback: '' }, {}]);
  // A backend that is not "shell" must satisfy the configured type, not the default.
  terminals.listBackends = () => ['pty'];
  const registry = createPersistentRegistry(makeCtx(terminals), {
    config: resolveConfig({ enablePersistent: true, terminalBackendType: 'pty' }),
    dialect: 'bash',
  });
  const original = terminals.startSend;
  terminals.startSend = (owner, id, request) => {
    const operation = original(owner, id, request);
    if (request.text !== '' && request.text !== startupLine('bash')) {
      const marker = markersFrom(request.text);
      terminals.setScrollback(`${marker.start}\nready\n${marker.end}0\n${CWD_MARKER}/work\n# `);
    }
    return operation;
  };
  const result = await registry.run(agent, 'echo ready', { timeoutMs: 1000 }, makeExec(agent));
  assert.equal(result.ok, true);
  assert.equal(terminals.calls.spawn[0].request.type, 'pty');
});

function violationsOf(args) {
  return validateRunArgs(args).violations;
}

test('persistent shell config, run arguments and schema stay opt-in', () => {
  assert.equal(resolveConfig({}).enablePersistent, true);
  assert.equal(resolveConfig({ enablePersistent: false }).enablePersistent, false);
  assert.equal(resolveConfig({ enablePersistent: true }).enablePersistent, true);
  assert.throws(() => resolveConfig({ enablePersistent: 'yes' }), /enablePersistent must be a boolean/);
  const validated = Config['~standard'].validate({ enablePersistent: 'yes' });
  assert.ok(Array.isArray(validated.issues));
  assert.match(validated.issues[0].message, /enablePersistent must be a boolean/);
  assert.equal(validateRunArgs({ description: DESCRIPTION, command: 'pwd', persist: true }).args.persist, true);
  assert.deepEqual(violationsOf({ description: DESCRIPTION, command: 'pwd', persist: true }), []);
  // V3 M5: persist + run_in_background and persist + script are allowed by
  // argument validation; the runtime rejects background persist on snapshot.
  assert.deepEqual(violationsOf({ description: DESCRIPTION, command: 'pwd', persist: true, run_in_background: true }), []);
  assert.ok(violationsOf({ description: DESCRIPTION, command: 'pwd', persist: true, language: 'python' }).includes('$.script: required when persist is true and language is not shell'));
  assert.deepEqual(violationsOf({ description: DESCRIPTION, script: 'print(1)', persist: true, language: 'python' }), []);
  assert.ok(violationsOf({ description: DESCRIPTION, command: 'pwd', persist: true, stdin: 'x' }).includes('$.stdin: not allowed when persist is true'));
  assert.equal('persist' in runParameters(false, false).properties, false);
  assert.equal('persist' in runParameters(false, true).properties, true);
});

test('term_run with persist requires the enabled registry and renders persistent results', async () => {
  const ctx = { get: (name) => (name === 'shell' ? shell : undefined) };
  const pages = new PageStore({ maxBytes: 8 * 1024 * 1024 });
  const shell = {
    program: { dialect: 'bash', executable: 'bash' },
    resolve: (request) => ({ ...request, workdir: request.workdir ?? '/work/project', timeoutMs: request.timeoutMs ?? 120000, onExpiry: 'none' }),
  };
  const tool = createRunTool({ ctx, config: resolveConfig({}), pages, persistent: undefined });
  assert.equal('persist' in tool.parameters.properties, false);
  await assert.rejects(
    () => tool.execute({ description: DESCRIPTION, command: 'pwd', persist: true }, makeExec(agent)),
    (error) => error instanceof ToolArgsError && /persistent shell is not enabled/.test(error.violations[0]),
  );
  // A registry stands in for the persistent shell; the tool pages its output.
  const calls = [];
  const persistent = {
    run(owner, command, request) {
      calls.push({ owner, command, request });
      return Promise.resolve({
        kind: 'foreground', ok: true, exit_code: 0, signal: null, timed_out: false, killed: false, duration_ms: 5,
        shell: 'bash', language: 'shell', cwd: '/work/project', timeout_ms: 1000, stdout: 'hi', stderr: '', persistent: true,
      });
    },
    state: () => ({ session_id: 't-1', cwd: '/work/project' }),
    mode: () => 'pty',
  };
  const fullCtx = { get: (name) => (name === 'shell' ? shell : undefined) };
  const tool2 = createRunTool({ ctx: fullCtx, config: resolveConfig({ enablePersistent: true }), pages, persistent });
  const stateCtx = fullCtx;
  assert.equal('persist' in tool2.parameters.properties, true);
  const result = await tool2.execute({ description: DESCRIPTION, command: 'pwd', persist: true }, makeExec(agent));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].owner, agent);
  assert.equal(calls[0].command, 'pwd');
  assert.equal(calls[0].request.timeoutMs, 120000);
  assert.equal(result.kind, 'foreground');
  assert.equal(result.persistent, true);
  assert.equal(result.stdout.text, 'hi');
  assert.equal(result.stderr.text, '');
  assert.ok(renderRunResult(result).includes('persistent shell'));
  assert.equal(presentMeta(result).persistent, true);
  // The state tool reports the persistent shell section.
  const stateTool = createStateTool({ ctx: stateCtx, config: resolveConfig({ enablePersistent: true }), pages, persistent });
  const state = await stateTool.execute({}, makeExec(agent));
  assert.deepEqual(state.persistent, { enabled: true, mode: 'pty', shell: { session_id: 't-1', cwd: '/work/project' } });
  assert.deepEqual(state.status_meta.persistent, { enabled: true, mode: 'pty', session_id: 't-1', cwd: '/work/project' });
  assert.equal(state.status_meta.schema, 1);
  assert.equal(state.status_meta.run, null);
  assert.ok(renderState(state).includes('persistent shell: enabled (pty); t-1 cwd /work/project'));
  const disabled = await createStateTool({ ctx: stateCtx, config: resolveConfig({ enablePersistent: false }), pages }).execute({}, makeExec(agent));
  assert.deepEqual(disabled.persistent, { enabled: false, mode: null, shell: null });
  assert.deepEqual(disabled.status_meta.persistent, { enabled: false, mode: null, session_id: null, cwd: null });
});

test('renderRunResult marks a reset persistent shell', () => {
  const text = renderRunResult({
    kind: 'foreground', ok: false, exit_code: null, signal: null, timed_out: true, killed: true, duration_ms: 100,
    shell: 'bash', language: 'shell', cwd: '/work', timeout_ms: 1000,
    stdout: { text: 'partial', bytes: 7, truncated: false, cursor: null, spill_path: null },
    stderr: { text: '', bytes: 0, truncated: false, cursor: null, spill_path: null },
    persistent: true, reset: true, reset_reason: 'persistent shell command timed out',
    note: 'persistent shell timed out after 1000ms and was reset',
  });
  assert.ok(text.includes('persistent shell'));
  assert.ok(text.includes('shell reset: persistent shell command timed out — the next persist call starts fresh'));
  assert.ok(text.includes('partial'));
});
