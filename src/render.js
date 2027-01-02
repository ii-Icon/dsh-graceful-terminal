/**
 * Model-facing text and call/result cards for the terminal tools. Everything
 * here is pure and deterministic so recorded calls replay to the same cards.
 * @module dsh-graceful-terminal/render
 */

import { STATUS_META_VERSION } from './contract.js';

/**
 * @param {object} result a canonical TermRunResult.
 * @returns {string} the first line of a term_run result.
 */
export function runHeadline(result) {
  const subject = result.language === 'shell' ? result.shell : `${result.language} script on ${result.shell}`;
  return `${subject} · cwd ${result.cwd} · timeout ${result.timeout_ms}ms`;
}

/**
 * The same-turn escalation hint that rides a sandbox denial when the
 * composition advertises the escalation fields (`dsh-sandbox` vocabulary).
 * @returns {string} the hint marker line.
 */
export function escalationHintMarker() {
  return '[sandbox: escalation available — retry this exact command once with sandbox_permissions (the narrowest wider mode that suffices) + justification; the approval prompt asks the user]';
}

/**
 * @param {object} result a canonical TermRunResult.
 * @param {{ escalationAdvertised?: boolean }} [options] composition facts that
 *   decide whether a denial carries the same-turn escalation hint.
 * @returns {string[]} marker lines describing the outcome.
 */
export function outcomeLines(result, options = {}) {
  const lines = [];
  if (result.kind === 'background') {
    lines.push(`background job ${result.job_id}: ${result.note ?? 'running'}`);
    return lines;
  }
  lines.push(result.ok ? 'ok' : 'failed');
  if (result.exit_code !== null && result.exit_code !== undefined) lines.push(`exit code ${result.exit_code}`);
  if (result.signal) lines.push(`signal ${result.signal}`);
  if (result.timed_out) lines.push(`timed out after ${result.timeout_ms}ms`);
  if (result.killed) lines.push('killed by on_timeout');
  lines.push(`${result.duration_ms}ms`);
  if (result.kind === 'promoted') {
    lines.push(`still running; moved to background job ${result.job_id}`);
  }
  if (result.persistent === true) lines.push('persistent shell');
  if (result.mode === 'snapshot') lines.push('persistent mode: snapshot (cwd and exported variables persist; no interactive programs)');
  if (result.reset === true) lines.push('shell reset: ' + (result.reset_reason ?? 'persistent shell was reset') + ' — the next persist call starts fresh');
  if (result.sandbox?.denied) {
    lines.push(`sandbox: file access denied under ${result.sandbox.mode} mode`);
    if (options.escalationAdvertised === true) lines.push(escalationHintMarker());
  }
  return lines;
}

/**
 * @param {import('./utf8.js').OutputChunk | undefined} chunk stdout or stderr chunk.
 * @param {string} label stream label.
 * @returns {string[]} body lines for the stream.
 */
export function streamLines(chunk, label) {
  if (chunk === undefined) return [];
  const lines = [];
  if (chunk.text.length > 0) lines.push(chunk.text.endsWith('\n') ? chunk.text.slice(0, -1) : chunk.text);
  if (chunk.truncated) {
    const spill = chunk.spill_path ? `; full output: ${chunk.spill_path}` : '';
    const next = chunk.cursor ? `; call term_output with cursor "${chunk.cursor}" for more` : '';
    const shown = chunk.cursor ? `${chunk.bytes} bytes shown so far` : 'page shown';
    lines.push(`[${label} truncated: ${shown}${spill}${next}]`);
  }
  return lines;
}

/**
 * Render a term_run result as model-facing text.
 * @param {object} result canonical TermRunResult.
 * @param {{ escalationAdvertised?: boolean }} [options] whether the composition advertised escalation.
 * @returns {string} the result text.
 */
