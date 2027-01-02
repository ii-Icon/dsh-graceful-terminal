/**
 * Host capability adapter (V3 M4): probes the optional host services this
 * plugin depends on, so a composition that lacks one of them (for example a
 * Desktop profile without the experimental terminal bundle) loads and
 * degrades explicitly instead of failing at the first call.
 * @module dsh-graceful-terminal/host-adapter
 */

/**
 * Probe the host services this plugin reads. Every entry is optional: the
 * plugin injects only `tools` and `shell`, and reads the rest through
 * `ctx.get(name)`.
 * @param {object} ctx plugin context.
 * @returns {{ terminals: boolean, terminalBackends: string[], restrict: boolean, toolsChange: boolean, systemPrompt: boolean, shell: boolean, jobs: boolean, shellEnv: boolean, workingDirectory: boolean, terminalController: boolean }} capability facts.
 */
export function probeHost(ctx) {
  const get = (name) => (typeof ctx?.get === 'function' ? ctx.get(name) : undefined);
  const terminals = get('terminals');
  let terminalBackends = [];
  if (terminals !== undefined && typeof terminals.listBackends === 'function') {
    try {
      const listed = terminals.listBackends();
      if (Array.isArray(listed)) terminalBackends = listed.filter((item) => typeof item === 'string');
    } catch {
      // A backend listing failure only removes the backend facts; the terminal
      // service itself stays reported as present.
      terminalBackends = [];
    }
  }
  const shell = get('shell');
  const shellEnv = get('shellEnv');
  return {
    terminals: terminals !== undefined,
    terminalBackends,
    restrict: typeof ctx?.on === 'function',
    toolsChange: typeof ctx?.on === 'function',
    systemPrompt: get('systemPrompt') !== undefined,
    shell: shell !== undefined && typeof shell.resolve === 'function' && typeof shell.execute === 'function',
    jobs: get('jobs') !== undefined,
    shellEnv: shellEnv !== undefined,
    workingDirectory: get('workingDirectory') !== undefined,
    terminalController: get('terminalController') !== undefined,
  };
}

/**
 * Notes explaining every capability the plugin could not find. Empty when
 * the composition has everything the plugin can use.
 * @param {ReturnType<typeof probeHost>} probe capability facts.
 * @param {{ persistent: boolean, persistentMode: string }} options configuration facts.
 * @returns {string[]} degradation notes for `term_state.notes`.
 */
export function capabilityNotes(probe, options = { persistent: false, persistentMode: 'auto' }) {
  const notes = [];
  if (!probe.shell) notes.push('shell executor service is not loaded; term_run cannot execute commands');
  if (!probe.systemPrompt) notes.push('systemPrompt service is not loaded; prompt guidance is skipped');
  if (!probe.jobs) notes.push('background job registry is not loaded; run_in_background and timeout promote are unavailable');
  if (!probe.workingDirectory) notes.push('working directory service is not loaded; session cwd is unavailable');
  if (!probe.shellEnv) notes.push('shell env registry is not loaded; DSH_* names fall back to the built-in defaults');
  if (!probe.terminals) {
    if (options.persistent && options.persistentMode !== 'pty') {
      notes.push('terminal service (ctx.terminals) is not loaded; persistent shell runs in snapshot mode (cwd and exported variables persist across calls, no interactive programs)');
    } else if (options.persistent) {
      notes.push('terminal service (ctx.terminals) is not loaded; persistent shell is unavailable (mount @deepseek-ai/dsh-terminal and a shell backend, or use persistentMode "snapshot")');
    } else {
      notes.push('terminal service (ctx.terminals) is not loaded; term_session and persistent shell are unavailable');
    }
  } else if (options.persistent && options.persistentMode === 'auto' && probe.terminalBackends.length > 0 && !probe.terminalBackends.includes('shell')) {
    notes.push(`terminal service (ctx.terminals) has no "shell" backend (registered: ${probe.terminalBackends.join(', ')}); persistent shell needs terminalBackendType set to a registered backend`);
  }
  if (!probe.restrict) notes.push('tools.restrict is unavailable; disableHostTools cannot hide host tools in this composition');
  return notes;
}

/**
 * Resolve which persistent-shell implementation the composition should use.
 * `pty` keeps the interactive terminal-backed shell; `snapshot` keeps only
 * the cwd/exported-variable snapshot across one-shot runs; `auto` picks PTY
 * when the terminal service has a matching backend and falls back to the
 * snapshot otherwise.
 * @param {{ persistentMode: string, terminalBackendType: string, enablePersistent: boolean }} config resolved configuration.
 * @param {ReturnType<typeof probeHost>} probe capability facts.
 * @returns {'pty' | 'snapshot' | 'disabled'} resolved persistent mode.
 */
export function resolvePersistentMode(config, probe) {
  if (config.enablePersistent !== true) return 'disabled';
  if (config.persistentMode === 'snapshot') return 'snapshot';
  if (config.persistentMode === 'pty') return 'pty';
  const backendType = config.terminalBackendType ?? 'shell';
  if (!probe.terminals) return 'snapshot';
  if (probe.terminalBackends.length > 0 && !probe.terminalBackends.includes(backendType)) return 'snapshot';
  return 'pty';
}
