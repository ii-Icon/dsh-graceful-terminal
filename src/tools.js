/**
 * The three V1 tools: `term_run`, `term_output`, `term_state`. Each tool is a
 * plain registry-ready definition (name, description, raw JSON Schema
 * parameters, output schema/render, execute, and replay-safe presenters) so
 * the plugin does not import host packages at runtime.
 * @module dsh-graceful-terminal/tools
 */

import { CursorUnknownError, HarnessError, SandboxEscalationError, ScriptRuntimeUnavailableError, ToolAbortedError, ToolArgsError, ToolContextUnavailableError } from './errors.js';
import { PRESENTATION_META_VERSION, STATUS_META_VERSION } from './contract.js';
import { jobDeltaText, startAttachedJob } from './jobs.js';
import { PageStore } from './pages.js';
import { presentRunCall, presentRunResult, renderOutputPage, renderRunResult, renderState, runHeadline, terminalStatusMeta } from './render.js';
import { assertScriptRuntime, executableFor, shellDialectOf } from './runtime.js';
import { scriptPrologue } from './scripts.js';
import { ESCALATION_TARGETS, approveEscalation, buildShellRequest, ensureSessionCwd, escalationAvailable, mapAbort, resolveSandboxPolicy, resolveWorkdir, sandboxModeOf, summarizeResult, validateEscalationArgs } from './shell.js';

const LANGUAGES = ['shell', 'python', 'node'];

/**
 * @typedef {object} ToolOptions
 * @property {object} config resolved plugin configuration.
 * @property {PageStore} pages cursor page store owned by the plugin instance.
 * @property {object} ctx plugin context (service reads stay optional via ctx.get).
 */

/**
 * Validate one term_run argument object; mirrors the JSON Schema the model
 * sees so hand-written arguments get the same path-qualified violations.
 * @param {unknown} args raw model arguments.
 * @param {readonly string[]} [escalationTargets] escalation modes this composition advertises; empty or omitted hides the escalation fields.
 * @returns {{ args?: object, violations: string[] }} parsed arguments or violations.
 */
export function validateRunArgs(args, escalationTargets = []) {
  /** @type {string[]} */
  const violations = [];
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    return { violations: ['$: expected an object'] };
  }
  const record = /** @type {Record<string, unknown>} */ (args);
  for (const key of Object.keys(record)) {
    if (!RUN_ARG_KEYS.has(key)) violations.push(`$.${key}: unexpected property`);
  }
  checkString(record, 'description', violations, { required: true, minWords: 5, maxWords: 10 });
  checkString(record, 'command', violations, {});
  checkString(record, 'script', violations, {});
  if (record.language !== undefined && !LANGUAGES.includes(record.language)) {
    violations.push(`$.language: expected one of ${LANGUAGES.map((l) => JSON.stringify(l)).join(', ')}`);
  }
  const language = record.language ?? 'shell';
  if (language === 'shell') {
    if (record.command === undefined || record.command === '') violations.push('$.command: required when language is shell');
    if (record.script !== undefined) violations.push('$.script: not allowed when language is shell');
  } else {
    if (record.script === undefined || record.script === '') violations.push('$.script: required when language is python or node');
    if (record.command !== undefined) violations.push('$.command: not allowed when language is python or node');
    if (record.stdin !== undefined) violations.push('$.stdin: only allowed when language is shell');
  }
  checkString(record, 'workdir', violations, {});
  checkString(record, 'stdin', violations, {});
  checkPositive(record, 'timeout', violations);
  checkPositiveInteger(record, 'max_bytes', violations);
  if (record.on_timeout !== undefined && record.on_timeout !== 'promote' && record.on_timeout !== 'kill') {
    violations.push('$.on_timeout: expected "promote" or "kill"');
  }
  if (record.run_in_background !== undefined && typeof record.run_in_background !== 'boolean') {
    violations.push('$.run_in_background: expected a boolean');
  }
  if (record.persist !== undefined && typeof record.persist !== 'boolean') {
    violations.push('$.persist: expected a boolean');
  }
  if (record.persist === true) {
    // V3 M5: persist with run_in_background and persist with python/node
    // scripts are allowed; the runtime rejects a background persist when the
    // composition runs the snapshot persistent mode.
    if (record.stdin !== undefined) violations.push('$.stdin: not allowed when persist is true');
    if (language !== 'shell' && record.script === undefined) violations.push('$.script: required when persist is true and language is not shell');
  }
  if (record.sandbox_permissions === undefined) {
    if (record.justification !== undefined) {
      violations.push('$.justification: only valid together with sandbox_permissions');
    }
  } else if (escalationTargets.length === 0) {
    violations.push('$.sandbox_permissions: not available in this composition (no sandboxing executor to escalate)');
  } else {
    if (typeof record.sandbox_permissions !== 'string' || !escalationTargets.includes(record.sandbox_permissions)) {
      violations.push(`$.sandbox_permissions: expected one of ${escalationTargets.map((m) => JSON.stringify(m)).join(', ')}`);
    }
    if (record.justification === undefined) {
      violations.push('$.justification: required together with sandbox_permissions');
    } else if (typeof record.justification !== 'string' || record.justification.trim().length === 0) {
      violations.push('$.justification: expected a non-empty string');
    }
  }
  if (violations.length > 0) return { violations };
  return {
    violations: [],
    args: {
      description: record.description,
      language,
      command: record.command,
      script: record.script,
      workdir: record.workdir,
      stdin: record.stdin,
      timeout: record.timeout,
      on_timeout: record.on_timeout,
      max_bytes: record.max_bytes,
      run_in_background: record.run_in_background === true,
      persist: record.persist === true,
      sandbox_permissions: record.sandbox_permissions,
      justification: record.justification,
    },
  };
}

const RUN_ARG_KEYS = new Set([
  'description',
  'command',
  'language',
  'script',
  'workdir',
  'timeout',
  'on_timeout',
  'max_bytes',
  'stdin',
  'run_in_background',
  'sandbox_permissions',
  'justification',
  'persist',
]);

/**
 * @param {Record<string, unknown>} record arguments.
 * @param {string} key field name.
 * @param {string[]} violations sink.
 * @param {{ required?: boolean, minWords?: number, maxWords?: number }} rules constraints.
 */