export function renderRunResult(result, options = {}) {
  const lines = [runHeadline(result), ...outcomeLines(result, options)];
  if (result.note && result.kind !== 'background') lines.push(result.note);
  for (const line of streamLines(result.stdout, 'stdout')) lines.push(line);
  if (result.stderr && result.stderr.bytes > 0) lines.push('[stderr]', ...streamLines(result.stderr, 'stderr'));
  return lines.join('\n');
}

/**
 * Render one term_output page as model-facing text.
 * @param {{ text: string, bytes: number, cursor: string | null, done: boolean }} page the page.
 * @returns {string} the page text.
 */
export function renderOutputPage(page) {
  const lines = [];
  if (page.text.length > 0) lines.push(page.text.endsWith('\n') ? page.text.slice(0, -1) : page.text);
  lines.push(page.done ? `[end of output; ${page.bytes} bytes in this page]` : `[${page.bytes} bytes in this page; next cursor "${page.cursor}"]`);
  return lines.join('\n');
}

/**
 * Render term_state as model-facing text.
 * @param {object} value a state snapshot.
 * @returns {string} the snapshot text.
 */
export function renderState(value) {
  const lines = [`shell: ${value.shell ?? '(none)'}`, `session cwd: ${value.session_cwd ?? '(none)'}`];
  if (value.persistent !== undefined) {
    const shellText = value.persistent.shell === null ? '(none)' : value.persistent.shell.session_id + ' cwd ' + value.persistent.shell.cwd;
    const modeText = typeof value.persistent.mode === 'string' ? ` (${value.persistent.mode})` : '';
    lines.push('persistent shell: ' + (value.persistent.enabled ? 'enabled' : 'disabled') + modeText + '; ' + shellText);
  }
  lines.push(`jobs: ${value.jobs.length === 0 ? '(none)' : ''}`);
  for (const job of value.jobs) {
    lines.push(`- ${job.job_id} [${job.kind}] ${job.status}${job.detail ? ` (${job.detail})` : ''}`);
  }
  lines.push(`terminals: ${value.terminals.length === 0 ? '(none)' : ''}`);
  for (const terminal of value.terminals) {
    lines.push(`- ${terminal.session_id} [${terminal.name ?? terminal.type}] ${terminal.status}${terminal.control ? ` (${terminal.control})` : ''}`);
  }
  const names = (list) => (list.length === 0 ? '(none)' : list.map((item) => (typeof item === 'string' ? item : item.name)).join(', '));
  lines.push(`DSH_* names: ${names(value.env.dsh)}`);
  lines.push(`session names: ${names(value.env.session)}`);
  for (const note of value.notes) lines.push(note);
  return lines.join('\n');
}

/**
 * Card for a term_run call. Background runs take the generic card because
 * the terminal card has no background variant; foreground runs use the
 * terminal card with the command as its title.
 * @param {object} args validated arguments.
 * @returns {object} a terminal or generic call view.
 */
export function presentRunCall(args) {
  const title = args.language && args.language !== 'shell' ? `${args.language} script` : (args.command ?? '');
  const clipped = title.length > 200 ? `${title.slice(0, 197)}...` : title;
  if (args.run_in_background === true) {
    return { card: 'generic', title: clipped, kind: 'execute', rawInput: title };
  }
  if (args.persist === true) {
    return {
      card: 'terminal',
      title: clipped,
      description: args.description,
      ...(args.workdir !== undefined ? { cwd: args.workdir } : {}),
      persist: true,
    };
  }
  return {
    card: 'terminal',
    title: clipped,
    description: args.description,
    ...(args.workdir !== undefined ? { cwd: args.workdir } : {}),
  };
}

/**
 * Card for a term_run result: the terminal card for foreground results,
 * a generic fenced card for background, promoted, and error results.
 *
 * The terminal card carries the exit-status pill the shell tools show: the
 * structured value supplies `exitCode`/`signal`, and the body strips our own
 * headline and status lines so the card does not repeat them.
 * @param {object} args validated arguments.
 * @param {{ content: Array<{ type: string, text?: string }>, value: object | undefined, isError: boolean }} result the tool result.
 * @returns {object} a terminal or generic result view.
 */
