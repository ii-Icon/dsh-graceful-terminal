/**
 * `term_session`: one action-dispatched tool over the host `terminals`
 * service (`open`, `send`, `read`, `signal`, `close`, `list`). It is a thin
 * wrapper: arguments are forwarded unchanged, the structured results keep the
 * host service's fields, and host failures are re-thrown as stable coded
 * errors so the model can route on `code`. The tool is registered only when a
 * terminal service is mounted (`enableSessions: "auto"`), or the plugin fails
 * to load (`"always"`).
 * @module dsh-graceful-terminal/sessions
 */

import { HarnessError, ToolAbortedError, ToolArgsError, ToolContextUnavailableError } from './errors.js';

const ACTIONS = ['open', 'send', 'read', 'signal', 'close', 'list'];
const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGKILL', 'SIGTSTP', 'SIGHUP'];

const SESSION_STATUS_SCHEMA = {
  oneOf: [
    {
      type: 'object',
      additionalProperties: false,
      required: ['kind'],
      properties: { kind: { type: 'string', const: 'running' } },
    },
    {
      type: 'object',
      additionalProperties: false,
      required: ['kind', 'exitCode', 'signal'],
      properties: {
        kind: { type: 'string', const: 'exited' },
        exitCode: { oneOf: [{ type: 'integer' }, { type: 'null' }] },
        signal: { oneOf: [{ type: 'string' }, { type: 'null' }] },
      },
    },
  ],
};

const SESSION_SNAPSHOT_PROPERTIES = {
  sessionId: { type: 'string' },
  name: { type: 'string' },
  type: { type: 'string' },
  pid: { type: 'integer' },
  status: SESSION_STATUS_SCHEMA,
};

const SESSION_SNAPSHOT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['sessionId', 'type', 'status'],
  properties: SESSION_SNAPSHOT_PROPERTIES,
};

/**
 * Output schema for the `open` action: the host spawn result always carries
 * the startup output (`motd`), and the schema must accept every field the
 * service returns.
 */
const OPENED_SESSION_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['sessionId', 'type', 'status', 'motd'],
  properties: { ...SESSION_SNAPSHOT_PROPERTIES, motd: { type: 'string' } },
};

/** Parameters schema of term_session (raw JSON Schema; one object per action). */
export const SESSION_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  required: ['action'],
  properties: {
    action: {
      type: 'string',
      enum: ACTIONS,
      description: 'Terminal session action: "open", "send", "read", "signal", "close", or "list".',
    },
    sessionId: {
      type: 'string',
      description: 'Session id returned by "open" or "list". Required for "send", "read", "signal", and "close".',
    },
    type: {
      type: 'string',
      description: 'For "open": registered terminal backend type, usually "shell".',
    },
    name: {
      type: 'string',
      description: 'For "open": optional owner-local display name such as "main" or "gdb".',
    },
    cwd: {
      type: 'string',
      description: 'For "open": initial working directory, relative to the session cwd when not absolute.',
    },
    text: {
      type: 'string',
      description: 'For "send": UTF-8 text to write to the terminal.',
    },
    submit: {
      type: 'boolean',
      description: 'For "send": submit Enter after text (default true). Set false for control characters or incomplete REPL input.',
    },
    offset: {
      type: 'number',
      description: 'For "read": newest-relative line offset (default 0).',
    },
    count: {
      type: 'number',
      description: 'For "read": requested line count (default 500; backend caps apply).',
    },
    signal: {
      type: 'string',
      enum: SIGNALS,
      description: 'For "signal": signal to deliver. Shell-targeted SIGKILL is rejected; use "close".',
    },
  },
};

