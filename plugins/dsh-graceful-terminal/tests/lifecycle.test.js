import test from 'node:test';
import assert from 'node:assert/strict';

import { makeEnv, makeShell, makeTerminals } from './helpers/host-env.js';

const expected = ['term_output', 'term_run', 'term_state'];

test('F: HMR unload removes term_* tools, guide section and listeners; reinstall has no duplicate registration', () => {
  const env = makeEnv();
  env.mount('shell', makeShell());
  const agent = env.makeAgent('current');
  env.addAgent(agent);
  const fiber = env.install({});
  assert.deepEqual([...env.tools.keys()].sort(), expected);
  assert.equal(env.sections.length, 1);
  fiber.dispose();
  assert.deepEqual([...env.tools.keys()], []);
  assert.equal(env.sections.length, 0);
  assert.equal((env.listeners.get('agent/created') ?? []).length, 0);
  assert.equal((env.listeners.get('tools/change') ?? []).length, 0);
  const fiber2 = env.install({});
  assert.deepEqual([...env.tools.keys()].sort(), expected);
  assert.equal(env.sections.length, 1);
  fiber2.dispose();
  assert.deepEqual([...env.tools.keys()], []);
});

test('F2: unload with terminals and host-tool hiding restores host tools; reload re-hides; inject scope follows the service', () => {
  const env = makeEnv();
  env.mount('shell', makeShell());
  env.mount('terminals', makeTerminals());
  env.tools.register({ name: 'bash', description: 'host' });
  env.tools.register({ name: 'pwsh', description: 'host' });
  const agent = env.makeAgent('current');
  env.addAgent(agent);
  const fiber = env.install({ disableHostTools: ['bash', 'pwsh'] });
  assert.deepEqual([...env.tools.keys()].sort(), ['bash', 'pwsh', 'term_output', 'term_run', 'term_session', 'term_state']);
  assert.deepEqual(env.restrictions.get('current'), [{ deny: ['bash'] }, { deny: ['pwsh'] }]);
  assert.deepEqual(env.agentToolNames(agent).sort(), ['term_output', 'term_run', 'term_session', 'term_state']);
  fiber.dispose();
  // The plugin's own tools are gone; the host table was never modified.
  assert.deepEqual([...env.tools.keys()].sort(), ['bash', 'pwsh']);
  // The agent fiber owns the restriction effect: the plugin's unload leaves
  // the deny layers in place until the agent fiber disposes them.
  assert.deepEqual(env.restrictions.get('current'), [{ deny: ['bash'] }, { deny: ['pwsh'] }]);
  agent.dispose();
  assert.deepEqual(env.restrictions.get('current'), []);
  assert.deepEqual(env.agentToolNames(agent).sort(), ['bash', 'pwsh']);
  // Reload: the existing agent gets the deny layer again.
  const fiber2 = env.install({ disableHostTools: ['bash', 'pwsh'] });
  assert.deepEqual(env.restrictions.get('current'), [{ deny: ['bash'] }, { deny: ['pwsh'] }]);
  assert.deepEqual(env.agentToolNames(agent).sort(), ['term_output', 'term_run', 'term_session', 'term_state']);
  fiber2.dispose();
  assert.deepEqual(env.restrictions.get('current'), [{ deny: ['bash'] }, { deny: ['pwsh'] }]);
  agent.dispose();
  assert.deepEqual(env.agentToolNames(agent).sort(), ['bash', 'pwsh']);
  // Late terminal service: with terminals already composed the session tool is
  // registered at apply; the inject scope releases it when the service goes
  // away and re-registers it when the service comes back (service replacement).
  const fiber3 = env.install({});
  assert.deepEqual([...env.tools.keys()].sort(), ['bash', 'pwsh', 'term_output', 'term_run', 'term_session', 'term_state']);
  env.unmount('terminals');
  assert.deepEqual([...env.tools.keys()].sort(), ['bash', 'pwsh', 'term_output', 'term_run', 'term_state']);
  env.mount('terminals', makeTerminals());
  assert.deepEqual([...env.tools.keys()].sort(), ['bash', 'pwsh', 'term_output', 'term_run', 'term_session', 'term_state']);
  fiber3.dispose();
});

test('E: disableHostTools: [] adds no deny restrictions; host bash/pwsh stay visible alongside term_*', () => {
  const env = makeEnv();
  env.mount('shell', makeShell());
  const agent = env.makeAgent('current');
  env.addAgent(agent);
  env.tools.register({ name: 'bash', description: 'host' });
  env.tools.register({ name: 'pwsh', description: 'host' });
  const fiber = env.install({ disableHostTools: [] });
  assert.deepEqual([...env.tools.keys()].sort(), ['bash', 'pwsh', ...expected]);
  assert.equal(env.restrictions.get('current'), undefined);
  assert.deepEqual(env.agentToolNames(agent).sort(), ['bash', 'pwsh', ...expected]);
  fiber.dispose();
});

test('E2: default config does not hide host tools when present; preset standard hides them', () => {
  const env = makeEnv();
  env.mount('shell', makeShell());
  const agent = env.makeAgent('current');
  env.addAgent(agent);
  env.tools.register({ name: 'bash', description: 'host' });
  env.tools.register({ name: 'pwsh', description: 'host' });
  const fiber = env.install({});
  // The default preset does not hide host tools (V3 M4): both sets coexist.
  assert.deepEqual(env.agentToolNames(agent).sort(), ['bash', 'pwsh', ...expected]);
  fiber.dispose();
  agent.dispose();
  assert.deepEqual(env.agentToolNames(agent).sort(), ['bash', 'pwsh']);
  const fiber2 = env.install({ preset: 'standard' });
  // Existing agents are covered again when the plugin loads (HMR reload).
  assert.deepEqual(env.agentToolNames(agent).sort(), expected);
  fiber2.dispose();
  agent.dispose();
  assert.deepEqual(env.agentToolNames(agent).sort(), ['bash', 'pwsh']);
});
