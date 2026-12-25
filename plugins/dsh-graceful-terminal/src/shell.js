/**
 * Adapts the host ShellExecutor (`ctx.shell`) into one foreground call. All
 * policy (sandbox, approval, cwd, env) stays with the host executor: this
 * module only shapes the request and turns the result into the structured
 * `term_run` value.
 * @module dsh-graceful-terminal/shell
 */

import { HarnessError, ToolAbortedError } from './errors.js';
import { byteLength } from './utf8.js';

/**
 * @typedef {object} RunRequest
 * @property {string} description one-line description of the run.
 * @property {'shell' | 'python' | 'node'} language where the script comes from.
 * @property {string | undefined} command shell command for `language: shell`.
 * @property {string | undefined} script script body for `language: python | node`.
 * @property {string | undefined} workdir optional workdir from the model.
 * @property {number} timeoutMs effective timeout.
 * @property {'promote' | 'kill'} onTimeout expiry behavior.
 * @property {number | undefined} maxBytes page size for the first chunk.
 * @property {string | undefined} stdin optional stdin for shell commands.
 * @property {string | undefined} dialect host shell dialect (`bash` | `pwsh`).
 */

/**
 * Build the host shell request for one run. `ctx.shell.resolve` fills the
 * executor defaults (timeout cap, byte cap, cwd) and is called by the caller.
 * @param {object} ctx plugin context with shell-capable members.
 * @param {RunRequest} request validated request.
 * @param {object} exec tool execution context.
 * @param {string | undefined} cwd session working directory, when the context exposes one.
 * @param {string | undefined} prologue shell prologue for script languages, built by the caller for this call's dialect and interpreter.
 * @returns {Promise<object>} a `ShellExecRequest`-compatible object.
 */
export async function buildShellRequest(ctx, request, exec, cwd, prologue) {
  const dshEnv = collectDshEnv(ctx, exec);
  const base = {
    workdir: resolveWorkdir(request.workdir, cwd),
    timeoutMs: request.timeoutMs,
    onExpiry: request.onTimeout === 'kill' ? 'kill' : 'none',
    dshEnv,
  };
  const sandboxPolicy = resolveSandboxPolicy(ctx, exec);
  if (sandboxPolicy !== undefined) base.sandboxPolicy = sandboxPolicy;
  if (request.language === 'shell') {
    if (request.stdin !== undefined) base.stdin = request.stdin;
    // pwsh -Command does not exit with the last native command's status, so
    // make that status the command's own exit code.
    return { command: wrapCommand(request.command, request.dialect), ...base };
  }
  return {
    command: prologue ?? '',
    // The bash prologue pipes the stdin body; pwsh embeds the body in the
    // command because pwsh -Command does not forward stdin to native children.
    ...(request.dialect === 'pwsh' ? {} : { stdin: request.script }),
    ...base,
  };
}

/**
 * Append the PowerShell exit-status propagation to a shell command. A bash
 * command's status is already the command's own status, so it is returned
 * unchanged.
 * @param {string} command the model command.
 * @param {string | undefined} dialect host shell dialect (`bash` | `pwsh`).
 * @returns {string} the command handed to the executor.
 */
export function wrapCommand(command, dialect) {
  if (dialect !== 'pwsh') return command;
  return `${command}\n; exit $LASTEXITCODE`;
}

/**
 * Read the session working directory through the host working-directory
 * service, when present.
 * @param {object} ctx plugin context.
 * @param {object} exec tool execution context.
 * @returns {Promise<string | undefined>} the ensured directory.
 */
export async function ensureSessionCwd(ctx, exec) {
  const workingDirectory = ctx.get('workingDirectory');
  if (workingDirectory === undefined || exec.agent === undefined) return undefined;
  try {
    return await workingDirectory.ensure(exec.agent, exec.signal);
  } catch (error) {
    if (exec.signal?.aborted) throw error;
    throw new HarnessError(
      `working directory is unavailable for this session: ${describeError(error)}`,
      'WORKDIR_UNAVAILABLE',
      { cause: error },
    );
  }
}

