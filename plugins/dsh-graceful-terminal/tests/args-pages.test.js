import test from 'node:test';
import assert from 'node:assert/strict';

import { CursorUnknownError, ToolArgsError } from '../src/errors.js';
import { PageStore } from '../src/pages.js';
import { validateRunArgs } from '../src/tools.js';
import { byteLength } from '../src/utf8.js';

const description = 'Run a greeting command for sanity';

test('validateRunArgs accepts a shell command', () => {
  const { args, violations } = validateRunArgs({ description, command: 'echo hello' });
  assert.deepEqual(violations, []);
  assert.equal(args.language, 'shell');
  assert.equal(args.command, 'echo hello');
  assert.equal(args.run_in_background, false);
});

test('validateRunArgs accepts inline python and node scripts', () => {
  for (const language of ['python', 'node']) {
    const { args, violations } = validateRunArgs({ description, language, script: 'print(1)' });
    assert.deepEqual(violations, []);
    assert.equal(args.language, language);
    assert.equal(args.script, 'print(1)');
  }
});

test('validateRunArgs reports path-qualified violations', () => {
  const short = validateRunArgs({ description: 'short', command: 'x' });
  assert.equal(short.args, undefined);
  assert.ok(short.violations.some((v) => v.includes('$.description') && v.includes('5-10 words')));
  const both = validateRunArgs({ description, language: 'python', script: 'x', command: 'y' });
  assert.ok(both.violations.some((v) => v.startsWith('$.command: not allowed')));
  const missing = validateRunArgs({ description });
  assert.ok(missing.violations.some((v) => v.startsWith('$.command: required')));
  const noScript = validateRunArgs({ description, language: 'node' });
  assert.ok(noScript.violations.some((v) => v.startsWith('$.script: required')));
  const stdin = validateRunArgs({ description, language: 'python', script: 'x', stdin: 'data' });
  assert.ok(stdin.violations.some((v) => v.startsWith('$.stdin: only allowed')));
  const badEnum = validateRunArgs({ description, command: 'x', on_timeout: 'later', language: 'ruby', timeout: 0, max_bytes: 1.5, extra: true });
  assert.ok(badEnum.violations.some((v) => v.startsWith('$.on_timeout')));
  assert.ok(badEnum.violations.some((v) => v.startsWith('$.language')));
  assert.ok(badEnum.violations.some((v) => v.startsWith('$.timeout')));
  assert.ok(badEnum.violations.some((v) => v.startsWith('$.max_bytes')));
  assert.ok(badEnum.violations.some((v) => v.startsWith('$.extra: unexpected property')));
  const notObject = validateRunArgs('x');
  assert.deepEqual(notObject.violations, ['$: expected an object']);
});

test('validateRunArgs accepts escalation fields with advertised modes and rejects their misuse', () => {
  const targets = ['workspace-write', 'danger-full-access'];
  const ok = validateRunArgs({ description, command: 'echo hi', sandbox_permissions: 'danger-full-access', justification: 'Need to write outside the workspace.' }, targets);
  assert.deepEqual(ok.violations, []);
  assert.equal(ok.args.sandbox_permissions, 'danger-full-access');
  assert.equal(ok.args.justification, 'Need to write outside the workspace.');
  // Hidden when the composition advertises nothing.
  const hidden = validateRunArgs({ description, command: 'echo hi', sandbox_permissions: 'workspace-write', justification: 'x' });
  assert.ok(hidden.violations.includes('$.sandbox_permissions: not available in this composition (no sandboxing executor to escalate)'));
  // Pairing, enum and non-empty justification.
  const noJustification = validateRunArgs({ description, command: 'echo hi', sandbox_permissions: 'workspace-write' }, targets);
  assert.ok(noJustification.violations.includes('$.justification: required together with sandbox_permissions'));
  const emptyJustification = validateRunArgs({ description, command: 'echo hi', sandbox_permissions: 'workspace-write', justification: '   ' }, targets);
  assert.ok(emptyJustification.violations.includes('$.justification: expected a non-empty string'));
  const aloneJustification = validateRunArgs({ description, command: 'echo hi', justification: 'because' }, targets);
  assert.ok(aloneJustification.violations.includes('$.justification: only valid together with sandbox_permissions'));
  const badMode = validateRunArgs({ description, command: 'echo hi', sandbox_permissions: 'read-only', justification: 'x' }, targets);
  assert.ok(badMode.violations.some((v) => v.startsWith('$.sandbox_permissions: expected one of')));
});

