/**
 * Script-language shell prologues. The script body reaches the interpreter on
 * stdin, is kept in the shell's memory for the duration of the call, and never
 * touches the workspace filesystem.
 * @module dsh-graceful-terminal/scripts
 */

/**
 * Quote a program path for the host shell dialect. Exposed so the runtime
 * probe and the prologue quote identically.
 * @param {string} executable program path or name.
 * @param {string | undefined} dialect host shell dialect (`bash` | `pwsh`).
 * @returns {string} quoted program.
 */
export function quoteProgram(executable, dialect) {
  if (dialect === 'pwsh') return `'${executable.replaceAll("'", "''")}'`;
  return `'${executable.replaceAll("'", "'\\''")}'`;
}

/**
 * Prologue for `language: python` and `language: node`, shaped for the host
 * shell dialect. A missing interpreter exits 127 with a marker on stderr. A
 * pwsh prologue embeds the script as a single-quoted string and pipes it into
 * the interpreter, then exits with the interpreter's status; a bash prologue
 * pipes the stdin body directly (its status is the pipeline status).
 * @param {'python' | 'node'} language script language.
 * @param {string | undefined} [dialect] host shell dialect (`bash` | `pwsh`).
 * @param {string} [target] interpreter path or name (defaults to the language name).
 * @param {string} [script] script body; required for the pwsh dialect.
 * @returns {string} the shell prologue.
 */
export function scriptPrologue(language, dialect, target, script = '') {
  const name = language === 'node' ? 'node' : 'python';
  const program = target ?? name;
  const quoted = quoteProgram(program, dialect);
  if (dialect === 'pwsh') {
    // `pwsh -Command` does not forward its stdin pipe to a native child, and
    // PowerShell does not propagate the native exit code; embed, pipe, exit.
    const probe = `if (-not (Get-Command -Name ${quoted} -ErrorAction SilentlyContinue)) { [Console]::Error.WriteLine('DSH_TERM_RUNTIME_MISSING: ${name} runtime not found'); exit 127 }`;
    const body = script.replaceAll("'", "''");
    const run = `$__dsh_script = @'\n${body}\n'@; $__dsh_script | & ${quoted} -; exit $LASTEXITCODE`;
    return [probe, run].join('; ');
  }
  const probe = `if ! command -v -- ${quoted} >/dev/null 2>&1; then echo "DSH_TERM_RUNTIME_MISSING: ${name} runtime not found" >&2; exit 127; fi`;
  const run = `cat | ${quoted} -`;
  return [probe, run].join('\n');
}

/**
 * One-line script command for the persistent PTY shell (V3/V4 M7): the
 * script body is embedded in the command line (the PTY send has no separate
 * stdin channel), run in the current shell, and its exit status is returned
 * as the command's own status so the persistent wrapper reports it. Unlike
 * `scriptPrologue`, it does not `exit` the shell.
 * @param {'python' | 'node'} language script language.
 * @param {string | undefined} dialect host shell dialect (`bash` | `pwsh`).
 * @param {string} target interpreter path or name.
 * @param {string} script script body.
 * @returns {string} one-line shell command.
 */
export function persistentScriptCommand(language, dialect, target, script) {
  const name = language === 'node' ? 'node' : 'python';
  const program = target ?? name;
  const quoted = quoteProgram(program, dialect);
  if (dialect === 'pwsh') {
    const body = script.replaceAll("'", "''");
    return `if (-not (Get-Command -Name ${quoted} -ErrorAction SilentlyContinue)) { [Console]::Error.WriteLine('DSH_TERM_RUNTIME_MISSING: ${name} runtime not found'); $global:LASTEXITCODE = 127 } else { $__dsh_script = @'\n${body}\n'@; $__dsh_script | & ${quoted} - }`;
  }
  // A missing interpreter reports 127 without leaving the shell; the
  // interpreter's own status becomes the wrapper's status.
  return `if ! command -v -- ${quoted} >/dev/null 2>&1; then echo "DSH_TERM_RUNTIME_MISSING: ${name} runtime not found" >&2; (exit 127); else cat <<'DSH_TERM_SCRIPT_EOF' | ${quoted} -\n${script}\nDSH_TERM_SCRIPT_EOF\nfi`;
}
