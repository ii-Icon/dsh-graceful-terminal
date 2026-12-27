import test from 'node:test';
import assert from 'node:assert/strict';

import { createPersistentRegistry, markers, startupLine } from '../src/persistent.js';
import { resolveConfig } from '../src/config.js';
import { persistentScriptCommand } from '../src/scripts.js';

function makeTerminals() {
  const calls = { spawn: [], send: [], read: [], kill: [] };
  const sessions = new Map();
  let scrollback = '';
  const terminals = {
    calls,
    sessions,
    setScrollback(text) { scrollback = text; },
    listBackends: () => ['shell'],
    spawn(_owner, request) {
      calls.spawn.push(request);
      const session = { sessionId: `t-${sessions.size + 1}`, type: request.type, cwd: '/work/project', status: { kind: 'running' } };
      sessions.set(session.sessionId, session);
      return Promise.resolve(session);
    },
    startSend(_owner, _id, request) {
      calls.send.push(request);
      if (request.text !== '' && request.text !== startupLine('bash')) {
        const start = /__DSH_GRACEFUL_START_[^ ]*__/.exec(request.text)?.[0];
        const end = /__DSH_GRACEFUL_END_[^:]*:/.exec(request.text)?.[0];
        if (start && end) scrollback = `${start}\nscript output\n${end}0\n__DSH_GRACEFUL_CWD:/work/project\n$ `;
      }
      return { done: Promise.resolve({ waitReason: 'stdin_read', sessionStatus: { kind: 'running' }, truncated: false }), cancel() {} };
    },
    read() {
      calls.read.push(true);
      const totalLines = scrollback === '' ? 0 : scrollback.split('\n').length;
      return { text: scrollback, totalLines, lineBegin: totalLines, lineEnd: totalLines, truncated: false };
    },
    kill() { calls.kill.push(true); return Promise.resolve(true); },
    list: () => [...sessions.values()],
  };
  return terminals;
}

test('PTY persistent registry runs inline scripts in the persistent shell', async () => {
  const terminals = makeTerminals();
  const registry = createPersistentRegistry(
    { logger: { info() {} }, get: (name) => (name === 'terminals' ? terminals : undefined) },
    { config: resolveConfig({}), dialect: 'bash' },
  );
  assert.equal(typeof registry.runScript, 'function');
  const result = await registry.runScript({ id: 'a' }, { language: 'python', script: 'print(1)' }, { timeoutMs: 1000, cwd: '/work/project', sessionCwd: '/work/project' }, { signal: new AbortController().signal });
  assert.equal(result.ok, true);
  assert.equal(result.language, 'python');
  assert.equal(result.stdout, 'script output');
  assert.ok(terminals.calls.send.some((request) => request.text.includes('DSH_TERM_SCRIPT_EOF')));
  assert.ok(terminals.calls.send.some((request) => request.text.includes('python')));
  await registry.dispose();
});

test('persistentScriptCommand shapes bash and pwsh commands without exiting the shell', () => {
  const bash = persistentScriptCommand('python', 'bash', 'python', 'print(1)');
  assert.match(bash, /DSH_TERM_SCRIPT_EOF/);
  assert.match(bash, /python/);
  // The interpreter's status is the last command's status; the shell itself
  // is not exited (no bare `exit` statement at top level).
  assert.doesNotMatch(bash, /;\s*exit\b/);
  assert.doesNotMatch(bash, /\nexit\b/);
  const pwsh = persistentScriptCommand('node', 'pwsh', 'node', "console.log('hi')");
  assert.match(pwsh, /Get-Command/);
  assert.match(pwsh, /node/);
  assert.doesNotMatch(pwsh, /;\s*exit\b/);
});

test('markers and startupLine stay stable for the PTY script path', () => {
  const marker = markers();
  assert.match(marker.start, /^__DSH_GRACEFUL_START_/);
  assert.match(marker.end, /^__DSH_GRACEFUL_END_/);
  assert.equal(startupLine('bash'), 'stty -echo; set +H');
});