/** Output schema of term_session: one object per action. */
export const SESSION_RESULT_SCHEMA = {
  oneOf: [
    {
      type: 'object',
      additionalProperties: false,
      required: ['action', 'session'],
      properties: {
        action: { type: 'string', const: 'open' },
        session: OPENED_SESSION_SCHEMA,
      },
    },
    {
      type: 'object',
      additionalProperties: false,
      required: ['action', 'kind', 'viewport', 'waitReason', 'sessionStatus', 'truncated'],
      properties: {
        action: { type: 'string', const: 'send' },
        kind: { type: 'string', const: 'foreground' },
        viewport: { type: 'string' },
        waitReason: { type: 'string' },
        sessionStatus: SESSION_STATUS_SCHEMA,
        truncated: { type: 'boolean' },
      },
    },
    {
      type: 'object',
      additionalProperties: false,
      required: ['action', 'text', 'totalLines', 'lineBegin', 'lineEnd', 'truncated'],
      properties: {
        action: { type: 'string', const: 'read' },
        text: { type: 'string' },
        totalLines: { type: 'integer' },
        lineBegin: { type: 'integer' },
        lineEnd: { type: 'integer' },
        truncated: { type: 'boolean' },
      },
    },
    {
      type: 'object',
      additionalProperties: false,
      required: ['action', 'signal', 'delivered', 'targetPgid'],
      properties: {
        action: { type: 'string', const: 'signal' },
        signal: { type: 'string' },
        delivered: { type: 'boolean' },
        targetPgid: { type: 'integer' },
      },
    },
    {
      type: 'object',
      additionalProperties: false,
      required: ['action', 'sessionId', 'outcome'],
      properties: {
        action: { type: 'string', const: 'close' },
        sessionId: { type: 'string' },
        outcome: { type: 'string', enum: ['closed', 'already-closing'] },
      },
    },
    {
      type: 'object',
      additionalProperties: false,
      required: ['action', 'sessions'],
      properties: {
        action: { type: 'string', const: 'list' },
        sessions: { type: 'array', items: SESSION_SNAPSHOT_SCHEMA },
      },
    },
  ],
};

/**
 * Validate one term_session argument object; mirrors the JSON Schema the
 * model sees so hand-written arguments get the same path-qualified violations.
 * @param {unknown} args raw model arguments.
 * @returns {{ args?: object, violations: string[] }} parsed arguments or violations.
 */
export function validateSessionArgs(args) {
  /** @type {string[]} */
  const violations = [];
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    return { violations: ['$: expected an object'] };
  }
  const record = /** @type {Record<string, unknown>} */ (args);
  for (const key of Object.keys(record)) {
    if (!(key in SESSION_PARAMETERS.properties)) violations.push(`$.${key}: unexpected property`);
  }
  const action = record.action;
  if (typeof action !== 'string' || !ACTIONS.includes(action)) {
    violations.push(`$.action: expected one of ${ACTIONS.map((a) => JSON.stringify(a)).join(', ')}`);
    return { violations };
  }
  const allowed = {
    open: ['action', 'type', 'name', 'cwd'],
    send: ['action', 'sessionId', 'text', 'submit'],
    read: ['action', 'sessionId', 'offset', 'count'],
    signal: ['action', 'sessionId', 'signal'],
    close: ['action', 'sessionId'],
    list: ['action'],
  }[action];
  for (const key of Object.keys(record)) {
    if (key in SESSION_PARAMETERS.properties && !allowed.includes(key)) {
      violations.push(`$.${key}: not allowed for action "${action}"`);
    }
  }
  const stringField = (key, { required = false } = {}) => {
    const value = record[key];
    if (value === undefined) {
      if (required) violations.push(`$.${key}: required for action "${action}"`);
      return;
    }
    if (typeof value !== 'string') violations.push(`$.${key}: expected a string`);
    else if (value === '' && required) violations.push(`$.${key}: must be a non-empty string`);
  };
  const booleanField = (key) => {
    if (record[key] !== undefined && typeof record[key] !== 'boolean') violations.push(`$.${key}: expected a boolean`);
  };
  const numberField = (key) => {
    const value = record[key];
    if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value))) violations.push(`$.${key}: expected a number`);
  };
  switch (action) {
    case 'open':
      stringField('type', { required: true });
      stringField('name');
      stringField('cwd');
      break;
    case 'send':
      stringField('sessionId', { required: true });
      stringField('text', { required: true });
      booleanField('submit');
      break;
    case 'read':
      stringField('sessionId', { required: true });
      numberField('offset');
      numberField('count');
      break;
    case 'signal':
      stringField('sessionId', { required: true });
      if (record.signal === undefined) violations.push('$.signal: required for action "signal"');
      else if (typeof record.signal !== 'string' || !SIGNALS.includes(record.signal)) {
        violations.push(`$.signal: expected one of ${SIGNALS.map((s) => JSON.stringify(s)).join(', ')}`);
      }
      break;
    case 'close':
      stringField('sessionId', { required: true });
      break;
    default:
      break;
  }
  return violations.length === 0 ? { args: record, violations } : { violations };
}

/**
 * Convert a host terminal failure into a coded HarnessError. Host errors
 * already carrying a string `code` (SESSION_CLOSING, SEND_ACTIVE,
 * USER_CONTROLS, ...) keep their code; anything else becomes
 * `TERMINAL_OPERATION_FAILED` so the model always gets a routable class.
 * @param {unknown} error failure thrown by the terminal service.
 * @returns {HarnessError} coded failure to re-throw.
 */
