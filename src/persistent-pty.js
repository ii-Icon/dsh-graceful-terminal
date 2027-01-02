/**
 * L2 persistent shell: one interactive shell per agent that keeps state
 * (working directory, exported variables) across `term_run(persist: true)`
 * calls. Commands are sent to the host terminal service (`ctx.terminals`) as
 * marker-delimited writes; the marker records the exit status, and the
 * terminal scrollback is captured between markers. Any timeout, abort, send
 * failure, or shell exit resets the shell and says so in the result
 * (`reset: true`, `reset_reason`), so the model never assumes state survived.
 * A command that stops at an interactive prompt returns what was printed so
 * far and points the model at `term_session`; the shell itself is kept.
 * @module dsh-graceful-terminal/persistent
 */

import { randomUUID } from 'node:crypto';

import { HarnessError, ToolAbortedError, ToolArgsError, ToolContextUnavailableError } from './errors.js';
import { mapTerminalError } from './sessions.js';
import { persistentScriptCommand } from './scripts.js';
import { executableFor } from './runtime.js';

const POLL_INTERVAL_MS = 25;
const SCROLLBACK_PAGE_LINES = 1000;

/** Message appended whenever the persistent shell is discarded. */
export const RESET_MESSAGE = 'The persistent shell was reset; the next persist call starts from the workspace with a fresh current directory and environment.';

const INTERACTIVE_NOTE = 'the command stopped at an interactive prompt (stdin read); the shell is still running with the program waiting — use term_session for interactive programs, or send input to finish';

const UNFINISHED_NOTE = 'the command finished (end marker found) but the terminal screen has not shown the shell prompt after it yet; the output shown is what was printed so far — the shell is still running';

/** Prefix of the trailing line that carries the persistent shell's working directory after the command. */
export const CWD_MARKER = '__DSH_GRACEFUL_CWD:';

/** The host may report a normal command as idle (stdin_read) before its output arrives; wait this long for the markers before treating the wait as an interactive prompt. */
const INTERACTIVE_GRACE_MS = 250;

/** How many extra grace polls wait for a half-rendered baseline before it is accepted. */
const BASELINE_RETRIES = 10;

/** How long the host may keep a write settling with stdin_read before a screen without markers counts as an interactive prompt. */
const STDIN_READ_SETTLE_MS = 1500;


/**
 * Unique start/end markers for one command. The exit status is printed right
 * after the end marker so it cannot be confused with command output.
 * @returns {{ start: string, end: string }} markers.
 */
export function markers() {
  const nonce = randomUUID();
  return {
    start: `__DSH_GRACEFUL_START_${nonce}__`,
    end: `__DSH_GRACEFUL_END_${nonce}:`,
  };
}

/**
 * Quote one string for a POSIX shell (bash/sh), supporting newlines.
 * @param {string} value raw text.
 * @returns {string} single-quoted shell word.
 */
export function quoteForBash(value) {
  return `$'${value.replaceAll('\\', '\\\\').replaceAll("'", "\\'").replaceAll('\r', '\\r').replaceAll('\n', '\\n')}'`;
}

/**
 * Quote one string for a PowerShell single-quoted literal.
 * @param {string} value raw text.
 * @returns {string} single-quoted literal with PowerShell's doubled-quote escape.
 */
export function quoteForPwsh(value) {
  return `'${value.replaceAll("'", "''")}'`;
}

/**
 * Wrap a command so its output is bracketed by the markers and its exit
 * status is printed after the end marker. The wrapper is one physical line so
 * PowerShell (PSReadLine) echoes it once and the capture strips that echo:
 * the command text is a single-quoted literal decoded with `Invoke-Expression`,
 * the markers are emitted with `Write-Output`, and the exit status prefers the
 * native `$LASTEXITCODE` and falls back to the PowerShell success flag.
 * @param {string} command shell command or PowerShell script.
 * @param {{ start: string, end: string }} marker markers.
 * @param {'bash' | 'pwsh'} dialect shell dialect of the persistent shell.
 * @returns {string} the command line to send.
 */
export function wrapPersistentCommand(command, marker, dialect) {
  if (dialect === 'pwsh') {
    const body = command
      .replaceAll('\r\n', '\n')
      .replaceAll('\r', '\n')
      .replaceAll('`', '``')
      .replaceAll('"', '`"')
      .replaceAll('$', '`$')
      .replaceAll('\n', '`' + 'n');
    return `Write-Output ${quoteForPwsh(marker.start)}; $LASTEXITCODE = $null; $__dsh_graceful_ok = $true; try { Invoke-Expression "${body}" } catch { $__dsh_graceful_ok = $false }; if ($null -ne $LASTEXITCODE) { $__dsh_graceful_status = [int]$LASTEXITCODE } else { $__dsh_graceful_status = if ($__dsh_graceful_ok) { 0 } else { 1 } }; Write-Output (${quoteForPwsh(marker.end)} + $__dsh_graceful_status); Write-Output (${quoteForPwsh(CWD_MARKER)} + (Get-Location).ProviderPath)`;
  }
  return `printf '%s\\n' ${quoteForBash(marker.start)}; eval -- ${quoteForBash(command)}; __dsh_graceful_status=$?; printf '%s%s\\n' ${quoteForBash(marker.end)} "$__dsh_graceful_status"; printf '%s%s\\n' '${CWD_MARKER}' "$PWD"`;
}

