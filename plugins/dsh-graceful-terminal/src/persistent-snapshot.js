/**
 * Snapshot-mode persistent shell (V3 M4): when the composition has no PTY
 * terminal backend, the persistent state of one agent is kept as a small
 * JSON snapshot (working directory and exported environment entries) and
 * passed to the one-shot executor as extra env entries. Commands that change
 * state carry a trailing report line; the snapshot is updated only from that
 * report. Timeout, abort, a failed run, or a shell exit resets the snapshot,
 * mirroring the PTY path's reset semantics.
 * @module dsh-graceful-terminal/persistent-snapshot
 */

import { randomUUID } from 'node:crypto';

import { ToolAbortedError, ToolContextUnavailableError } from './errors.js';
import { startAttachedJob } from './jobs.js';
import { planPersistentCommand } from './persistent-plan.js';
import { executableFor } from './runtime.js';
import { scriptPrologue } from './scripts.js';

/** Env variable that carries the snapshot entries into one-shot runs. */
export const SNAPSHOT_ENV = '__DSH_GRACEFUL_STATE';
/** Env variable that carries the per-run nonce used to delimit the report. */
export const SNAPSHOT_NONCE_ENV = '__DSH_GRACEFUL_NONCE';

const SNAPSHOT_PREFIX = '__DSH_GRACEFUL_SNAPSHOT_';
const INTERACTIVE_NOTE = 'the command stopped at an interactive prompt (stdin read); the shell is still running with the program waiting — use term_session for interactive programs, or send input to finish';

/**
 * Quote one string for a POSIX shell (bash/sh), supporting newlines.
 * @param {string} value raw text.
 * @returns {string} single-quoted shell word.
 */
function quoteForBash(value) {
  return `$'${value.replaceAll('\\', '\\\\').replaceAll("'", "\\'").replaceAll('\r', '\\r').replaceAll('\n', '\\n')}'`;
}

/**
 * Quote one string for a PowerShell single-quoted literal.
 * @param {string} value raw text.
 * @returns {string} single-quoted literal with doubled quotes.
 */
function quoteForPwsh(value) {
  return `'${value.replaceAll("'", "''")}'`;
}

/**
 * Wrap a command so it reports the resulting working directory and exported
 * environment on one trailing line delimited by a per-run nonce.
 * @param {string} command shell command.
 * @param {string} nonce per-run random token.
 * @param {'bash' | 'pwsh'} dialect shell dialect.
 * @returns {string} wrapped command.
 */
export function wrapSnapshotCommand(command, nonce, dialect) {
  if (dialect === 'pwsh') {
    const body = command
      .replaceAll('\r\n', '\n')
      .replaceAll('\r', '\n')
      .replaceAll('`', '``')
      .replaceAll('"', '`"')
      .replaceAll('$', '`$')
      .replaceAll('\n', '`' + 'n');
    return [
      `Invoke-Expression "${body}"; $__dsh_graceful_status = if ($LASTEXITCODE) { [int]$LASTEXITCODE } else { 0 };`,
      `$__dsh_graceful_entries = Get-ChildItem Env: | ForEach-Object { $_.Name + '=' + $_.Value };`,
      `Write-Output (${quoteForPwsh(SNAPSHOT_PREFIX)} + ${quoteForPwsh(nonce)} + '|' + (Get-Location).ProviderPath + '|' + ($__dsh_graceful_entries -join [char]1) + '|' + $__dsh_graceful_status)`,
    ].join(' ');
  }
  return `eval -- ${quoteForBash(command)}; __dsh_graceful_status=$?; printf '%s%s|%s|%s|%s\\n' '${SNAPSHOT_PREFIX}' '${nonce}' "$PWD" "$(env)" "$__dsh_graceful_status"`;
}

/**
 * Extract the trailing report line from captured output.
 * @param {string} text captured stdout.
 * @param {string} nonce per-run random token.
 * @returns {{ cwd: string, env: Record<string, string>, exitCode: number | null, body: string } | undefined} report, or undefined when absent.
 */
