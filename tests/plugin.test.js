import test from 'node:test';
import assert from 'node:assert/strict';

import { apply, Config, GUIDE_TEXT, inject, name } from '../src/index.js';
import { CursorUnknownError, HarnessError, SandboxEscalationError, ScriptRuntimeUnavailableError, ToolAbortedError, ToolArgsError, ToolContextUnavailableError } from '../src/errors.js';
import { PageStore } from '../src/pages.js';
import { executableFor, probeCommand } from '../src/runtime.js';
import { quoteProgram, scriptPrologue } from '../src/scripts.js';
import { resolveWorkdir } from '../src/shell.js';
import { createOutputTool, createRunTool, createStateTool, validateRunArgs } from '../src/tools.js';
import { jobDeltaText } from '../src/jobs.js';
import { DEFAULT_CONFIG, resolveConfig } from '../src/config.js';

const description = 'Run a greeting command for sanity';
const encoder = new TextEncoder();

function hostResult(overrides = {}) {
  return {
    exitCode: 0,
    signal: null,
    timedOut: false,
    aborted: false,
    timeoutMs: 120000,
    stdout: { text: 'hello\n', truncated: false },
    stderr: { text: '', truncated: false },
    ...overrides,
  };
}

function observed(text) {
  const bytes = encoder.encode(text);
  return {
    readFrom(fromByte) {
      return { text: new TextDecoder().decode(bytes.subarray(fromByte)), nextOffset: bytes.length, lossy: false };
    },
  };
}

function makeShell(result = hostResult(), options = {}) {
  const calls = [];
  return {
    calls,
    program: { dialect: options.dialect ?? 'bash', executable: 'bash' },
    sandboxMode: options.sandboxMode,
    resolve(request) {
      const spec = {
        command: request.command,
        workdir: request.workdir ?? '/work/project',
        timeoutMs: request.timeoutMs ?? 120000,
        onExpiry: request.onExpiry ?? 'none',
        stdoutMaxBytes: request.stdoutMaxBytes ?? 64000,
        stdin: request.stdin,
        env: request.env,
        signal: request.signal,
        sandboxPolicy: request.sandboxPolicy,
      };
      if (options.onResolve) options.onResolve(request, spec);
      return spec;
    },
    async execute(spec) {
      calls.push(spec);
      if (options.executeError) throw options.executeError;
      const resolved = typeof result === 'function' ? result(spec) : result;
      return {
        sandbox: resolved.sandbox,
        observed: { stdout: observed(resolved.stdout.text ?? ''), stderr: observed(resolved.stderr.text ?? '') },
        kill() {},
        result: async () => resolved,
      };
    },
  };
}

function makeJobs(options = {}) {
  const jobs = new Map();
  let counter = 0;
  const calls = { wait: [], read: [], kill: [], remove: [], detach: [] };
  return {
    calls,
    jobs,
    start(spec) {
      if (options.refuse === true) {
        const error = new Error('background jobs unavailable: no job controller serves this agent');
        error.code = 'JOB_CONTROLLER_UNAVAILABLE';
        throw error;
      }
      if (options.limitReached === true) {
        const error = new Error('background job limit reached for this owner (limit: 10); use job_kill to stop an unneeded job');
        error.code = 'JOB_LIMIT_REACHED';
        throw error;
      }
      counter += 1;
      const id = `term_run-${counter}`;
      const record = { id, spec, view: { id, kind: spec.kind, label: spec.label, status: 'running', output: { total: 0, earliest: 0, spillPaths: [] } }, chunks: [], lossy: false, settled: false };
      record.hooks = spec.run({ id, updateProgress() {}, append() {} });
      jobs.set(id, record);
      return id;
    },
    list() {
      return [...jobs.values()].map((j) => j.view);
    },
    get(id) {
      return jobs.get(id)?.view;
    },
    read(id) {
      const record = jobs.get(id);
      return { chunks: [...record.chunks], lossy: record.lossy, job: record.view };
    },
    readAt(id) {
      return this.read(id);
    },
    kill(id, caller, reason) {
      calls.kill.push(id);
      const record = jobs.get(id);
      if (record === undefined) return 'already-finished';
      record.hooks.cancel(reason);
      return 'requested';
    },
    wait(id, timeoutMs, caller, signal) {
      calls.wait.push({ id, timeoutMs });
      if (options.waitError) return Promise.reject(options.waitError);
      const record = jobs.get(id);
      if (record !== undefined && record.settled) {
        return Promise.resolve(record.view);
      }
      if (options.waitSettles === true || record.view.status !== 'running') {
        return record.hooks.done.then(() => {
          record.view.status = 'completed';
          record.settled = true;
          return record.view;
        });
      }
      if (options.waitBlocks === true) {
        return new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      }
      if (options.delayWaitMs !== undefined) {
        return new Promise((resolve) => setTimeout(() => resolve(record.view), options.delayWaitMs));
      }
      return Promise.resolve(record.view);
    },
    detach(id) {
      calls.detach.push(id);
    },
    remove(id) {
      calls.remove.push(id);
      const record = jobs.get(id);
      if (record !== undefined) record.view.status = 'completed';
    },
  };
}