function checkString(record, key, violations, rules) {
  const value = record[key];
  if (value === undefined) {
    if (rules.required === true) violations.push(`$.${key}: required`);
    return;
  }
  if (typeof value !== 'string') {
    violations.push(`$.${key}: expected a string`);
    return;
  }
  if (rules.required === true && value.length === 0) violations.push(`$.${key}: must not be empty`);
  if (rules.minWords !== undefined || rules.maxWords !== undefined) {
    const words = value.trim().split(/\s+/).filter((word) => word.length > 0);
    if (rules.minWords !== undefined && words.length < rules.minWords) {
      violations.push(`$.${key}: expected ${rules.minWords}-${rules.maxWords} words, got ${words.length}`);
    }
    if (rules.maxWords !== undefined && words.length > rules.maxWords) {
      violations.push(`$.${key}: expected ${rules.minWords}-${rules.maxWords} words, got ${words.length}`);
    }
  }
}

/**
 * @param {Record<string, unknown>} record arguments.
 * @param {string} key field name.
 * @param {string[]} violations sink.
 */
function checkPositive(record, key, violations) {
  const value = record[key];
  if (value === undefined) return;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    violations.push(`$.${key}: expected a positive number, got ${JSON.stringify(value)}`);
  }
}

/**
 * @param {Record<string, unknown>} record arguments.
 * @param {string} key field name.
 * @param {string[]} violations sink.
 */
function checkPositiveInteger(record, key, violations) {
  const value = record[key];
  if (value === undefined) return;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    violations.push(`$.${key}: expected a positive integer, got ${JSON.stringify(value)}`);
  }
}

/** Shared OutputChunk schema (raw JSON Schema: object-level `required` arrays). */
const OUTPUT_CHUNK_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['text', 'bytes', 'truncated', 'cursor', 'spill_path'],
  properties: {
    text: { type: 'string' },
    bytes: { type: 'integer' },
    truncated: { type: 'boolean' },
    cursor: { oneOf: [{ type: 'string' }, { type: 'null' }] },
    spill_path: { oneOf: [{ type: 'string' }, { type: 'null' }] },
  },
};

/** Shared sandbox fields of a term_run result. */
const SANDBOX_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['mode', 'denied'],
  properties: {
    mode: { type: 'string' },
    denied: { type: 'boolean' },
  },
};

/** Fields every term_run result kind carries. */
const RESULT_CORE_PROPERTIES = {
  ok: { type: 'boolean' },
  exit_code: { oneOf: [{ type: 'integer' }, { type: 'null' }] },
  signal: { oneOf: [{ type: 'string' }, { type: 'null' }] },
  timed_out: { type: 'boolean' },
  killed: { type: 'boolean' },
  duration_ms: { type: 'integer' },
  shell: { type: 'string' },
  language: { type: 'string' },
  cwd: { type: 'string' },
  timeout_ms: { type: 'integer' },
};

/** required names shared by every term_run result kind. */
const RESULT_CORE_REQUIRED = [
  'kind', 'ok', 'exit_code', 'signal', 'timed_out', 'killed', 'duration_ms', 'shell', 'language', 'cwd', 'timeout_ms',
];

/** Shared term_run result schema: foreground, promoted, or background. */
const RUN_RESULT_SCHEMA = {
  oneOf: [
    {
      type: 'object',
      additionalProperties: false,
      required: [...RESULT_CORE_REQUIRED, 'stdout', 'stderr'],
      properties: {
        kind: { type: 'string', const: 'foreground' },
        ...RESULT_CORE_PROPERTIES,
        stdout: OUTPUT_CHUNK_SCHEMA,
        stderr: OUTPUT_CHUNK_SCHEMA,
        sandbox: SANDBOX_SCHEMA,
        note: { type: 'string' },
        persistent: { type: 'boolean' },
        mode: { type: 'string', enum: ['pty', 'snapshot'] },
        routed: { type: 'boolean' },
        routed_reason: { type: 'string' },
        reset: { type: 'boolean' },
        reset_reason: { type: 'string' },
      },
    },
    {
      type: 'object',
      additionalProperties: false,
      required: [...RESULT_CORE_REQUIRED, 'job_id', 'stdout', 'stderr'],
      properties: {
        kind: { type: 'string', const: 'promoted' },
        ...RESULT_CORE_PROPERTIES,
        job_id: { type: 'string' },
        stdout: OUTPUT_CHUNK_SCHEMA,
        stderr: OUTPUT_CHUNK_SCHEMA,
        sandbox: SANDBOX_SCHEMA,
      },
    },
    {
      type: 'object',
      additionalProperties: false,
      required: [...RESULT_CORE_REQUIRED, 'job_id', 'note'],
      properties: {
        kind: { type: 'string', const: 'background' },
        ...RESULT_CORE_PROPERTIES,
        job_id: { type: 'string' },
        note: { type: 'string' },
      },
    },
  ],
};

/** Parameters schema of term_run (raw JSON Schema; description leads so the model writes it first). */
const RUN_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  required: ['description'],
  properties: {
    description: {
      type: 'string',
      description: 'Five to ten imperative words: what this run does and why.',
    },
    command: {
      type: 'string',
      description: 'Shell command to run (language "shell"); omit for script languages.',
    },
    language: {
      type: 'string',
      enum: LANGUAGES,
      description: '"shell" (default), or "python"/"node" for an inline script.',
    },
    script: {
      type: 'string',
      description: 'Script source for language "python"/"node"; passed on stdin, no file written.',
    },
    workdir: {
      type: 'string',
      description: 'Working directory (relative to session cwd, or absolute). Defaults to session cwd.',
    },
    timeout: {
      type: 'number',
      description: 'Timeout in milliseconds; capped by the executor.',
    },
    on_timeout: {
      type: 'string',
      enum: ['promote', 'kill'],
      description: 'At timeout: "promote" (default) returns a background job id; "kill" stops the run.',
    },
    max_bytes: {
      type: 'integer',
      description: 'Byte budget for the first stdout/stderr page.',
    },
    stdin: {
      type: 'string',
      description: 'Optional stdin for a shell command; not allowed for scripts.',
    },
    run_in_background: {
      type: 'boolean',
      description: 'Start as a background job and return its job id immediately.',
    },
    persist: {
      type: 'boolean',
      description: 'Run in the persistent shell for this agent: state such as cd and exported variables persists across calls; timeout, abort, or shell exit resets it and reports reset: true.',
    },
  },
};

