/**
 * Host half of the graceful terminal plugin. Function plugin: named exports
 * only (no default export), all registrations are effects owned by the
 * applying context, and every service read stays optional through
 * `ctx.get(name)` so the plugin loads without the experimental terminal or
 * job packages.
 * @module dsh-graceful-terminal
 */

import { Config, resolveConfig } from './config.js';
import { PageStore } from './pages.js';
import { createSessionTool } from './sessions.js';
import { createOutputTool, createRunTool, createStateTool } from './tools.js';

/** Cordis plugin name. */
export const name = 'graceful-terminal';

/**
 * Services required before the plugin activates. `systemPrompt`, `jobs`,
 * `workingDirectory`, `shellEnv`, `terminals`, and `sandboxPolicy` are
 * optional and read through `ctx.get(name)`.
 */
export const inject = ['tools', 'shell'];

export { Config };

/** Prompt guidance text, registered as one static section. */
export const GUIDE_TEXT = [
  'Prefer term_run for shell commands; it returns exit code, cwd, truncation, and sandbox facts as structured fields.',
  'For data processing, parsing, or calculation, pass a script to term_run with language "python" (or "node") and the script field; do not write a one-off .py file and run it with bash.',
  'When a term_run result reports a truncated stream, call term_output with its cursor to read the next page instead of re-running the command.',
  'Call term_state when you need the session cwd, background jobs, terminal sessions, or DSH environment variable names.',
  'Background job commands on timeout are promoted to a job id; use job_output and job_kill with that job_id to follow or stop them.',
  'For interactive programs, REPLs, or terminal state that must survive across calls, use term_session (action open, send, read, signal, close, or list); prefer term_run for one-shot commands.',
].join('\n');

/** Prompt section placement: just after the host shell tool guidance. */
const GUIDE_ORDER = 1050;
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
  } else if (config.guide) {
    ctx.logger?.info('graceful-terminal: systemPrompt service is not loaded; prompt guidance is skipped');
  }

  // Tools registered on the plugin scope are inherited by every agent.
  const tools = [
    createRunTool({ ctx, config, pages }),
    createOutputTool({ ctx, config, pages }),
    createStateTool({ ctx, config, pages }),
  ];
  // `term_session` wraps the optional host terminal service. "auto" provides
  // it only when the composition mounts that service; "always" requires it
  // and fails the load loudly; "never" keeps the plugin to the three V1 tools.
  const terminalsMounted = ctx.get('terminals') !== undefined;
  if (config.enableSessions === 'always' && !terminalsMounted) {
    throw new Error('dsh-graceful-terminal: enableSessions is "always" but the host terminal service (ctx.terminals) is not loaded; mount @deepseek-ai/dsh-tool-terminal or set enableSessions to "auto"');
  }
  if (config.enableSessions !== 'never' && terminalsMounted) {
    tools.push(createSessionTool({ ctx, config, pages }));
  }
  for (const tool of tools) {
    ctx.effect(() => ctx.tools.register(tool));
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