export function parseSnapshotReport(text, nonce) {
  const marker = `${SNAPSHOT_PREFIX}${nonce}|`;
  const index = text.lastIndexOf(marker);
  if (index < 0) return undefined;
  const rest = text.slice(index + marker.length);
  const newline = rest.indexOf('\n');
  const line = (newline < 0 ? rest : rest.slice(0, newline)).replace(/\r$/, '');
  const parts = line.split('|');
  const cwd = parts[0] ?? '';
  const envText = parts.slice(1, -1).join('|');
  const status = parts[parts.length - 1];
  const exitCode = /^\d+$/.test(status ?? '') ? Number(status) : null;
  const env = {};
  for (const entry of envText.split('\u0001')) {
    const equals = entry.indexOf('=');
    if (equals <= 0) continue;
    env[entry.slice(0, equals)] = entry.slice(equals + 1);
  }
  const body = text.slice(0, index).replace(/(?:\r?\n)+$/, '');
  return { cwd, env, exitCode, body };
}

/**
 * Build the snapshot registry used in place of the PTY registry when the
 * composition has no terminal backend.
 * @param {object} ctx plugin context.
 * @param {{ config: object, dialect: 'bash' | 'pwsh' }} options registry inputs.
 * @returns {{ run: (owner: object, command: string, request: object, exec: object, policy?: object) => Promise<object>, state: (owner: object) => object | undefined, mode: () => 'snapshot', envFor: (owner: object) => Record<string, string> | undefined, reset: (owner: object, reason: string) => Promise<void>, dispose: () => Promise<void> }} registry.
 */
