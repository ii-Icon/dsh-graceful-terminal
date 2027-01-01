import test from 'node:test';
import assert from 'node:assert/strict';

import { HarnessError, ToolAbortedError, ToolArgsError, ToolContextUnavailableError } from '../src/errors.js';
import {
  SESSION_RESULT_SCHEMA,
  createSessionTool,
  mapTerminalError,
  presentSessionCall,
  renderSessionResult,
  validateSessionArgs,
} from '../src/sessions.js';

const running = { kind: 'running' };
const exited = { kind: 'exited', exitCode: 0, signal: null };

function makeTerminals(options = {}) {
  const calls = [];
  const sessions = new Map();
  const terminals = {
    calls,
    sessions,
    spawn(owner, request, signal) {
      calls.push(['spawn', owner, request]);
      if (options.spawnError) throw options.spawnError;
      const snapshot = {
        sessionId: 't-1',
        type: request.type,
        ...(request.name !== undefined ? { name: request.name } : {}),
        ...(request.cwd !== undefined ? { cwd: request.cwd } : {}),
        status: running,
        motd: 'shell ready\n',
      };
      sessions.set(snapshot.sessionId, snapshot);
      return Promise.resolve(snapshot);
    },
    startSend(owner, id, request) {
      calls.push(['send', owner, id, request]);
      if (options.sendError) throw options.sendError;
      return {
        done: Promise.resolve(options.sendResult ?? {
          viewport: '2\n', waitReason: 'stdin_read', sessionStatus: running, truncated: false,
        }),
      };
    },
    read(owner, id, request) {
      calls.push(['read', owner, id, request]);
      if (options.readError) throw options.readError;
      return { text: 'line one\n', totalLines: 3, lineBegin: 1, lineEnd: 2, truncated: false };
    },
    signal(owner, id, signal) {
      calls.push(['signal', owner, id, signal]);
      if (options.signalError) throw options.signalError;
      return Promise.resolve({ delivered: true, targetPgid: 4242 });
    },
    kill(owner, id) {
      calls.push(['kill', owner, id]);
      if (options.killError) throw options.killError;
      return Promise.resolve(options.killReturns ?? true);
    },
    list(owner) {
      calls.push(['list', owner]);
      return [...sessions.values()];
    },
  };
  return terminals;
}

function makeCtx(services = {}) {
  return {
    get(name) {
      return services[name];
    },
  };
}

function makeExec(agent, extra = {}) {
  const controller = new AbortController();
  return { callId: 'call-1', name: 'term_session', arguments: {}, agent, signal: extra.signal ?? controller.signal, controller, ...extra };
}

function makeAgent() {
  return { id: 'session-1' };
}

test('validateSessionArgs requires action and per-action fields', () => {
  assert.deepEqual(validateSessionArgs({ action: 'list' }), { args: { action: 'list' }, violations: [] });
  assert.deepEqual(validateSessionArgs({ action: 'open', type: 'shell', name: 'main' }).violations, []);
  assert.deepEqual(validateSessionArgs({}).violations, [
    '$.action: expected one of "open", "send", "read", "signal", "close", "list"',
  ]);
  assert.deepEqual(validateSessionArgs({ action: 'send', sessionId: 't-1' }).violations, [
    '$.text: required for action "send"',
  ]);
  assert.deepEqual(validateSessionArgs({ action: 'open' }).violations, [
    '$.type: required for action "open"',
  ]);
  assert.deepEqual(validateSessionArgs({ action: 'signal', sessionId: 't-1' }).violations, [
    '$.signal: required for action "signal"',
  ]);
  assert.deepEqual(validateSessionArgs({ action: 'signal', sessionId: 't-1', signal: 'SIGFOO' }).violations, [
    '$.signal: expected one of "SIGINT", "SIGTERM", "SIGKILL", "SIGTSTP", "SIGHUP"',
  ]);
  assert.deepEqual(validateSessionArgs({ action: 'list', text: 'x' }).violations, [
    '$.text: not allowed for action "list"',
  ]);
  assert.deepEqual(validateSessionArgs({ action: 'list', bogus: 1 }).violations, [
    '$.bogus: unexpected property',
  ]);
  assert.deepEqual(validateSessionArgs({ action: 'send', sessionId: 't-1', text: 'hi', submit: 'yes' }).violations, [
    '$.submit: expected a boolean',
  ]);
  assert.deepEqual(validateSessionArgs({ action: 'read', sessionId: 't-1', offset: 'x' }).violations, [
    '$.offset: expected a number',
  ]);
  assert.deepEqual(validateSessionArgs({ action: 'open', type: '' }).violations, [
    '$.type: must be a non-empty string',
  ]);
});

