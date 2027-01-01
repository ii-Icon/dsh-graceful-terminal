import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { presentMeta } from '../src/tools.js';
import { presentRunCall, presentRunResult, renderOutputPage, renderRunResult, renderState, terminalStatusMeta } from '../src/render.js';

const encoder = new TextEncoder();
const byteLen = (text) => encoder.encode(text).length;

function foreground(overrides = {}) {
  return {
    kind: 'foreground',
    ok: true,
    exit_code: 0,
    signal: null,
    timed_out: false,
    killed: false,
    duration_ms: 312,
    shell: 'bash',
    language: 'shell',
    cwd: '/work/project',
    timeout_ms: 120000,
    stdout: { text: 'hello\n', bytes: 6, truncated: false, cursor: null, spill_path: null },
    stderr: { text: '', bytes: 0, truncated: false, cursor: null, spill_path: null },
    ...overrides,
  };
}

test('renderRunResult starts with the structured headline and no duplicate exit marker', () => {
  const text = renderRunResult(foreground());
  assert.equal(
    text,
    ['bash · cwd /work/project · timeout 120000ms', 'ok', 'exit code 0', '312ms', 'hello'].join('\n'),
  );
  assert.doesNotMatch(text, /\[exit code: \d+\]/);
});

test('renderRunResult uses the script headline for inline scripts', () => {
  const text = renderRunResult(foreground({ language: 'python', stdout: { text: '2\n', bytes: 2, truncated: false, cursor: null, spill_path: null } }));
  assert.ok(text.startsWith('python script on bash · cwd /work/project · timeout 120000ms'));
});

test('renderRunResult marks failure, signals, timeout and sandbox denial', () => {
  const failed = foreground({ ok: false, exit_code: 127, signal: 'SIGKILL', timed_out: true, killed: true, sandbox: { mode: 'read-only', denied: true }, stderr: { text: 'boom\n', bytes: 5, truncated: false, cursor: null, spill_path: null } });
  const text = renderRunResult(failed);
  assert.match(text, /^failed$/m);
  assert.match(text, /^signal SIGKILL$/m);
  assert.match(text, /^timed out after 120000ms$/m);
  assert.match(text, /^killed by on_timeout$/m);
  assert.match(text, /^sandbox: file access denied under read-only mode$/m);
  assert.match(text, /^\[stderr\]\nboom$/m);
});

test('renderRunResult reports truncation with spill path and cursor', () => {
  const text = renderRunResult(foreground({
    stdout: { text: 'partial', bytes: 7, truncated: true, cursor: 'c1-abc', spill_path: 'C:\\spill\\out.log' },
  }));
  assert.match(text, /^\[stdout truncated: 7 bytes shown so far; full output: C:\\spill\\out\.log; call term_output with cursor "c1-abc" for more\]$/m);
});

test('renderRunResult carries the escalation hint on a denial only when escalation is advertised', () => {
  const denied = foreground({ ok: false, exit_code: 1, sandbox: { mode: 'read-only', denied: true } });
  const hinted = renderRunResult(denied, { escalationAdvertised: true });
  assert.match(hinted, /^sandbox: file access denied under read-only mode$/m);
  assert.match(hinted, /^\[sandbox: escalation available — retry this exact command once with sandbox_permissions \(the narrowest wider mode that suffices\) \+ justification; the approval prompt asks the user\]$/m);
  const plain = renderRunResult(denied);
  assert.doesNotMatch(plain, /escalation available/);
});

test('renderRunResult reports the background and promoted kinds', () => {
  const bg = renderRunResult({ kind: 'background', ok: false, exit_code: null, signal: null, timed_out: false, killed: false, duration_ms: 0, shell: 'pwsh', language: 'shell', cwd: 'C:\\w', timeout_ms: 1000, job_id: 'term_run-abc', note: 'use job_output with job_id "term_run-abc" to read output and job_kill to stop it' });
  assert.match(bg, /^background job term_run-abc: use job_output/m);
  const promoted = renderRunResult({
    kind: 'promoted', ok: false, exit_code: null, signal: null, timed_out: true, killed: false, duration_ms: 1000, shell: 'bash', language: 'shell', cwd: '/w', timeout_ms: 1000, job_id: 'term_run-def',
    stdout: { text: 'tick\n', bytes: 5, truncated: false, cursor: null, spill_path: null },
    stderr: { text: '', bytes: 0, truncated: false, cursor: null, spill_path: null },
  });
  assert.match(promoted, /^still running; moved to background job term_run-def$/m);
  assert.match(promoted, /^tick$/m);
});

