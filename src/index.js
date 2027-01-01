/**
 * Host half of the graceful terminal plugin. Function plugin: named exports
 * only (no default export), all registrations are effects owned by the
 * applying context, and every service read stays optional through
 * `ctx.get(name)` so the plugin loads without the experimental terminal or
 * job packages.
 * @module dsh-graceful-terminal
 */

import { Config, resolveConfig } from './config.js';
import { capabilityNotes, probeHost, resolvePersistentMode } from './host-adapter.js';
import { PageStore } from './pages.js';
import { createPersistentRegistry } from './persistent.js';
import { createPersistentRouter } from './persistent-router.js';
import { createSnapshotRegistry } from './persistent-snapshot.js';
import { shellDialectOf } from './runtime.js';
import { createSessionTool } from './sessions.js';
import { createOutputTool, createRunTool, createStateTool } from './tools.js';

/** Cordis plugin name. */
export const name = 'graceful-terminal';

/** Host one-shot shell tools whose visibility changes the guidance. */
const HOST_SHELL_TOOLS = Object.freeze(['bash', 'pwsh']);

/**
 * Services required before the plugin activates. `systemPrompt`, `jobs`,
 * `workingDirectory`, `shellEnv`, `terminals`, and `sandboxPolicy` are
 * optional and read through `ctx.get(name)`.
 */
export const inject = ['tools', 'shell'];

export { Config };

/** Prompt guidance text, registered as one static section. */
export const GUIDE_TEXT = [
  'Prefer term_run for shell commands; results are structured (exit code, cwd, truncation, sandbox).',
  'For one-off python/node scripts, pass script to term_run with language; do not write a .py file.',
  'A truncated term_run stream has a cursor; call term_output with it to read the next page.',
  'Call term_state for session cwd, jobs, terminal sessions, or DSH environment variable names.',
  'A timed-out run is promoted to a job id; follow it with job_output and job_kill.',
  'For interactive programs or REPLs use term_session; term_run with persist: true keeps cd and exported variables across calls.',
].join('\n');

/**
 * Default guidance text. When `disableHostTools` is empty, the host shell
 * tools stay visible next to `term_*`, and the model otherwise sees two
 * equivalent command tools whose choices are inconsistent across turns. This
 * text states the split so the choice is stable.
 */
export const SHARED_GUIDE_TEXT = [
  `Use ${HOST_SHELL_TOOLS.join(' or ')} for ordinary one-off commands unless a term_run feature is needed (inline scripts, paginated output, persist, structured headers).`,
  'Use term_run for those features instead of rewriting the command to avoid them; never duplicate one command through both tools.',
  'Once an interactive flow starts, keep it in one session instead of rewriting it as a new one-off script.',
].join('\n');

/**
 * Guidance that keeps a task interactive once it has started. Repeated
 * probes against one host otherwise turn into a new one-off script per step,
 * each re-establishing state the previous step already held.
 */
export const INTERACTIVE_GUIDE_TEXT = [
  'Once a task becomes interactive (term_session, a REPL, or term_run with persist), continue it in that same session with send, read, or persist instead of writing another one-off script; a new script rewrites state the session already holds.',
  'Check term_state before starting a new connection or interpreter: an existing session or persistent shell may already carry the cwd, variables, and in-process objects you need.',
].join('\n');

/** Guidance text for interactive use when the host terminal service is absent. */
export const INTERACTIVE_PERSIST_TEXT = [
  'Once a task becomes interactive, continue it with term_run and persist: true instead of writing another one-off script; persist keeps the cwd and exported variables across calls.',
  'Check term_state before starting a new interpreter: an existing persistent shell may already carry the state you need.',
].join('\n');

/**
 * Credential boundary for SSH and similar remote logins. The plugin never
 * receives or forwards a password; credentials come from the host
 * environment and the login reuses that channel.
 */
export const CREDENTIALS_GUIDE_TEXT = [
  'For ssh and other remote logins, authenticate through the system channel (ssh-agent, ControlMaster, sshpass -f, or plink -pwfile); never send a password as term_session text or inside a command.',
  'Use term_run "ssh host ..." for a single remote command and term_session for a remote shell you will keep using; reuse the established connection instead of reconnecting per step.',
].join('\n');