/**
 * @param {string | undefined} modelWorkdir the model-supplied workdir.
 * @param {string | undefined} sessionCwd the session working directory.
 * @returns {string | undefined} the workdir handed to the executor.
 */
export function resolveWorkdir(modelWorkdir, sessionCwd) {
  if (modelWorkdir === undefined) return sessionCwd;
  if (sessionCwd === undefined) return modelWorkdir;
  if (isAbsolutePath(modelWorkdir)) return modelWorkdir;
  const separator = sessionCwd.includes('\\') ? '\\' : '/';
  return `${sessionCwd.replace(/[\\/]+$/, '')}${separator}${modelWorkdir}`;
}

/**
 * @param {string} path candidate path.
 * @returns {boolean} whether the path is absolute on the current platform.
 */
export function isAbsolutePath(path) {
  return /^[a-zA-Z]:[\\/]/.test(path) || path.startsWith('\\\\') || path.startsWith('/');
}

/**
 * @param {object} ctx plugin context.
 * @param {object} exec tool execution context.
 * @returns {unknown} the host sandbox policy for this call, or undefined.
 */
function resolveSandboxPolicy(ctx, exec) {
  const sandboxPolicy = ctx.get('sandboxPolicy');
  if (sandboxPolicy === undefined) return undefined;
  return sandboxPolicy.resolve({
    ...(exec.agent !== undefined ? { session: exec.agent.session } : {}),
    ...(exec.parent !== undefined ? { parent: exec.parent.token } : {}),
  });
}

/**
 * @param {object} ctx plugin context.
 * @param {object} exec tool execution context.
 * @returns {Record<string, string> | undefined} DSH_* environment for the execution.
 */
function collectDshEnv(ctx, exec) {
  const shellEnv = ctx.get('shellEnv');
  if (shellEnv === undefined || typeof shellEnv.collect !== 'function') return undefined;
  return shellEnv.collect(exec);
}

/**
 * Turn a host `ShellRunResult` into the first-page fields of the structured
 * result. The complete stream text is handed to the page store by the caller.
 * @param {object} result host result.
 * @returns {{ ok: boolean, exit_code: number | null, signal: string | null, timed_out: boolean, killed: boolean, duration_ms: number, stdout: object, stderr: object, sandbox?: object }} outcome fields.
 */
export function summarizeResult(result) {
  const exitCode = result.exitCode ?? null;
  const signal = result.signal ?? null;
  const timedOut = result.timedOut === true;
  return {
    ok: exitCode === 0 && signal === null && !timedOut && result.aborted !== true,
    exit_code: exitCode,
    signal,
    timed_out: timedOut,
    killed: false,
    duration_ms: 0,
    stdout: {
      text: result.stdout?.text ?? '',
      bytes: byteLength(result.stdout?.text ?? ''),
      truncated: result.stdout?.truncated === true,
      cursor: null,
      spill_path: result.stdout?.spillPath ?? null,
    },
    stderr: {
      text: result.stderr?.text ?? '',
      bytes: byteLength(result.stderr?.text ?? ''),
      truncated: result.stderr?.truncated === true,
      cursor: null,
      spill_path: result.stderr?.spillPath ?? null,
    },
    ...(result.sandbox !== undefined
      ? { sandbox: { mode: result.sandbox.mode, denied: result.sandbox.denied === true } }
      : {}),
  };
}

/**
 * Convert an abort into the tool abort error the host recognizes.
 * @param {AbortSignal | undefined} signal the call signal.
 * @param {unknown} error the thrown error.
 * @returns {Error} the error to propagate.
 */
export function mapAbort(signal, error) {
  if (signal?.aborted && error === signal.reason) return new ToolAbortedError(signal.reason);
  if (error instanceof HarnessError) return error;
  return error instanceof Error ? error : new Error(String(error));
}

/**
 * @param {unknown} error any thrown value.
 * @returns {string} a one-line description.
 */
export function describeError(error) {
  if (error instanceof Error) return error.message;
  return String(error);
}
