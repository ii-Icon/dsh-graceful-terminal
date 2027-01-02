// Simulated Cordis host composition used by the lifecycle and composition
// specs. It mirrors the host semantics the plugin relies on:
// - `services` is the global service store (`ctx.get`).
// - `tools` is the global tool registry; `tools.restrict` is per agent.
// - a plugin fiber owns effects and tool registrations registered on it, and
//   releases them on dispose (HMR unload).
// - `ctx.inject(names, cb)` runs `cb(scope)` while every named service is
//   present and disposes the scope when a service disappears or the fiber ends.
import { apply } from '../../src/index.js';

/** @returns {object} a shell executor stub with one recorded call per execute. */
export function makeShell(options = {}) {
  const calls = [];
  const result = options.result ?? {
    exitCode: 0,
    signal: null,
    timedOut: false,
    aborted: false,
    timeoutMs: 120000,
    stdout: { text: 'ok\n', truncated: false },
    stderr: { text: '', truncated: false },
  };
  return {
    calls,
    program: { dialect: options.dialect ?? 'bash', executable: 'bash' },
    sandboxMode: options.sandboxMode,
    resolve: (request) => ({
      command: request.command,
      workdir: request.workdir ?? '/work',
      timeoutMs: request.timeoutMs ?? 120000,
      onExpiry: request.onExpiry ?? 'none',
      stdoutMaxBytes: request.stdoutMaxBytes ?? 64000,
      stdin: request.stdin,
      env: request.env,
      sandboxPolicy: request.sandboxPolicy,
    }),
    async execute(spec) {
      calls.push(spec);
      const observed = (text) => {
        const bytes = new TextEncoder().encode(text ?? '');
        return { readFrom: (from) => ({ text: new TextDecoder().decode(bytes.subarray(from)), nextOffset: bytes.length, lossy: false }) };
      };
      return {
        sandbox: result.sandbox,
        observed: { stdout: observed(result.stdout?.text ?? ''), stderr: observed(result.stderr?.text ?? '') },
        kill() {},
        result: async () => result,
      };
    },
  };
}

