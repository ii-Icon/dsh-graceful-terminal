/**
 * Persistent-shell router (V5 M10/M11): when the composition has both a PTY
 * terminal service and the one-shot shell executor, the router keeps the
 * snapshot state as the default (each `persist: true` call is one `shell.execute`
 * on the one-shot executor) and lazily starts a PTY persistent shell only when
 * a command needs it:
 *   - `persistentPreference: 'snapshot'` (default) — snapshot first, PTY only
 *     when needed (functions, aliases, interactive programs, state the snapshot
 *     cannot carry) or when a previous call marked the agent in the PTY;
 *   - `persistentPreference: 'pty'` — PTY first, never snapshot;
 *   - `persistentPreference: 'off'` — the composition's resolved mode (the
 *     `persistentMode` setting) decides, equivalent to the V4 behavior.
 * A PTY shell is seeded from the snapshot state (cwd + exported env) the first
 * time it is needed, so state committed through snapshot calls is not lost.
 * @module dsh-graceful-terminal/persistent-router
 */

import { HarnessError, ToolContextUnavailableError } from './errors.js';
import { createSnapshotRegistry, SNAPSHOT_NONCE_ENV } from './persistent-snapshot.js';
import { planPersistentCommand } from './persistent-plan.js';

/**
 * Interactive programs that need a real terminal (stdin prompt). Package
 * managers are intentionally absent: `npm install` and `npx` usually run
 * non-interactively, and routing every package command to the slower PTY
 * would defeat the snapshot fast path. Direct interactive invocations (for
 * example `npx some-cli` or `pnpm dev`) keep working in the PTY.
 */
const INTERACTIVE_PROGRAMS = ['read', 'select', 'pause', 'more', 'less', 'vim', 'vi', 'nano', 'top', 'htop', 'ssh', 'telnet', 'ftp', 'sftp'];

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
 * Classify a persistent command for routing. `needsPty` is true when the
 * snapshot state cannot carry the command's effects or the command needs a
 * real terminal; `reason` names the first cause for the result note.
 * @param {string} command shell command.
 * @param {'bash' | 'pwsh'} dialect shell dialect.
 * @returns {{ needsPty: boolean, reason?: string }} classification.
 */
