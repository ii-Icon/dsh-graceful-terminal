import test from 'node:test';
import assert from 'node:assert/strict';

import { changesPersistentState, planPersistentCommand } from '../src/persistent-plan.js';

test('stateless commands use the snapshot fast path', () => {
  for (const command of [
    'Get-Location',
    'pwd',
    'ls -la',
    'node -e "console.log(1)"',
    'git status --short',
    'echo hello',
    'cat README.md | head -5',
    'python -c "print(1)"',
  ]) {
    assert.equal(changesPersistentState(command), false, command);
    assert.equal(planPersistentCommand(command), 'snapshot', command);
  }
});

test('state-changing commands are classified', () => {
  assert.equal(planPersistentCommand('cd /tmp'), 'pty');
  assert.equal(planPersistentCommand('Set-Location C:\\tmp'), 'pty');
  assert.equal(planPersistentCommand('export FOO=bar'), 'pty');
  assert.equal(planPersistentCommand('$env:FOO = "bar"'), 'pty');
  assert.equal(planPersistentCommand('FOO=bar'), 'pty');
  assert.equal(planPersistentCommand('pushd /tmp'), 'pty');
  assert.equal(planPersistentCommand('echo "unclosed'), 'pty');
  assert.equal(planPersistentCommand('cat <<EOF\nhi\nEOF'), 'pty');
});

test('functions, aliases and sourcing need the PTY', () => {
  assert.equal(planPersistentCommand('function greet() { echo hi }'), 'pty-only');
  assert.equal(planPersistentCommand('greet() { echo hi; }'), 'pty-only');
  assert.equal(planPersistentCommand('alias ll="ls -la"'), 'pty-only');
  assert.equal(planPersistentCommand('source ./env.sh'), 'pty-only');
  assert.equal(planPersistentCommand('. ./env.sh'), 'pty-only');
});

test('empty commands are treated as stateless', () => {
  assert.equal(changesPersistentState(''), false);
  assert.equal(planPersistentCommand('   '), 'snapshot');
});