function makeCtx(services = {}) {
  const state = { tools: [], sections: [], effects: [], on: new Map(), agents: services.agents ?? [] };
  const promptService = {
    section(section) {
      state.sections.push(section);
      return () => {
        state.sections = state.sections.filter((s) => s !== section);
      };
    },
  };
  if (services.systemPrompt === undefined) services = { ...services, systemPrompt: promptService };
  const ctx = {
    state,
    effect(fn) {
      const dispose = fn();
      state.effects.push(dispose);
      return dispose;
    },
    on(event, listener) {
      const list = state.on.get(event) ?? [];
      list.push(listener);
      state.on.set(event, list);
      return () => {};
    },
    tools: {
      register(tool) {
        state.tools.push(tool);
        return () => {
          state.tools = state.tools.filter((t) => t !== tool);
        };
      },
    },
    systemPrompt: promptService,
    get(service) {
      if (service === 'tools') return ctx.tools;
      return services[service];
    },
    inject(names, callback) {
      const available = (name) => services[name] !== undefined;
      const fiber = {
        active: false,
        dispose() {
          if (fiber.disposeCallback) fiber.disposeCallback();
          fiber.active = false;
        },
      };
      const entry = { names, callback, fiber };
      const run = () => {
        if (fiber.active || !names.every(available)) return;
        fiber.active = true;
        const disposers = [];
        const scope = {
          ...ctx,
          tools: {
            register(tool) {
              const dispose = ctx.tools.register(tool);
              disposers.push(dispose);
              return dispose;
            },
          },
          effect(fn) {
            const dispose = fn();
            if (typeof dispose === 'function') disposers.push(dispose);
            return dispose;
          },
        };
        fiber.disposeCallback = () => {
          for (const dispose of disposers.splice(0).reverse()) dispose();
        };
        callback(scope);
      };
      entry.run = run;
      (state.inject ??= []).push(entry);
      run();
      return fiber;
    },
  };
  // Simulates a Cordis service registering after the plugin applied.
  state.mount = (service, value) => {
    services = { ...services, [service]: value };
    for (const entry of state.inject ?? []) entry.run();
  };
  if (services.shell !== undefined) ctx.shell = services.shell;
  return ctx;
}

function makeExec(agent, extra = {}) {
  const controller = new AbortController();
  const signal = extra.signal ?? controller.signal;
  return { callId: 'call-1', name: 'term_run', arguments: {}, agent, signal, controller, ...extra };
}

test('the plugin is a function plugin with named exports only', async () => {
  const module = await import('../src/index.js');
  assert.equal(module.default, undefined);
  assert.equal(name, 'graceful-terminal');
  assert.deepEqual(inject, ['tools', 'shell']);
  assert.equal(typeof apply, 'function');
  assert.equal(typeof Config, 'object');
});

test('apply registers three tools, the guide section and hides host shell tools per agent', () => {
  const restrictions = [];
  const effects = [];
  const agent = {
    id: 'session-1',
    ctx: {
      tools: { restrict: (filter) => { restrictions.push(filter); return () => restrictions.push('disposed'); } },
      effect: (fn) => { effects.push(fn()); return () => {}; },
    },
  };
  const ctx = makeCtx({ shell: makeShell(), agents: [] });
  apply(ctx, { disableHostTools: ['bash', 'pwsh'] });
  assert.deepEqual(ctx.state.tools.map((tool) => tool.name), ['term_run', 'term_output', 'term_state']);
  assert.deepEqual(ctx.state.sections.map((section) => section.name), ['graceful-terminal.guide', 'graceful-terminal.interactive', 'graceful-terminal.credentials']);
  assert.equal(ctx.state.sections[0].order, 1050);
  assert.equal(ctx.state.sections[0].text, GUIDE_TEXT);
  assert.ok(GUIDE_TEXT.includes('pass script to term_run with language'));
  assert.ok(GUIDE_TEXT.includes('follow it with job_output and job_kill'));
  // Agent created after load.
  for (const listener of ctx.state.on.get('agent/created') ?? []) listener({ agent });
  assert.deepEqual(restrictions, [{ deny: ['bash'] }, { deny: ['pwsh'] }]);
  assert.equal(effects.length, 1);
  // Agent disposed: restrictions released exactly once.
  effects[0]();
  assert.deepEqual(restrictions.slice(2), ['disposed', 'disposed']);
  // The host tool change event covers late-registered host tools.
  assert.ok((ctx.state.on.get('tools/change') ?? []).length === 1);
});

test('apply covers existing agents and honours an empty disableHostTools list', () => {
  const restricted = [];
  const makeAgent = () => ({ id: 'a', ctx: { tools: { restrict: (f) => { restricted.push(f); return () => {}; } } } });
  const existing = makeAgent();
  const ctx = makeCtx({ shell: makeShell(), agents: [existing] });
  ctx.agents = [existing];
  const withAgents = {
    ...ctx,
    get(service) {
      return service === 'agents' ? { list: () => ctx.agents } : ctx.get(service);
    },
  };
  apply(withAgents, { disableHostTools: ['bash', 'pwsh'] });
  assert.deepEqual(restricted, [{ deny: ['bash'] }, { deny: ['pwsh'] }]);
  const unrestricted = [];
  const ctx2 = makeCtx({ shell: makeShell(), agents: [{ id: 'b', ctx: { tools: { restrict: (f) => { unrestricted.push(f); return () => {}; } } } }] });
  apply(ctx2, { disableHostTools: [] });
  assert.deepEqual(unrestricted, []);
  assert.deepEqual(ctx2.state.tools.map((tool) => tool.name), ['term_run', 'term_output', 'term_state']);
});

test('apply tolerates a host tool name that is not registered yet', () => {
  const restricted = [];
  const agent = {
    id: 'late',
    ctx: {
      tools: {
        restrict: (filter) => {
          if (filter.deny.includes('bash')) throw new Error('tools.restrict() names unknown global tool "bash"');
          restricted.push(filter);
          return () => {};
        },
      },
    },
  };
  const ctx = makeCtx({ shell: makeShell(), agents: [] });
  apply(ctx, { disableHostTools: ['bash', 'pwsh'] });
  for (const listener of ctx.state.on.get('agent/created') ?? []) listener({ agent });
  assert.deepEqual(restricted, [{ deny: ['pwsh'] }]);
});

test('apply skips the guide section when guide is false and tolerates a missing restrict', () => {
  const ctx = makeCtx({ shell: makeShell(), agents: [{ id: 'c', ctx: {} }] });
  apply(ctx, { guide: false });
  assert.deepEqual(ctx.state.sections, []);
  assert.equal(ctx.state.tools.length, 3);
});

test('apply rejects invalid configuration loudly', () => {
  const ctx = makeCtx({ shell: makeShell() });
  assert.throws(() => apply(ctx, { disableHostTools: ['run_code'] }), /off limits/);
  assert.throws(() => apply(ctx, { unknown: 1 }), /unknown config field/);
  assert.throws(() => apply(ctx, { enableSessions: 'sometimes' }), /enableSessions must be "auto", "always", or "never"/);
  assert.throws(() => apply(ctx, { enableSessions: 'always' }), /enableSessions is "always" but the host terminal service/);
});

