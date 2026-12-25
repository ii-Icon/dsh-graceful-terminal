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
import { createOutputTool, createRunTool, createStateTool } from './tools.js';

/** Cordis plugin name. */
export const name = 'graceful-terminal';

/**
 * Services required before the plugin activates. `jobs`, `workingDirectory`,
 * `shellEnv`, `terminals`, and `sandboxPolicy` are optional (`ctx.get`).
 */
export const inject = ['tools', 'shell'];

export { Config };

/** Prompt guidance text, registered as one static section. */
export const GUIDE_TEXT = [
  'Prefer term_run for shell commands; it returns exit code, cwd, truncation, and sandbox facts as structured fields.',
  'For data processing, parsing, or calculation, pass a script to term_run with language "python" (or "node") and the script field; do not write a one-off .py file and run it with bash.',
  'When a term_run result reports a truncated stream, call term_output with its cursor to read the next page instead of re-running the command.',
  'Call term_state when you need the session cwd, background jobs, terminal sessions, or DSH environment variable names.',
  'Background job commands on timeout are promoted to a job id; use job_output and job_kill to follow or stop them.',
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
  if (config.guide) {
    ctx.effect(() =>
      ctx.systemPrompt.section({
        name: 'graceful-terminal.guide',
        order: GUIDE_ORDER,
        text: GUIDE_TEXT,
        retirement: GUIDE_RETIREMENT,
      }),
    );
  }

  // Tools registered on the plugin scope are inherited by every agent.
  const tools = [
    createRunTool({ ctx, config, pages }),
    createOutputTool({ ctx, config, pages }),
    createStateTool({ ctx, config, pages }),
  ];
  for (const tool of tools) {
    ctx.effect(() => ctx.tools.register(tool));
  }

  // Hide superseded host one-shot shell tools per agent. `tools.restrict`
  // requires an agent-scoped context, so each live agent gets its own
  // restriction held by the plugin and released on agent disposal.
  if (config.disableHostTools.length > 0 && typeof ctx.on === 'function') {
    const hideFor = (agent) => {
      if (hidden.has(agent)) return;
      const scoped = agent?.ctx?.tools;
      if (typeof scoped?.restrict !== 'function') return;
      const dispose = scoped.restrict({ deny: config.disableHostTools });
      const tracked = () => {
        dispose();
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
  }
}