test('term_session dispatches every action against the host terminals service', async () => {
  const terminals = makeTerminals();
  const agent = makeAgent();
  const tool = createSessionTool({ ctx: makeCtx({ terminals }), config: {}, pages: {} });

  const open = await tool.execute({ action: 'open', type: 'shell', name: 'main', cwd: 'sub' }, makeExec(agent));
  assert.deepEqual(open, {
    action: 'open',
    session: { sessionId: 't-1', type: 'shell', name: 'main', cwd: 'sub', status: { kind: 'running' }, motd: 'shell ready\n' },
  });
  assert.equal(terminals.calls[0][2].type, 'shell');

  const send = await tool.execute({ action: 'send', sessionId: 't-1', text: '2*21\n' }, makeExec(agent));
  assert.deepEqual(send, {
    action: 'send', kind: 'foreground', viewport: '2\n', waitReason: 'stdin_read', sessionStatus: { kind: 'running' }, truncated: false,
  });
  assert.deepEqual(terminals.calls[1].slice(0, 4), ['send', agent, 't-1', { text: '2*21\n', submit: true }]);

  const read = await tool.execute({ action: 'read', sessionId: 't-1', offset: 1, count: 2 }, makeExec(agent));
  assert.deepEqual(read, {
    action: 'read', text: 'line one\n', totalLines: 3, lineBegin: 1, lineEnd: 2, truncated: false,
  });

  const signal = await tool.execute({ action: 'signal', sessionId: 't-1', signal: 'SIGINT' }, makeExec(agent));
  assert.deepEqual(signal, { action: 'signal', signal: 'SIGINT', delivered: true, targetPgid: 4242 });

  const close = await tool.execute({ action: 'close', sessionId: 't-1' }, makeExec(agent));
  assert.deepEqual(close, { action: 'close', sessionId: 't-1', outcome: 'closed' });

  const list = await tool.execute({ action: 'list' }, makeExec(agent));
  assert.equal(list.action, 'list');
  assert.equal(list.sessions.length, 1);
  assert.equal(list.sessions[0].sessionId, 't-1');
});

test('term_session joins a relative cwd onto the session cwd and keeps absolute paths', async () => {
  const terminals = makeTerminals();
  const workingDirectory = { ensure: async () => 'C:\\work\\project' };
  const tool = createSessionTool({ ctx: makeCtx({ terminals, workingDirectory }), config: {}, pages: {} });
  await tool.execute({ action: 'open', type: 'shell', cwd: 'sub' }, makeExec(makeAgent()));
  assert.equal(terminals.calls[0][2].cwd, 'C:\\work\\project\\sub');
  await tool.execute({ action: 'open', type: 'shell', cwd: 'D:\\other' }, makeExec(makeAgent()));
  assert.equal(terminals.calls[1][2].cwd, 'D:\\other');
  await tool.execute({ action: 'open', type: 'shell' }, makeExec(makeAgent()));
  assert.equal(terminals.calls[2][2].cwd, 'C:\\work\\project');
});

test('term_session reports a missing terminal service, missing agent, and bad arguments with stable codes', async () => {
  const tool = createSessionTool({ ctx: makeCtx({}), config: {}, pages: {} });
  await assert.rejects(
    () => tool.execute({ action: 'list' }, makeExec(makeAgent())),
    (error) => error instanceof ToolContextUnavailableError && error.code === 'TOOL_CONTEXT_UNAVAILABLE' && /no terminal service/.test(error.message),
  );
  const terminals = makeTerminals();
  const withTerminals = createSessionTool({ ctx: makeCtx({ terminals }), config: {}, pages: {} });
  await assert.rejects(
    () => withTerminals.execute({ action: 'list' }, makeExec(undefined)),
    (error) => error instanceof ToolContextUnavailableError && /agent execution context/.test(error.message),
  );
  await assert.rejects(
    () => withTerminals.execute({ action: 'send', sessionId: 't-1' }, makeExec(makeAgent())),
    (error) => error instanceof ToolArgsError && error.code === 'INVALID_ARGS' && error.violations.includes('$.text: required for action "send"'),
  );
});

test('term_session maps host terminal failures to coded errors and aborts to ABORTED', async () => {
  const userControls = new Error('terminal is controlled by the user');
  userControls.code = 'USER_CONTROLS';
  const terminals = makeTerminals({ sendError: userControls });
  const tool = createSessionTool({ ctx: makeCtx({ terminals }), config: {}, pages: {} });
  await assert.rejects(
    () => tool.execute({ action: 'send', sessionId: 't-1', text: 'hi' }, makeExec(makeAgent())),
    (error) => error instanceof HarnessError && error.code === 'USER_CONTROLS' && error.cause === userControls,
  );

  const unknown = new Error('session gone');
  const failing = makeTerminals({ readError: unknown });
  const failingTool = createSessionTool({ ctx: makeCtx({ terminals: failing }), config: {}, pages: {} });
  await assert.rejects(
    () => failingTool.execute({ action: 'read', sessionId: 't-1' }, makeExec(makeAgent())),
    (error) => error instanceof HarnessError && error.code === 'TERMINAL_OPERATION_FAILED' && /session gone/.test(error.message),
  );

  const controller = new AbortController();
  controller.abort(new Error('cancelled by user'));
  const abortedTool = createSessionTool({ ctx: makeCtx({ terminals: makeTerminals() }), config: {}, pages: {} });
  await assert.rejects(
    () => abortedTool.execute({ action: 'list' }, makeExec(makeAgent(), { signal: controller.signal })),
    (error) => error instanceof ToolAbortedError && error.code === 'ABORTED' && error.name === 'AbortError',
  );
});

