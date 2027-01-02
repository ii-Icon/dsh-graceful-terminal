/**
 * Adapts the host ShellExecutor (`ctx.shell`) into one foreground call. All
 * policy (sandbox, approval, cwd, env) stays with the host executor: this
 * module only shapes the request and turns the result into the structured
 * `term_run` value.
 * @module dsh-graceful-terminal/shell
 */

import { HarnessError, SandboxEscalationError, ToolAbortedError } from './errors.js';
import { byteLength } from './utf8.js';

/** Every escalation target a confined composition may request (`dsh-sandbox` ESCALATION_TARGETS). */
export const ESCALATION_TARGETS = ['workspace-write', 'danger-full-access'];

/** What a call may escalate to from the mode it runs under (`dsh-sandbox` WIDER_MODES). */
export const WIDER_MODES = {
  'read-only': ['workspace-write', 'danger-full-access'],
  'workspace-write': ['danger-full-access'],
};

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
 * @param {unknown} [sandboxPolicy] the call's policy (a one-shot escalated mode after approval); defaults to the standing policy.
 * @returns {Promise<object>} a `ShellExecRequest`-compatible object.
 */
export async function buildShellRequest(ctx, request, exec, cwd, prologue, sandboxPolicy = undefined) {
  const dshEnv = collectDshEnv(ctx, exec);
  const base = {
    workdir: resolveWorkdir(request.workdir, cwd),
    timeoutMs: request.timeoutMs,
    onExpiry: request.onTimeout === 'kill' ? 'kill' : 'none',
    dshEnv,
    ...(request.env !== undefined ? { env: request.env } : {}),
  };
  const policy = sandboxPolicy !== undefined ? sandboxPolicy : resolveSandboxPolicy(ctx, exec);
  if (policy !== undefined) base.sandboxPolicy = policy;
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
export function resolveSandboxPolicy(ctx, exec) {
  const sandboxPolicy = ctx.get('sandboxPolicy');
  if (sandboxPolicy === undefined) return undefined;
  return sandboxPolicy.resolve({
    ...(exec.agent !== undefined ? { session: exec.agent.session } : {}),
    ...(exec.parent !== undefined ? { parent: exec.parent.token } : {}),
  });
}

/**
 * Whether this composition confines commands and therefore advertises (and
 * enforces) the `sandbox_permissions`/`justification` pair: the mounted
 * executor declares a default sandbox mode. Mirrors `dsh-tool-bash`, which
 * advertises escalation only when a confining executor is composed.
 * @param {object} shell host ShellExecutor.
 * @returns {boolean} true when escalation fields are available.
 */
export function escalationAvailable(shell) {
  return shell?.sandboxMode !== undefined && shell.sandboxMode !== null;
}

/**
 * Validate the escalation argument pairing a schema cannot express:
 * `sandbox_permissions` and `justification` travel together, and the
 * justification must be a non-empty sentence. Mirrors `dsh-sandbox`.
 * @param {string | undefined} sandboxPermissions requested target mode.
 * @param {string | undefined} justification the model's reason.
 */
export function validateEscalationArgs(sandboxPermissions, justification) {
  if (sandboxPermissions !== undefined && justification === undefined) {
    throw new SandboxEscalationError('invalid escalation: sandbox_permissions requires a justification', 'SANDBOX_ESCALATION_INVALID_ARGUMENT');
  }
  if (justification !== undefined && sandboxPermissions === undefined) {
    throw new SandboxEscalationError('invalid escalation: justification is only valid together with sandbox_permissions', 'SANDBOX_ESCALATION_INVALID_ARGUMENT');
  }
  if (justification !== undefined && justification.trim().length === 0) {
    throw new SandboxEscalationError('invalid justification: expected a non-empty sentence', 'SANDBOX_ESCALATION_INVALID_ARGUMENT');
  }
}

/**
 * Resolve one `sandbox_permissions` request through the host approval
 * service BEFORE anything executes, using the same fail-closed sequence as
 * `dsh-sandbox`'s `approveEscalation`: repeating the call's effective mode
 * returns it without approval; a strictly wider mode requires a grant; any
 * other outcome throws a `SandboxEscalationError` and nothing runs.
 * @param {object} ctx plugin context.
 * @param {object} shell host ShellExecutor (for the confining check).
 * @param {object} exec tool execution context.
 * @param {string | undefined} requestedMode requested target mode.
 * @param {string | undefined} justification the model's reason.
 * @param {unknown} standingPolicy the call's standing sandbox policy.
 * @returns {Promise<unknown>} the policy to run this call under (standing or approved mode).
 */
export async function approveEscalation(ctx, shell, exec, requestedMode, justification, standingPolicy) {
  if (requestedMode === undefined) return standingPolicy;
  const effectiveMode = standingPolicy?.mode;
  if (effectiveMode === undefined) {
    throw new SandboxEscalationError(
      'sandbox_permissions is not available in this composition (no sandboxing executor to escalate)',
      'SANDBOX_ESCALATION_UNAVAILABLE',
    );
  }
  if (!escalationAvailable(shell)) {
    throw new SandboxEscalationError(
      'sandbox_permissions is not available in this composition (no sandboxing executor to escalate)',
      'SANDBOX_ESCALATION_UNAVAILABLE',
    );
  }
  validateEscalationArgs(requestedMode, justification);
  if (requestedMode === effectiveMode) return standingPolicy;
  if (!(WIDER_MODES[effectiveMode] ?? []).includes(requestedMode)) {
    throw new SandboxEscalationError(
      `sandbox escalation to "${requestedMode}" is not strictly wider than this call's current "${effectiveMode}" mode`,
      'SANDBOX_ESCALATION_INVALID_ARGUMENT',
    );
  }
  const approver = ctx.get('approval');
  if (approver === undefined || typeof approver.request !== 'function') {
    throw new SandboxEscalationError(
      `sandbox escalation to "${requestedMode}" requires approval, but no approval service is composed`,
      'SANDBOX_ESCALATION_UNAVAILABLE',
    );
  }
  if (exec.agent === undefined) {
    throw new SandboxEscalationError(
      `sandbox escalation to "${requestedMode}" requires approval, but the call has no agent to route it through`,
      'SANDBOX_ESCALATION_UNAVAILABLE',
    );
  }
  let outcome;
  try {
    outcome = await approver.request({
      agent: exec.agent,
      toolName: 'term_run',
      callId: exec.callId,
      reason: `escalate sandbox to ${requestedMode}: ${justification ?? ''}`,
      displayReason: {
        en: `Allow this command to run with ${requestedMode} sandbox access? Reason: ${justification ?? ''}`,
        zh: `允许该命令以 ${requestedMode} 沙箱权限执行吗？原因：${justification ?? ''}`,
      },
      ...(exec.signal !== undefined ? { signal: exec.signal } : {}),
    });
  } catch (error) {
    if (exec.signal?.aborted) throw error;
    throw error;
  }
  switch (outcome) {
    case 'allowed-once':
      return { ...standingPolicy, mode: requestedMode };
    case 'rejected':
      throw new SandboxEscalationError(
        `the user rejected escalating this command to "${requestedMode}"; it stays denied, so stop and explain instead of working around it`,
        'SANDBOX_ESCALATION_REJECTED',
      );
    case 'cancelled':
      if (exec.signal !== undefined) {
        if (typeof exec.signal.throwIfAborted === 'function') exec.signal.throwIfAborted();
        else if (exec.signal.aborted) throw exec.signal.reason;
      }
      throw new SandboxEscalationError(`approval for escalating to "${requestedMode}" was cancelled`, 'SANDBOX_ESCALATION_CANCELLED');
    case 'unavailable':
      throw new SandboxEscalationError(
        `sandbox escalation to "${requestedMode}" requires approval, but no approval channel is available`,
        'SANDBOX_ESCALATION_UNAVAILABLE',
      );
    default:
      throw new SandboxEscalationError(`approval returned an unexpected outcome: ${String(outcome)}`, 'SANDBOX_ESCALATION_UNAVAILABLE');
  }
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
 * Read the effective sandbox mode present on a settled result, or the call's
 * requested policy when the executor reported no sandbox facts.
 * @param {object} result host result.
 * @returns {string | undefined} the mode.
 */
export function sandboxModeOf(result) {
  return result?.sandbox?.mode;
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
