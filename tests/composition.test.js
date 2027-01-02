import test from 'node:test';
import assert from 'node:assert/strict';

import { makeEnv, makeShell, makeTerminals } from './helpers/host-env.js';

const description = 'Run a greeting command for sanity';

function exec(agent, callId, signal = new AbortController().signal) {
  return { callId, agent, signal };
}

test('M8: composition boots apply(); term_run/term_output/term_state/term_session execute end to end', async () => {
  const env = makeEnv();
  const shell = makeShell();
  env.mount('shell', shell);
  const terminals = makeTerminals();
  env.mount('terminals', terminals);
  env.tools.register({ name: 'bash', description: 'host bash' });
  env.tools.register({ name: 'pwsh', description: 'host pwsh' });
  const agent = env.makeAgent('composition');
  env.addAgent(agent);
  const fiber = env.install({ disableHostTools: [], enablePersistent: true });
  assert.deepEqual([...env.tools.keys()].sort(), ['bash', 'pwsh', 'term_output', 'term_run', 'term_session', 'term_state']);

  // One-shot term_run goes through the host shell executor.
  const run = await env.tools.get('term_run').execute({ description, command: 'echo hi' }, exec(agent, 'c1'));
  assert.equal(run.ok, true);
  assert.equal(run.exit_code, 0);
  assert.equal(shell.calls.length, 1);

  // An unknown cursor keeps its stable code.
  const out = await env.tools.get('term_output').execute({ cursor: 'undefined-cursor' }, exec(agent, 'c3')).catch((error) => error);
  assert.equal(out.code, 'CURSOR_UNKNOWN');

  // term_state reports the resolved persistent backend and capability notes.
  const state = await env.tools.get('term_state').execute({}, exec(agent, 'c4'));
  assert.equal(state.shell, 'bash');
  assert.equal(state.persistent.mode, 'snapshot');
  assert.ok(Array.isArray(state.notes));
  assert.equal(state.reusable.persistent_shell, null);
  assert.equal(state.reusable.terminal_sessions, 0);
  assert.match(state.reusable.note, /No persistent shell is active/);

  // term_session (registered by ctx.inject) dispatches to the terminal service.
  const opened = await env.tools.get('term_session').execute({ action: 'open', type: 'shell', name: 'demo' }, exec(agent, 'c5'));
  assert.equal(opened.action, 'open');
  assert.equal(opened.session.sessionId, 't-1');
  const listed = await env.tools.get('term_session').execute({ action: 'list' }, exec(agent, 'c6'));
  assert.equal(listed.action, 'list');
  const sent = await env.tools.get('term_session').execute({ action: 'send', sessionId: 't-1', text: '3 + 3' }, exec(agent, 'c7'));
  assert.equal(sent.action, 'send');
  assert.equal(sent.kind, 'foreground');
  const sig = await env.tools.get('term_session').execute({ action: 'signal', sessionId: 't-1', signal: 'SIGINT' }, exec(agent, 'c8'));
  assert.deepEqual(sig, { action: 'signal', signal: 'SIGINT', delivered: true, targetPgid: 4242 });
  const closed = await env.tools.get('term_session').execute({ action: 'close', sessionId: 't-1' }, exec(agent, 'c9'));
  assert.equal(closed.action, 'close');
  assert.ok(terminals.calls.some(([kind]) => kind === 'kill'));

  // A send whose host promise rejects keeps a coded host error; an uncoded
  // rejection maps to the generic terminal error.
  terminals.startSend = () => ({ done: Promise.reject(Object.assign(new Error('terminal gone'), { code: 'TERMINAL_UNKNOWN' })), readOutput: () => ({ delta: '', truncated: false }) });
  const failed = await env.tools.get('term_session').execute({ action: 'send', sessionId: 't-1', text: 'again' }, exec(agent, 'c11')).catch((error) => error);
  assert.equal(failed.code, 'TERMINAL_UNKNOWN');
  terminals.startSend = () => ({ done: Promise.reject(new Error('terminal busy')), readOutput: () => ({ delta: '', truncated: false }) });
  const wrapped = await env.tools.get('term_session').execute({ action: 'send', sessionId: 't-1', text: 'again' }, exec(agent, 'c12')).catch((error) => error);
  assert.equal(wrapped.code, 'TERMINAL_OPERATION_FAILED');

  // An already-aborted call fails before any host work; a send in flight is
  // aborted only once the host operation settles (executor cancellation).
  const pre = new AbortController();
  pre.abort(new Error('user cancelled'));
  const preAborted = await env.tools.get('term_session').execute({ action: 'send', sessionId: 't-1', text: 'wait' }, exec(agent, 'c13', pre.signal)).catch((error) => error);
  assert.equal(preAborted.code, 'ABORTED');
  const controller = new AbortController();
  let settle;
  terminals.startSend = () => ({
    done: new Promise((resolve) => { settle = resolve; }),
    readOutput: () => ({ delta: '', truncated: false }),
    cancel: () => {},
  });
  const sending = env.tools.get('term_session').execute({ action: 'send', sessionId: 't-1', text: 'wait' }, exec(agent, 'c14', controller.signal));
  controller.abort(new Error('user cancelled'));
  settle({ viewport: '', waitReason: 'stdin_read', sessionStatus: { kind: 'running' }, truncated: false });
  const inFlight = await sending.catch((error) => error);
  assert.equal(inFlight.code, 'ABORTED');

  fiber.dispose();
  assert.deepEqual([...env.tools.keys()].sort(), ['bash', 'pwsh']);
});

test('M8b: invalid args, unknown cursor and abort keep their stable codes; term_session absent without terminals', async () => {
  const env = makeEnv();
  env.mount('shell', makeShell());
  const agent = env.makeAgent('codes');
  env.addAgent(agent);
  const fiber = env.install({});
  const invalid = await env.tools.get('term_run').execute({ description: 'too short', command: 'echo x' }, exec(agent, 'c1')).catch((e) => e);
  assert.equal(invalid.code, 'INVALID_ARGS');
  const missing = await env.tools.get('term_output').execute({ cursor: 'nope' }, exec(agent, 'c2')).catch((e) => e);
  assert.equal(missing.code, 'CURSOR_UNKNOWN');
  const aborted = new AbortController();
  aborted.abort(new Error('user cancelled'));
  const cancel = await env.tools.get('term_run').execute({ description, command: 'echo x' }, exec(agent, 'c3', aborted.signal)).catch((e) => e);
  assert.equal(cancel.code, 'ABORTED');
  // term_session is not registered without a terminal service.
  assert.equal(env.tools.has('term_session'), false);
  fiber.dispose();
});

test('M8c: apply() fails loud when enableSessions is "always" and no terminal service is composed', () => {
  const env = makeEnv();
  env.mount('shell', makeShell());
  assert.throws(() => env.install({ enableSessions: 'always' }), /enableSessions is "always"/);
});
