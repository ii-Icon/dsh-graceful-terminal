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

  return {
    run,
    state,
    mode: () => 'snapshot',
    envFor,
    reset: async (owner) => {
      snapshots.delete(owner);
    },
    dispose: async () => {
      disposed = true;
      snapshots.clear();
    },
  };
}