/** The escalation fields, advertised only when the composition confines commands. */
const ESCALATION_PARAMETERS = {
  sandbox_permissions: {
    type: 'string',
    enum: [...ESCALATION_TARGETS],
    description: 'Narrowest wider sandbox mode for one retry of the exact denied command; the retry asks the user for approval.',
  },
  justification: {
    type: 'string',
    description: 'Required with sandbox_permissions: one sentence to the user explaining why the wider access is needed, in the user\'s language.',
  },
};

/**
 * Build the `term_run` parameters for the composition: the escalation pair
 * is advertised only when a confining executor is mounted, the same rule
 * `dsh-tool-bash` applies.
 * @param {boolean} escalation whether escalation fields are available.
 * @param {boolean} [persistent] whether the persistent shell is enabled.
 * @param {boolean} [allowBackground] whether the background job registry is composed.
 * @returns {object} raw JSON Schema for the tool parameters.
 */
export function runParameters(escalation, persistent = false, allowBackground = true) {
  const properties = { ...RUN_PARAMETERS.properties };
  if (persistent !== true) delete properties.persist;
  if (allowBackground !== true) delete properties.run_in_background;
  if (escalation === true) Object.assign(properties, ESCALATION_PARAMETERS);
  return { ...RUN_PARAMETERS, properties };
}

/**
 * Build the `term_run` tool definition.
 * @param {ToolOptions} options plugin services and state.
 * @returns {object} registry-ready tool definition.
 */
export function createRunTool(options) {
  const { ctx, config, pages, persistent } = options;
  const shell = ctx.get('shell');
  const escalation = escalationAvailable(shell) ? [...ESCALATION_TARGETS] : [];
  const persistAvailable = persistent !== undefined;
  const allowBackground = ctx.get('jobs') !== undefined;
  return {
    name: 'term_run',
    description:
      'Run a shell command or an inline python/node script. Returns structured ok, exit code, signal, timeout/kill flags, duration, cwd, paged stdout/stderr chunks, and sandbox denial facts.',
    parameters: runParameters(escalation.length > 0, persistAvailable, allowBackground),
    output: {
      schema: RUN_RESULT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: renderRunResult(value, { escalationAdvertised: escalation.length > 0 }) }],
      presentationMeta: (_args, value) => presentMeta(value, escalation.length > 0),
    },
    presentCall: presentRunCall,
    presentResult: presentRunResult,
    async execute(args, exec) {
      const { args: parsed, violations } = validateRunArgs(args, escalation);
      if (parsed === undefined) throw new ToolArgsError(violations);
      return runTerm(ctx, config, pages, parsed, exec, persistent);
    },
  };
}

/**
 * Replayable presentation metadata: only stable JSON-compatible fields, no
 * text bodies, cursors, or spill paths. Records that the composition offered
 * escalation so the Web card can show the same-attempt hint from persisted
 * metadata without re-deriving composition state.
 * @param {object} value a term_run result.
 * @param {boolean} [escalationAdvertised] whether the composition advertised escalation.
 * @returns {object} JSON-compatible metadata.
 */
export function presentMeta(value, escalationAdvertised = false) {
  return {
    schema: PRESENTATION_META_VERSION,
    kind: value.kind,
    ok: value.ok,
    exit_code: value.exit_code,
    signal: value.signal,
    timed_out: value.timed_out,
    killed: value.killed,
    duration_ms: value.duration_ms,
    shell: value.shell,
    language: value.language,
    cwd: value.cwd,
    timeout_ms: value.timeout_ms,
    headline: runHeadline(value),
    stdout: { bytes: value.stdout?.bytes ?? 0, truncated: value.stdout?.truncated ?? false },
    stderr: { bytes: value.stderr?.bytes ?? 0, truncated: value.stderr?.truncated ?? false },
    ...(value.stdout?.truncated === true || value.stderr?.truncated === true ? { truncated: true } : {}),
    ...(value.sandbox !== undefined ? { sandbox_denied: value.sandbox.denied === true } : {}),
    ...(value.job_id !== undefined ? { job_id: value.job_id } : {}),
    ...(value.persistent !== undefined ? { persistent: value.persistent === true } : {}),
    ...(value.mode !== undefined ? { mode: value.mode } : {}),
    ...(value.reset !== undefined ? { reset: value.reset === true } : {}),
    ...(escalationAdvertised === true ? { escalation_available: true } : {}),
  };
}

/**
 * Execute one validated term_run.
 * @param {object} ctx plugin context.
 * @param {object} config resolved configuration.
 * @param {PageStore} pages page store.
 * @param {object} args validated arguments.
 * @param {object} exec tool execution context.
 * @param {object} [persistent] persistent shell registry (L2), when enabled.
 * @returns {Promise<object>} canonical TermRunResult.
 */
