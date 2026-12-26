/**
 * Locates the interpreter used for `language: python | node` runs and
 * probes that it answers. Precedence: explicit plugin config path, then a
 * host-provided path, then the executable name resolved by the host shell.
 * A probe failure is reported as SCRIPT_RUNTIME_UNAVAILABLE so the model can
 * fix the config instead of reading a raw shell error.
 * @module dsh-graceful-terminal/runtime
 */

import { ScriptRuntimeUnavailableError, ToolContextUnavailableError } from './errors.js';
import { quoteProgram } from './scripts.js';

/**
 * Candidate executable for a script language.
 * @param {object} config resolved plugin configuration.
 * @param {'python' | 'node'} language script language.
 * @returns {string} configured path, host-provided path, or the bare program name.
 */
export function executableFor(config, language) {
  if (language === 'python') return config.pythonPath ?? 'python';
  if (typeof config.nodePath === 'string' && config.nodePath.length > 0) return config.nodePath;
  // DSH_NODE_EXECUTABLE may point at the Electron executable running as Node;
  // only reuse it when its name identifies a node binary.
  const hostNode = process.env?.DSH_NODE_EXECUTABLE;
  if (typeof hostNode === 'string' && hostNode.length > 0 && /node(\.exe)?$/i.test(hostNode)) return hostNode;
  return 'node';
}

/**
 * Build a command that checks the program starts and prints its version in
 * the dialect the host shell runs. The exit code is 0 only when it starts.
 * @param {string} executable program path or name.
 * @param {string | undefined} dialect host shell dialect (`bash` | `pwsh`).
 * @returns {string} probe command.
 */
export function probeCommand(executable, dialect) {
  const quoted = quoteProgram(executable, dialect);
  if (dialect === 'pwsh') {
    // PowerShell does not propagate a native command's status on its own, so
    // the probe exits with the interpreter's own $LASTEXITCODE.
    return `& ${quoted} --version; exit $LASTEXITCODE`;
  }
  return `command -v -- ${quoted} >/dev/null 2>&1 || exit 127; ${quoted} --version`;
}

/**
 * Resolve the shell dialect the host shell executor runs. The executor's
 * resolved program dialect is authoritative: a composition on Windows can run
 * a bash shell (and the terminal backend defaults to bash on every platform).
 * Only when the shell service exposes no program dialect is the platform
 * convention used as a fallback.
 * @param {object | undefined} shell host shell executor service.
 * @returns {'bash' | 'pwsh'} dialect.
 */
export function shellDialectOf(shell) {
  const dialect = shell?.program?.dialect;
  if (dialect === 'bash' || dialect === 'pwsh') return dialect;
  return process.platform === 'win32' ? 'pwsh' : 'bash';
}

/**
 * Probe that an interpreter starts: run `<program> --version` through the
 * host shell. A missing program, a non-zero exit, or a spawn failure all
 * surface as unavailable. The host shell executor requires a working
 * directory, so the probe resolves the session working directory (read-only)
 * or falls back to the host's boot directory.
 * @param {object} ctx plugin context.
 * @param {object} config resolved plugin configuration.
 * @param {'python' | 'node'} language script language.
 * @param {string | undefined} workdir session working directory.
 * @returns {Promise<string>} the executable to use on stdin.
 */
export async function assertScriptRuntime(ctx, config, language, workdir) {
  const shell = ctx.get('shell');
  if (shell === undefined) {
    throw new ToolContextUnavailableError('script runs require the shell executor service (load @deepseek-ai/dsh-shell in this composition)');
  }
  const executable = executableFor(config, language);
  const dialect = shellDialectOf(shell);
  const program = language === 'node' ? 'node' : 'python';
  let exitCode = null;
  let stderr = '';
  try {
    const request = {
      command: probeCommand(executable, dialect),
      timeoutMs: 5000,
      onExpiry: 'kill',
      stdoutMaxBytes: 2048,
    };
    const spec = shell.resolve(workdir !== undefined ? { ...request, workdir } : request);
    const result = await (await shell.execute(spec)).result();
    exitCode = result.exitCode;
    stderr = result.stderr?.text ?? '';
  } catch (error) {
    throw new ScriptRuntimeUnavailableError(
      `cannot start the ${program} interpreter at ${executable}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  if (exitCode !== 0) {
    const detail = stderr.trim().length > 0 ? `: ${stderr.trim()}` : '';
    throw new ScriptRuntimeUnavailableError(
      `the ${program} interpreter is not available at ${executable} (probe exited with ${exitCode}${detail}); set ${language === 'node' ? 'nodePath' : 'pythonPath'} to an interpreter that starts in the shell, or run the code as a shell command`,
    );
  }
  return executable;
}