/**
 * The one-time initialization sent after the shell starts: bash turns off
 * echo and history expansion; PowerShell only clears the host progress display
 * because its prompt setup happens in the backend before the session exists.
 * @param {'bash' | 'pwsh'} dialect shell dialect of the persistent shell.
 * @returns {string} initialization line.
 */
export function startupLine(dialect) {
  return dialect === 'pwsh' ? "$ProgressPreference = 'SilentlyContinue'" : 'stty -echo; set +H';
}

const PROMPT_AFTER_CWD_RE = /^[^\r\n]*[\r\n]+[^\r\n]*[>#%$]\s*$/;

/** A trailing line that looks like a shell prompt or an interactive prompt (password, confirmation). */
const INTERACTIVE_PROMPT_RE = /(?:^|[\r\n])(?:[^\r\n]*[>#%$]\s*|.*(?:password|passphrase|confirm|continue\?|\[y\/n\]|\[Y\/n\])[^\r\n]*[:?]\s*)$/i;

/**
 * Extract the captured output and exit status between markers.
 * `complete` is false when the shell's next prompt has not been printed yet:
 * the host can report `stdin_read` right after the command finished, before
 * the prompt line lands in the scrollback. Returning the result then would
 * freeze the first call's output and drop the working directory marker.
 * @param {string} text retained scrollback.
 * @param {{ start: string, end: string }} marker markers.
 * @returns {{ text: string, incomplete: boolean, complete: boolean, exitCode: number, cwd?: string } | undefined} capture, or undefined when the end marker is missing.
 */
export function commandOutput(text, marker) {
  const end = text.lastIndexOf(marker.end);
  if (end < 0) return undefined;
  const afterEnd = text.slice(end + marker.end.length);
  const statusMatch = /^(\d+) *\r?\n?/.exec(afterEnd);
  const status = statusMatch?.[1];
  if (status === undefined) return undefined;
  // The wrapper prints the shell's working directory on the line after the
  // end marker; it is protocol output and must not reach the command's stdout.
  let cwd;
  let complete = false;
  const afterStatus = afterEnd.slice(statusMatch[0].length);
  const cwdMatch = new RegExp(`^${CWD_MARKER}([^\\r\\n]*)`).exec(afterStatus);
  if (cwdMatch !== null && cwdMatch[1].length > 0) cwd = cwdMatch[1];
  if (cwdMatch !== null) {
    // The shell prompt follows the cwd line; without it the screen was read
    // mid-flight (the host can report stdin_read before those lines render).
    complete = PROMPT_AFTER_CWD_RE.test(afterStatus.slice(cwdMatch[0].length));
  }
  const startMarker = text.lastIndexOf(marker.start, end);
  const start = startMarker < 0 ? 0 : startMarker + marker.start.length;
  const body = text.slice(start, end).replace(/^\r?\n/, '');
  return {
    text: body.replace(/(?:\r?\n)+$/, ''),
    incomplete: startMarker < 0,
    complete,
    exitCode: Number(status),
    ...(cwd !== undefined ? { cwd } : {}),
  };
}

/**
 * Extract whatever was printed between the start marker and the end of the
 * retained scrollback, for runs that did not reach the end marker.
 * @param {string} text retained scrollback.
 * @param {{ start: string, end: string }} marker markers.
 * @param {string} fallback incremental output when the start marker was dropped.
 * @param {boolean} [fallbackTruncated] whether the incremental output is incomplete.
 * @returns {{ text: string, incomplete: boolean }} partial capture.
 */
export function partialOutput(text, marker, fallback, fallbackTruncated = false) {
  const startMarker = text.lastIndexOf(marker.start);
  if (startMarker >= 0) {
    const rest = text.slice(startMarker + marker.start.length).replace(/^\r?\n/, '');
    const endMarker = rest.lastIndexOf(marker.end);
    const body = endMarker < 0 ? rest : rest.slice(0, endMarker);
    return { text: body.replace(/(?:\r?\n)+$/, ''), incomplete: false };
  }
  const fallbackStart = fallback.lastIndexOf(marker.start);
  const afterStart = fallbackStart < 0 ? fallback : fallback.slice(fallbackStart + marker.start.length).replace(/^\r?\n/, '');
  const fallbackEnd = afterStart.lastIndexOf(marker.end);
  return {
    text: (fallbackEnd < 0 ? afterStart : afterStart.slice(0, fallbackEnd)).replace(/(?:\r?\n)+$/, ''),
    incomplete: fallbackTruncated || fallbackStart < 0,
  };
}

/**
 * Read all retained scrollback pages of one session, oldest first.
 * @param {object} terminals host terminal service.
 * @param {object} owner agent.
 * @param {string} id session id.
 * @param {object} [latest] already-read newest page.
 * @returns {{ text: string, truncated: boolean }} scrollback text.
 */
export function retainedScrollback(terminals, owner, id, latest) {
  const first = latest ?? terminals.read(owner, id, { offset: 0, count: SCROLLBACK_PAGE_LINES });
  const pages = first.text.length === 0 ? [] : [first.text];
  let offset = first.lineEnd ?? 0;
  let truncated = first.truncated === true;
  while (offset < first.totalLines) {
    const page = terminals.read(owner, id, { offset, count: SCROLLBACK_PAGE_LINES });
    truncated ||= page.truncated === true;
    if (page.text.length > 0) pages.unshift(page.text);
    if (page.text.length === 0 || (page.lineEnd ?? 0) <= offset) break;
    offset = page.lineEnd;
  }
  return { text: pages.join('\n'), truncated };
}

/**
 * Wait for one poll interval.
 * @param {number} ms interval.
 * @returns {Promise<void>} resolves after the interval.
 */
function pause(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Owner-scoped registry of persistent shells. One shell per agent; commands
 * on the same agent are serialized. Disposal closes every live shell through
 * the host terminal service.
 * @param {object} ctx plugin context.
 * @param {object} options registry inputs.
 * @param {object} options.config resolved configuration.
 * @param {'bash' | 'pwsh'} options.dialect shell dialect of the persistent shell.
 * @returns {{ run: (owner: object, command: string, request: { timeoutMs: number, cwd?: string, signal?: AbortSignal }, exec: object) => Promise<object>, state: (owner: object) => object | undefined, reset: (owner: object, reason: string) => Promise<void>, dispose: () => Promise<void> }} registry.
 */
export function createPersistentRegistry(ctx, { config, dialect }) {
  const backendType = config.terminalBackendType ?? 'shell';
  /** @type {Map<object, { id: string, cwd: string, resetReason: string | null, busy: boolean, incompleteText?: string }>} */
  const shells = new Map();
  /** @type {Map<object, Promise<unknown>>} */
  const queues = new Map();
  let disposed = false;

  const close = async (owner, id, reason) => {
    if (ctx.get('terminals') === undefined) return;
    try {
      // The host kill can wait for the running command to finish; cap how
      // long a reset waits so a timed-out command is reported promptly.
      await Promise.race([
        ctx.get('terminals').kill(owner, id, reason),
        new Promise((resolve) => {
          const timer = setTimeout(resolve, 500);
          timer.unref?.();
        }),
      ]);
    } catch (error) {
      // The shell may already be gone; reset semantics do not depend on the
      // close outcome, so a close failure is logged and the record is dropped.
      ctx.logger?.info(`graceful-terminal: could not close persistent shell ${id}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const reset = async (owner, reason) => {
    const record = shells.get(owner);
    if (record === undefined) return;
    shells.delete(owner);
    // The host kill can wait for the running command to finish; cap the
    // wait so a timed-out command is reported promptly while unit mocks
    // still observe the kill call before the reset returns.
    await Promise.race([
      close(owner, record.id, reason),
      new Promise((resolve) => {
        const timer = setTimeout(resolve, 100);
        timer.unref?.();
      }),
    ]);
  };

  const spawn = async (owner, cwd, signal) => {
    if (ctx.get('terminals') === undefined) {
      throw new ToolContextUnavailableError('persistent shell requires the host terminal service (ctx.terminals); mount @deepseek-ai/dsh-terminal and a shell backend, or use term_run without persist');
    }
    if (ctx.get('terminals').listBackends !== undefined && !ctx.get('terminals').listBackends().includes(backendType)) {
      throw new ToolContextUnavailableError(`persistent shell requires a registered "${backendType}" terminal backend; mount one or use term_run without persist`);
    }
    let spawned;
    try {
      spawned = await ctx.get('terminals').spawn(owner, { type: backendType, ...(cwd !== undefined ? { cwd } : {}) }, signal);
    } catch (error) {
      throw mapTerminalError(error);
    }
    if (spawned.status?.kind === 'exited') {
      await close(owner, spawned.sessionId, 'persistent shell exited during startup');
      throw new HarnessError('persistent shell exited during startup', 'PERSISTENT_SHELL_START_FAILED');
    }
    // bash turns off echo and history expansion; PowerShell keeps echo (the
    // wrapper's single-line echo is stripped by commandOutput) and only quiets
    // the host progress display.
    try {
      // Let the shell prompt render once before the initial line is written
      // (otherwise the first send settles before any prompt exists).
      await pause(600);
      const init = ctx.get('terminals').startSend(owner, spawned.sessionId, { text: startupLine(dialect), submit: true, signal });
      const initResult = await init.done;
      if (initResult.sessionStatus?.kind === 'exited' || initResult.waitReason === 'timeout') {
        throw new HarnessError('persistent shell did not accept initialization', 'PERSISTENT_SHELL_START_FAILED');
      }
    } catch (error) {
      await close(owner, spawned.sessionId, 'persistent shell initialization failed');
      throw mapTerminalError(error);
    }
    shells.set(owner, { id: spawned.sessionId, cwd: spawned.cwd ?? cwd ?? '', resetReason: null, busy: false });
    return shells.get(owner);
  };

  const ensure = async (owner, cwd, signal) => {
    const existing = shells.get(owner);
    if (existing !== undefined) {
      const listed = ctx.get('terminals')?.list?.(owner)?.find((session) => session.sessionId === existing.id);
      if (listed === undefined || listed.status?.kind !== 'exited') return existing;
      // The shell exited between calls; drop it and start fresh.
      shells.delete(owner);
    }
    return spawn(owner, cwd, signal);
  };

  /**
   * Run one command in the owner's persistent shell.
   * @param {object} owner agent.
   * @param {string} command shell command.
   * @param {{ timeoutMs: number, cwd?: string, signal?: AbortSignal }} request run limits.
   * @param {object} exec tool execution context.
   * @returns {Promise<object>} canonical persistent run result fields.
   */
  const run = (owner, command, request, exec) => {
    const previous = queues.get(owner) ?? Promise.resolve();
    const next = previous.then(() => runNow(owner, command, request, exec), () => runNow(owner, command, request, exec));
    queues.set(owner, next);
    next.then(() => {
      if (queues.get(owner) === next) queues.delete(owner);
    }, () => {
      if (queues.get(owner) === next) queues.delete(owner);
    });
    return next;
  };

  const runNow = async (owner, command, request, exec) => {
    const terminals = ctx.get('terminals');
    if (terminals === undefined) {
      throw new ToolContextUnavailableError('persistent shell requires the host terminal service (ctx.terminals); mount @deepseek-ai/dsh-terminal and a shell backend, or use term_run without persist');
    }
    if (disposed) throw new HarnessError('the persistent shell registry was disposed', 'TOOL_CONTEXT_UNAVAILABLE');
    const started = Date.now();
    /** @type {{ id: string, cwd: string, resetReason: string | null, busy: boolean }} */
    let shell;
    try {
      shell = await ensure(owner, request.cwd, request.signal);
    } catch (error) {
      if (exec.signal?.aborted === true) throw new ToolAbortedError(exec.signal.reason);
      throw error;
    }
    const marker = markers();
    const wrapped = wrapPersistentCommand(command, marker, dialect);
    // PowerShell echoes the submitted line (PSReadLine) with the wrapper text
    // unchanged, so the captured body carries that echo; bash runs with echo
    // and history expansion off in startupLine. Strip only the literal wrapper
    // now, never the arbitrary echo of the command's own output.
    const echoStrip = dialect === 'pwsh' ? wrapped : undefined;
    const bodyOutput = (text) => (echoStrip === undefined ? text : text.replaceAll(echoStrip, ''));
    // The wrapper prints the shell's working directory after the end marker;
    // each result path updates shell.cwd from the parsed capture.
    // The host keeps the previous command's marker in the scrollback; an empty
    // write clears it so the new command never matches stale output.
    try {
      const cleared = terminals.startSend(owner, shell.id, { text: '', submit: false, signal: request.signal });
      await cleared.done;
    } catch (error) {
      if (exec.signal?.aborted === true) {
        await reset(owner, 'persistent shell command aborted');
        throw new ToolAbortedError(exec.signal.reason);
      }
      await reset(owner, 'persistent shell send failed');
      throw mapTerminalError(error);
    }
    const deadline = request.timeoutMs > 0 ? Date.now() + request.timeoutMs : Number.POSITIVE_INFINITY;
    const commandController = new AbortController();
    const onAbort = () => commandController.abort(request.signal?.reason);
    if (request.signal?.aborted === true) onAbort();
    else request.signal?.addEventListener('abort', onAbort, { once: true });
    // The host wait does not reject immediately when the turn is aborted
    // (its send has no usable signal in 0.2.2), so cut our own wait short as
    // soon as the user aborts the turn.
    const abortWait = () => {
      if (typeof operation?.cancel === 'function') {
        try { operation.cancel(); } catch {}
      }
      commandController.abort(new Error('persistent command aborted'));
      rejectWait?.(new Error('persistent command aborted'));
    };
    request.signal?.addEventListener('abort', abortWait, { once: true });
    let first = true;
    // The command body is only complete once the end marker, the status line,
    // the cwd line and the shell's next prompt are all in the scrollback. The
    // host can report stdin_read a few milliseconds before those lines render;
    // when that happens the first baseline read is retried instead of freezing
    // an empty/partial capture (and dropping the cwd marker).
    let baselineTries = 0;
    /** @type {object | undefined} */
    let operation;
    // The host wait does not always settle when its operation is cancelled,
    // so the deadline timer and the abort end our own wait: a wait that
    // settles after the outcome was decided is ignored.
    /** @type {((reason: Error) => void) | undefined} */
    let rejectWait;
    /** @type {NodeJS.Timeout | undefined} */
    let deadlineTimer;
    // The host wait can outlive the run (its cancel may leave the promise
    // pending, and a later rejection would otherwise be unhandled).
    const guardWait = (promise) => {
      promise.catch(() => {});
      return promise;
    };
    let fallback = '';
    let fallbackTruncated = false;
    let viewport = '';
    // The command was written on the first send; later sends are empty waits
    // that only listen for the rest of the screen (status, cwd, prompt).
    let wrote = false;
    let idlePolls = 0;
    let stdinReadSince = 0;
    // The host terminal screen is the source of truth: a command that finishes
    // within the host's prompt-silence threshold never completes a send wait,
    // so the send result carries no viewport or delta. Each poll parses the
    // markers from the terminal screen (status line required), not from the
    // send result alone.
    try {
      while (true) {
        if (exec.signal?.aborted === true) {
          await reset(owner, 'persistent shell command aborted');
          throw new ToolAbortedError(exec.signal.reason);
        }
        const timer = Number.isFinite(deadline)
          ? setTimeout(() => {
              // The send has no usable signal in 0.2.2; cancel the operation when the API allows it.
              if (typeof operation?.cancel === 'function') operation.cancel();
              else commandController.abort(new Error('persistent command deadline'));
              rejectWait?.(new Error('persistent command deadline'));
            }, Math.max(1, deadline - Date.now()))
          : undefined;
        timer?.unref?.();
        let result;
        try {
          operation = terminals.startSend(owner, shell.id, {
            text: first ? wrapped : '',
            submit: first,
            signal: commandController.signal,
          });
          first = false;
          const done = guardWait(operation.done);
          // The wait ends on its own deadline even while a polling pause runs,
          // so a shell that never settles cannot hold the run past timeout.
          result = await new Promise((resolve, reject) => {
            rejectWait = reject;
            if (Number.isFinite(deadline)) {
              deadlineTimer = setTimeout(() => reject(new Error('persistent command deadline')), Math.max(1, deadline - Date.now()));
            }
            done.then(resolve, reject);
          });
          rejectWait = undefined;
          clearTimeout(deadlineTimer);
          deadlineTimer = undefined;
          if (result.waitReason === 'stdin_read' && stdinReadSince === 0) stdinReadSince = Date.now();
        } catch (error) {
          if (exec.signal?.aborted === true) {
            await reset(owner, 'persistent shell command aborted');
            throw new ToolAbortedError(exec.signal.reason);
          }
          // A wait that the run's own deadline ended is a timeout, not a send
          // failure: reset with the timeout reason and the timeout result.
          if (/persistent command deadline/.test(error instanceof Error ? error.message : '')) {
            await reset(owner, 'persistent shell command timed out');
            return {
              kind: 'foreground',
              ok: false,
              exit_code: null,
              signal: null,
              timed_out: true,
              killed: true,
              duration_ms: Date.now() - started,
              shell: dialect,
              language: 'shell',
              cwd: shell.cwd,
              timeout_ms: request.timeoutMs,
              stdout: '',
              stderr: '',
              persistent: true,
              reset: true,
              reset_reason: 'persistent shell command timed out',
              note: `persistent shell timed out after ${request.timeoutMs}ms and was reset`,
            };
          }
          await reset(owner, 'persistent shell send failed');
          throw mapTerminalError(error);
        } finally {
          clearTimeout(timer);
        }
        if (typeof operation.readOutput === 'function') {
          const incremental = operation.readOutput();
          if (incremental?.delta) fallback += incremental.delta;
          fallbackTruncated ||= incremental?.truncated === true || result.truncated === true;
        } else if (result.viewport) {
          fallback += result.viewport;
        }
        viewport = result.viewport ?? '';
        // Follow-up polls re-send an empty write. Hosts may answer that write
        // with stdin_read and an empty viewport (the mock and some real
        // backends do), so read the retained screen capture whenever the send
        // itself carries no output.
        let screen = terminals.read(owner, shell.id, { offset: 0, count: SCROLLBACK_PAGE_LINES });
        let latest = retainedScrollback(terminals, owner, shell.id, screen);
        let scrollback = bodyOutput(latest.text);
        let complete = commandOutput(scrollback, marker);
        if (complete === undefined && result.viewport === undefined && (result.waitReason === 'stdin_read' || result.waitReason === undefined)) {
          // Some hosts answer the follow-up empty write with stdin_read and an
          // empty viewport without touching the retained scrollback: retry the
          // read briefly before deciding the screen has no markers.
          for (let retry = 0; retry < 4; retry += 1) {
            await pause(POLL_INTERVAL_MS);
            screen = terminals.read(owner, shell.id, { offset: 0, count: SCROLLBACK_PAGE_LINES });
            latest = retainedScrollback(terminals, owner, shell.id, screen);
            scrollback = bodyOutput(latest.text);
            complete = commandOutput(scrollback, marker);
            if (complete !== undefined) break;
          }
        }
        const listedSession = terminals.list?.(owner)?.find((session) => session.sessionId === shell.id);
        const status = listedSession?.status ?? result.sessionStatus;
        if (status?.kind === 'exited') {
          const partial = partialOutput(scrollback, marker, fallback, fallbackTruncated);
          const signalName = typeof status.signal === 'string' ? status.signal : null;
          await reset(owner, 'persistent shell exited');
          return {
            kind: 'foreground',
            ok: false,
            exit_code: status.exitCode ?? null,
            signal: signalName,
            timed_out: false,
            killed: false,
            duration_ms: Date.now() - started,
            shell: dialect,
            language: 'shell',
            cwd: shell.cwd,
            timeout_ms: request.timeoutMs,
            stdout: partial.text,
            stderr: '',
            persistent: true,
            reset: true,
            reset_reason: 'persistent shell exited',
            note: signalName !== null
              ? `persistent shell was killed by signal ${signalName} and was reset`
              : `persistent shell exited with code ${status.exitCode ?? 'null'} and was reset`,
          };
        }
        // A settled send that is not a stdin_read can still leave the screen
        // half-rendered: the host may finish an empty wait before the shell
        // prompt after the end marker has rendered. While the markers are
        // present but the capture is not complete yet, poll for the rest.
        if (complete !== undefined) {
          // The terminal screen carries the command markers: the command
          // finished (the host may settle with stdin_read or another wait
          // reason). If the prompt line has not rendered yet, poll for it;
          // otherwise return the capture now.
          wrote = true;
          if (!complete.complete) {
            idlePolls += 1;
            if (Date.now() < deadline && idlePolls <= BASELINE_RETRIES) {
              await pause(POLL_INTERVAL_MS);
              continue;
            }
            await pause(INTERACTIVE_GRACE_MS);
          }
          const settled = terminals.read(owner, shell.id, { offset: 0, count: SCROLLBACK_PAGE_LINES });
          const settledText = bodyOutput(retainedScrollback(terminals, owner, shell.id, settled).text);
          const settledComplete = commandOutput(settledText, marker);
          const accepted = settledComplete !== undefined && settledComplete.complete
            ? settledComplete
            : complete.complete
              ? complete
              : undefined;
          if (accepted !== undefined) {
            if (accepted.cwd !== undefined) shell.cwd = accepted.cwd;
            return {
              kind: 'foreground',
              ok: accepted.exitCode === 0,
              exit_code: accepted.exitCode,
              signal: null,
              timed_out: false,
              killed: false,
              duration_ms: Date.now() - started,
              shell: dialect,
              language: 'shell',
              cwd: shell.cwd,
              timeout_ms: request.timeoutMs,
              stdout: accepted.text,
              stderr: '',
              persistent: true,
              ...(accepted.incomplete ? { note: 'the beginning of the output was dropped by the terminal scrollback limit' } : {}),
            };
          }
          if (settledComplete !== undefined && settledComplete.cwd !== undefined) shell.cwd = settledComplete.cwd;
          const partial = partialOutput(bodyOutput(retainedScrollback(terminals, owner, shell.id, latest).text), marker, fallback, fallbackTruncated);
          return {
            kind: 'foreground',
            ok: false,
            exit_code: null,
            signal: null,
            timed_out: false,
            killed: false,
            duration_ms: Date.now() - started,
            shell: dialect,
            language: 'shell',
            cwd: shell.cwd,
            timeout_ms: request.timeoutMs,
            stdout: partial.text,
            stderr: '',
            persistent: true,
            note: settledComplete !== undefined ? UNFINISHED_NOTE : INTERACTIVE_NOTE,
          };
        }
        if (result.waitReason === 'stdin_read') {
          // The host settled the command write with stdin_read before any
          // marker reached the screen: the first command after a shell reset
          // (prompt not yet ready) can look like this. Keep polling while the
          // send is inside its settle window, then re-read once before
          // declaring an interactive prompt.
          wrote = true;
          if (Date.now() < deadline && stdinReadSince > 0 && Date.now() - stdinReadSince < STDIN_READ_SETTLE_MS) {
            await pause(POLL_INTERVAL_MS);
            continue;
          }
          // The start marker is on the screen but the end marker has not
          // arrived: the command is still running (e.g. a sleep). The host
          // reported stdin_read because it was silent, not because the program
          // waits for input. Keep polling until the deadline instead of
          // returning a half result (which also makes the busy terminal reject
          // the next persistent call).
          if (scrollback.includes(marker.start) && Date.now() < deadline) {
            await pause(POLL_INTERVAL_MS);
            continue;
          }
          // The command has not finished yet (the host often settles before
          // the first marker renders right after spawn/reset): keep polling
          // the screen while the deadline has not passed instead of returning
          // the interactive-prompt note for a command that is still running.
          if (Date.now() < deadline) {
            await pause(POLL_INTERVAL_MS);
            continue;
          }
          
          await pause(INTERACTIVE_GRACE_MS);
          // Only a timed-out run is reset here: a prompt that was already on
          // screen before the deadline (an interactive program) keeps the
          // shell and is reported as an interactive prompt instead.
          // Only a run that passed its deadline with no complete capture is
          // reset here: an interactive prompt (the shell waiting on stdin)
          // keeps the shell and is reported to the model instead.
          if (Date.now() >= deadline) {
            const late = terminals.read(owner, shell.id, { offset: 0, count: SCROLLBACK_PAGE_LINES });
            const lateText = bodyOutput(retainedScrollback(terminals, owner, shell.id, late).text);
            const lateComplete = commandOutput(lateText, marker);
            // A prompt on screen before the deadline (an interactive program)
            // is reported as such; a run that never finished is a timeout.
            const interactivePrompt = lateComplete === undefined && INTERACTIVE_PROMPT_RE.test(lateText);
            if (lateComplete !== undefined && lateComplete.complete) {
              if (lateComplete.cwd !== undefined) shell.cwd = lateComplete.cwd;
              return {
                kind: 'foreground',
                ok: lateComplete.exitCode === 0,
                exit_code: lateComplete.exitCode,
                signal: null,
                timed_out: false,
                killed: false,
                duration_ms: Date.now() - started,
                shell: dialect,
                language: 'shell',
                cwd: shell.cwd,
                timeout_ms: request.timeoutMs,
                stdout: lateComplete.text,
                stderr: '',
                persistent: true,
                ...(lateComplete.incomplete ? { note: 'the beginning of the output was dropped by the terminal scrollback limit' } : {}),
              };
            }
            if (!interactivePrompt) {
              await reset(owner, 'persistent shell command timed out');
              return {
                kind: 'foreground',
                ok: false,
                exit_code: null,
                signal: null,
                timed_out: true,
                killed: true,
                duration_ms: Date.now() - started,
                shell: dialect,
                language: 'shell',
                cwd: shell.cwd,
                timeout_ms: request.timeoutMs,
                stdout: partialOutput(lateText, marker, fallback, fallbackTruncated).text,
                stderr: '',
                persistent: true,
                reset: true,
                reset_reason: 'persistent shell command timed out',
                note: `persistent shell timed out after ${request.timeoutMs}ms and was reset`,
              };
            }
          }
          const settled = terminals.read(owner, shell.id, { offset: 0, count: SCROLLBACK_PAGE_LINES });
          const settledText = bodyOutput(retainedScrollback(terminals, owner, shell.id, settled).text);
          const settledComplete = commandOutput(settledText, marker);
          if (settledComplete !== undefined && settledComplete.complete) {
            if (settledComplete.cwd !== undefined) shell.cwd = settledComplete.cwd;
            return {
              kind: 'foreground',
              ok: settledComplete.exitCode === 0,
              exit_code: settledComplete.exitCode,
              signal: null,
              timed_out: false,
              killed: false,
              duration_ms: Date.now() - started,
              shell: dialect,
              language: 'shell',
              cwd: shell.cwd,
              timeout_ms: request.timeoutMs,
              stdout: settledComplete.text,
              stderr: '',
              persistent: true,
              ...(settledComplete.incomplete ? { note: 'the beginning of the output was dropped by the terminal scrollback limit' } : {}),
            };
          }
          if (settledComplete !== undefined && settledComplete.cwd !== undefined) shell.cwd = settledComplete.cwd;
          const partial = partialOutput(bodyOutput(retainedScrollback(terminals, owner, shell.id, latest).text), marker, fallback, fallbackTruncated);
          return {
            kind: 'foreground',
            ok: false,
            exit_code: null,
            signal: null,
            timed_out: false,
            killed: false,
            duration_ms: Date.now() - started,
            shell: dialect,
            language: 'shell',
            cwd: shell.cwd,
            timeout_ms: request.timeoutMs,
            stdout: partial.text,
            stderr: '',
            persistent: true,
            note: settledComplete !== undefined ? UNFINISHED_NOTE : INTERACTIVE_NOTE,
          };
        }
        // A running send: the command was written and the host is waiting for
        // output. Track it so the next stdin_read is handled as a wait, not as
        // the first write.
        wrote = true;
        idlePolls = 0;
        await pause(POLL_INTERVAL_MS);
      }
    } finally {
      clearTimeout(deadlineTimer);
      commandController.signal.removeEventListener('abort', onAbort);
      request.signal?.removeEventListener('abort', abortWait);
    }
  };

  /**
   * Run one command in the owner's persistent shell as a background job
   * (V3 M5): the shell sends the wrapped command without waiting for its
   * completion, the host job registry owns the job, and the shell screen is
   * polled for the end marker so the state (exit code, cwd) commits once the
   * command settles.
   * @param {object} owner agent.
   * @param {string} command shell command.
   * @param {{ timeoutMs: number, cwd?: string, signal?: AbortSignal }} request run limits.
   * @param {object} exec tool execution context.
   * @returns {Promise<object>} background result with `job_id`.
   */
  const runBackground = async (owner, command, request, exec) => {
    const terminals = ctx.get('terminals');
    const jobs = ctx.get('jobs');
    if (terminals === undefined) {
      throw new ToolContextUnavailableError('persistent shell requires the host terminal service (ctx.terminals); mount @deepseek-ai/dsh-terminal and a shell backend');
    }
    if (jobs === undefined) {
      throw new ToolContextUnavailableError('persistent shell background jobs require the background job registry');
    }
    if (disposed) throw new HarnessError('the persistent shell registry was disposed', 'TOOL_CONTEXT_UNAVAILABLE');
    const shell = await ensure(owner, request.cwd, request.signal);
    const marker = markers();
    const wrapped = wrapPersistentCommand(command, marker, dialect);
    const echoStrip = dialect === 'pwsh' ? wrapped : undefined;
    const bodyOutput = (text) => (echoStrip === undefined ? text : text.replaceAll(echoStrip, ''));
    const started = Date.now();
    // The job registry owns the job record; the PTY owns the process. The
    // job is registered through the registry's start() with a spec whose run
    // hook settles when the screen shows the end marker.
    const id = `term_run-${randomUUID().slice(0, 16)}`;
    const record = {
      id,
      kind: 'term_run',
      label: command,
      status: 'running',
      output: { total: 0, earliest: 0, spillPaths: [] },
    };
    let settleJob;
    const done = new Promise((resolve) => { settleJob = resolve; });
    const handle = {
      id,
      detach() {},
      remove() {},
      stopped: () => undefined,
      hooks: () => ({ done }),
      process: () => ({ result: async () => undefined }),
      failure: () => undefined,
    };
    const poll = async () => {
      const deadline = request.timeoutMs > 0 ? Date.now() + request.timeoutMs : Number.POSITIVE_INFINITY;
      let output = '';
      while (Date.now() <= deadline) {
        const screen = terminals.read(owner, shell.id, { offset: 0, count: SCROLLBACK_PAGE_LINES });
        const latest = retainedScrollback(terminals, owner, shell.id, screen);
        const complete = commandOutput(bodyOutput(latest.text), marker);
        if (complete !== undefined) {
          if (complete.cwd !== undefined) shell.cwd = complete.cwd;
          output = complete.text;
          record.status = complete.exitCode === 0 ? 'completed' : 'failed';
          settleJob(record);
          return;
        }
        await pause(POLL_INTERVAL_MS);
      }
      record.status = 'failed';
      settleJob(record);
    };
    const jobSpec = {
      kind: 'term_run',
      label: command,
      run: () => ({ done, cancel() { void reset(owner, 'persistent shell background job cancelled'); } }),
    };
    let jobId;
    try {
      jobId = jobs.start(jobSpec);
    } catch (error) {
      throw error;
    }
    let operation;
    try {
      operation = terminals.startSend(owner, shell.id, { text: wrapped, submit: true, signal: request.signal });
    } catch (error) {
      throw mapTerminalError(error);
    }
    void operation.done.then(() => {
      void poll();
    }, () => {
      record.status = 'failed';
      settleJob(record);
      void reset(owner, 'persistent shell background send failed');
    });
    void started;
    return {
      kind: 'background',
      ok: false,
      exit_code: null,
      signal: null,
      timed_out: false,
      killed: false,
      duration_ms: 0,
      shell: dialect,
      language: 'shell',
      cwd: shell.cwd,
      timeout_ms: request.timeoutMs,
      job_id: jobId ?? id,
      note: `use job_output with job_id "${jobId ?? id}" to read output and job_kill to stop it`,
      persistent: true,
      mode: 'pty',
    };
  };

  /**
   * Run one inline python/node script in the owner's persistent shell
   * (V4 M7): the script body is embedded in one command line and run in the
   * current shell, so cwd and exported variables persist across calls; the
   * exit status is the interpreter's own.
   * @param {object} owner agent.
   * @param {{ language: string, script?: string, command?: string }} args validated run arguments.
   * @param {{ timeoutMs: number, cwd?: string, signal?: AbortSignal }} request run limits.
   * @param {object} exec tool execution context.
   * @returns {Promise<object>} canonical persistent result.
   */
  const runScript = async (owner, args, request, exec) => {
    const language = args.language;
    const command = persistentScriptCommand(language, dialect, executableFor(config, language), args.script ?? '');
    const result = await runNow(owner, command, request, exec);
    return { ...result, language };
  };

  return {
    run,
    runBackground,
    runScript,
    reset,
    mode: () => 'pty',
    state: (owner) => {
      const record = shells.get(owner);
      return record === undefined ? undefined : { session_id: record.id, cwd: record.cwd };
    },
    dispose: async () => {
      disposed = true;
      const records = [...shells.entries()];
      shells.clear();
      await Promise.allSettled(records.map(([owner, record]) => close(owner, record.id, 'plugin disposed')));
    },
  };
}

/**
 * Validate a persistent-shell request before it reaches the registry.
 * @param {object} args validated term_run arguments.
 * @returns {string[]} violations.
 */
export function validatePersistentArgs(args) {
  const violations = [];
  if (args.run_in_background === true) violations.push('$.persist: not allowed with run_in_background');
  if (args.language !== 'shell') violations.push('$.persist: only allowed when language is shell');
  if (args.stdin !== undefined) violations.push('$.stdin: not allowed when persist is true');
  if (args.script !== undefined) violations.push('$.script: not allowed when persist is true');
  return violations;
}

/**
 * Throw the argument error for an invalid persistent request.
 * @param {string[]} violations violations.
 */
export function assertPersistentArgs(violations) {
  if (violations.length > 0) throw new ToolArgsError(violations);
}
