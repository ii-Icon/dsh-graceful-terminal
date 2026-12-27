/**
 * Persistent-shell command classification (V3 M5): decides whether a
 * `term_run(persist: true)` command can run on the one-shot executor with the
 * snapshot as extra env (no state-changing syntax) or must run in the PTY.
 * The classifier is intentionally conservative: anything it cannot prove
 * stateless goes to the PTY path.
 * @module dsh-graceful-terminal/persistent-plan
 */

/** Shell syntax that changes persistent state (cwd, environment, functions, aliases). */
const STATEFUL_PATTERNS = [
  /(?:^|[\s;&|(])(?:cd|chdir|pushd|popd|set-location|sl|push-location|pop-location|set|export|unset|declare|typeset|readonly|local|source|eval|exec|alias|unalias|function|new-alias|set-alias|remove-alias|set-variable|remove-variable|new-variable)(?=$|[\s;&|()])/i,
  /\$env:/i,
  /(?:^|[\s;&|(])\.\s+\S/,
  /(?:^|[\s;&|(])(?:source|\.)\s/,
  /(?:^|[\s;&|])(?:[A-Za-z_][A-Za-z0-9_]*)\s*\(\s*\)\s*\{/,
  /(?:^|[\s;&|])(?:[A-Za-z_][A-Za-z0-9_]*)\s*=\s*[^=]/,
  /(?:^|[\s;&|])(?:\$[A-Za-z_][A-Za-z0-9_]*|[A-Za-z_][A-Za-z0-9_]*)\s*\+?=/,
  /\bfunction\s+[A-Za-z_]/i,
];

/** Syntax that needs an interactive terminal or is not safe to wrap. */
const INTERACTIVE_PATTERNS = [
  /(?:^|[\s;&|(])(?:read|select|pause|more|less|vim?|nano|top|htop|ssh|telnet|ftp|sftp)(?=$|[\s;&|()])/i,
  /(?:^|[\s;&|(])(?:sudo|doas)(?=$|[\s;&|()])/i,
];

/** Bash syntax whose state (functions, aliases) does not travel in the snapshot env. */
const PTY_ONLY_PATTERNS = [
  /(?:^|[\s;&|(])(?:alias|unalias|function|source|\.)\s/i,
  /\bfunction\s+[A-Za-z_]/i,
  /(?:^|[\s;&|])[A-Za-z_][A-Za-z0-9_]*\s*\(\s*\)\s*\{/,
];

/**
 * Check whether a command changes persistent shell state (cwd, environment,
 * functions, aliases) and therefore cannot run on the snapshot fast path.
 * @param {string} command shell command.
 * @returns {boolean} true when the command may change persistent state.
 */
export function changesPersistentState(command) {
  if (typeof command !== 'string' || command.trim().length === 0) return false;
  if (STATEFUL_PATTERNS.some((pattern) => pattern.test(command))) return true;
  if (INTERACTIVE_PATTERNS.some((pattern) => pattern.test(command))) return true;
  // Unbalanced quotes or heredocs: the wrapper may not parse the same way.
  if ((command.match(/["']/g)?.length ?? 0) % 2 !== 0) return true;
  if (command.includes('<<')) return true;
  return false;
}

/**
 * Decide how one `persist: true` command runs in the snapshot mode.
 * @param {string} command shell command.
 * @returns {'snapshot' | 'pty-only' | 'pty'} plan: `snapshot` runs on the one-shot executor with the snapshot env; `pty-only` needs a PTY for its state (functions, aliases, sourcing); `pty` is any other state-changing command.
 */
export function planPersistentCommand(command) {
  if (!changesPersistentState(command)) return 'snapshot';
  if (PTY_ONLY_PATTERNS.some((pattern) => pattern.test(command))) return 'pty-only';
  return 'pty';
}