async function runTerm(ctx, config, pages, args, exec, persistent) {
  const shell = ctx.get('shell');
  if (shell === undefined) {
    throw new ToolContextUnavailableError('term_run requires the shell executor service (load @deepseek-ai/dsh-shell in this composition)');
  }
  if (exec.signal?.aborted === true) throw new ToolAbortedError(exec.signal.reason);
  // Escalation runs through the host approval service BEFORE any execution;
  // the approved mode applies to this call only. Nothing runs when the
  // approval is rejected, cancelled, or unavailable.
  let approvedPolicy = resolveSandboxPolicy(ctx, exec);
  if (args.sandbox_permissions !== undefined) {
    if (!escalationAvailable(shell)) {
      throw new SandboxEscalationError(
        'sandbox_permissions is not available in this composition (no sandboxing executor to escalate)',
        'SANDBOX_ESCALATION_UNAVAILABLE',
      );
    }
    validateEscalationArgs(args.sandbox_permissions, args.justification);
    const effectiveMode = approvedPolicy?.mode;
    if (effectiveMode === undefined) {
      throw new SandboxEscalationError(
        'sandbox_permissions is not available in this composition (no sandboxing executor to escalate)',
        'SANDBOX_ESCALATION_UNAVAILABLE',
      );
    }
    if (args.sandbox_permissions !== effectiveMode) {
      approvedPolicy = await approveEscalation(ctx, shell, exec, args.sandbox_permissions, args.justification, approvedPolicy);
    }
  }
  const language = args.language;
  const timeoutMs = Math.min(args.timeout ?? config.defaultTimeoutMs, config.maxTimeoutMs);
  const maxBytes = args.max_bytes ?? config.pageSizeBytes;
  if (args.persist === true) {
    if (persistent === undefined) {
      throw new ToolArgsError(['$.persist: persistent shell is not enabled; set enablePersistent: true in the dsh-graceful-terminal config']);
    }
    if (exec.agent === undefined) throw new ToolContextUnavailableError('persist requires an owning agent session');
    if (args.run_in_background === true && typeof persistent.runBackground !== 'function') {
      throw new ToolArgsError(['$.persist: persist with run_in_background requires the PTY terminal backend; this composition runs the snapshot persistent mode, which has no background jobs']);
    }
    const sessionCwd = await ensureSessionCwd(ctx, exec);
    const cwd = resolveWorkdir(args.workdir, sessionCwd) ?? undefined;
    if (args.run_in_background === true) {
      const background = await persistent.runBackground(exec.agent, args.command ?? '', { timeoutMs, cwd, sessionCwd, signal: exec.signal }, exec, approvedPolicy);
      return background;
    }
    if (args.language !== 'shell') {
      // Script with persist (V3 M5 / V4 M7): the snapshot mode runs the script
      // with the snapshot env; the PTY mode runs it in the persistent shell so
      // cwd and exported variables persist across calls.
      if (typeof persistent.runScript !== 'function') {
        throw new ToolArgsError(['$.persist: persist with a python/node script requires the snapshot or PTY persistent mode']);
      }
      const scriptResult = await persistent.runScript(exec.agent, args, { timeoutMs, cwd, sessionCwd, signal: exec.signal }, exec, approvedPolicy);
      const stdout = scriptResult.stdout.length === 0
        ? emptyChunk()
        : pages.add(scriptResult.stdout, { maxBytes, spillPath: null });
      const stderrText = typeof scriptResult.stderr === 'string' ? scriptResult.stderr : '';
      const stderr = stderrText.length === 0
        ? emptyChunk()
        : pages.add(stderrText, { maxBytes, spillPath: null });
      return {
        ...scriptResult,
        stdout,
        stderr,
        ...(approvedPolicy !== undefined ? { sandbox: { mode: approvedPolicy.mode, denied: false } } : {}),
      };
    }
    const persistentResult = await persistent.run(exec.agent, args.command ?? '', { timeoutMs, cwd, sessionCwd, signal: exec.signal }, exec, approvedPolicy);
    const stdout = persistentResult.stdout.length === 0
      ? emptyChunk()
      : pages.add(persistentResult.stdout, { maxBytes, spillPath: null });
    const stderrText = typeof persistentResult.stderr === 'string' ? persistentResult.stderr : '';
    const stderr = stderrText.length === 0
      ? emptyChunk()
      : pages.add(stderrText, { maxBytes, spillPath: null });
    return {
      ...persistentResult,
      stdout,
      stderr,
      ...(approvedPolicy !== undefined ? { sandbox: { mode: approvedPolicy.mode, denied: false } } : {}),
    };
  }
  if (timeoutMs <= 0) throw new ToolArgsError([`$.timeout: must be a positive number, got ${JSON.stringify(args.timeout)}`]);
  const sessionCwd = await ensureSessionCwd(ctx, exec);
  const shellDialect = shellDialectOf(shell);
  const prologue = language === 'shell'
    ? undefined
    : scriptPrologue(language, shellDialect, executableFor(config, language), args.script ?? '');
  if (language !== 'shell') await assertScriptRuntime(ctx, config, language, sessionCwd);
  // Snapshot-mode persistent state (V3 M4): when the composition has no PTY
  // backend, the persistent state travels as extra env entries on the
  // one-shot executor. Explicit env fields on the call are not a tool
  // parameter, so nothing to merge; an absent snapshot leaves the request
  // unchanged.
  const snapshotEnv = args.persist === true && persistent !== undefined && args.language === 'shell' && typeof persistent.envFor === 'function'
    ? persistent.envFor(exec.agent)
    : undefined;
  const request = await buildShellRequest(ctx, {
    ...args,
    dialect: shellDialect,
    timeoutMs,
    onTimeout: args.on_timeout ?? 'promote',
    ...(snapshotEnv !== undefined ? { env: snapshotEnv } : {}),
  }, exec, sessionCwd, prologue, approvedPolicy);
  const escalationAdvertised = escalationAvailable(shell);
  const started = Date.now();
  const jobs = ctx.get('jobs');
  const resolvedWorkdir = (spec) => spec.workdir ?? resolveWorkdir(args.workdir, sessionCwd) ?? process.cwd();
  // Background start: no foreground wait; the job owns the run.
  if (args.run_in_background === true) {
    if (jobs === undefined) {
      throw new ToolContextUnavailableError('run_in_background requires the background job registry (load @deepseek-ai/dsh-tool-jobs in this composition)');
    }
    const spec = shell.resolve({ ...request, onExpiry: 'none' });
    const handle = startAttachedJob(ctx, {
      jobs,
      kind: 'term_run',
      spec,
      exec,
      label: labelFor(args),
      pumpIntervalMs: config.pumpIntervalMs,
    });
    if (handle?.refusal === 'limit') {
      throw new HarnessError(
        'JOB_LIMIT_REACHED: background job limit reached for this agent; stop an unneeded job with job_kill or wait for one to finish, then retry',
        'JOB_LIMIT_REACHED',
      );
    }
    if (handle === undefined) {
      // No job controller serves this agent, so there is no place for a
      // background job to run and report from.
      throw new ToolContextUnavailableError('background jobs are unavailable: no job controller serves this agent');
    }
    handle.detach();
    return {
      kind: 'background',
      ok: false,
      exit_code: null,
      signal: null,
      timed_out: false,
      killed: false,
      duration_ms: 0,
      shell: shellDialect,
      language,
      cwd: resolvedWorkdir(spec),
      timeout_ms: timeoutMs,
      job_id: handle.id,
      note: `use job_output with job_id "${handle.id}" to read output and job_kill to stop it`,
    };
  }
  // Foreground: with a job registry and promote policy, register attached so
  // the timeout can hand the live process to the background.
  if (jobs !== undefined && (args.on_timeout ?? 'promote') === 'promote') {
    const spec = shell.resolve({ ...request, onExpiry: 'none' });
    const handle = startAttachedJob(ctx, {
      jobs,
      kind: 'term_run',
      spec,
      exec,
      label: labelFor(args),
      pumpIntervalMs: config.pumpIntervalMs,
    });
    if (handle?.refusal !== undefined) {
      if (handle.refusal === 'limit') {
        // Job slots are full, so there is no place to promote to. Run the
        // call as a plain foreground execution: a deadline still stops it.
        const result = await runPlain(
          shell,
          request,
          exec,
          shellDialect,
          language,
          timeoutMs,
          maxBytes,
          pages,
          started,
          sessionCwd,
          { ...args, on_timeout: 'kill' },
          escalationAdvertised,
        );
        const final = { ...result, note: 'background job limit reached; ran without promotion and stopped at the deadline' };
        return escalationAdvertised
          ? { ...final, sandbox: { mode: sandboxModeOf(result) ?? shell.sandboxMode, denied: false } }
          : final;
      }
      // No job controller serves this agent: fall through to the plain path.
    } else {
      const waited = await handle.wait(timeoutMs);
      if (waited.kind === 'aborted') throw new ToolAbortedError(exec.signal.reason);
      if (waited.kind === 'promoted') {
        handle.detach();
        // Read the promotion delta once; the registry keeps the job running
        // and later job_output reads continue from this cursor.
        const read = jobs.read(handle.id, exec.agent?.id);
        const delta = jobDeltaText(read);
        const duration = Date.now() - started;
        const stdout = pages.add(delta.text, { maxBytes, spillPath: delta.spillPaths[0] ?? null });
        return {
          kind: 'promoted',
          ok: false,
          exit_code: null,
          signal: null,
          timed_out: true,
          killed: false,
          duration_ms: duration,
          shell: shellDialect,
          language,
          cwd: resolvedWorkdir(spec),
          timeout_ms: timeoutMs,
          job_id: handle.id,
          stdout,
          stderr: emptyChunk(),
          ...(handle.process()?.sandbox !== undefined
            ? { sandbox: { mode: handle.process().sandbox.mode, denied: handle.process().sandbox.denied === true } }
            : {}),
        };
      }
      const hooks = handle.hooks();
      const outcome = await hooks?.done;
      const failure = handle.failure();
      handle.remove();
      if (waited.kind === 'preparation-timeout') {
        if (failure !== undefined) throw failure;
        return {
          kind: 'foreground',
          ok: false,
          exit_code: null,
          signal: 'SIGKILL',
          timed_out: true,
          killed: true,
          duration_ms: Date.now() - started,
          shell: shellDialect,
          language,
          cwd: resolvedWorkdir(spec),
          timeout_ms: timeoutMs,
          stdout: emptyChunk(),
          stderr: emptyChunk(),
          note: 'timed out before the process started',
          ...(escalationAdvertised ? { sandbox: { mode: spec.sandboxPolicy?.mode ?? shell.sandboxMode, denied: false } } : {}),
        };
      }
      if (failure !== undefined) throw failure;
      const result = handle.process()?.result ? await handle.process().result() : undefined;
      if (result === undefined) throw new HarnessError('the run settled without a result', 'TOOL_CONTEXT_UNAVAILABLE');
      const summary = summarizeResult(result);
      const duration = Date.now() - started;
      return finalizeForeground({
        summary,
        duration,
        shellDialect,
        language,
        cwd: resolvedWorkdir(spec),
        timeoutMs,
        maxBytes,
        pages,
        stopped: handle.stopped(),
        outcome,
        shell,
        policyMode: spec.sandboxPolicy?.mode,
        escalationAdvertised,
      });
    }
  }
  // Plain foreground execution (no job registry, kill policy, or no controller).
  return runPlain(shell, request, exec, shellDialect, language, timeoutMs, maxBytes, pages, started, sessionCwd, args, escalationAdvertised);
}