test('apply registers term_session only when the host terminal service is mounted', () => {
  const fakeTerminals = { list: () => [] };
  const withTerminals = makeCtx({ shell: makeShell(), terminals: fakeTerminals });
  apply(withTerminals, {});
  assert.deepEqual(withTerminals.state.tools.map((tool) => tool.name), ['term_run', 'term_output', 'term_state', 'term_session']);

  const never = makeCtx({ shell: makeShell(), terminals: fakeTerminals });
  apply(never, { enableSessions: 'never' });
  assert.deepEqual(never.state.tools.map((tool) => tool.name), ['term_run', 'term_output', 'term_state']);

  const always = makeCtx({ shell: makeShell(), terminals: fakeTerminals });
  apply(always, { enableSessions: 'always' });
  assert.deepEqual(always.state.tools.map((tool) => tool.name), ['term_run', 'term_output', 'term_state', 'term_session']);
});

test('term_session registers when the terminal service mounts after apply', () => {
  const ctx = makeCtx({ shell: makeShell() });
  apply(ctx, {});
  assert.deepEqual(ctx.state.tools.map((tool) => tool.name), ['term_run', 'term_output', 'term_state']);
  ctx.state.mount('terminals', { list: () => [] });
  assert.deepEqual(ctx.state.tools.map((tool) => tool.name), ['term_run', 'term_output', 'term_state', 'term_session']);
});

test('term_session stays absent when enableSessions is never even after the service mounts', () => {
  const ctx = makeCtx({ shell: makeShell() });
  apply(ctx, { enableSessions: 'never' });
  ctx.state.mount('terminals', { list: () => [] });
  assert.deepEqual(ctx.state.tools.map((tool) => tool.name), ['term_run', 'term_output', 'term_state']);
});

test('term_session is absent without the terminal service and reports it at call time', async () => {
  const ctx = makeCtx({ shell: makeShell() });
  apply(ctx, {});
  assert.deepEqual(ctx.state.tools.map((tool) => tool.name), ['term_run', 'term_output', 'term_state']);
  const { createSessionTool } = await import('../src/sessions.js');
  const tool = createSessionTool({ ctx: makeCtx({}), config: {}, pages: {} });
  await assert.rejects(
    () => tool.execute({ action: 'list' }, makeExec({ id: 'a' })),
    (error) => error instanceof ToolContextUnavailableError && /no terminal service is loaded/.test(error.message),
  );
});

test('term_run foreground returns structured fields and pages long output', async () => {
  const long = 'x'.repeat(100);
  const shell = makeShell(hostResult({ stdout: { text: long, truncated: false } }));
  const ctx = makeCtx({ shell });
  const pages = new PageStore({ maxBytes: 1024 });
  const tool = createRunTool({ ctx, config: resolveConfig({ pageSizeBytes: 256 }), pages });
  const result = await tool.execute({ description, command: 'echo long', max_bytes: 16 }, makeExec(undefined));
  assert.equal(result.kind, 'foreground');
  assert.equal(result.ok, true);
  assert.equal(result.exit_code, 0);
  assert.equal(result.shell, 'bash');
  assert.equal(result.cwd, '/work/project');
  assert.equal(result.stdout.bytes, 16);
  assert.equal(result.stdout.truncated, true);
  assert.ok(result.stdout.cursor !== null);
  // Follow the cursor through term_output.
  const output = createOutputTool({ ctx, config: resolveConfig({ pageSizeBytes: 256 }), pages });
  let page = await output.execute({ cursor: result.stdout.cursor, max_bytes: 16 }, makeExec(undefined));
  let assembled = result.stdout.text + page.text;
  while (page.done === false) {
    page = await output.execute({ cursor: page.cursor, max_bytes: 16 }, makeExec(undefined));
    assembled += page.text;
  }
  assert.equal(assembled, long);
  // Tool output satisfies the raw JSON Schema subset check done by the host.
  for (const key of ['kind', 'ok', 'exit_code', 'signal', 'timed_out', 'killed', 'duration_ms', 'shell', 'language', 'cwd', 'timeout_ms', 'stdout', 'stderr']) {
    assert.ok(key in result, key);
  }
});

test('term_run reports failed exit, timeout kill, sandbox denial and rejects bad args', async () => {
  const shell = makeShell(hostResult({
    exitCode: 127,
    timedOut: true,
    stderr: { text: 'not found\n', truncated: false },
    sandbox: { mode: 'workspace-write', denied: true },
  }));
  const ctx = makeCtx({ shell });
  const pages = new PageStore();
  const tool = createRunTool({ ctx, config: resolveConfig({ defaultTimeoutMs: 5000 }), pages });
  const result = await tool.execute({ description, command: 'missing', on_timeout: 'kill' }, makeExec(undefined));
  assert.equal(result.ok, false);
  assert.equal(result.exit_code, 127);
  assert.equal(result.timed_out, true);
  assert.equal(result.killed, true);
  assert.deepEqual(result.sandbox, { mode: 'workspace-write', denied: true });
  assert.equal(result.timeout_ms, 5000);
  assert.equal(shell.calls[0].onExpiry, 'kill');
  await assert.rejects(() => tool.execute({ description: 'short', command: 'x' }, makeExec(undefined)), (error) => error instanceof ToolArgsError && error.code === 'INVALID_ARGS');
});

test('term_run without a shell service raises TOOL_CONTEXT_UNAVAILABLE', async () => {
  const ctx = makeCtx({});
  const tool = createRunTool({ ctx, config: resolveConfig({}), pages: new PageStore() });
  await assert.rejects(() => tool.execute({ description, command: 'x' }, makeExec(undefined)), (error) => error instanceof ToolContextUnavailableError && error.code === 'TOOL_CONTEXT_UNAVAILABLE');
});