export function presentRunResult(_args, result) {
  const value = result.value;
  if (result.isError || value === undefined) {
    return { card: 'generic', content: [{ type: 'text', text: fenced(firstText(result)) }] };
  }
  if (value.kind === 'promoted') {
    return { card: 'generic', content: [{ type: 'text', text: fenced(firstText(result)) }] };
  }
  if (value.kind === 'background') {
    // Background starts are a running job: the terminal card shows the job
    // id as a running badge instead of an exit status.
    const output = terminalOutput(firstText(result), value);
    return { card: 'terminal', output, background: true };
  }
  const output = terminalOutput(firstText(result), value);
  if (value.signal) return { card: 'terminal', output, signal: value.signal };
  const exitCode = value.exit_code === null || value.exit_code === undefined ? 0 : value.exit_code;
  return { card: 'terminal', output, exitCode };
}

/**
 * Read-only facts for the terminal status panel: what the session knows
 * about its terminal environment plus the runtime badge of the newest
 * settled term_run. Fields are JSON-compatible and derived from the tool's
 * persisted result metadata (no text bodies, cursors, or spill paths).
 * @param {object} state a term_state snapshot (see createStateTool).
 * @param {object[]} [runs] persisted term_run presentation metadata, oldest first.
 * @returns {object} JSON-compatible status facts.
 */
export function terminalStatusMeta(state, runs = []) {
  const value = state !== null && typeof state === 'object' ? state : {};
  const persistent = value.persistent !== null && typeof value.persistent === 'object' ? value.persistent : undefined;
  const shell = persistent?.shell;
  const jobs = Array.isArray(value.jobs) ? value.jobs : [];
  const terminals = Array.isArray(value.terminals) ? value.terminals : [];
  const env = value.env !== null && typeof value.env === 'object' ? value.env : {};
  const dsh = Array.isArray(env.dsh) ? env.dsh : [];
  const session = Array.isArray(env.session) ? env.session : [];
  const list = Array.isArray(runs) ? runs : [];
  const lastRun = list.length === 0 ? undefined : list[list.length - 1];
  const run = lastRun !== null && typeof lastRun === 'object'
    ? {
      kind: typeof lastRun.kind === 'string' ? lastRun.kind : 'foreground',
      ok: lastRun.ok === true,
      exit_code: typeof lastRun.exit_code === 'number' ? lastRun.exit_code : null,
      signal: typeof lastRun.signal === 'string' ? lastRun.signal : null,
      timed_out: lastRun.timed_out === true,
      killed: lastRun.killed === true,
      duration_ms: typeof lastRun.duration_ms === 'number' ? lastRun.duration_ms : 0,
      cwd: typeof lastRun.cwd === 'string' ? lastRun.cwd : null,
      persistent: lastRun.persistent === true,
      mode: typeof lastRun.mode === 'string' ? lastRun.mode : null,
      reset: lastRun.reset === true,
      stdout_truncated: lastRun.stdout?.truncated === true,
      stderr_truncated: lastRun.stderr?.truncated === true,
    }
    : null;
  return {
    schema: STATUS_META_VERSION,
    shell: typeof value.shell === 'string' ? value.shell : null,
    session_cwd: typeof value.session_cwd === 'string' ? value.session_cwd : null,
    persistent: {
      enabled: persistent?.enabled === true,
      mode: typeof persistent?.mode === 'string' ? persistent.mode : null,
      session_id: typeof shell === 'object' && shell !== null && typeof shell.session_id === 'string' ? shell.session_id : null,
      cwd: typeof shell === 'object' && shell !== null && typeof shell.cwd === 'string' ? shell.cwd : null,
    },
    jobs: jobs
      .filter((job) => job !== null && typeof job === 'object')
      .map((job) => ({
        job_id: typeof job.job_id === 'string' ? job.job_id : '',
        kind: typeof job.kind === 'string' ? job.kind : '',
        status: typeof job.status === 'string' ? job.status : '',
        ...(typeof job.detail === 'string' ? { detail: job.detail } : {}),
      })),
    terminals: terminals
      .filter((terminal) => terminal !== null && typeof terminal === 'object')
      .map((terminal) => ({
        session_id: typeof terminal.session_id === 'string' ? terminal.session_id : '',
        name: typeof terminal.name === 'string' ? terminal.name : null,
        type: typeof terminal.type === 'string' ? terminal.type : '',
        status: typeof terminal.status === 'string' ? terminal.status : '',
        ...(typeof terminal.cwd === 'string' ? { cwd: terminal.cwd } : {}),
        control: typeof terminal.control === 'string' ? terminal.control : null,
      })),
    env: {
      dsh: dsh.filter((item) => typeof item?.name === 'string').map((item) => item.name),
      session: session.filter((item) => typeof item === 'string'),
    },
    reusable: reusableFacts(persistent, terminals),
    run,
  };
}