/**
 * Execute one foreground run directly through the shell executor with a hard
 * deadline (the executor kills at expiry). Used when no job registry serves
 * the call, when the model asked for `on_timeout: "kill"`, and as the
 * fallback when job registration is refused.
 * @param {object} shell host ShellExecutor.
 * @param {object} request shell request without expiry policy.
 * @param {object} exec tool execution context.
 * @param {string} shellDialect bash or pwsh.
 * @param {string} language shell, python, or node.
 * @param {number} timeoutMs effective timeout.
 * @param {number} maxBytes page budget.
 * @param {PageStore} pages page store.
 * @param {number} started start timestamp.
 * @param {string | undefined} sessionCwd session working directory.
 * @param {object} args validated arguments.
 * @param {boolean} escalationAdvertised whether the composition advertises sandbox escalation.
 * @returns {Promise<object>} canonical TermRunResult.
 */
async function runPlain(shell, request, exec, shellDialect, language, timeoutMs, maxBytes, pages, started, sessionCwd, args, escalationAdvertised = false) {
  const killsAtDeadline = (args.on_timeout ?? 'promote') === 'kill';
  let spec;
  try {
    spec = shell.resolve({
      ...request,
      onExpiry: killsAtDeadline ? 'kill' : 'none',
      signal: exec.signal,
    });
  } catch (error) {
    throw mapAbort(exec.signal, error);
  }
  let result;
  try {
    const proc = await shell.execute(spec);
    result = await proc.result();
  } catch (error) {
    throw mapAbort(exec.signal, error);
  }
  if (result.aborted === true) throw new ToolAbortedError(exec.signal.reason);
  const summary = summarizeResult(result);
  const cwd = spec.workdir ?? resolveWorkdir(args.workdir, sessionCwd) ?? process.cwd();
  return finalizeForeground({
    summary,
    duration: Date.now() - started,
    shellDialect,
    language,
    cwd,
    timeoutMs,
    maxBytes,
    pages,
    stopped: undefined,
    outcome: undefined,
    shell,
    policyMode: spec.sandboxPolicy?.mode,
    escalationAdvertised,
  });
}