/** @returns {object} the simulated host environment. */
export function makeEnv() {
  const env = {
    services: {},
    tools: new Map(),
    restrictions: new Map(),
    sections: [],
    listeners: new Map(),
    fibers: [],
    agents: [],
  };
  const tools = {
    register(tool) {
      if (env.tools.has(tool.name)) throw new Error(`tool already registered: ${tool.name}`);
      env.tools.set(tool.name, tool);
      return () => {
        if (env.tools.get(tool.name) === tool) env.tools.delete(tool.name);
      };
    },
  };
  env.tools.register = (tool) => tools.register(tool);
  env.services.tools = tools;
  const systemPrompt = {
    section(section) {
      env.sections.push(section);
      return () => {
        env.sections = env.sections.filter((s) => s !== section);
      };
    },
  };
  env.mount = (service, value) => {
    env.services[service] = value;
    for (const fiber of env.fibers) fiber.syncInject();
  };
  env.unmount = (service) => {
    delete env.services[service];
    for (const fiber of env.fibers) fiber.syncInject();
  };
  env.makeAgent = (id) => {
    const agentEffects = [];
    const agent = {
      id,
      ctx: {
        tools: {
          restrict(filter) {
            const list = env.restrictions.get(id) ?? [];
            list.push(filter);
            env.restrictions.set(id, list);
            // The restriction is agent-owned: it is released when the agent
            // fiber ends (agent.dispose), not by the plugin's own unload.
            const dispose = () => {
              const l = env.restrictions.get(id) ?? [];
              const i = l.indexOf(filter);
              if (i >= 0) l.splice(i, 1);
            };
            agentEffects.push(dispose);
            return dispose;
          },
        },
        effect(fn) {
          // The callback registers one agent-owned disposer; the batch disposer
          // it returns is retained and run when the agent fiber ends.
          const dispose = fn();
          if (typeof dispose === 'function') agentEffects.push(dispose);
          return () => {};
        },
      },
    };
    agent.dispose = () => {
      for (const d of agentEffects.splice(0).reverse()) d();
    };
    return agent;
  };
  env.addAgent = (agent) => {
    env.emit('agent/created', { agent });
    env.agents.push(agent);
  };
  env.emit = (event, payload) => {
    for (const listener of env.listeners.get(event) ?? []) listener(payload);
  };
  env.agentToolNames = (agent) => {
    const denied = new Set();
    for (const filter of env.restrictions.get(agent.id) ?? []) for (const name of filter.deny ?? []) denied.add(name);
    return [...env.tools.keys()].filter((name) => !denied.has(name));
  };
  env.install = (config) => {
    const disposers = [];
    const injectEntries = [];
    const fiber = {
      disposed: false,
      fiberCtx: {
        effect(fn) {
          const d = fn();
          if (typeof d === 'function') disposers.push(d);
          return d;
        },
        on(event, listener) {
          const list = env.listeners.get(event) ?? [];
          list.push(listener);
          env.listeners.set(event, list);
          const off = () => {
            const l = env.listeners.get(event) ?? [];
            const i = l.indexOf(listener);
            if (i >= 0) l.splice(i, 1);
          };
          disposers.push(off);
          return off;
        },
        tools,
        get(service) {
          if (service === 'tools') return tools;
          if (service === 'systemPrompt') return systemPrompt;
          if (service === 'agents') return { list: () => env.agents };
          return env.services[service];
        },
        inject(names, callback) {
          const entry = { names, callback, scope: undefined, disposers: [], active: false };
          injectEntries.push(entry);
          fiber.syncInject();
          return { dispose() { fiber.releaseInject(entry); } };
        },
        logger: { info() {}, warn() {} },
      },
      syncInject() {
        for (const entry of injectEntries) {
          const ready = entry.names.every((n) => env.services[n] !== undefined);
          if (ready && !entry.active) {
            entry.active = true;
            const scope = {
              ...fiber.fiberCtx,
              effect(fn) {
                const d = fn();
                if (typeof d === 'function') entry.disposers.push(d);
                return d;
              },
              tools: {
                register(tool) {
                  const d = tools.register(tool);
                  entry.disposers.push(d);
                  return d;
                },
              },
            };
            entry.scope = scope;
            entry.callback(scope);
          } else if (!ready && entry.active) {
            fiber.releaseInject(entry);
          }
        }
      },
      releaseInject(entry) {
        entry.active = false;
        for (const d of entry.disposers.splice(0).reverse()) d();
      },
      dispose() {
        if (fiber.disposed) return;
        fiber.disposed = true;
        for (const entry of injectEntries) fiber.releaseInject(entry);
        for (const d of disposers.splice(0).reverse()) d();
        const i = env.fibers.indexOf(fiber);
        if (i >= 0) env.fibers.splice(i, 1);
      },
    };
    env.fibers.push(fiber);
    apply(fiber.fiberCtx, config);
    return fiber;
  };
  return env;
}

/** @returns {object} a terminals service stub that records every call. */
export function makeTerminals() {
  const calls = [];
  return {
    calls,
    spawn(_owner, request) {
      calls.push(['spawn', request]);
      return Promise.resolve({ sessionId: 't-1', type: request.type, status: { kind: 'running' }, motd: 'ready\n' });
    },
    startSend(_owner, _id, request) {
      calls.push(['send', request]);
      return {
        done: Promise.resolve({ viewport: '2\n', waitReason: 'stdin_read', sessionStatus: { kind: 'running' }, truncated: false }),
        readOutput: () => ({ delta: '', truncated: false }),
      };
    },
    read() {
      return { text: 'line one\n', totalLines: 3, lineBegin: 1, lineEnd: 2, truncated: false };
    },
    signal(_owner, _id, signal) {
      calls.push(['signal', signal]);
      return Promise.resolve({ delivered: true, targetPgid: 4242 });
    },
    kill(_owner, id) {
      calls.push(['kill', id]);
      return Promise.resolve(true);
    },
    list() {
      return [];
    },
  };
}