test('renderOutputPage ends with the end marker or the next cursor', () => {
  assert.equal(renderOutputPage({ text: 'abc', bytes: 3, cursor: null, done: true }), 'abc\n[end of output; 3 bytes in this page]');
  assert.equal(renderOutputPage({ text: 'abc\n', bytes: 4, cursor: 'c2-zz', done: false }), 'abc\n[4 bytes in this page; next cursor "c2-zz"]');
});

test('renderState lists jobs, terminals and variable names only', () => {
  const text = renderState({
    shell: 'bash',
    session_cwd: '/w',
    jobs: [{ job_id: 'term_run-1', kind: 'term_run', status: 'running', detail: '2s' }],
    terminals: [{ session_id: 't1', name: null, type: 'bash', status: 'running', control: 'agent' }],
    env: { dsh: [{ name: 'DSH_HOME' }, { name: 'DSH_SESSION_ID' }], session: ['DSH_SESSION_ID'] },
    notes: ['background job registry is not loaded'],
  });
  assert.equal(
    text,
    [
      'shell: bash',
      'session cwd: /w',
      'jobs: ',
      '- term_run-1 [term_run] running (2s)',
      'terminals: ',
      '- t1 [bash] running (agent)',
      'DSH_* names: DSH_HOME, DSH_SESSION_ID',
      'session names: DSH_SESSION_ID',
      'background job registry is not loaded',
    ].join('\n'),
  );
  assert.doesNotMatch(text, /secret/i);
});