/**
 * Shape a settled foreground result and page its streams through the store.
 * @param {object} input assembled pieces.
 * @returns {object} canonical foreground TermRunResult.
 */
function finalizeForeground({
  summary,
  duration,
  shellDialect,
  language,
  cwd,
  timeoutMs,
  maxBytes,
  pages,
  stopped,
  outcome,
  shell,
  policyMode,
  escalationAdvertised,
}) {
  const result = {
    ...summary,
    kind: 'foreground',
    duration_ms: duration,
    shell: shellDialect,
    language,
    cwd,
    timeout_ms: timeoutMs,
  };
  // Advertised compositions report the mode an execution ran under even when
  // the executor reported no sandbox facts, so every foreground result carries
  // shape-stable `sandbox` facts once escalation is advertised.
  if (result.sandbox === undefined && escalationAdvertised === true) {
    const mode = policyMode ?? shell?.sandboxMode;
    if (mode !== undefined) result.sandbox = { mode, denied: false };
  }
  result.timed_out = timeoutMs > 0 && result.timed_out === true;
  if (stopped !== undefined && stopped !== 'tool call aborted') {
    result.killed = true;
    result.note = stopped;
  }
  if (result.timed_out && result.killed === false && result.signal === null) {
    // Executor killed at the deadline (on_timeout kill, or no job controller).
    result.killed = true;
  }
  if (outcome !== undefined && outcome.status === 'killed' && outcome.detail !== undefined && result.note === undefined) {
    result.note = outcome.detail;
  }
  result.stdout = pageStream(pages, result.stdout, maxBytes);
  result.stderr = pageStream(pages, result.stderr, maxBytes);
  result.ok = result.exit_code === 0 && result.signal === null && !result.timed_out && !result.killed;
  return result;
}

/**
 * Turn one host stream into a paged OutputChunk.
 * @param {PageStore} pages store.
 * @param {{ text: string, bytes: number, truncated: boolean, spill_path: string | null }} stream host stream fields.
 * @param {number} maxBytes page budget.
 * @returns {import('./utf8.js').OutputChunk} the first page.
 */
function pageStream(pages, stream, maxBytes) {
  if (stream.bytes === 0 && stream.text.length === 0) return emptyChunk(stream.spill_path);
  return pages.add(stream.text, { maxBytes, spillPath: stream.spill_path, spilled: stream.truncated === true });
}

/**
 * @param {string | null} [spillPath] spill file when the stream was empty but spilled.
 * @returns {import('./utf8.js').OutputChunk} an empty chunk.
 */
export function emptyChunk(spillPath = null) {
  return { text: '', bytes: 0, truncated: false, cursor: null, spill_path: spillPath };
}

/**
 * @param {object} args validated run arguments.
 * @returns {string} job label.
 */
function labelFor(args) {
  if (args.language === 'shell') return args.command;
  return `${args.language} script: ${args.description}`;
}

/**
 * Build the `term_output` tool definition.
 * @param {ToolOptions} options plugin services and state.
 * @returns {object} registry-ready tool definition.
 */
export function createOutputTool(options) {
  const { config, pages } = options;
  return {
    name: 'term_output',
    description: 'Read the next page of a truncated term_run stdout or stderr stream. Cursors are valid only within this session load.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['cursor'],
      properties: {
        cursor: { type: 'string', description: 'Cursor from a truncated term_run chunk.' },
        max_bytes: { type: 'integer', description: 'Byte budget for this page.' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['text', 'bytes', 'cursor', 'done'],
        properties: {
          text: { type: 'string' },
          bytes: { type: 'integer' },
          cursor: { oneOf: [{ type: 'string' }, { type: 'null' }] },
          done: { type: 'boolean' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: renderOutputPage(value) }],
    },
    presentCall: (args) => ({ card: 'generic', title: `Read next output page for cursor ${args.cursor}`, kind: 'read', rawInput: args.cursor }),
    presentResult: (_args, result) => ({ card: 'generic', content: result.content }),
    async execute(args, exec) {
      if (exec.signal?.aborted === true) throw new ToolAbortedError(exec.signal.reason);
      if (args === null || typeof args !== 'object' || Array.isArray(args)) {
        throw new ToolArgsError(['$: expected an object']);
      }
      const record = /** @type {Record<string, unknown>} */ (args);
      const violations = [];
      for (const key of Object.keys(record)) {
        if (key !== 'cursor' && key !== 'max_bytes') violations.push(`$.${key}: unexpected property`);
      }
      if (typeof record.cursor !== 'string' || record.cursor.length === 0) violations.push('$.cursor: expected a non-empty string');
      if (record.max_bytes !== undefined && (typeof record.max_bytes !== 'number' || !Number.isSafeInteger(record.max_bytes) || record.max_bytes <= 0)) {
        violations.push(`$.max_bytes: expected a positive integer, got ${JSON.stringify(record.max_bytes)}`);
      }
      if (violations.length > 0) throw new ToolArgsError(violations);
      return pages.next(record.cursor, record.max_bytes ?? config.pageSizeBytes);
    },
  };
}

/**
 * JSON Schema of `term_state.status_meta`: the read-only facts the Web
 * terminal status panel renders (the same value as the persisted
 * presentation metadata of the latest term_run, when the host supplies it).
 */
const STATUS_META_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['schema', 'shell', 'session_cwd', 'persistent', 'jobs', 'terminals', 'env', 'run'],
  properties: {
    schema: { type: 'integer', const: STATUS_META_VERSION },
    shell: { oneOf: [{ type: 'string' }, { type: 'null' }] },
    session_cwd: { oneOf: [{ type: 'string' }, { type: 'null' }] },
    persistent: {
      type: 'object',
      additionalProperties: false,
      required: ['enabled', 'mode', 'session_id', 'cwd'],
      properties: {
        enabled: { type: 'boolean' },
        mode: { oneOf: [{ type: 'string', enum: ['pty', 'snapshot'] }, { type: 'null' }] },
        session_id: { oneOf: [{ type: 'string' }, { type: 'null' }] },
        cwd: { oneOf: [{ type: 'string' }, { type: 'null' }] },
      },
    },
    jobs: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['job_id', 'kind', 'status'],
        properties: {
          job_id: { type: 'string' },
          kind: { type: 'string' },
          status: { type: 'string' },
          detail: { type: 'string' },
        },
      },
    },
    terminals: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['session_id', 'name', 'type', 'status', 'control'],
        properties: {
          session_id: { type: 'string' },
          name: { oneOf: [{ type: 'string' }, { type: 'null' }] },
          type: { type: 'string' },
          status: { type: 'string' },
          cwd: { type: 'string' },
          control: { oneOf: [{ type: 'string' }, { type: 'null' }] },
        },
      },
    },
    env: {
      type: 'object',
      additionalProperties: false,
      required: ['dsh', 'session'],
      properties: {
        dsh: { type: 'array', items: { type: 'string' } },
        session: { type: 'array', items: { type: 'string' } },
      },
    },
    run: {
      oneOf: [
        { type: 'null' },
        {
          type: 'object',
          additionalProperties: false,
          required: ['kind', 'ok', 'exit_code', 'signal', 'timed_out', 'killed', 'duration_ms', 'cwd', 'persistent', 'mode', 'reset', 'stdout_truncated', 'stderr_truncated'],
          properties: {
            kind: { type: 'string' },
            ok: { type: 'boolean' },
            exit_code: { oneOf: [{ type: 'integer' }, { type: 'null' }] },
            signal: { oneOf: [{ type: 'string' }, { type: 'null' }] },
            timed_out: { type: 'boolean' },
            killed: { type: 'boolean' },
            duration_ms: { type: 'integer' },
            cwd: { oneOf: [{ type: 'string' }, { type: 'null' }] },
            persistent: { type: 'boolean' },
            reset: { type: 'boolean' },
            stdout_truncated: { type: 'boolean' },
            stderr_truncated: { type: 'boolean' },
            mode: { oneOf: [{ type: 'string', enum: ['pty', 'snapshot'] }, { type: 'null' }] },
          },
        },
      ],
    },
  },
};

