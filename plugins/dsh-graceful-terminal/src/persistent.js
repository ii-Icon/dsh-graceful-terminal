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
    const terminals = ctx.get('terminals');
    if (terminals === undefined) return;
    try {
      await terminals.kill(owner, id, reason);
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
    await close(owner, record.id, reason);
  };

  const spawn = async (owner, cwd, signal) => {
    const terminals = ctx.get('terminals');
    if (terminals === undefined) {
      throw new ToolContextUnavailableError('persistent shell requires the host terminal service (ctx.terminals); mount @deepseek-ai/dsh-terminal and a shell backend, or use term_run without persist');
    }
    if (terminals.listBackends !== undefined && !terminals.listBackends().includes(backendType)) {
      throw new ToolContextUnavailableError(`persistent shell requires a registered "${backendType}" terminal backend; mount one or use term_run without persist`);
    }
    let spawned;
    try {
      spawned = await terminals.spawn(owner, { type: backendType, ...(cwd !== undefined ? { cwd } : {}) }, signal);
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
      const init = terminals.startSend(owner, spawned.sessionId, { text: startupLine(dialect), submit: true, signal });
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
      const terminals = ctx.get('terminals');
      const listed = terminals?.list?.(owner)?.find((session) => session.sessionId === existing.id);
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
    let first = true;
    let firstPoll = true;
    // The command body is only complete once the end marker, the status line,
    // the cwd line and the shell's next prompt are all in the scrollback. The
    // host can report stdin_read a few milliseconds before those lines render;
    // when that happens the first baseline read is retried instead of freezing
    // an empty/partial capture (and dropping the cwd marker).
    let baselineTries = 0;
    /** @type {object | undefined} */
    let operation;
    let fallback = '';
    let fallbackTruncated = false;
    let viewport = '';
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
          result = await operation.done;
        } catch (error) {
          if (exec.signal?.aborted === true) {
            await reset(owner, 'persistent shell command aborted');
            throw new ToolAbortedError(exec.signal.reason);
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
        const latest = terminals.read(owner, shell.id, { offset: 0, count: SCROLLBACK_PAGE_LINES });
        if (exec.signal?.aborted === true) {
          await reset(owner, 'persistent shell command aborted');
          throw new ToolAbortedError(exec.signal.reason);
        }
        const scrollback = bodyOutput(retainedScrollback(terminals, owner, shell.id, latest).text);
        const complete = commandOutput(scrollback, marker);
        // A capture is only final once the shell's next prompt is visible too;
        // until then (or until the grace period below) keep polling.
        if (complete !== undefined && complete.complete) {
          if (complete.cwd !== undefined) shell.cwd = complete.cwd;
          const ok = complete.exitCode === 0;
          return {
            kind: 'foreground',
            ok,
            exit_code: complete.exitCode,
            signal: null,
            timed_out: false,
            killed: false,
            duration_ms: Date.now() - started,
            shell: dialect,
            language: 'shell',
            cwd: shell.cwd,
            timeout_ms: request.timeoutMs,
            stdout: complete.text,
            stderr: '',
            persistent: true,
            ...(complete.incomplete ? { note: 'the beginning of the output was dropped by the terminal scrollback limit' } : {}),
          };
        }
        if (Date.now() >= deadline) {
          const partial = partialOutput(bodyOutput(retainedScrollback(terminals, owner, shell.id, latest).text), marker, fallback, fallbackTruncated);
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
            stdout: partial.text,
            stderr: '',
            persistent: true,
            reset: true,
            reset_reason: 'persistent shell command timed out',
            note: `persistent shell timed out after ${request.timeoutMs}ms and was reset`,
          };
        }
        // A session that exited between polls shows only in the session list;
        // the previous send may still report running, so treat that as an exit.
        // The list is authoritative: an exited session always resets the shell.
        const listed = terminals.list?.(owner)?.find((session) => session.sessionId === shell.id);
        const exitStatus = listed?.status?.kind === 'exited' ? listed.status
          : result.sessionStatus?.kind === 'exited' ? result.sessionStatus : undefined;
        if (exitStatus !== undefined) {
          const status = exitStatus;
          const partial = partialOutput(bodyOutput(retainedScrollback(terminals, owner, shell.id, latest).text), marker, fallback, fallbackTruncated);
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
            if (result.waitReason === 'stdin_read') {
          // A stdin_read wait can mean the shell is reading the next command
          // while the host still reports the previous send as idle. Wait one
          // poll interval for the markers, then accept an interactive prompt.
          if (firstPoll) {
            firstPoll = false;
            await pause(INTERACTIVE_GRACE_MS);
            // The grace read may land while the wrapper is still printing the
            // status/cwd/prompt lines; retry a few times before giving up so a
            // baseline capture is not frozen half-written.
            if (complete !== undefined && !complete.complete && Date.now() < deadline) {
              baselineTries += 1;
              if (baselineTries <= BASELINE_RETRIES) continue;
            }
            const baseline = terminals.read(owner, shell.id, { offset: 0, count: SCROLLBACK_PAGE_LINES });
            const afterGraceText = bodyOutput(retainedScrollback(terminals, owner, shell.id, baseline).text);
            const afterGraceComplete = commandOutput(afterGraceText, marker);
            if (afterGraceComplete !== undefined && afterGraceComplete.complete) {
              if (afterGraceComplete.cwd !== undefined) shell.cwd = afterGraceComplete.cwd;
              return {
                kind: 'foreground',
                ok: afterGraceComplete.exitCode === 0,
                exit_code: afterGraceComplete.exitCode,
                signal: null,
                timed_out: false,
                killed: false,
                duration_ms: Date.now() - started,
                shell: dialect,
                language: 'shell',
                cwd: shell.cwd,
                timeout_ms: request.timeoutMs,
                stdout: afterGraceComplete.text,
                stderr: '',
                persistent: true,
                ...(afterGraceComplete.incomplete ? { note: 'the beginning of the output was dropped by the terminal scrollback limit' } : {}),
              };
            }
            if (afterGraceComplete !== undefined && afterGraceComplete.cwd !== undefined) shell.cwd = afterGraceComplete.cwd;
            continue;
          }
          // The command may have finished between polls; check the markers before
          // treating the wait as an interactive prompt, and give the host a short
          // grace period when the markers are still in flight.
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
        await pause(POLL_INTERVAL_MS);
      }
    } finally {
      commandController.signal.removeEventListener('abort', onAbort);
    }
  };

  return {
    run,
    reset,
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