/** Prompt section placement: just after the host shell tool guidance. */
const GUIDE_ORDER = 1050;
const SHARED_GUIDE_ORDER = 1060;
const INTERACTIVE_GUIDE_ORDER = 1070;
const CREDENTIALS_GUIDE_ORDER = 1080;
const GUIDE_RETIREMENT = 'The term_run tools are no longer available. Their guidance no longer applies.';

/**
 * Apply the plugin: register the three tools, the prompt guidance, and the
 * per-agent hiding of superseded one-shot shell tools.
 * @param {object} ctx plugin context.
 * @param {unknown} rawConfig validated configuration (or raw values when the loader did not pre-validate).
 */
export function apply(ctx, rawConfig) {
  const config = resolveConfig(rawConfig);
  const pages = new PageStore({ maxBytes: Math.max(8 * 1024 * 1024, config.pageSizeBytes * 8) });
  /** @type {WeakMap<object, () => void>} */
  const hidden = new WeakMap();
  const active = new Set();

  ctx.effect(() => () => {
    pages.clear();
    active.clear();
  });

  // Prompt guidance: a static section; retired automatically when unloaded.
  const systemPrompt = config.guide ? ctx.get('systemPrompt') : undefined;
  if (systemPrompt !== undefined) {
    ctx.effect(() =>
      systemPrompt.section({
        name: 'graceful-terminal.guide',
        order: GUIDE_ORDER,
        text: GUIDE_TEXT,
        retirement: GUIDE_RETIREMENT,
      }),
    );
    // Host shell tools stay visible: state which tool serves which need so
    // the model routes consistently instead of alternating by recency.
    const hostToolsVisible = HOST_SHELL_TOOLS.filter((tool) => !config.disableHostTools.includes(tool));
    if (hostToolsVisible.length > 0) {
      ctx.effect(() =>
        systemPrompt.section({
          name: 'graceful-terminal.shared',
          order: SHARED_GUIDE_ORDER,
          text: SHARED_GUIDE_TEXT,
          retirement: 'The host shell tools and term_run tools are no longer both available. Their guidance no longer applies.',
        }),
      );
    }
    // Interactive flow and credential boundaries: state how to keep a task
    // interactive and where a remote login gets its credentials.
    const sessionsAvailable = config.enableSessions !== 'never';
    ctx.effect(() =>
      systemPrompt.section({
        name: 'graceful-terminal.interactive',
        order: INTERACTIVE_GUIDE_ORDER,
        text: sessionsAvailable ? INTERACTIVE_GUIDE_TEXT : INTERACTIVE_PERSIST_TEXT,
        retirement: 'The term_session and term_run persist tools are no longer available. Their guidance no longer applies.',
      }),
    );
    ctx.effect(() =>
      systemPrompt.section({
        name: 'graceful-terminal.credentials',
        order: CREDENTIALS_GUIDE_ORDER,
        text: CREDENTIALS_GUIDE_TEXT,
        retirement: 'The term_run tools are no longer available. Their guidance no longer applies.',
      }),
    );
  } else if (config.guide) {
    ctx.logger?.info('graceful-terminal: systemPrompt service is not loaded; prompt guidance is skipped');
  }

  // Persistent shell (L2 + V3 M4 + V5 router): the snapshot registry is
  // always the default fast path when the shell executor exists; the PTY
  // registry is created whenever the composition can provide one. The router
  // picks the backend per call: `persistentPreference` "snapshot" (default)
  // keeps snapshot calls on the one-shot executor and lazily starts a PTY
  // shell (seeded from the snapshot state) when a command needs one;
  // "pty" routes everything to the PTY; "off" keeps the V4 behavior where
  // `persistentMode` decides. When only one backend is available the router
  // falls back to it.
  const dialect = shellDialectOf(ctx.get('shell'));
  const probe = probeHost(ctx);
  const persistentMode = resolvePersistentMode(config, probe);
  const snapshot = createSnapshotRegistry(ctx, { config, dialect });
  const pty = createPersistentRegistry(ctx, { config, dialect });
  const persistent = createPersistentRouter(ctx, {
    config,
    dialect,
    snapshot,
    pty: persistentMode === 'disabled' ? undefined : pty,
    resolved: persistentMode,
    probe,
  });
  ctx.effect(() => () => { void persistent.dispose(); });
  // Capability notes (V3 M4): every optional host service the plugin could
  // not find is reported through term_state.notes instead of failing a call.
  const capabilityNotesList = capabilityNotes(probe, {
    persistent: true,
    persistentMode: persistentMode === 'disabled' ? 'disabled' : persistent.noticeMode?.() ?? persistentMode,
  });

  // Persistent shell (L2): one shell per agent. The mode is resolved above
  // from the host probe; the registry carries `mode()` for state rendering.
  // Tools registered on the plugin scope are inherited by every agent.
  const tools = [
    createRunTool({ ctx, config, pages, persistent, capabilityNotes: capabilityNotesList }),
    createOutputTool({ ctx, config, pages }),
    createStateTool({ ctx, config, pages, persistent, capabilityNotes: capabilityNotesList }),
  ];
  // `term_session` wraps the optional host terminal service. "auto" provides
  // it whenever the composition mounts that service, even when `terminals`
  // registers after this plugin's apply (Cordis loads sibling fibers in
  // parallel); "always" requires it at load time and fails loudly; "never"
  // keeps the plugin to the three V1 tools.
  if (config.enableSessions === 'always' && ctx.get('terminals') === undefined) {
    throw new Error('dsh-graceful-terminal: enableSessions is "always" but the host terminal service (ctx.terminals) is not loaded; mount @deepseek-ai/dsh-tool-terminal or set enableSessions to "auto"');
  }
  for (const tool of tools) {
    ctx.effect(() => ctx.tools.register(tool));
  }
  if (config.enableSessions !== 'never') {
    // `ctx.inject` runs once the terminal service is available (Cordis starts
    // sibling fibers in parallel, so `terminals` can mount after this apply)
    // and re-runs on service replacement; the registration is owned by the
    // inject scope, so it disappears with the service.
    ctx.inject(['terminals'], (scope) => {
      scope.tools.register(createSessionTool({ ctx: scope, config, pages }));
    });
  }

  // Hide superseded host one-shot shell tools per agent. `tools.restrict`
  // requires an agent-scoped context and rejects names that are not registered
  // global tools at call time (0.2.2), so only tools that currently exist are
  // denied. Agents created before this plugin loads (or before a host tool
  // registers) are covered again when the host registers its tools.
  if (config.disableHostTools.length > 0 && typeof ctx.on === 'function') {
    const unknownNotes = new Set();
    const restrictName = (scoped, toolName, quiet = false) => {
      if (typeof scoped?.restrict !== 'function') return undefined;
      try {
        return scoped.restrict({ deny: [toolName] });
      } catch (error) {
        if (!quiet && !unknownNotes.has(toolName)) {
          unknownNotes.add(toolName);
          ctx.logger?.info(`graceful-terminal: host tool "${toolName}" is not registered; it is not hidden (${error instanceof Error ? error.message : String(error)})`);
        }
        return undefined;
      }
    };
    const hideFor = (agent, { quiet = false } = {}) => {
      if (hidden.has(agent)) return;
      const scoped = agent?.ctx?.tools;
      if (typeof scoped?.restrict !== 'function') return;
      const disposers = [];
      for (const toolName of config.disableHostTools) {
        const dispose = restrictName(scoped, toolName, quiet);
        if (typeof dispose === 'function') disposers.push(dispose);
      }
      if (disposers.length === 0) return;
      const tracked = () => {
        for (const dispose of disposers) dispose();
        hidden.delete(agent);
        active.delete(agent);
      };
      hidden.set(agent, tracked);
      active.add(agent);
    };
    ctx.on('agent/created', ({ agent }) => {
      if (typeof agent?.ctx?.effect === 'function') {
        agent.ctx.effect(() => () => hidden.get(agent)?.());
      }
      hideFor(agent);
    });
    // Cover agents that already exist when this plugin loads (HMR reload).
    for (const agent of ctx.get('agents')?.list?.() ?? []) hideFor(agent);
    // A host tool may register after the first agent; cover those tools when
    // the registry announces a change.
    ctx.on('tools/change', () => {
      for (const agent of ctx.get('agents')?.list?.() ?? []) hideFor(agent, { quiet: true });
    });
  }
}