/**
 * Build the `term_state` tool definition. Read-only: reports the shell
 * dialect, session cwd, live jobs, terminal sessions, and environment
 * variable names (never values).
 * @param {ToolOptions} options plugin services and state.
 * @returns {object} registry-ready tool definition.
 */
export function createStateTool(options) {
  const { ctx, config, persistent, capabilityNotes: baseCapabilityNotes = [] } = options;
  return {
    name: 'term_state',
    description: 'Show what the session knows about its terminal environment: shell dialect, session cwd, background jobs, terminal sessions, and DSH/session environment variable names (names only, never values).',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    isConcurrencySafe: () => true,
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['shell', 'session_cwd', 'persistent', 'jobs', 'terminals', 'env', 'notes', 'status_meta'],
        properties: {
          shell: { oneOf: [{ type: 'string' }, { type: 'null' }] },
          session_cwd: { oneOf: [{ type: 'string' }, { type: 'null' }] },
          persistent: {
            type: 'object',
            additionalProperties: false,
            required: ['enabled', 'shell', 'mode'],
            properties: {
              enabled: { type: 'boolean' },
              mode: { oneOf: [{ type: 'string', enum: ['pty', 'snapshot'] }, { type: 'null' }] },
              shell: {
                oneOf: [{ type: 'string' },
                {
                  type: 'object',
                  additionalProperties: false,
                  required: ['session_id', 'cwd'],
                  properties: {
                    session_id: { type: 'string' },
                    cwd: { type: 'string' },
                  },
                },
                { type: 'null' },
                ],
              },
            },
          },
          jobs: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['job_id', 'kind', 'status'],
              properties: {
                job_id: { type: 'string' },
                kind: { type: 'string' },
                status: { type: 'string' },
                detail: { type: 'string' },
              },
            },
          },
          terminals: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['session_id', 'name', 'type', 'status', 'control'],
              properties: {
                session_id: { type: 'string' },
                name: { oneOf: [{ type: 'string' }, { type: 'null' }] },
                type: { type: 'string' },
                status: { type: 'string' },
                cwd: { type: 'string' },
                control: { oneOf: [{ type: 'string' }, { type: 'null' }] },
              },
            },
          },
          env: {
            type: 'object',
            additionalProperties: false,
            required: ['dsh', 'session'],
            properties: {
              dsh: {
                type: 'array',
                items: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['name'],
                  properties: {
                    name: { type: 'string' },
                    description: { type: 'string' },
                    contributor: { type: 'string' },
                  },
                },
              },
              session: { type: 'array', items: { type: 'string' } },
            },
          },
          reusable: {
            type: 'object',
            additionalProperties: false,
            required: ['persistent_shell', 'terminal_sessions', 'note'],
            properties: {
              persistent_shell: { oneOf: [{ type: 'string' }, { type: 'null' }] },
              terminal_sessions: { type: 'integer', minimum: 0 },
              note: { type: 'string' },
            },
          },
          notes: { type: 'array', items: { type: 'string' } },
          status_meta: STATUS_META_SCHEMA,
        },
      },
      render: (_args, value) => [{ type: 'text', text: renderState(value) }],
    },
    presentCall: () => ({ card: 'generic', title: 'Inspect the terminal session state', kind: 'read' }),
    presentResult: (_args, result) => ({ card: 'generic', content: result.content }),
    async execute(_args, exec) {
      if (exec.signal?.aborted === true) throw new ToolAbortedError(exec.signal.reason);
      const notes = [];
      const shell = ctx.get('shell');
      const agent = exec.agent;
      let sessionCwd = null;
      const workingDirectory = ctx.get('workingDirectory');
      if (workingDirectory !== undefined && agent !== undefined) {
        try {
          sessionCwd = await workingDirectory.ensure(agent, exec.signal);
        } catch (error) {
          if (exec.signal?.aborted === true) throw new ToolAbortedError(exec.signal.reason);
          notes.push(`session cwd unavailable: ${error instanceof Error ? error.message : String(error)}`);
        }
      } else if (workingDirectory === undefined) {
        notes.push('working directory service is not loaded');
      }
      /** @type {Array<{ job_id: string, kind: string, status: string, detail?: string }>} */
      const jobs = [];
      const registry = ctx.get('jobs');
      if (registry !== undefined) {
        try {
          for (const job of registry.list(agent?.id)) {
            jobs.push({
              job_id: job.id,
              kind: job.kind,
              status: job.status,
              ...(typeof job.detail === 'string' ? { detail: job.detail } : job.progress !== undefined ? { detail: job.progress } : {}),
            });
          }
        } catch (error) {
          notes.push(`job registry unavailable: ${error instanceof Error ? error.message : String(error)}`);
        }
      } else {
        notes.push('background job registry is not loaded');
      }
      /** @type {Array<{ session_id: string, name: string | null, type: string, status: string, cwd?: string, control: string | null }>} */
      const terminals = [];
      const terminalsService = ctx.get('terminals');
      if (terminalsService !== undefined && agent !== undefined) {
        try {
          for (const terminal of terminalsService.list(agent)) {
            terminals.push({
              session_id: String(terminal.sessionId),
              name: terminal.name ?? null,
              type: terminal.type,
              status: terminal.status?.kind ?? String(terminal.status ?? 'unknown'),
              ...(typeof terminal.cwd === 'string' ? { cwd: terminal.cwd } : {}),
              control: terminal.control ?? null,
            });
          }
        } catch (error) {
          notes.push(`terminal service unavailable: ${error instanceof Error ? error.message : String(error)}`);
        }
      } else if (terminalsService !== undefined) {
        notes.push('terminal sessions require an agent execution context');
      }
      const dsh = collectDshNames(ctx, exec, notes);
      for (const note of baseCapabilityNotes) {
        if (!notes.includes(note)) notes.push(note);
      }
      const session = typeof exec.agent?.session === 'object' && exec.agent.session !== null
        ? ['DSH_SESSION_ID']
        : [];
      const persistentEnabled = config?.enablePersistent === true && persistent !== undefined;
      const persistentMode = persistentEnabled && typeof persistent.mode === 'function' ? persistent.mode() : null;
      // V5: with a router the agent's own preference (its default backend)
      // decides; if that backend is the PTY, report the PTY record (or mark it
      // not started) instead of the snapshot record.
      const routerMode = persistentMode === 'router';
      let persistentShell = persistentEnabled && agent !== undefined ? persistent.state(agent) ?? null : null;
      if (persistentShell !== null && persistentShell.default_mode === 'pty' && typeof persistentShell.pty_session_id === 'string') {
        persistentShell = { session_id: persistentShell.pty_session_id, cwd: persistentShell.cwd, default_mode: 'pty' };
      }
      // A router serves both backends: report the per-agent default backend
      // once the agent has state, otherwise the effective (preferred) mode.
      const persistentBackend = routerMode
        ? (persistentEnabled ? (persistentShell?.default_mode ?? (typeof persistent.noticeMode === 'function' ? persistent.noticeMode() : null)) : persistentMode)
        : persistentMode;
      // An interactive persistent mode resets the kept shell on a timeout or
      // cancellation, so only pty and snapshot shells survive across calls.
      const persistentShellId = persistentShell !== null && persistentBackend !== 'interactive' && typeof persistentShell.session_id === 'string'
        ? persistentShell.session_id
        : null;
      const terminalCount = terminals.length;
      const reusableNote = persistentShellId !== null
        ? `A persistent shell is active (${persistentShellId}); term_run with persist: true reuses its cwd and exported variables.`
        : 'No persistent shell is active; term_run with persist: true starts one and keeps its cwd and exported variables.';
      const reusable = {
        persistent_shell: persistentShellId,
        terminal_sessions: terminalCount,
        note: terminalCount > 0
          ? `${reusableNote} ${terminalCount} terminal session${terminalCount === 1 ? ' is' : 's are'} open; continue in them with terminal_send and terminal_read.`
          : reusableNote,
      };
      const state = {
        shell: shell?.program?.dialect ?? shell?.sandboxMode ?? null,
        session_cwd: sessionCwd,
        persistent: { enabled: persistentEnabled, mode: persistentBackend, shell: persistentShell },
        jobs,
        terminals,
        env: { dsh, session },
        reusable,
        notes,
      };
      return { ...state, status_meta: terminalStatusMeta(state) };
    },
  };
}