/**
 * What the session can already carry forward, so the model sees an existing
 * persistent shell or terminal session instead of starting a new connection.
 * `persistent.mode` on the snapshot is the effective backend; an interactive
 * shell resets on a timeout, so it does not count as reusable.
 * @param {object | undefined} persistent the snapshot's `persistent` record.
 * @param {object[]} terminals its terminal list.
 * @returns {{ persistent_shell: string | null, terminal_sessions: number, note: string }} summary.
 */
function reusableFacts(persistent, terminals) {
  const shell = persistent?.shell;
  const shellId = persistent?.enabled === true && persistent?.mode !== 'interactive'
    && shell !== null && typeof shell === 'object' && typeof shell.session_id === 'string'
    ? shell.session_id
    : null;
  const sessions = terminals.length;
  const note = shellId !== null
    ? `A persistent shell is active (${shellId}); term_run with persist: true reuses its cwd and exported variables.`
    : 'No persistent shell is active; term_run with persist: true starts one and keeps its cwd and exported variables.';
  return {
    persistent_shell: shellId,
    terminal_sessions: sessions,
    note: sessions > 0
      ? `${note} ${sessions} terminal session${sessions === 1 ? ' is' : 's are'} open; continue in them with terminal_send and terminal_read.`
      : note,
  };
}

/**
 * Strip the headline and the status lines that the terminal card shows as
 * its header and exit pill, keeping output, timeout and sandbox notices.
 * @param {string} text the rendered term_run result text.
 * @param {object} value the canonical TermRunResult.
 * @returns {string} the card body.
 */
function terminalOutput(text, value) {
  const lines = text.split('\n');
  if (lines[0] === runHeadline(value)) lines.shift();
  const strip = new Set();
  strip.add(value.ok ? 'ok' : 'failed');
  if (value.exit_code !== null && value.exit_code !== undefined) strip.add(`exit code ${value.exit_code}`);
  if (value.signal) strip.add(`signal ${value.signal}`);
  strip.add(`${value.duration_ms}ms`);
  if (value.persistent === true) strip.add('persistent shell');
  if (value.reset === true) strip.add('shell reset: ' + (value.reset_reason ?? 'persistent shell was reset') + ' — the next persist call starts fresh');
  return lines.filter((line) => !strip.has(line)).join('\n');
}

/**
 * @param {object} result tool result.
 * @returns {string} single text block content or empty.
 */
function firstText(result) {
  return result.content.filter((b) => b.type === 'text').map((b) => b.text ?? '').join('\n');
}

/**
 * @param {string} text text to fence.
 * @returns {string} a console code fence (generic card renders Markdown).
 */
function fenced(text) {
  return '```console\n' + text.trimEnd() + '\n```';
}