test('term_session output schema covers every action result kind', () => {
  const branches = SESSION_RESULT_SCHEMA.oneOf.map((branch) => branch.properties.action.const);
  assert.deepEqual(branches, ['open', 'send', 'read', 'signal', 'close', 'list']);
  for (const branch of SESSION_RESULT_SCHEMA.oneOf) {
    assert.equal(branch.type, 'object');
    assert.equal(branch.additionalProperties, false);
    assert.ok(branch.required.includes('action'));
  }
});

test('renderSessionResult and presentSessionCall cover every action', () => {
  assert.equal(
    renderSessionResult({ action: 'open', session: { sessionId: 't-1', name: 'main', type: 'shell', status: running, motd: 'ready\n' } }),
    'started terminal session t-1 (main) [type: shell]\nready\n',
  );
  assert.equal(
    renderSessionResult({ action: 'send', viewport: '2\n', waitReason: 'stdin_read', sessionStatus: running, truncated: false }),
    '2\n\n[wait: stdin_read]\n[session: running]',
  );
  assert.equal(
    renderSessionResult({ action: 'send', viewport: '', waitReason: 'session_exit', sessionStatus: exited, truncated: true }),
    '(no new output)\n[wait: session_exit]\n[session: exited code=0 signal=null]\n[output truncated]',
  );
  assert.equal(
    renderSessionResult({ action: 'read', text: 'a\n', totalLines: 3, lineBegin: 1, lineEnd: 1, truncated: false }),
    'a\n\n[lines: 1-1 of 3]',
  );
  assert.equal(renderSessionResult({ action: 'signal', signal: 'SIGINT', delivered: true, targetPgid: 4242 }), 'delivered SIGINT to foreground process group 4242');
  assert.equal(renderSessionResult({ action: 'close', sessionId: 't-1', outcome: 'closed' }), 'closed terminal session t-1');
  assert.equal(renderSessionResult({ action: 'close', sessionId: 't-1', outcome: 'already-closing' }), 'terminal session t-1 was already closing');
  assert.equal(renderSessionResult({ action: 'list', sessions: [] }), '(no terminal sessions)');
  assert.equal(
    renderSessionResult({ action: 'list', sessions: [{ sessionId: 't-1', name: 'main', type: 'shell', pid: 7, status: running }] }),
    't-1 (main) [shell] running pid=7',
  );
  assert.equal(
    renderSessionResult({ action: 'list', sessions: [{ sessionId: 't-2', type: 'shell', status: exited }] }),
    't-2 [shell] exited code=0 signal=null',
  );
  assert.equal(presentSessionCall({ action: 'open', type: 'shell', name: 'main' }).title, 'Open terminal main');
  assert.equal(presentSessionCall({ action: 'open', type: 'shell' }).title, 'Open terminal shell');
  assert.deepEqual(presentSessionCall({ action: 'send', sessionId: 't-1', text: '2*21\n' }), {
    card: 'terminal', title: '2*21\n', description: 'Terminal t-1',
  });
  assert.equal(presentSessionCall({ action: 'send', sessionId: 't-1', text: '' }).title, '(send input)');
  assert.equal(presentSessionCall({ action: 'read', sessionId: 't-1' }).kind, 'read');
  assert.equal(presentSessionCall({ action: 'signal', sessionId: 't-1', signal: 'SIGINT' }).kind, 'execute');
  assert.equal(presentSessionCall({ action: 'close', sessionId: 't-1' }).kind, 'delete');
  assert.equal(presentSessionCall({ action: 'list' }).title, 'List terminal sessions');
});

test('mapTerminalError keeps coded host errors and wraps uncoded ones', () => {
  const coded = Object.assign(new Error('PTY session t-1 is closing'), { code: 'SESSION_CLOSING' });
  const mapped = mapTerminalError(coded);
  assert.equal(mapped.code, 'SESSION_CLOSING');
  assert.equal(mapped.message, 'PTY session t-1 is closing');
  assert.equal(mapped.cause, coded);
  const wrapped = mapTerminalError(new Error('boom'));
  assert.equal(wrapped.code, 'TERMINAL_OPERATION_FAILED');
  const passthrough = mapTerminalError(new ToolArgsError(['$.x: bad']));
  assert.equal(passthrough.code, 'INVALID_ARGS');
});