export function classifyPersistentCommand(command, dialect = 'bash') {
  if (typeof command !== 'string' || command.trim().length === 0) return { needsPty: false };
  if (/(?:^|[\s;&|(])(?:sudo|doas)(?=$|[\s;&|()])/i.test(command)) {
    return { needsPty: true, reason: 'interactive sudo' };
  }
  const plan = planPersistentCommand(command);
  if (plan === 'pty-only') {
    return { needsPty: true, reason: 'shell function or alias definition' };
  }
  const program = interactiveProgram(command);
  if (program !== undefined) return { needsPty: true, reason: `interactive program (${program})` };
  if (plan === 'pty') {
    // State-changing commands still work in the snapshot (cwd + exports are
    // reported); only syntax the snapshot cannot carry needs the PTY.
    if (dialect === 'pwsh' && /\$env:/i.test(command)) {
      // $env: assignment is exported into the snapshot env by the wrapper too.
      return { needsPty: false };
    }
    return { needsPty: false };
  }
  return { needsPty: false };
}

/**
 * Find an interactive program name in the command (first word of a simple
 * command, or after `|`, `&&`, `;`).
 * @param {string} command shell command.
 * @returns {string | undefined} program name, if interactive.
 */
function interactiveProgram(command) {
  if (/(?:^|[\s;&|(])(?:read|select)\b/.test(command)) return 'read';
  for (const part of command.split(/(?:\|\||&&|[;|])/)) {
    const word = part.trim().split(/\s+/)[0] ?? '';
    const base = word.replace(/^.*[\\/]/, '').replace(/\.exe$/i, '');
    if (INTERACTIVE_PROGRAMS.includes(base)) return base;
  }
  return undefined;
}

/**
 * Build the seeding command for a PTY shell from a snapshot state: change to
 * its cwd and export its env entries. Returns undefined when there is nothing
 * to seed (no snapshot or an empty state).
 * @param {object | undefined} snapshot `{ cwd, env }` from snapshot state.
 * @param {'bash' | 'pwsh'} dialect shell dialect.
 * @returns {string | undefined} seed command.
 */
export function seedCommand(snapshot, dialect) {
  if (snapshot === undefined) return undefined;
  const lines = [];
  if (snapshot.cwd) {
    lines.push(dialect === 'pwsh' ? `Set-Location -LiteralPath ${quoteForPwsh(snapshot.cwd)}` : `cd -- ${quoteForBash(snapshot.cwd)}`);
  }
  for (const [key, value] of Object.entries(snapshot.env ?? {})) {
    if (key === '__DSH_GRACEFUL_STATE' || key === SNAPSHOT_NONCE_ENV) continue;
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    lines.push(dialect === 'pwsh'
      ? `$env:${key} = ${quoteForPwsh(value)}`
      : `export ${key}=${quoteForBash(value)}`);
  }
  return lines.length === 0 ? undefined : lines.join('; ');
}

/**
 * Create the V5 router over the snapshot and PTY registries.
 * @param {object} ctx plugin context.
 * @param {object} options router inputs.
 * @param {object} options.config resolved configuration.
 * @param {'bash' | 'pwsh'} options.dialect shell dialect.
 * @param {object} options.snapshot snapshot registry (always created when the shell service exists).
 * @param {object | undefined} options.pty PTY registry, when the composition can provide one.
 * @param {'auto' | 'pty' | 'snapshot' | 'disabled'} options.resolved resolved persistent mode from the host probe.
 * @param {object} [options.probe] host capability facts, for the degraded-availability notice.
 * @returns {object} router registry.
 */
export function createPersistentRouter(ctx, { config, dialect, snapshot, pty, resolved, probe }) {
  const preference = config.persistentPreference ?? 'snapshot';
  // `off` is the V4 composition mode: keep the pre-V5 behavior so the existing
  // persistentMode resolution stays authoritative for that configuration.
  const routing = preference === 'off';
  /** @type {Set<object>} agents whose persistent state lives in the PTY */
  const inPty = new Set();
  let disposed = false;

  const ptyAvailable = pty !== undefined;
  const snapshotAvailable = snapshot !== undefined;
  // Whether the composition has a working PTY terminal path (service + a
  // matching backend); used for the degraded notice in term_state.notes when
  // the preference is "pty" but only the snapshot is available.
  const terminalReady = probe !== undefined
    ? probe.terminals === true && (probe.terminalBackends.length === 0 || probe.terminalBackends.includes(config.terminalBackendType ?? 'shell'))
    : ptyAvailable;

  /**
   * The default backend for one agent: PTY when the preference or an earlier
   * call routed that agent there, otherwise the snapshot.
   * @param {object} owner agent.
   * @returns {'pty' | 'snapshot'} default backend.
   */
  const defaultBackend = (owner) => {
    if (preference === 'pty') return ptyAvailable ? 'pty' : 'snapshot';
    if (preference === 'off') {
      // Composition mode: V4 behavior (the resolved mode decides).
      return resolved === 'pty' ? 'pty' : 'snapshot';
    }
    return inPty.has(owner) && ptyAvailable ? 'pty' : 'snapshot';
  };

  /**
   * Decide which backend runs one call.
   * @param {object} owner agent.
   * @param {string} command shell command.
   * @returns {{ backend: 'pty' | 'snapshot', reason?: string }} route.
   */
  const route = (owner, command) => {
    if (!ptyAvailable) return { backend: 'snapshot' };
    if (!snapshotAvailable) return { backend: 'pty' };
    const preferred = defaultBackend(owner);
    if (preferred === 'pty') return { backend: 'pty' };
    const classification = classifyPersistentCommand(command, dialect);
    if (classification.needsPty) {
      return { backend: 'pty', ...(classification.reason !== undefined ? { reason: classification.reason } : {}) };
    }
    return { backend: 'snapshot' };
  };

  /**
   * Seed a fresh PTY shell from the agent's snapshot state (cwd + exports) so
   * switching backends does not lose state committed by snapshot calls. No-op
   * when the PTY shell already exists for the agent.
   * @param {object} owner agent.
   * @param {object} request run limits.
   * @returns {Promise<void>} resolves after the seed ran.
   */
  const seedPty = async (owner, request, exec) => {
    if (!ptyAvailable || pty.state(owner) !== undefined) return;
    const snapshotState = snapshot?.raw?.(owner);
    const command = seedCommand(snapshotState, dialect);
    if (command === undefined) return;
    const seedExec = exec ?? { agent: owner, signal: request.signal };
    await pty.run(owner, command, { ...request, timeoutMs: 10000 }, seedExec);
  };

  /**
   * Run one foreground command through the router.
   * @param {object} owner agent.
   * @param {string} command shell command.
   * @param {object} request run limits.
   * @param {object} exec execution context.
   * @param {object} [policy] sandbox policy.
   * @returns {Promise<object>} canonical persistent result.
   */
  const run = async (owner, command, request, exec, policy) => {
    if (disposed) throw new HarnessError('the persistent shell router was disposed', 'TOOL_CONTEXT_UNAVAILABLE');
    const decision = route(owner, command);
    if (decision.backend === 'pty' && ptyAvailable) {
      await seedPty(owner, request, exec);
      inPty.add(owner);
      const result = await pty.run(owner, command, request, exec, policy);
      return decision.reason === undefined ? result : { ...result, routed: true, routed_reason: decision.reason, note: routedNote(result.note, decision.reason) };
    }
    if (!snapshotAvailable) {
      throw new ToolContextUnavailableError('persistent shell requires the shell executor service or the host terminal service');
    }
    return snapshot.run(owner, command, request, exec, policy);
  };

  /**
   * Run one script through the router. Scripts do not route by content: the
   * agent's default backend serves them (snapshot by default, PTY when the
   * agent already lives in the PTY or the preference is pty).
   * @param {object} owner agent.
   * @param {object} args validated run arguments.
   * @param {object} request run limits.
   * @param {object} exec execution context.
   * @param {object} [policy] sandbox policy.
   * @returns {Promise<object>} canonical persistent result.
   */
  const runScript = async (owner, args, request, exec, policy) => {
    if (disposed) throw new HarnessError('the persistent shell router was disposed', 'TOOL_CONTEXT_UNAVAILABLE');
    const backend = defaultBackend(owner);
    if (backend === 'pty' && ptyAvailable) {
      await seedPty(owner, request, exec);
      inPty.add(owner);
      return pty.runScript(owner, args, request, exec, policy);
    }
    if (!snapshotAvailable) {
      throw new ToolContextUnavailableError('persistent shell requires the shell executor service or the host terminal service');
    }
    return snapshot.runScript(owner, args, request, exec, policy);
  };

  /**
   * Start one background job through the router.
   * @param {object} owner agent.
   * @param {string} command shell command.
   * @param {object} request run limits.
   * @param {object} exec execution context.
   * @param {object} [policy] sandbox policy.
   * @returns {Promise<object>} background result with `job_id`.
   */
  const runBackground = async (owner, command, request, exec, policy) => {
    if (disposed) throw new HarnessError('the persistent shell router was disposed', 'TOOL_CONTEXT_UNAVAILABLE');
    const decision = route(owner, command);
    if (decision.backend === 'pty' && ptyAvailable) {
      await seedPty(owner, request, exec);
      inPty.add(owner);
      return pty.runBackground(owner, command, request, exec, policy);
    }
    if (!snapshotAvailable) {
      throw new ToolContextUnavailableError('persistent shell requires the shell executor service or the host terminal service');
    }
    return snapshot.runBackground(owner, command, request, exec, policy);
  };

  /**
   * Whether the snapshot fast path can carry one command (used for notes when
   * the PTY is unavailable).
   * @param {string} command shell command.
   * @returns {boolean} true when snapshot can run the command without losing state.
   */
  const snapshotCanCarry = (command) => !classifyPersistentCommand(command, dialect).needsPty;

  return {
    run,
    runScript,
    runBackground,
    reset: async (owner, reason) => {
      inPty.delete(owner);
      await Promise.allSettled([
        snapshotAvailable ? snapshot.reset(owner, reason) : undefined,
        ptyAvailable ? pty.reset(owner, reason) : undefined,
      ]);
    },
    /**
     * Per-agent state for term_state. While the agent lives in the snapshot,
     * the snapshot record is reported; once routed to the PTY, the PTY record
     * is reported. The agent's current default backend is reported as `mode`.
     * @param {object} owner agent.
     * @returns {{ session_id: string, cwd: string, default_mode?: string } | undefined} state.
     */
    state: (owner) => {
      const snapshotState = snapshotAvailable ? snapshot.state(owner) : undefined;
      const ptyState = ptyAvailable ? pty.state(owner) : undefined;
      const backend = defaultBackend(owner);
      if (backend === 'pty' && ptyState !== undefined) return { ...ptyState, default_mode: 'pty' };
      if (backend === 'pty' && ptyState === undefined) {
        const base = snapshotState ?? { session_id: 'snapshot', cwd: '' };
        return { ...base, session_id: 'pty (not started)', default_mode: 'pty' };
      }
      if (snapshotState !== undefined) return { ...snapshotState, default_mode: 'snapshot', ...(ptyState !== undefined ? { pty_session_id: ptyState.session_id } : {}) };
      if (ptyState !== undefined) return { ...ptyState, default_mode: 'pty' };
      return undefined;
    },
    /**
     * The registry-level mode: 'router' when both backends are present,
     * otherwise the single available backend's mode. In the V4-compatibility
     * preference (`off`) the resolved mode is reported unchanged.
     * @returns {'router' | 'pty' | 'snapshot'} mode.
     */
    mode: () => {
      if (routing) return resolved === 'pty' ? 'pty' : 'snapshot';
      return ptyAvailable && snapshotAvailable ? 'router' : ptyAvailable ? 'pty' : 'snapshot';
    },
    /** @param {object} owner agent. @returns {Record<string, string> | undefined} snapshot env for non-persist runs. */
    envFor: (owner) => (snapshotAvailable ? snapshot.envFor?.(owner) : undefined),
    /**
     * The effective persistent mode for availability notes: the preferred
     * backend when it is usable, otherwise the degraded fallback.
     * @returns {'pty' | 'snapshot'} effective mode.
     */
    noticeMode: () => {
      if (preference === 'pty') return ptyAvailable && terminalReady ? 'pty' : 'snapshot';
      if (preference === 'off') return resolved === 'pty' && ptyAvailable && terminalReady ? 'pty' : 'snapshot';
      // Snapshot preference: the snapshot fast path is the default, the PTY is
      // only the effective mode when a PTY-specific command routes there.
      return 'snapshot';
    },
    /** Exposed for tests: the classification used by routing. */
    classify: (command) => classifyPersistentCommand(command, dialect),
    snapshotCanCarry,
    dispose: async () => {
      disposed = true;
      inPty.clear();
      await Promise.allSettled([
        snapshotAvailable ? snapshot.dispose() : undefined,
        ptyAvailable ? pty.dispose() : undefined,
      ]);
    },
  };
}

/**
 * Merge a routing reason into an existing result note.
 * @param {string | undefined} note existing note.
 * @param {string} reason routing reason.
 * @returns {string} combined note.
 */
function routedNote(note, reason) {
  const prefix = `routed to the PTY persistent shell (${reason})`;
  return note === undefined ? prefix : `${prefix}; ${note}`;
}