/**
 * Collect DSH_* variable names the host will export. Uses the shell-env
 * registry listing when available and falls back to the well-known names.
 * @param {object} ctx plugin context.
 * @param {object} exec tool execution context.
 * @param {string[]} notes sink for capability notes.
 * @returns {Array<{ name: string, description?: string, contributor?: string }>} names only.
 */
function collectDshNames(ctx, exec, notes) {
  const shellEnv = ctx.get('shellEnv');
  /** @type {Array<{ name: string, description?: string, contributor?: string }>} */
  const names = [];
  if (shellEnv !== undefined && typeof shellEnv.list === 'function') {
    try {
      for (const item of shellEnv.list()) {
        const name = typeof item?.key === 'string' ? item.key : item?.name;
        if (typeof name !== 'string' || name.length === 0) continue;
        names.push({
          name,
          ...(typeof item.description === 'string' ? { description: item.description } : {}),
          ...(typeof item.contributor === 'string' ? { contributor: item.contributor } : {}),
        });
      }
    } catch (error) {
      notes.push(`shell env registry unavailable: ${error instanceof Error ? error.message : String(error)}`);
    }
  } else {
    notes.push('shell env registry is not loaded; names are listed from the host defaults');
  }
  if (shellEnv !== undefined && typeof shellEnv.collect === 'function') {
    try {
      const collected = shellEnv.collect(exec) ?? {};
      for (const key of Object.keys(collected)) {
        if (key.startsWith('DSH_') && !names.some((item) => item.name === key)) {
          names.push({ name: key });
        }
      }
    } catch (error) {
      notes.push(`shell env collection unavailable: ${error instanceof Error ? error.message : String(error)}`);
    }
  } else if (names.length === 0) {
    for (const name of ['DSH_HOME', 'DSH_SHELL', 'DSH_SESSION_ID', 'DSH_PROFILE', 'DSH_PROFILE_DIR', 'DSH_INSTALL_DIR']) {
      names.push({ name });
    }
  }
  names.sort((a, b) => a.name.localeCompare(b.name));
  return names;
}