export function mapTerminalError(error) {
  if (error instanceof HarnessError) return error;
  const message = error instanceof Error ? error.message : String(error);
  const code = typeof /** @type {any} */ (error)?.code === 'string' && /** @type {any} */ (error).code.length > 0
    ? /** @type {any} */ (error).code
    : 'TERMINAL_OPERATION_FAILED';
  return new HarnessError(message, code, { cause: error });
}

/**
 * Build the `term_session` tool definition.
 * @param {ToolOptions} options plugin services and state.
 * @returns {object} registry-ready tool definition.
 */
export function createSessionTool(options) {
  const { ctx } = options;
  return {
    name: 'term_session',
    description:
      'Use one persistent terminal session across calls: action "open" starts a terminal, "send" writes input and waits for the next wait reason, "read" pages retained output, "signal" delivers a signal, "close" ends a session, and "list" shows owned sessions. Use it for interactive programs, REPLs, or state that must survive across tool calls; prefer term_run for one-shot commands.',
    parameters: SESSION_PARAMETERS,
    output: {
      schema: SESSION_RESULT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: renderSessionResult(value) }],
    },
    presentCall: (args) => presentSessionCall(args),
    presentResult: (_args, result) => ({ card: 'generic', content: result.content }),
    async execute(args, exec) {
      const { args: parsed, violations } = validateSessionArgs(args);
      if (parsed === undefined) throw new ToolArgsError(violations);
      if (exec.signal?.aborted === true) throw new ToolAbortedError(exec.signal.reason);
      const terminals = ctx.get('terminals');
      if (terminals === undefined) {
        throw new ToolContextUnavailableError('terminal sessions are unavailable: no terminal service is loaded; use term_run for one-shot commands');
      }
      const agent = exec.agent;
      if (agent === undefined) throw new ToolContextUnavailableError('terminal sessions require an agent execution context');
      try {
        return await runSession(ctx, terminals, parsed, agent, exec);
      } catch (error) {
        if (exec.signal?.aborted === true) throw new ToolAbortedError(exec.signal.reason);
        throw mapTerminalError(error);
      }
    },
  };
}

/**
 * Execute one validated session action against the host terminal service.
 * @param {object} ctx plugin context.
 * @param {object} terminals host terminal service (`ctx.get('terminals')`).
 * @param {object} args validated arguments.
 * @param {object} agent initiating agent (the terminal owner).
 * @param {object} exec tool execution context.
 * @returns {Promise<object>} canonical action result.
 */
async function runSession(ctx, terminals, args, agent, exec) {
  switch (args.action) {
    case 'open': {
      if (args.type.length === 0) throw new ToolArgsError(['$.type: must be a non-empty string']);
      let cwd;
      const workingDirectory = ctx.get('workingDirectory');
      if (workingDirectory !== undefined && typeof workingDirectory.ensure === 'function') {
        cwd = await workingDirectory.ensure(agent, exec.signal);
      }
      if (args.cwd !== undefined) {
        if (typeof args.cwd === 'string' && isAbsolute(args.cwd)) cwd = args.cwd;
        else if (typeof cwd === 'string') cwd = joinPath(cwd, args.cwd);
        else cwd = args.cwd;
      }
      const snapshot = await terminals.spawn(agent, {
        type: args.type,
        ...(args.name !== undefined ? { name: args.name } : {}),
        ...(cwd !== undefined ? { cwd } : {}),
      }, exec.signal);
      return { action: 'open', session: snapshot };
    }
    case 'send': {
      const started = terminals.startSend(agent, args.sessionId, { text: args.text, submit: args.submit ?? true });
      const result = await started.done;
      if (exec.signal?.aborted === true) throw new ToolAbortedError(exec.signal.reason);
      return {
        action: 'send',
        kind: 'foreground',
        viewport: result.viewport,
        waitReason: result.waitReason,
        sessionStatus: result.sessionStatus,
        truncated: result.truncated,
      };
    }
    case 'read': {
      const page = terminals.read(agent, args.sessionId, {
        ...(args.offset !== undefined ? { offset: args.offset } : {}),
        ...(args.count !== undefined ? { count: args.count } : {}),
      });
      return { action: 'read', ...page };
    }
    case 'signal': {
      const delivered = await terminals.signal(agent, args.sessionId, args.signal);
      return { action: 'signal', signal: args.signal, ...delivered };
    }
    case 'close': {
      const closed = await terminals.kill(agent, args.sessionId);
      return { action: 'close', sessionId: args.sessionId, outcome: closed ? 'closed' : 'already-closing' };
    }
    case 'list':
      return { action: 'list', sessions: terminals.list(agent) };
    default:
      throw new ToolArgsError([`$.action: expected one of ${ACTIONS.map((a) => JSON.stringify(a)).join(', ')}`]);
  }
}