export function createSnapshotRegistry(ctx, { config, dialect }) {
  /** @type {Map<object, { cwd: string, env: Record<string, string> }>} */
  const snapshots = new Map();
  const baseEnv = new Set(Object.keys(process.env));
  let disposed = false;

  const state = (owner) => {
    const snapshot = snapshots.get(owner);
    return snapshot === undefined ? undefined : { session_id: 'snapshot', cwd: snapshot.cwd };
  };

  const envFor = (owner) => {
    const snapshot = snapshots.get(owner);
    if (snapshot === undefined) return undefined;
    return { [SNAPSHOT_ENV]: JSON.stringify(snapshot) };
  };

  const run = async (owner, command, request, exec, policy) => {
    if (disposed) throw new ToolContextUnavailableError('the persistent shell registry was disposed');
    const shell = ctx.get('shell');
    if (shell === undefined) {
      throw new ToolContextUnavailableError('persistent shell (snapshot mode) requires the shell executor service (load @deepseek-ai/dsh-shell in this composition)');
    }
    const plan = planPersistentCommand(command);
    if (plan !== 'snapshot') {
      // Functions, aliases and sourcing cannot travel in the snapshot env;
      // any other state-changing command still runs on the one-shot executor
      // because the wrapper reports the resulting cwd and environment.
      const note = plan === 'pty-only'
        ? 'this command defines shell functions or aliases, which the snapshot persistent mode cannot keep across calls; the command ran but those definitions are gone afterwards (use the PTY persistent mode for them)'
        : undefined;
      const result = await runSnapshotCommand(owner, shell, command, request, exec, policy);
      return note === undefined ? result : { ...result, note };
    }
    return runSnapshotCommand(owner, shell, command, request, exec, policy);
  };

  /**
   * Run one wrapped command on the one-shot executor and commit its state
   * report.
   * @param {object} owner agent.
   * @param {object} shell host shell executor.
   * @param {string} command shell command.
   * @param {object} request run limits.
   * @param {object} exec execution context.
   * @param {object} [policy] sandbox policy.
   * @returns {Promise<object>} canonical persistent result.
   */
  const runSnapshotCommand = async (owner, shell, command, request, exec, policy) => {
    const previous = snapshots.get(owner) ?? { cwd: request.cwd ?? request.sessionCwd ?? process.cwd(), env: {} };
    const nonce = randomUUID();
    const wrapped = wrapSnapshotCommand(command, nonce, dialect);
    const started = Date.now();
    const requestEnv = { ...previous.env, [SNAPSHOT_NONCE_ENV]: nonce };
    let spec;
    try {
      spec = shell.resolve({
        command: wrapped,
        workdir: previous.cwd,
        timeoutMs: request.timeoutMs,
        onExpiry: request.timeoutMs > 0 ? 'kill' : 'none',
        signal: request.signal,
        env: requestEnv,
        ...(policy !== undefined ? { sandboxPolicy: policy } : {}),
      });
    } catch (error) {
      if (exec.signal?.aborted === true) throw new ToolAbortedError(exec.signal.reason);
      throw error;
    }
    let result;
    try {
      const proc = await shell.execute(spec);
      result = await proc.result();
    } catch (error) {
      if (exec.signal?.aborted === true) {
        snapshots.delete(owner);
        throw new ToolAbortedError(exec.signal.reason);
      }
      snapshots.delete(owner);
      throw error;
    }
    if (result.aborted === true) {
      snapshots.delete(owner);
      throw new ToolAbortedError(exec.signal.reason);
    }
    const stdoutText = result.stdout?.text ?? result.stdout ?? '';
    const stderrText = result.stderr?.text ?? result.stderr ?? '';
    const timedOut = result.timedOut === true;
    if (timedOut || result.signal) {
      snapshots.delete(owner);
      return {
        kind: 'foreground',
        ok: false,
        exit_code: result.exitCode ?? null,
        signal: result.signal ?? null,
        timed_out: timedOut,
        killed: timedOut,
        duration_ms: Date.now() - started,
        shell: dialect,
        language: 'shell',
        cwd: previous.cwd,
        timeout_ms: request.timeoutMs,
        stdout: stdoutText,
        stderr: stderrText,
        persistent: true,
        mode: 'snapshot',
        reset: true,
        reset_reason: timedOut ? 'persistent shell command timed out' : `persistent shell exited (${result.signal})`,
        note: timedOut
          ? `persistent shell timed out after ${request.timeoutMs}ms and was reset`
          : `persistent shell exited (${result.signal}) and was reset`,
      };
    }
    const report = parseSnapshotReport(stdoutText, nonce);
    if (report === undefined) {
      // No report line: the command stopped at an interactive prompt or the
      // executor lost the trailing line. Keep the previous snapshot only when
      // the command succeeded; otherwise reset to avoid stale state.
      const interactive = /(?:^|[\r\n])[^\r\n]*(?:password|passphrase|confirm|continue\?|\[y\/n\]|\[Y\/n\])[^\r\n]*[:?]\s*$/i.test(stdoutText);
      if (interactive) {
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
          cwd: previous.cwd,
          timeout_ms: request.timeoutMs,
          stdout: stdoutText,
          stderr: stderrText,
          persistent: true,
          mode: 'snapshot',
          note: INTERACTIVE_NOTE,
        };
      }
      snapshots.delete(owner);
      return {
        kind: 'foreground',
        ok: false,
        exit_code: result.exitCode ?? null,
        signal: null,
        timed_out: false,
        killed: false,
        duration_ms: Date.now() - started,
        shell: dialect,
        language: 'shell',
        cwd: previous.cwd,
        timeout_ms: request.timeoutMs,
        stdout: stdoutText,
        stderr: stderrText,
        persistent: true,
        mode: 'snapshot',
        reset: true,
        reset_reason: 'persistent shell output did not carry its state report',
        note: 'persistent shell output did not carry its state report and was reset',
      };
    }
    // Only entries that differ from the host process baseline are kept, so
    // the snapshot does not freeze the host environment.
    const env = {};
    for (const [key, value] of Object.entries(report.env)) {
      if (key === SNAPSHOT_ENV || key === SNAPSHOT_NONCE_ENV) continue;
      if (baseEnv.has(key) && process.env[key] === value) continue;
      env[key] = value;
    }
    const exitCode = report.exitCode ?? result.exitCode ?? null;
    if (exitCode === null && result.exitCode !== 0) {
      snapshots.delete(owner);
    } else {
      snapshots.set(owner, { cwd: report.cwd || previous.cwd, env });
    }
    return {
      kind: 'foreground',
      ok: exitCode === 0,
      exit_code: exitCode,
      signal: null,
      timed_out: false,
      killed: false,
      duration_ms: Date.now() - started,
      shell: dialect,
      language: 'shell',
      cwd: report.cwd || previous.cwd,
      timeout_ms: request.timeoutMs,
      stdout: report.body,
      stderr: stderrText,
      persistent: true,
      mode: 'snapshot',
      ...(result.sandbox !== undefined ? { sandbox: { mode: result.sandbox.mode, denied: result.sandbox.denied === true } } : {}),
    };
  };

  /**
   * Background start in snapshot mode (V3 M5): the wrapped command reports
   * its state, and the job's completion is polled for the report so the
   * snapshot advances once the job settles.
   * @param {object} owner agent.
   * @param {string} command shell command.
   * @param {object} request run limits.
   * @param {object} exec execution context.
   * @param {object} [policy] sandbox policy.
   * @returns {Promise<object>} background result with `job_id`.
   */
  const runBackground = async (owner, command, request, exec, policy) => {
    if (disposed) throw new ToolContextUnavailableError('the persistent shell registry was disposed');
    const shell = ctx.get('shell');
    const jobs = ctx.get('jobs');
    if (shell === undefined) throw new ToolContextUnavailableError('persistent shell (snapshot mode) requires the shell executor service');
    if (jobs === undefined) throw new ToolContextUnavailableError('persistent shell (snapshot mode) background jobs require the background job registry');
    const previous = snapshots.get(owner) ?? { cwd: request.cwd ?? request.sessionCwd ?? process.cwd(), env: {} };
    const nonce = randomUUID();
    const wrapped = wrapSnapshotCommand(command, nonce, dialect);
    const spec = shell.resolve({
      command: wrapped,
      workdir: previous.cwd,
      timeoutMs: request.timeoutMs,
      onExpiry: 'none',
      signal: request.signal,
      env: { ...previous.env, [SNAPSHOT_NONCE_ENV]: nonce },
      ...(policy !== undefined ? { sandboxPolicy: policy } : {}),
    });
    const handle = startAttachedJob(ctx, {
      jobs,
      kind: 'term_run',
      spec,
      exec,
      label: command,
      pumpIntervalMs: config.pumpIntervalMs,
    });
    if (handle?.refusal === 'limit') {
      throw new Error('JOB_LIMIT_REACHED');
    }
    if (handle === undefined) throw new ToolContextUnavailableError('background jobs are unavailable: no job controller serves this agent');
    handle.detach();
    const settle = async () => {
      try {
        const hooks = handle.hooks();
        await hooks?.done;
        const result = handle.process()?.result ? await handle.process().result() : undefined;
        if (result !== undefined) {
          const stdoutText = result.stdout?.text ?? result.stdout ?? '';
          const report = parseSnapshotReport(stdoutText, nonce);
          if (report !== undefined) {
            const env = {};
            for (const [key, value] of Object.entries(report.env)) {
              if (key === SNAPSHOT_ENV || key === SNAPSHOT_NONCE_ENV) continue;
              if (baseEnv.has(key) && process.env[key] === value) continue;
              env[key] = value;
            }
            snapshots.set(owner, { cwd: report.cwd || previous.cwd, env });
          }
        }
      } finally {
        handle.remove();
      }
    };
    void settle();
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
      cwd: previous.cwd,
      timeout_ms: request.timeoutMs,
      job_id: handle.id,
      note: `use job_output with job_id "${handle.id}" to read output and job_kill to stop it`,
      persistent: true,
      mode: 'snapshot',
    };
  };

  /**
   * Run one inline python/node script with the snapshot state attached
   * (V3 M5): the snapshot env is passed to the executor and the wrapper
   * reports the resulting cwd/env after the script finishes.
   * @param {object} owner agent.
   * @param {{ language: string, script?: string, command?: string }} args validated run arguments.
   * @param {object} request run limits.
   * @param {object} exec execution context.
   * @param {object} [policy] sandbox policy.
   * @returns {Promise<object>} canonical persistent result.
   */
  const runScript = async (owner, args, request, exec, policy) => {
    if (disposed) throw new ToolContextUnavailableError('the persistent shell registry was disposed');
    const shell = ctx.get('shell');
    if (shell === undefined) throw new ToolContextUnavailableError('persistent shell (snapshot mode) requires the shell executor service');
    const previous = snapshots.get(owner) ?? { cwd: request.cwd ?? request.sessionCwd ?? process.cwd(), env: {} };
    const nonce = randomUUID();
    const language = args.language;
    const script = args.script ?? '';
    const prologue = scriptPrologue(language, dialect, executableFor(config, language), script);
    const wrapped = wrapSnapshotCommand(prologue, nonce, dialect);
    const started = Date.now();
    let spec;
    try {
      spec = shell.resolve({
        command: wrapped,
        workdir: previous.cwd,
        timeoutMs: request.timeoutMs,
        onExpiry: request.timeoutMs > 0 ? 'kill' : 'none',
        signal: request.signal,
        env: { ...previous.env, [SNAPSHOT_NONCE_ENV]: nonce },
        ...(policy !== undefined ? { sandboxPolicy: policy } : {}),
      });
    } catch (error) {
      if (exec.signal?.aborted === true) throw new ToolAbortedError(exec.signal.reason);
      throw error;
    }
    let result;
    try {
      const proc = await shell.execute(spec);
      result = await proc.result();
    } catch (error) {
      snapshots.delete(owner);
      if (exec.signal?.aborted === true) throw new ToolAbortedError(exec.signal.reason);
      throw error;
    }
    const stdoutText = result.stdout?.text ?? result.stdout ?? '';
    const stderrText = result.stderr?.text ?? result.stderr ?? '';
    const report = parseSnapshotReport(stdoutText, nonce);
    if (report !== undefined) {
      const env = {};
      for (const [key, value] of Object.entries(report.env)) {
        if (key === SNAPSHOT_ENV || key === SNAPSHOT_NONCE_ENV) continue;
        if (baseEnv.has(key) && process.env[key] === value) continue;
        env[key] = value;
      }
      snapshots.set(owner, { cwd: report.cwd || previous.cwd, env });
    }
    const exitCode = report?.exitCode ?? result.exitCode ?? null;
    return {
      kind: 'foreground',
      ok: exitCode === 0,
      exit_code: exitCode,
      signal: result.signal ?? null,
      timed_out: result.timedOut === true,
      killed: result.timedOut === true,
      duration_ms: Date.now() - started,
      shell: dialect,
      language,
      cwd: report?.cwd || previous.cwd,
      timeout_ms: request.timeoutMs,
      stdout: report?.body ?? stdoutText,
      stderr: stderrText,
      persistent: true,
      mode: 'snapshot',
      ...(result.sandbox !== undefined ? { sandbox: { mode: result.sandbox.mode, denied: result.sandbox.denied === true } } : {}),
    };
  };

  return {
    run,
    runBackground,
    runScript,
    state,
    mode: () => 'snapshot',
    envFor,
    /**
     * Raw snapshot record for the agent (V5 router seeding): the committed
     * working directory and exported environment entries.
     * @param {object} owner agent.
     * @returns {{ cwd: string, env: Record<string, string> } | undefined} raw snapshot.
     */
    raw: (owner) => snapshots.get(owner),
    reset: async (owner) => {
      snapshots.delete(owner);
    },
    dispose: async () => {
      disposed = true;
      snapshots.clear();
    },
  };
}