test('term_run clamps timeout to maxTimeoutMs and uses the session cwd for relative workdirs', async () => {
  const shell = makeShell(hostResult());
  const ctx = makeCtx({
    shell,
    workingDirectory: { ensure: async () => '/session/root' },
  });
  const tool = createRunTool({ ctx, config: resolveConfig({ defaultTimeoutMs: 600000, maxTimeoutMs: 600000 }), pages: new PageStore() });
  const exec = makeExec({ id: 's', session: { header: { id: 's' } } });
  const result = await tool.execute({ description, command: 'ls', workdir: 'sub', timeout: 900000 }, exec);
  assert.equal(result.timeout_ms, 600000);
  assert.equal(result.cwd, '/session/root/sub');
  assert.equal(resolveWorkdir('C:\\abs', '/session/root'), 'C:\\abs');
  assert.equal(resolveWorkdir('/abs', 'C:\\session'), '/abs');
});

test('term_run script languages send the script on stdin with a dialect prologue and no probe when runtime exists', async () => {
  const shell = makeShell((spec) => (spec.command.includes('--version')
    ? hostResult({ stdout: { text: 'Python 3.12\n', truncated: false } })
    : hostResult({ stdout: { text: '2\n', truncated: false } })));
  const ctx = makeCtx({ shell });
  const config = resolveConfig({ pythonPath: '/usr/bin/python3' });
  const tool = createRunTool({ ctx, config, pages: new PageStore() });
  const result = await tool.execute({ description, language: 'python', script: 'print(1 + 1)' }, makeExec(undefined));
  assert.equal(result.ok, true);
  assert.equal(result.language, 'python');
  assert.equal(shell.calls.length, 2);
  assert.match(shell.calls[0].command, /\/usr\/bin\/python3' --version$/);
  assert.equal(shell.calls[1].stdin, 'print(1 + 1)');
  assert.match(shell.calls[1].command, /cat \| '\/usr\/bin\/python3' -$/);
  assert.equal(shell.calls[1].command.includes('print(1 + 1)'), false);
});

test('term_run pwsh scripts embed the body in the command and exit with the interpreter status', async () => {
  const shell = makeShell((spec) => hostResult({ stdout: { text: '2\n', truncated: false } }), { dialect: 'pwsh' });
  const ctx = makeCtx({ shell });
  const tool = createRunTool({ ctx, config: resolveConfig({}), pages: new PageStore() });
  const result = await tool.execute({ description, language: 'node', script: "console.log('it''s')" }, makeExec(undefined));
  assert.equal(result.ok, true);
  assert.equal(result.language, 'node');
  // probe + run: the pwsh run has no stdin body because pwsh cannot forward it.
  assert.equal(shell.calls[1].stdin, undefined);
  assert.match(shell.calls[1].command, /^if \(-not \(Get-Command -Name 'node' -ErrorAction SilentlyContinue\)\).*exit 127 \}; \$__dsh_script = @'\nconsole\.log\(''it''''s''\)\n'@; \$__dsh_script \| & 'node' -; exit \$LASTEXITCODE$/);
});

test('term_run prefers the resolved shell program dialect over the platform convention', async () => {
  const shell = makeShell(hostResult({ exitCode: 0 }), { dialect: 'bash' });
  const ctx = makeCtx({ shell });
  const tool = createRunTool({ ctx, config: resolveConfig({}), pages: new PageStore() });
  await tool.execute({ description, command: 'node -e "process.exit(3)"' }, makeExec(undefined));
  assert.equal(shell.calls[0].command.includes('exit $LASTEXITCODE'), false);
  const pwshShell = makeShell(hostResult({ exitCode: 0 }), { dialect: 'pwsh' });
  const pwshTool = createRunTool({ ctx: makeCtx({ shell: pwshShell }), config: resolveConfig({}), pages: new PageStore() });
  await pwshTool.execute({ description, command: 'node -e "process.exit(3)"' }, makeExec(undefined));
  assert.equal(pwshShell.calls[0].command.endsWith('exit $LASTEXITCODE'), true);
});

test('term_run pwsh shell commands propagate the native exit status', async () => {
  const shell = makeShell(hostResult({ exitCode: 3 }), { dialect: 'pwsh' });
  const ctx = makeCtx({ shell });
  const tool = createRunTool({ ctx, config: resolveConfig({}), pages: new PageStore() });
  await tool.execute({ description, command: 'node -e "process.exit(3)"' }, makeExec(undefined));
  assert.equal(shell.calls[0].command, 'node -e "process.exit(3)"\n; exit $LASTEXITCODE');
});

test('term_run reports SCRIPT_RUNTIME_UNAVAILABLE when the interpreter probe fails', async () => {
  const shell = makeShell(hostResult({ exitCode: 127, stderr: { text: 'python: not found\n', truncated: false } }));
  const ctx = makeCtx({ shell });
  const tool = createRunTool({ ctx, config: resolveConfig({}), pages: new PageStore() });
  await assert.rejects(
    () => tool.execute({ description, language: 'python', script: 'print(1)' }, makeExec(undefined)),
    (error) => error instanceof ScriptRuntimeUnavailableError && error.code === 'SCRIPT_RUNTIME_UNAVAILABLE' && /set pythonPath/.test(error.message),
  );
});

test('term_run passes the session working directory to the interpreter probe', async () => {
  const shell = makeShell((spec) => (spec.command.includes('--version')
    ? hostResult({ stdout: { text: 'Python 3.12\n', truncated: false } })
    : hostResult({ stdout: { text: '1\n', truncated: false } })));
  const ctx = makeCtx({ shell, workingDirectory: { ensure: () => Promise.resolve('/work/session') } });
  const tool = createRunTool({ ctx, config: resolveConfig({}), pages: new PageStore() });
  const agent = { id: 'session-1' };
  const result = await tool.execute({ description, language: 'python', script: 'print(1)' }, makeExec(agent));
  assert.equal(result.ok, true);
  assert.equal(shell.calls[0].command.includes('--version'), true);
  assert.equal(shell.calls[0].workdir, '/work/session');
});

test('script prologues and probes are dialect specific', () => {
  assert.equal(quoteProgram("C:\\Program Files\\it's\\node.exe", 'pwsh'), "'C:\\Program Files\\it''s\\node.exe'");
  assert.equal(quoteProgram("/it's/node", 'bash'), "'/it'\\''s/node'");
  assert.equal(
    scriptPrologue('python', 'pwsh', 'python', 'print(1)'),
    "if (-not (Get-Command -Name 'python' -ErrorAction SilentlyContinue)) { [Console]::Error.WriteLine('DSH_TERM_RUNTIME_MISSING: python runtime not found'); exit 127 }; $__dsh_script = @'\nprint(1)\n'@; $__dsh_script | & 'python' -; exit $LASTEXITCODE",
  );
  assert.match(scriptPrologue('node', 'bash', 'node'), /^if ! command -v -- 'node' >\/dev\/null 2>&1; then echo "DSH_TERM_RUNTIME_MISSING: node runtime not found" >&2; exit 127; fi\ncat \| 'node' -$/);
  assert.equal(probeCommand('python', 'pwsh'), "& 'python' --version; exit $LASTEXITCODE");
  assert.equal(probeCommand('python', 'bash'), "command -v -- 'python' >/dev/null 2>&1 || exit 127; 'python' --version");
  assert.equal(executableFor({ pythonPath: 'p', nodePath: 'n' }, 'python'), 'p');
  assert.equal(executableFor({ nodePath: 'n' }, 'node'), 'n');
  assert.equal(executableFor({}, 'python'), 'python');
});

test('term_run run_in_background registers an attached job and returns its id immediately', async () => {
  const shell = makeShell((spec) => hostResult({ stdout: { text: 'done\n', truncated: false } }));
  const jobs = makeJobs();
  const ctx = makeCtx({ shell, jobs });
  const tool = createRunTool({ ctx, config: resolveConfig({}), pages: new PageStore() });
  const result = await tool.execute({ description, command: 'sleep 5', run_in_background: true }, makeExec({ id: 'session-1' }));
  assert.equal(result.kind, 'background');
  assert.equal(result.ok, false);
  assert.equal(result.job_id, 'term_run-1');
  assert.match(result.note, /job_output/);
  assert.equal(jobs.calls.detach[0], 'term_run-1');
  const record = jobs.jobs.get('term_run-1');
  assert.equal(record.spec.kind, 'term_run');
  assert.equal(record.spec.label, 'sleep 5');
  assert.equal(record.spec.owner, 'session-1');
  await record.hooks.done;
  // Cancel before the process finishes settles the job as killed.
  const pending = new Promise(() => {});
  jobs.start = (spec) => {
    const id = `term_run-${jobs.jobs.size + 1}`;
    let hooks;
    const record2 = { id, spec, view: { id, kind: spec.kind, label: spec.label, status: 'running', output: { total: 0, earliest: 0, spillPaths: [] } }, chunks: [], lossy: false, settled: false };
    record2.hooks = { cancel: (reason) => { record2.cancelled = reason; }, done: pending };
    jobs.jobs.set(id, record2);
    void hooks;
    return id;
  };
  const background = await tool.execute({ description, command: 'sleep 9', run_in_background: true }, makeExec({ id: 'session-1' }));
  const cancelRecord = jobs.jobs.get(background.job_id);
  cancelRecord.hooks.cancel('user stop');
  assert.equal(cancelRecord.cancelled, 'user stop');
});

test('term_run run_in_background without a job registry is a TOOL_CONTEXT_UNAVAILABLE error', async () => {
  const ctx = makeCtx({ shell: makeShell() });
  const tool = createRunTool({ ctx, config: resolveConfig({}), pages: new PageStore() });
  await assert.rejects(
    () => tool.execute({ description, command: 'sleep 5', run_in_background: true }, makeExec(undefined)),
    (error) => error instanceof ToolContextUnavailableError && /background job registry/.test(error.message),
  );
});

test('term_run still promotes when the registry exposes only wait and read', async () => {
  const shell = makeShell(() => hostResult());
  const jobs = makeJobs({ waitSettles: false, delayWaitMs: 20 });
  jobs.detach = undefined;
  jobs.events = undefined;
  // A registry exposing wait/read but no detach or event feed cannot announce
  // a promotion; the plugin still publishes the job id for job_output.
  const ctx = makeCtx({ shell, jobs });
  const tool = createRunTool({ ctx, config: resolveConfig({}), pages: new PageStore() });
  const exec = makeExec({ id: 'session-1' });
  const starting = tool.execute({ description, command: 'sleep 60', timeout: 10 }, exec);
  await new Promise((resolve) => setTimeout(resolve, 10));
  const record = jobs.jobs.get('term_run-1');
  record.chunks.push({ at: 0, channel: 'stdout', text: 'tick\n' });
  record.chunks.push({ at: 1, channel: 'stderr', text: 'warn\n' });
  const result = await starting;
  assert.equal(result.kind, 'promoted');
  assert.equal(result.timed_out, true);
  assert.equal(result.killed, false);
  assert.equal(result.job_id, 'term_run-1');
  assert.equal(result.stdout.text, 'tick\n[stderr]\nwarn\n');
  assert.deepEqual(jobs.calls.kill, []);
});

test('term_run promotes without detach on a 0.2.2 registry like the host bash tool', async () => {
  const shell = makeShell(() => hostResult());
  const jobs = makeJobs({ waitSettles: false, delayWaitMs: 20 });
  jobs.detach = undefined;
  jobs.events = { subscribe() {} };
  const ctx = makeCtx({ shell, jobs });
  const tool = createRunTool({ ctx, config: resolveConfig({}), pages: new PageStore() });
  const exec = makeExec();
  const starting = tool.execute({ description, command: 'sleep 60', timeout: 10 }, exec);
  await new Promise((resolve) => setTimeout(resolve, 10));
  const record = jobs.jobs.get('term_run-1');
  record.chunks.push({ at: 0, channel: 'stdout', text: 'tick\n' });
  record.chunks.push({ at: 1, channel: 'stderr', text: 'warn\n' });
  const currentRead = jobs.read;
  jobs.read = (id) => {
    jobs.calls.read.push(id);
    return { ...currentRead.call(jobs, id), chunks: [...record.chunks], lossy: false, job: { ...record.view, output: { total: 10, earliest: 0, spillPaths: ['C:\\spill\\job.log'] } } };
  };
  const result = await starting;
  assert.equal(result.kind, 'promoted');
  assert.equal(result.timed_out, true);
  assert.equal(result.killed, false);
  assert.equal(result.ok, false);
  assert.equal(result.job_id, 'term_run-1');
  assert.equal(result.stdout.text, 'tick\n[stderr]\nwarn\n');
  assert.equal(result.stdout.spill_path, 'C:\\spill\\job.log');
  assert.deepEqual(jobs.calls.kill, []);
});

test('term_run aborted while waiting on the job throws ABORTED and stops the job', async () => {
  const shell = makeShell(() => hostResult());
  const jobs = makeJobs({ waitBlocks: true });
  const ctx = makeCtx({ shell, jobs });
  const tool = createRunTool({ ctx, config: resolveConfig({}), pages: new PageStore() });
  const exec = makeExec({ id: 'session-1' });
  const pending = tool.execute({ description, command: 'sleep 60', timeout: 10 }, exec);
  await new Promise((resolve) => setTimeout(resolve, 0));
  exec.controller.abort(new Error('cancelled'));
  await assert.rejects(() => pending, (error) => error.code === 'ABORTED' && error.name === 'AbortError');
  assert.deepEqual(jobs.calls.kill, ['term_run-1']);
});

test('term_run falls back to a plain foreground run when no job controller serves the agent', async () => {
  const shell = makeShell(hostResult({ stdout: { text: 'plain\n', truncated: false } }));
  const jobs = makeJobs({ refuse: true });
  const ctx = makeCtx({ shell, jobs });
  const tool = createRunTool({ ctx, config: resolveConfig({}), pages: new PageStore() });
  const result = await tool.execute({ description, command: 'echo plain', timeout: 1000 }, makeExec({ id: 'session-1' }));
  assert.equal(result.kind, 'foreground');
  assert.equal(result.ok, true);
  assert.equal(shell.calls[0].onExpiry, 'none');
});

test('term_run falls back to a killed foreground run when the job slot limit is reached', async () => {
  const shell = makeShell(hostResult({ stdout: { text: 'plain\n', truncated: false } }));
  const jobs = makeJobs({ limitReached: true });
  const ctx = makeCtx({ shell, jobs });
  const tool = createRunTool({ ctx, config: resolveConfig({}), pages: new PageStore() });
  const result = await tool.execute({ description, command: 'echo plain', timeout: 1000 }, makeExec({ id: 'session-1' }));
  assert.equal(result.kind, 'foreground');
  assert.equal(result.ok, true);
  assert.equal(shell.calls[0].onExpiry, 'kill');
  assert.match(result.note, /background job limit reached/);
});

test('term_run run_in_background reports JOB_LIMIT_REACHED when job slots are full', async () => {
  const shell = makeShell(hostResult());
  const jobs = makeJobs({ limitReached: true });
  const ctx = makeCtx({ shell, jobs });
  const tool = createRunTool({ ctx, config: resolveConfig({}), pages: new PageStore() });
  await assert.rejects(
    () => tool.execute({ description, command: 'sleep 60', run_in_background: true }, makeExec({ id: 'session-1' })),
    (error) => error instanceof HarnessError && error.code === 'JOB_LIMIT_REACHED',
  );
  assert.equal(shell.calls.length, 0);
});

test('term_run maps executor abort errors to ABORTED and plain errors stay errors', async () => {
  const shell = makeShell(hostResult(), { executeError: new Error('spawn failed') });
  const ctx = makeCtx({ shell });
  const tool = createRunTool({ ctx, config: resolveConfig({}), pages: new PageStore() });
  await assert.rejects(() => tool.execute({ description, command: 'x' }, makeExec(undefined)), /spawn failed/);
  const aborting = new Error('cancelled');
  const exec = makeExec(undefined);
  const shell2 = makeShell(hostResult({ aborted: true }));
  const ctx2 = makeCtx({ shell: shell2 });
  const tool2 = createRunTool({ ctx: ctx2, config: resolveConfig({}), pages: new PageStore() });
  const controller = new AbortController();
  controller.abort(aborting);
  void exec;
  await assert.rejects(() => tool2.execute({ description, command: 'x' }, { ...makeExec(undefined), signal: controller.signal }), (error) => error.code === 'ABORTED');
});

test('term_output validates its arguments and raises CURSOR_UNKNOWN for unknown cursors', async () => {
  const ctx = makeCtx({});
  const pages = new PageStore();
  const tool = createOutputTool({ ctx, config: resolveConfig({ pageSizeBytes: 256 }), pages });
  await assert.rejects(() => tool.execute({}, makeExec(undefined)), ToolArgsError);
  await assert.rejects(() => tool.execute({ cursor: 'c', max_bytes: 0 }, makeExec(undefined)), ToolArgsError);
  await assert.rejects(() => tool.execute({ cursor: 'missing' }, makeExec(undefined)), (error) => error instanceof CursorUnknownError && error.code === 'CURSOR_UNKNOWN');
});

test('term_state reports services, variable names only, and notes for missing services', async () => {
  const ctxMissing = makeCtx({});
  const missing = await createStateTool({ ctx: ctxMissing, config: resolveConfig({}), pages: new PageStore() }).execute({}, makeExec(undefined));
  assert.deepEqual(missing.jobs, []);
  assert.deepEqual(missing.terminals, []);
  assert.equal(missing.shell, null);
  assert.equal(missing.session_cwd, null);
  assert.ok(missing.notes.some((n) => n.includes('working directory service is not loaded')));
  assert.ok(missing.notes.some((n) => n.includes('background job registry is not loaded')));
  const names = missing.env.dsh.map((item) => item.name);
  assert.ok(names.includes('DSH_HOME'));
  assert.ok(names.includes('DSH_SESSION_ID'));
  assert.deepEqual(missing.env.session, []);

  const agent = { id: 'session-1', session: { header: { id: 'session-1' } } };
  const jobs = makeJobs();
  const ctxFull = makeCtx({
    shell: makeShell(),
    jobs,
    workingDirectory: { ensure: async () => '/work/project' },
    terminals: { list: () => [{ sessionId: 't-1', name: 'build', type: 'bash', status: { kind: 'running' }, control: 'user' }] },
    shellEnv: {
      list: () => [{ key: 'DSH_CUSTOM_FLAG', description: 'flag', contributor: 'my-plugin' }],
      collect: () => ({ DSH_CUSTOM_FLAG: 'secret-value', DSH_HOME: 'C:\\Users\\x\\.dsh' }),
    },
  });
  const full = await createStateTool({ ctx: ctxFull, config: resolveConfig({}), pages: new PageStore() }).execute({}, makeExec(agent));
  assert.equal(full.shell, 'bash');
  assert.equal(full.session_cwd, '/work/project');
  assert.deepEqual(full.terminals, [{ session_id: 't-1', name: 'build', type: 'bash', status: 'running', control: 'user' }]);
  assert.deepEqual(full.env.session, ['DSH_SESSION_ID']);
  assert.deepEqual(full.env.dsh, [{ name: 'DSH_CUSTOM_FLAG', description: 'flag', contributor: 'my-plugin' }, { name: 'DSH_HOME' }]);
  assert.equal(JSON.stringify(full).includes('secret-value'), false);
});

test('term_state reports a cwd failure as a note instead of failing', async () => {
  const ctx = makeCtx({ shell: makeShell(), workingDirectory: { ensure: async () => { throw new Error('directory vanished'); } } });
  const state = await createStateTool({ ctx, config: resolveConfig({}), pages: new PageStore() }).execute({}, makeExec({ id: 's', session: {} }));
  assert.equal(state.session_cwd, null);
  assert.ok(state.notes.some((n) => n.includes('directory vanished')));
});

test('default config does not hide host tools; standard and full presets hide bash and pwsh', () => {
  assert.deepEqual(DEFAULT_CONFIG.disableHostTools, []);
  assert.equal(DEFAULT_CONFIG.persistentMode, 'auto');
  assert.equal(resolveConfig({ preset: 'standard' }).disableHostTools.length, 2);
  assert.equal(resolveConfig({ preset: 'full' }).disableHostTools.length, 2);
  assert.equal(validateRunArgs({ description, command: 'x' }).violations.length, 0);
});

test('term_run schema advertises the escalation pair only when the executor confines commands', () => {
  const confined = createRunTool({ ctx: makeCtx({ shell: makeShell(hostResult(), { sandboxMode: 'workspace-write' }) }), config: resolveConfig({}), pages: new PageStore() });
  assert.ok(['workspace-write', 'danger-full-access'].includes(confined.parameters.properties.sandbox_permissions.enum[1]));
  assert.deepEqual(confined.parameters.properties.sandbox_permissions.enum, ['workspace-write', 'danger-full-access']);
  assert.equal(typeof confined.parameters.properties.justification.description, 'string');
  assert.equal(confined.parameters.required.includes('sandbox_permissions'), false);
  const free = createRunTool({ ctx: makeCtx({ shell: makeShell() }), config: resolveConfig({}), pages: new PageStore() });
  assert.equal('sandbox_permissions' in free.parameters.properties, false);
  assert.equal('justification' in free.parameters.properties, false);
});

test('term_run asks the approval service once for a wider mode and runs the approved policy', async () => {
  const requests = [];
  const result = hostResult({ stdout: { text: 'written\n', truncated: false } });
  const shell = makeShell(result, { sandboxMode: 'workspace-write' });
  const standing = { mode: 'workspace-write' };
  const ctx = makeCtx({
    shell,
    sandboxPolicy: { resolve: () => standing },
    approval: {
      request: async (request) => {
        requests.push(request);
        return 'allowed-once';
      },
    },
  });
  const agent = { id: 's-1', session: { header: { id: 's-1' } } };
  const tool = createRunTool({ ctx, config: resolveConfig({}), pages: new PageStore() });
  const out = await tool.execute(
    { description, command: 'touch /outside/file', sandbox_permissions: 'danger-full-access', justification: 'The build writes into /outside.' },
    makeExec(agent),
  );
  assert.equal(out.ok, true);
  assert.equal(out.sandbox.mode, 'danger-full-access');
  assert.equal(out.sandbox.denied, false);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].toolName, 'term_run');
  assert.equal(requests[0].agent, agent);
  assert.equal(requests[0].callId, 'call-1');
  assert.match(requests[0].reason, /escalate sandbox to danger-full-access: The build writes into \/outside\./);
  assert.equal(requests[0].displayReason.en, 'Allow this command to run with danger-full-access sandbox access? Reason: The build writes into /outside.');
  assert.equal(shell.calls.length, 1);
  assert.equal(shell.calls[0].sandboxPolicy.mode, 'danger-full-access');
  // The standing policy is untouched for the next call.
  assert.equal(standing.mode, 'workspace-write');
});

test('term_run escalation stays denied and starts nothing on rejection, cancellation or missing approval', async () => {
  const run = async (approval, args = { sandbox_permissions: 'danger-full-access', justification: 'Need wider access.' }) => {
    const shell = makeShell(hostResult(), { sandboxMode: 'workspace-write' });
    const ctx = makeCtx({ shell, sandboxPolicy: { resolve: () => ({ mode: 'workspace-write' }) }, approval });
    const tool = createRunTool({ ctx, config: resolveConfig({}), pages: new PageStore() });
    return { tool, shell, exec: makeExec({ id: 's-1', session: { header: { id: 's-1' } } }), args };
  };
  const rejected = await run({ request: async () => 'rejected' });
  await assert.rejects(
    () => rejected.tool.execute({ description, command: 'touch /outside/x', ...rejected.args }, rejected.exec),
    (error) => error instanceof SandboxEscalationError && error.code === 'SANDBOX_ESCALATION_REJECTED' && /user rejected/.test(error.message),
  );
  assert.equal(rejected.shell.calls.length, 0);

  const unavailable = await run(undefined);
  await assert.rejects(
    () => unavailable.tool.execute({ description, command: 'touch /outside/x', ...unavailable.args }, unavailable.exec),
    (error) => error instanceof SandboxEscalationError && error.code === 'SANDBOX_ESCALATION_UNAVAILABLE' && /no approval service/.test(error.message),
  );
  assert.equal(unavailable.shell.calls.length, 0);

  const channelGone = await run({ request: async () => 'unavailable' });
  await assert.rejects(
    () => channelGone.tool.execute({ description, command: 'touch /outside/x', ...channelGone.args }, channelGone.exec),
    (error) => error instanceof SandboxEscalationError && error.code === 'SANDBOX_ESCALATION_UNAVAILABLE' && /no approval channel/.test(error.message),
  );
  assert.equal(channelGone.shell.calls.length, 0);

  const cancelled = await run({ request: async () => 'cancelled' });
  cancelled.exec.controller.abort('user cancelled');
  await assert.rejects(
    () => cancelled.tool.execute({ description, command: 'touch /outside/x', ...cancelled.args }, cancelled.exec),
    (error) => error instanceof SandboxEscalationError ? error.code === 'SANDBOX_ESCALATION_CANCELLED' : error instanceof ToolAbortedError,
  );
  assert.equal(cancelled.shell.calls.length, 0);
});

test('term_run escalation requests a strictly wider mode or stays refused before approval', async () => {
  const requests = [];
  const make = (options) => createRunTool({
    ctx: makeCtx({
      shell: makeShell(hostResult(), options),
      sandboxPolicy: { resolve: () => ({ mode: options.standingMode ?? 'workspace-write' }) },
      approval: { request: async (request) => { requests.push(request); return 'allowed-once'; } },
    }),
    config: resolveConfig({}),
    pages: new PageStore(),
  });
  const exec = makeExec({ id: 's-1', session: { header: { id: 's-1' } } });
  // Repeating the standing mode needs no approval and runs under it.
  const same = await make({ sandboxMode: 'workspace-write', standingMode: 'workspace-write' })
    .execute({ description, command: 'touch /x', sandbox_permissions: 'workspace-write', justification: 'Keep the standing workspace mode.' }, exec);
  assert.equal(same.ok, true);
  assert.equal(requests.length, 0);
  // A narrower target is not a valid escalation from damage-full-access.
  await assert.rejects(
    () => make({ sandboxMode: 'danger-full-access', standingMode: 'danger-full-access' })
      .execute({ description, command: 'touch /x', sandbox_permissions: 'workspace-write', justification: 'Try a narrower mode.' }, exec),
    (error) => error instanceof SandboxEscalationError && error.code === 'SANDBOX_ESCALATION_INVALID_ARGUMENT' && /not strictly wider/.test(error.message),
  );
  // No confining executor: the escalation pair is not advertised or accepted.
  await assert.rejects(
    () => make({ sandboxMode: undefined })
      .execute({ description, command: 'touch /x', sandbox_permissions: 'workspace-write', justification: 'Write outside the workspace.' }, exec),
    (error) => error instanceof ToolArgsError,
  );
  // Missing justification and an empty one fail validation before approval.
  await assert.rejects(
    () => make({ sandboxMode: 'workspace-write' })
      .execute({ description, command: 'touch /x', sandbox_permissions: 'danger-full-access' }, exec),
    (error) => error instanceof ToolArgsError && error.violations.includes('$.justification: required together with sandbox_permissions'),
  );
  await assert.rejects(
    () => make({ sandboxMode: 'workspace-write' })
      .execute({ description, command: 'touch /x', sandbox_permissions: 'danger-full-access', justification: '   ' }, exec),
    (error) => error instanceof ToolArgsError && error.violations.includes('$.justification: expected a non-empty string'),
  );
  // A read-only standing policy may go to workspace-write; the approval is asked once.
  await make({ sandboxMode: 'read-only', standingMode: 'read-only' })
    .execute({ description, command: 'touch /x', sandbox_permissions: 'workspace-write', justification: 'Write files in the workspace.' }, exec);
  assert.equal(requests.length, 1);
});

test('term_run repeats the standing mode without approval and reports the denial hint only when advertised', async () => {
  const requests = [];
  let responses = 0;
  const shell = makeShell(() => {
    responses += 1;
    return responses === 1
      ? hostResult({ sandbox: { mode: 'workspace-write', denied: true }, stdout: { text: '', truncated: false } })
      : hostResult({ sandbox: { mode: 'danger-full-access', denied: false } });
  }, { sandboxMode: 'workspace-write' });
  const ctx = makeCtx({
    shell,
    sandboxPolicy: { resolve: () => ({ mode: 'workspace-write' }) },
    approval: { request: async (request) => { requests.push(request); return 'allowed-once'; } },
  });
  const agent = { id: 's-1', session: { header: { id: 's-1' } } };
  const tool = createRunTool({ ctx, config: resolveConfig({}), pages: new PageStore() });
  const denied = await tool.execute({ description, command: 'touch /outside/x' }, makeExec(agent));
  assert.equal(denied.sandbox.denied, true);
  const text = tool.output.render({}, denied)[0].text;
  assert.match(text, /^\[sandbox: escalation available — retry this exact command once/m);
  assert.equal(tool.output.presentationMeta({}, denied).escalation_available, true);
  // Retry with the standing mode: no approval round and the standing policy passes through.
  const same = await tool.execute({ description, command: 'touch /outside/x', sandbox_permissions: 'workspace-write', justification: 'No wider mode needed here.' }, makeExec(agent));
  assert.equal(same.ok, true);
  assert.equal(requests.length, 0);
  assert.equal(shell.calls[1].sandboxPolicy.mode, 'workspace-write');
});

test('term_run records the approved mode in the result and pages it back on a plain fallback', async () => {
  const shell = makeShell(hostResult({ stdout: { text: 'ok\n', truncated: false } }), { sandboxMode: 'workspace-write' });
  const jobs = makeJobs({ limitReached: true });
  const ctx = makeCtx({
    shell,
    jobs,
    sandboxPolicy: { resolve: () => ({ mode: 'workspace-write' }) },
    approval: { request: async () => 'allowed-once' },
  });
  const agent = { id: 's-1', session: { header: { id: 's-1' } } };
  const tool = createRunTool({ ctx, config: resolveConfig({}), pages: new PageStore() });
  const out = await tool.execute(
    { description, command: 'touch /outside/x', sandbox_permissions: 'danger-full-access', justification: 'Write outside the workspace.' },
    makeExec(agent),
  );
  assert.equal(out.kind, 'foreground');
  assert.match(out.note, /background job limit reached/);
  assert.equal(out.sandbox.mode, 'danger-full-access');
  assert.equal(shell.calls[0].sandboxPolicy.mode, 'danger-full-access');
});
