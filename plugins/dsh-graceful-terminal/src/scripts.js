/**
 * Script-language shell prologues. The script body arrives on stdin, is kept
 * in the shell's memory for the duration of the call, and is handed to the
 * interpreter without ever touching the workspace filesystem.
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
 * shell dialect. The pipe exits with the interpreter's status (last command),
 * so a script failure is a normal non-zero exit and a missing interpreter is
 * an explicit exit 126/127 with stderr. The prologue never writes a script
 * file.
 * @param {'python' | 'node'} language script language.
 * @param {string | undefined} [dialect] host shell dialect (`bash` | `pwsh`).
 * @param {string} [target] interpreter path or name (defaults to the language name).
 * @returns {string} the shell prologue.
 */
export function scriptPrologue(language, dialect, target) {
  const name = language === 'node' ? 'node' : 'python';
  const program = target ?? name;
  const quoted = quoteProgram(program, dialect);
  if (dialect === 'pwsh') {
    // `pwsh -Command` does not forward its stdin pipe to a native child, so
    // read the script body in PowerShell and pipe it into the interpreter.
    const probe = `if (-not (Get-Command -Name ${quoted} -ErrorAction SilentlyContinue)) { [Console]::Error.WriteLine('DSH_TERM_RUNTIME_MISSING: ${name} runtime not found'); exit 127 }`;
    const run = `$input | Out-String | & ${quoted} -`;
    return [probe, run].join('; ');
  }
  const probe = `if ! command -v -- ${quoted} >/dev/null 2>&1; then echo "DSH_TERM_RUNTIME_MISSING: ${name} runtime not found" >&2; exit 127; fi`;
  const run = `cat | ${quoted} -`;
  return [probe, run].join('\n');
}