test('ToolArgsError carries the violation list and INVALID_ARGS code', () => {
  const error = new ToolArgsError(['$.command: required']);
  assert.equal(error.code, 'INVALID_ARGS');
  assert.equal(error.name, 'ToolArgsError');
  assert.deepEqual(error.violations, ['$.command: required']);
  assert.ok(error instanceof Error);
});

test('PageStore pages by UTF-8 byte budget without splitting code points', () => {
  const store = new PageStore({ maxBytes: 1024 });
  // Three-byte code points plus ASCII so the boundary lands mid-character.
  const text = 'ab' + '你'.repeat(10) + 'z';
  const first = store.add(text, { maxBytes: 7 });
  assert.equal(first.truncated, true);
  assert.ok(first.cursor !== null);
  assert.ok(byteLength(first.text) <= 7);
  assert.equal(first.bytes, byteLength(first.text));
  let assembled = first.text;
  let cursor = first.cursor;
  let pages = 1;
  while (cursor !== null) {
    const page = store.next(cursor, 7);
    pages += 1;
    assert.ok(page.bytes <= 7);
    assembled += page.text;
    cursor = page.cursor;
    if (cursor === null) assert.equal(page.done, true);
  }
  assert.equal(assembled, text);
  assert.ok(pages > 3);
});

test('PageStore hands over one code point wider than the budget', () => {
  const store = new PageStore();
  const first = store.add('你a', { maxBytes: 2 });
  assert.equal(first.text, '你');
  assert.ok(first.cursor !== null);
  const next = store.next(first.cursor, 2);
  assert.equal(next.text, 'a');
  assert.equal(next.done, true);
});

test('PageStore answers CURSOR_UNKNOWN for consumed, stale, or cleared cursors', () => {
  const store = new PageStore();
  const first = store.add('one two three four', { maxBytes: 5 });
  assert.ok(first.cursor !== null);
  // Consume until done.
  let cursor = first.cursor;
  while (cursor !== null) cursor = store.next(cursor, 5).cursor;
  assert.throws(() => store.next(first.cursor, 5), (error) => error instanceof CursorUnknownError && error.code === 'CURSOR_UNKNOWN');
  const fresh = store.add('more output to page', { maxBytes: 4 });
  store.clear();
  assert.throws(() => store.next(fresh.cursor, 4), CursorUnknownError);
  assert.throws(() => store.next('never-issued', 4), CursorUnknownError);
});

test('PageStore evicts the oldest entries under its byte bound', () => {
  const store = new PageStore({ maxBytes: 20, maxSources: 2 });
  const first = store.add('abcdefghij', { maxBytes: 4 });
  const second = store.add('klmnopqrst', { maxBytes: 4 });
  const third = store.add('uvwxyzabcd', { maxBytes: 4 });
  assert.ok(third.cursor !== null);
  assert.throws(() => store.next(first.cursor, 4), CursorUnknownError);
  assert.doesNotThrow(() => store.next(second.cursor, 4));
});

test('PageStore marks spilled tails truncated and keeps the spill path', () => {
  const store = new PageStore();
  const chunk = store.add('tail text', { maxBytes: 100, spillPath: 'C:\\tmp\\spill.log', spilled: true });
  assert.equal(chunk.truncated, true);
  assert.equal(chunk.cursor, null);
  assert.equal(chunk.spill_path, 'C:\\tmp\\spill.log');
});