test('presentRunCall and presentRunResult pick cards from the result kind', () => {
  assert.deepEqual(presentRunCall({ command: 'echo hi', description: 'Print a greeting', language: 'shell' }), {
    card: 'terminal', title: 'echo hi', description: 'Print a greeting',
  });
  assert.equal(presentRunCall({ language: 'python', script: 'x' }).title, 'python script');
  assert.equal(presentRunCall({ command: 'sleep 1', run_in_background: true, language: 'shell' }).card, 'generic');
  const content = [{ type: 'text', text: renderRunResult(foreground()) }];
  assert.deepEqual(presentRunResult({}, { content, value: foreground(), isError: false }), {
    card: 'terminal', output: 'hello', exitCode: 0,
  });
  const failed = foreground({
    ok: false, exit_code: 3, signal: 'SIGTERM', timed_out: true, killed: true,
    stdout: { text: 'oops\n', bytes: 5, truncated: false, cursor: null, spill_path: null },
  });
  assert.deepEqual(
    presentRunResult({}, { content: [{ type: 'text', text: renderRunResult(failed) }], value: failed, isError: false }),
    {
      card: 'terminal',
      output: 'timed out after 120000ms\nkilled by on_timeout\noops',
      signal: 'SIGTERM',
    },
  );
  const denied = foreground({
    ok: false, exit_code: 1, timed_out: false, killed: false,
    stdout: { text: '', bytes: 0, truncated: false, cursor: null, spill_path: null },
    sandbox: { mode: 'workspace-write', denied: true },
  });
  assert.equal(
    presentRunResult({}, { content: [{ type: 'text', text: renderRunResult(denied) }], value: denied, isError: false }).output,
    'sandbox: file access denied under workspace-write mode',
  );
  const generic = presentRunResult({}, { content, value: foreground({ kind: 'promoted' }), isError: false });
  assert.equal(generic.card, 'generic');
  assert.match(generic.content[0].text, /^```console\nbash · cwd/);
  assert.equal(presentRunResult({}, { content, value: foreground(), isError: true }).card, 'generic');
  assert.deepEqual(
    presentRunResult({}, { content: [{ type: 'text', text: 'bash · cwd /w · timeout 1ms\nok\nexit code 0' }], value: undefined, isError: false }),
    { card: 'generic', content: [{ type: 'text', text: '```console\nbash · cwd /w · timeout 1ms\nok\nexit code 0\n```' }] },
  );
});

test('presentMeta exports only stable whitelisted fields', () => {
  const full = foreground({ sandbox: { mode: 'workspace-write', denied: false }, job_id: 'term_run-x' });
  const meta = presentMeta(full);
  assert.deepEqual(meta, {
    schema: 1,
    kind: 'foreground',
    ok: true,
    exit_code: 0,
    signal: null,
    timed_out: false,
    killed: false,
    duration_ms: 312,
    shell: 'bash',
    language: 'shell',
    cwd: '/work/project',
    timeout_ms: 120000,
    headline: 'bash · cwd /work/project · timeout 120000ms',
    stdout: { bytes: 6, truncated: false },
    stderr: { bytes: 0, truncated: false },
    sandbox_denied: false,
    job_id: 'term_run-x',
  });
  assert.equal('cursor' in meta, false);
  assert.equal('spill_path' in meta, false);
  assert.equal('text' in meta, false);
  assert.equal('truncated' in meta, false);
  const truncated = presentMeta(foreground({ stdout: { text: 'abc', bytes: 3, truncated: true, cursor: 'c1-x', spill_path: null } }));
  assert.equal(truncated.truncated, true);
  assert.equal(truncated.stdout.truncated, true);
  const advertised = presentMeta(full, true);
  assert.equal(advertised.escalation_available, true);
  assert.equal('escalation_available' in meta, false);
});

test('terminalStatusMeta flattens term_state facts and the latest run badge', () => {
  const state = {
    shell: 'bash',
    session_cwd: '/work',
    persistent: { enabled: true, shell: { session_id: 't-1', cwd: '/work' } },
    jobs: [{ job_id: 'term_run-1', kind: 'term_run', status: 'running', detail: '2s' }],
    terminals: [{ session_id: 't-2', name: 'gdb', type: 'shell', status: 'running', control: 'agent' }],
    env: { dsh: [{ name: 'DSH_HOME' }, { name: 'DSH_SESSION_ID' }], session: ['DSH_SESSION_ID'] },
    notes: ['a note'],
  };
  const runs = [
    presentMeta(foreground()),
    presentMeta(foreground({ ok: false, exit_code: 3, duration_ms: 45, persistent: true, reset: true, stdout: { text: 'x', bytes: 1, truncated: true, cursor: null, spill_path: null } })),
  ];
  assert.deepEqual(terminalStatusMeta(state, runs), {
    schema: 1,
    shell: 'bash',
    session_cwd: '/work',
    persistent: { enabled: true, mode: null, session_id: 't-1', cwd: '/work' },
    jobs: [{ job_id: 'term_run-1', kind: 'term_run', status: 'running', detail: '2s' }],
    terminals: [{ session_id: 't-2', name: 'gdb', type: 'shell', status: 'running', control: 'agent' }],
    env: { dsh: ['DSH_HOME', 'DSH_SESSION_ID'], session: ['DSH_SESSION_ID'] },
    reusable: {
      persistent_shell: 't-1',
      terminal_sessions: 1,
      note: 'A persistent shell is active (t-1); term_run with persist: true reuses its cwd and exported variables. 1 terminal session is open; continue in them with terminal_send and terminal_read.',
    },
    run: {
      kind: 'foreground', ok: false, exit_code: 3, signal: null, timed_out: false, killed: false, duration_ms: 45,
      cwd: '/work/project', persistent: true, mode: null, reset: true, stdout_truncated: true, stderr_truncated: false,
    },
  });
  const empty = terminalStatusMeta({ shell: null, session_cwd: null, persistent: { enabled: false, shell: null }, jobs: [], terminals: [], env: { dsh: [], session: [] }, notes: [] }, []);
  assert.deepEqual(empty.persistent, { enabled: false, mode: null, session_id: null, cwd: null });
  assert.equal(empty.run, null);
  assert.deepEqual(empty.env, { dsh: [], session: [] });
  assert.equal('notes' in empty, false);
});

test('presentRunCall marks persist runs and presentMeta carries no text bodies', () => {
  assert.deepEqual(presentRunCall({ command: 'cd /w', description: 'Change dir', language: 'shell', persist: true }), {
    card: 'terminal', title: 'cd /w', description: 'Change dir', persist: true,
  });
  const meta = presentMeta(foreground({ persistent: true }));
  assert.equal(meta.persistent, true);
  assert.equal(meta.headline, 'bash · cwd /work/project · timeout 120000ms');
});

test('every shipped JS module is ESM and imports no host package at runtime', () => {
  const dir = new URL('../src/', import.meta.url);
  rails: for (const file of ['index.js', 'tools.js', 'sessions.js', 'shell.js', 'jobs.js', 'runtime.js', 'scripts.js', 'config.js', 'errors.js', 'pages.js', 'render.js', 'utf8.js']) {
    const source = readFileSync(new URL(file, dir), 'utf8');
    const imports = [...source.matchAll(/^\s*import\s+(?:[\s\S]*?\sfrom\s+)?['"]([^'"]+)['"]/gm)].map((m) => m[1]);
    for (const specifier of imports) {
      assert.ok(specifier.startsWith('./'), `${file} imports ${specifier}`);
    }
    assert.doesNotMatch(source, /require\(/, file);
    assert.equal(byteLen(source) > 0, true);
    continue rails;
  }
});