/**
 * Model-facing text for one term_session result.
 * @param {object} value canonical session result.
 * @returns {string} rendered text.
 */
export function renderSessionResult(value) {
  switch (value.action) {
    case 'open': {
      const session = value.session;
      const name = session.name === undefined ? '' : ` (${session.name})`;
      return `started terminal session ${session.sessionId}${name} [type: ${session.type}]\n${session.motd || '(no startup output)'}`;
    }
    case 'send': {
      const status = value.sessionStatus.kind === 'running'
        ? 'running'
        : `exited code=${value.sessionStatus.exitCode ?? 'null'} signal=${value.sessionStatus.signal ?? 'null'}`;
      const lines = [value.viewport || '(no new output)', `[wait: ${value.waitReason}]`, `[session: ${status}]`];
      if (value.truncated) lines.push('[output truncated]');
      return lines.join('\n');
    }
    case 'read': {
      const lines = [value.text || '(no retained output)', `[lines: ${value.lineBegin}-${value.lineEnd} of ${value.totalLines}]`];
      if (value.truncated) lines.push('[output truncated]');
      return lines.join('\n');
    }
    case 'signal':
      return `delivered ${value.signal} to foreground process group ${value.targetPgid}`;
    case 'close':
      return value.outcome === 'closed'
        ? `closed terminal session ${value.sessionId}`
        : `terminal session ${value.sessionId} was already closing`;
    case 'list': {
      if (value.sessions.length === 0) return '(no terminal sessions)';
      return value.sessions.map((session) => {
        const name = session.name === undefined ? '' : ` (${session.name})`;
        const pid = session.pid === undefined ? '' : ` pid=${session.pid}`;
        const status = session.status.kind === 'running'
          ? 'running'
          : `exited code=${session.status.exitCode ?? 'null'} signal=${session.status.signal ?? 'null'}`;
        return `${session.sessionId}${name} [${session.type}] ${status}${pid}`;
      }).join('\n');
    }
    default:
      return JSON.stringify(value);
  }
}

/**
 * Call card for term_session: a terminal card for send, a generic card for
 * the session-management actions.
 * @param {object} args validated arguments.
 * @returns {object} a terminal or generic call view.
 */
export function presentSessionCall(args) {
  switch (args.action) {
    case 'open':
      return { card: 'generic', title: `Open terminal ${args.name ?? args.type}`, kind: 'execute' };
    case 'send':
      return { card: 'terminal', title: args.text || '(send input)', description: `Terminal ${args.sessionId}` };
    case 'read':
      return { card: 'generic', title: `Read terminal ${args.sessionId}`, kind: 'read' };
    case 'signal':
      return { card: 'generic', title: `Signal terminal ${args.sessionId}`, kind: 'execute' };
    case 'close':
      return { card: 'generic', title: `Close terminal ${args.sessionId}`, kind: 'delete' };
    default:
      return { card: 'generic', title: 'List terminal sessions', kind: 'read' };
  }
}

/**
 * Whether a path is absolute on the running platform (POSIX `/`, Windows
 * drive `C:\` or UNC `\\server`). The plugin runs on the host, so the host
 * platform decides; the check stays pure and accepts both separators so
 * recorded calls replay on either platform.
 * @param {string} path candidate path.
 * @returns {boolean} true when the path is absolute.
 */
function isAbsolute(path) {
  return path.startsWith('/') || /^[A-Za-z]:[\\/]/.test(path) || path.startsWith('\\\\');
}

/**
 * Join a relative path onto a base directory without importing `node:path`
 * (keeps every module import relative and replayable). Preserves the base
 * separator style.
 * @param {string} base absolute base directory.
 * @param {string} relative relative path.
 * @returns {string} joined path.
 */
function joinPath(base, relative) {
  const separator = base.includes('\\') && !base.includes('/') ? '\\' : '/';
  const trimmedBase = base.replace(/[\\/]+$/, '');
  const trimmedRelative = relative.replace(/^[\\/]+/, '');
  return `${trimmedBase}${separator}${trimmedRelative}`;
}
