import test from 'node:test';
import assert from 'node:assert/strict';

import { makeEnv, makeShell, makeTerminals } from './helpers/host-env.js';

const description = 'Run a greeting command for sanity';

function exec(agent, callId) {
  return { callId, agent, signal: new AbortController().signal };
}

test('C: escalation through the composed term_run asks the approval service and runs the approved policy once', async () => {
  const env = makeEnv();
  const shell = makeShell({ sandboxMode: 'workspace-write', result: {
    exitCode: 0,
    signal: null,
    timedOut: false,
    aborted: false,
    timeoutMs: 120000,
    stdout: { text: 'written\n', truncated: false },
    stderr: { text: '', truncated: false },
    sandbox: { mode: 'danger-full-access', denied: false },
  } });
  env.mount('shell', shell);
  env.mount('sandboxPolicy', { resolve: () => ({ mode: 'workspace-write' }) });
  const requests = [];
  env.mount('approval', { request: async (request) => { requests.push(request); return 'allowed-once'; } });
  const agent = env.makeAgent('approved');
  agent.session = { header: { id: 'approved' } };
  env.addAgent(agent);
  const fiber = env.install({});

  const run = await env.tools.get('term_run').execute(
    { description, command: 'touch /outside/file', sandbox_permissions: 'danger-full-access', justification: 'The build writes into /outside.' },
    exec(agent, 'c1'),
  );
  assert.equal(run.ok, true);
  assert.equal(run.sandbox.mode, 'danger-full-access');
  assert.equal(run.sandbox.denied, false);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].toolName, 'term_run');
  assert.equal(requests[0].agent, agent);
  assert.equal(requests[0].callId, 'c1');
  assert.match(requests[0].reason, /escalate sandbox to danger-full-access: The build writes into \/outside\./);
  assert.equal(shell.calls.length, 1);
  assert.equal(shell.calls[0].sandboxPolicy.mode, 'danger-full-access');

  // The next call runs under the standing policy again: nothing is remembered.
  const next = await env.tools.get('term_run').execute({ description, command: 'echo hi' }, exec(agent, 'c2'));
  assert.equal(next.ok, true);
  assert.equal(shell.calls[1].sandboxPolicy.mode, 'workspace-write');
  fiber.dispose();
});

test('C2: rejected, cancelled or unavailable approval leaves the command unexecuted and keeps the stable code', async () => {
  const make = (approval) => {
    const env = makeEnv();
    const shell = makeShell({ sandboxMode: 'workspace-write' });
    env.mount('shell', shell);
    env.mount('sandboxPolicy', { resolve: () => ({ mode: 'workspace-write' }) });
    if (approval !== undefined) env.mount('approval', approval);
    const agent = env.makeAgent('denied');
    agent.session = { header: { id: 'denied' } };
    env.addAgent(agent);
    const fiber = env.install({});
    return { env, shell, agent, fiber };
  };
  const args = { description, command: 'touch /outside/x', sandbox_permissions: 'danger-full-access', justification: 'Need wider access.' };

  const rejected = make({ request: async () => 'rejected' });
  const rejectedError = await rejected.env.tools.get('term_run').execute(args, exec(rejected.agent, 'c1')).catch((error) => error);
  assert.equal(rejectedError.code, 'SANDBOX_ESCALATION_REJECTED');
  assert.match(rejectedError.message, /user rejected/);
  assert.equal(rejected.shell.calls.length, 0);

  const missingApproval = make(undefined);
  const unavailableError = await missingApproval.env.tools.get('term_run').execute(args, exec(missingApproval.agent, 'c1')).catch((error) => error);
  assert.equal(unavailableError.code, 'SANDBOX_ESCALATION_UNAVAILABLE');
  assert.match(unavailableError.message, /no approval service/);
  assert.equal(missingApproval.shell.calls.length, 0);

  const gone = make({ request: async () => 'unavailable' });
  const goneError = await gone.env.tools.get('term_run').execute(args, exec(gone.agent, 'c1')).catch((error) => error);
  assert.equal(goneError.code, 'SANDBOX_ESCALATION_UNAVAILABLE');
  assert.match(goneError.message, /no approval channel/);
  assert.equal(gone.shell.calls.length, 0);

  const cancelled = make({ request: async () => 'cancelled' });
  const cancelledError = await cancelled.env.tools.get('term_run').execute(args, exec(cancelled.agent, 'c1')).catch((error) => error);
  assert.equal(cancelledError.code, 'SANDBOX_ESCALATION_CANCELLED');
  assert.equal(cancelled.shell.calls.length, 0);
});

test('C3: a composition without a confining executor advertises and accepts no escalation pair', async () => {
  const env = makeEnv();
  env.mount('shell', makeShell());
  const agent = env.makeAgent('free');
  env.addAgent(agent);
  const fiber = env.install({});
  const run = env.tools.get('term_run');
  assert.equal('sandbox_permissions' in run.parameters.properties, false);
  assert.equal('justification' in run.parameters.properties, false);
  const error = await run.execute(
    { description, command: 'echo x', sandbox_permissions: 'danger-full-access', justification: 'No confining executor here.' },
    exec(agent, 'c1'),
  ).catch((e) => e);
  assert.equal(error.code, 'INVALID_ARGS');
  assert.ok(error.violations.some((v) => v.includes('sandbox_permissions')));
  fiber.dispose();
});

test('C4: term_session and host terminals stay off the approval path; approvals only cover term_run', async () => {
  const env = makeEnv();
  env.mount('shell', makeShell({ sandboxMode: 'workspace-write' }));
  env.mount('terminals', makeTerminals());
  env.mount('sandboxPolicy', { resolve: () => ({ mode: 'workspace-write' }) });
  const requests = [];
  env.mount('approval', { request: async (request) => { requests.push(request); return 'allowed-once'; } });
  const agent = env.makeAgent('s');
  agent.session = { header: { id: 's' } };
  env.addAgent(agent);
  const fiber = env.install({});
  await env.tools.get('term_session').execute({ action: 'open', type: 'shell' }, exec(agent, 'c1'));
  await env.tools.get('term_session').execute({ action: 'send', sessionId: 't-1', text: 'echo hi' }, exec(agent, 'c2'));
  assert.equal(requests.length, 0);
  fiber.dispose();
});
