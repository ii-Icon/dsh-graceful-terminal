/**
 * Browser half of the graceful-terminal bundle: renders `term_run` results as a
 * terminal card through the keyed `tool.call.toolview` slot instead of the
 * generic tool row. The module follows the DSH Client module protocol: it has
 * no imports, takes React from the browser module table, and registers its
 * locale dictionary and slot view from `apply` so both are disposed with the
 * plugin fiber.
 */
window.__ModuleLoader__.load({
  id: 'dsh-graceful-terminal',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useMemo } = React;

    const NS = 'gracefulTerminal';

    /** Read-only terminal status facts reported by the Host (term_state.status_meta), keyed by Session. */
    const STATUS = new Map();
    const STATUS_SCHEMA_VERSION = 1;
    /** @type {Map<unknown, Set<() => void>>} */
    const STATUS_LISTENERS = new Map();
    function readStatus(sessionId) {
      const status = STATUS.get(sessionId);
      if (status === null || typeof status !== 'object' || status.schema !== STATUS_SCHEMA_VERSION) return null;
      return status;
    }
    function notifyStatus(sessionId) {
      const listeners = STATUS_LISTENERS.get(sessionId);
      if (listeners === undefined) return;
      for (const listener of [...listeners]) listener();
    }
    function subscribeStatus(sessionId, listener) {
      let listeners = STATUS_LISTENERS.get(sessionId);
      if (listeners === undefined) {
        listeners = new Set();
        STATUS_LISTENERS.set(sessionId, listeners);
      }
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) STATUS_LISTENERS.delete(sessionId);
      };
    }
    /** Activity items derived from one Session's terminal status facts. */
    function buildActivityItems(status, t) {
      if (status === null || typeof status !== 'object') return [];
      const items = [];
      const persistent = status.persistent !== null && typeof status.persistent === 'object' ? status.persistent : undefined;
      if (persistent !== undefined) {
        items.push({
          id: 'persistent',
          status: persistent.enabled ? 'done' : 'inactive',
          text: persistent.enabled && persistent.session_id
            ? `${t('panel.persistentOn')} · ${persistent.session_id}${persistent.cwd ? ` · ${persistent.cwd}` : ''}`
            : t(persistent.enabled ? 'panel.persistentOn' : 'panel.persistentOff'),
        });
      }
      for (const job of Array.isArray(status.jobs) ? status.jobs : []) {
        items.push({
          id: `job:${job.job_id}`,
          status: job.status === 'running' ? 'running' : job.status === 'failed' ? 'failed' : job.status === 'killed' ? 'canceled' : 'done',
          text: `${job.job_id} [${job.kind}] ${job.status}${job.detail ? ` (${job.detail})` : ''}`,
        });
      }
      for (const terminal of Array.isArray(status.terminals) ? status.terminals : []) {
        items.push({
          id: `terminal:${terminal.session_id}`,
          status: terminal.status === 'running' ? 'running' : 'done',
          text: `${terminal.session_id} [${terminal.name ?? terminal.type}] ${terminal.status}${terminal.control ? ` (${terminal.control})` : ''}`,
        });
      }
      return items;
    }

    /** Display copy for the terminal card; zh is the reference key set. */
    const DICTS = {
      zh: {
        'run.title': '运行命令',
        'run.titleBackground': '后台运行命令',
        'run.running': '运行中',
        'run.background': '后台运行',
        'run.ok': '完成',
        'run.failed': '失败',
        'run.promoted': '已转入后台',
        'run.exitCode': '退出码 {code}',
        'run.signal': '信号 {signal}',
        'run.timedOut': '超时 {ms}ms',
        'run.killed': '已终止',
        'run.pending': '等待结果',
        'run.copy': '复制',
        'run.copied': '已复制',
        'run.noOutput': '无输出',
        'run.output': '输出',
        'run.command': '命令',
        'run.cwd': '工作目录',
        'run.inspect': '查看调用详情',
        'run.collapse': '收起',
        'run.expand': '展开',
        'run.truncated': '已截断',
        'panel.title': '终端状态',
        'panel.shell': 'Shell',
        'panel.cwd': '会话目录',
        'panel.persistent': '持久 shell',
        'panel.persistentOn': '已启用',
        'panel.persistentOff': '未启用',
        'panel.modePty': 'PTY 模式',
        'panel.modeSnapshot': '快照模式',
        'panel.modeRouter': '自动路由',
        'panel.jobs': '后台任务',
        'panel.terminals': '终端会话',
        'panel.env': 'DSH 变量',
        'panel.lastRun': '最近一次命令',
        'panel.none': '无',
        'panel.noData': '尚无终端状态数据（运行一次命令或调用 term_state 后显示）',
      },
      en: {
        'run.title': 'Run command',
        'run.titleBackground': 'Run command in background',
        'run.running': 'Running',
        'run.background': 'Running in background',
        'run.ok': 'Done',
        'run.failed': 'Failed',
        'run.promoted': 'Moved to background',
        'run.exitCode': 'Exit code {code}',
        'run.signal': 'Signal {signal}',
        'run.timedOut': 'Timed out after {ms}ms',
        'run.killed': 'Killed',
        'run.pending': 'Waiting for result',
        'run.copy': 'Copy',
        'run.copied': 'Copied',
        'run.noOutput': 'No output',
        'run.output': 'Output',
        'run.command': 'Command',
        'run.cwd': 'Working directory',
        'run.inspect': 'Inspect call',
        'run.collapse': 'Collapse',
        'run.expand': 'Expand',
        'run.truncated': 'Truncated',
        'panel.title': 'Terminal status',
        'panel.shell': 'Shell',
        'panel.cwd': 'Session cwd',
        'panel.persistent': 'Persistent shell',
        'panel.persistentOn': 'Enabled',
        'panel.persistentOff': 'Disabled',
        'panel.modePty': 'PTY mode',
        'panel.modeSnapshot': 'Snapshot mode',
        'panel.modeRouter': 'Auto route',
        'panel.jobs': 'Background jobs',
        'panel.terminals': 'Terminal sessions',
        'panel.env': 'DSH variables',
        'panel.lastRun': 'Last command',
        'panel.none': 'None',
        'panel.noData': 'No terminal state yet (run a command or call term_state to populate it)',
      },
    };

    const CSS = `
.gt-card { min-width: 0; }
.gt-row { flex: 1 1 auto; position: relative; overflow: hidden; display: flex; align-items: center; height: calc(24px + var(--dsh-content-font-delta, 0px)); min-width: 0; color: var(--dsw-alias-label-tertiary); }
.gt-row[data-expandable] { cursor: pointer; }
.gt-row:hover { color: var(--dsw-alias-label-secondary); }
.gt-leading { flex: none; width: calc(16px + var(--dsh-content-font-delta, 0px)); height: calc(16px + var(--dsh-content-font-delta, 0px)); display: inline-flex; align-items: center; justify-content: center; margin-right: 6px; padding: 0; border: none; background: none; color: inherit; cursor: pointer; }
.gt-leading svg { width: calc(14px + var(--dsh-content-font-delta, 0px)); height: calc(14px + var(--dsh-content-font-delta, 0px)); }
.gt-title { flex: none; font-size: var(--dsh-content-font-size-secondary, 13px); line-height: calc(24px + var(--dsh-content-font-delta, 0px)); color: inherit; }
.gt-sep { flex: none; width: 2px; height: 2px; border-radius: 1px; margin: 0 8px; background: var(--dsw-alias-label-caption); }
.gt-summary { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: var(--dsh-content-font-size-secondary, 13px); line-height: calc(24px + var(--dsh-content-font-delta, 0px)); }
.gt-summary[data-error] { color: var(--dsw-alias-state-error-primary); }
.gt-summary[data-running] { color: var(--dsw-alias-label-secondary); }
.gt-badge { flex: none; font-size: var(--dsw-font-xs-13); line-height: 18px; padding: 0 6px; border-radius: var(--dsw-radius-sm); background: var(--dsw-alias-markdown-code-block); color: var(--dsw-alias-label-secondary); }
.gt-badge[data-error] { color: var(--dsw-alias-state-error-primary); }
.gt-body { margin: 4px 0 4px 4px; border: 0.5px solid var(--dsw-alias-border-l1); border-radius: var(--dsw-radius-lg); background: var(--dsw-alias-markdown-code-block); overflow: hidden; }
.gt-head { display: flex; align-items: flex-start; gap: 12px; padding: 9px 14px; border-bottom: 0.5px solid var(--dsw-alias-border-l2); }
.gt-prompt { display: flex; flex-direction: column; min-width: 0; flex: 1; font: var(--dsw-font-markdown-code-block-small); }
.gt-prompt-line { display: flex; align-items: baseline; gap: 8px; min-width: 0; line-height: 18px; }
.gt-cwd { flex: none; color: var(--dsw-alias-label-tertiary); }
.gt-command { color: var(--dsw-alias-label-primary); white-space: pre-wrap; overflow-wrap: anywhere; }
.gt-status { flex: none; height: 18px; color: var(--dsw-alias-state-error-primary); }
.gt-status[data-ok] { color: var(--dsw-alias-state-success-primary); }
.gt-copy { flex: none; background-color: var(--dsw-alias-markdown-code-block); border: none; padding: 0; margin: 0; color: var(--dsw-alias-label-secondary); cursor: pointer; font: var(--dsw-font-xs-13); line-height: 18px; }
.gt-output { max-height: 224px; padding: 12px 14px; font: var(--dsw-font-markdown-code-block-small); overflow-x: auto; overflow-y: auto; }
.gt-line { min-height: 18px; white-space: pre-wrap; overflow-wrap: anywhere; color: var(--dsw-alias-label-primary); }
.gt-empty { padding: 12px 14px; font: var(--dsw-font-markdown-code-block-small); color: var(--dsw-alias-label-tertiary); }
.gt-io { margin: 4px 0 4px 4px; border: 0.5px solid var(--dsw-alias-border-l1); border-radius: var(--dsw-radius-lg); background: var(--dsw-alias-markdown-code-block); font: var(--dsw-font-markdown-code-block-small); }
.gt-io-section { padding: 12px 16px; max-height: 150px; overflow-y: auto; }
.gt-io-label { display: block; color: var(--dsw-alias-label-caption); margin-bottom: 4px; }
.gt-io-text { min-width: 0; white-space: pre-wrap; word-break: break-word; color: var(--dsw-alias-label-secondary); }
.gt-io-text[data-error] { color: var(--dsw-alias-state-error-primary); }
.gt-io-divider { height: 0.5px; background: var(--dsw-alias-border-l2); }
.gt-icon { display: inline-flex; }
.gt-panel { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.gt-panel-empty { color: var(--dsw-alias-label-tertiary); font-size: var(--dsh-content-font-size-secondary, 13px); }
.gt-status-row { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.gt-status-label { color: var(--dsw-alias-label-caption); font-size: var(--dsw-font-xs-13); line-height: 16px; }
.gt-status-value { color: var(--dsw-alias-label-primary); font: var(--dsw-font-markdown-code-block-small); white-space: pre-wrap; overflow-wrap: anywhere; }
.gt-panel[data-error] .gt-status-value { color: var(--dsw-alias-state-error-primary); }
`;

    /** First text block of a tool result. */
    function resultText(block) {
      if (block === null || typeof block !== 'object' || !Array.isArray(block.content)) return '';
      return block.content
        .filter((part) => part !== null && typeof part === 'object' && part.type === 'text' && typeof part.text === 'string')
        .map((part) => part.text)
        .join('\n');
    }

    /** Argument accessor that tolerates partial, missing, or streamed arguments. */
    function argText(block, name) {
      const args = block !== null && typeof block === 'object' ? block.args : undefined;
      if (args === undefined || args === null) return undefined;
      if (typeof args.text === 'function') return args.text(name);
      return typeof args[name] === 'string' ? args[name] : undefined;
    }

    /** Read the persisted presentation metadata of a settled call. */
    function resultMeta(block) {
      if (block === null || typeof block !== 'object') return undefined;
      const meta = block.meta;
      return meta !== null && typeof meta === 'object' && !Array.isArray(meta) ? meta : undefined;
    }

    /** Strip the structured headline and status lines the card renders separately. */
    function terminalOutput(text, meta) {
      const lines = text.split('\n');
      if (lines[0] === meta.headline) lines.shift();
      const strip = new Set([meta.ok ? 'ok' : 'failed']);
      if (typeof meta.exit_code === 'number') strip.add(`exit code ${meta.exit_code}`);
      if (typeof meta.signal === 'string') strip.add(`signal ${meta.signal}`);
      if (typeof meta.duration_ms === 'number') strip.add(`${meta.duration_ms}ms`);
      return lines.filter((line) => !strip.has(line)).join('\n');
    }

    /** Copy text to the clipboard and flip the button label for a moment. */
    function useCopy(label) {
      const [copied, setCopied] = React.useState(false);
      const timer = React.useRef(undefined);
      React.useEffect(() => () => {
        if (timer.current !== undefined) clearTimeout(timer.current);
      }, []);
      const copy = React.useCallback((text) => {
        const clipboard = typeof navigator === 'undefined' ? undefined : navigator.clipboard;
        if (clipboard === undefined || typeof clipboard.writeText !== 'function') return;
        Promise.resolve(clipboard.writeText(text)).then(() => {
          setCopied(true);
          if (timer.current !== undefined) clearTimeout(timer.current);
          timer.current = setTimeout(() => setCopied(false), 1500);
        }, () => {});
      }, []);
      return { copied, copy };
    }

    /** One labelled row of the terminal status panel. */
    function StatusRow(props) {
      return h('div', { className: 'gt-status-row' },
        h('span', { className: 'gt-status-label' }, props.label),
        h('span', { className: 'gt-status-value' }, props.value));
    }

    /** Compact badge text for one persisted term_run metadata object. */
    function runBadge(meta, t) {
      if (meta === null || typeof meta !== 'object') return t('run.ok');
      if (typeof meta.signal === 'string' && meta.signal !== '') return t('run.signal', { signal: meta.signal });
      if (meta.timed_out === true && typeof meta.timeout_ms === 'number') return t('run.timedOut', { ms: meta.timeout_ms });
      if (meta.kind === 'promoted') return t('run.promoted');
      if (meta.kind === 'background') return t('run.background');
      if (typeof meta.exit_code === 'number' && meta.exit_code !== 0) return t('run.exitCode', { code: meta.exit_code });
      return meta.ok === false ? t('run.failed') : t('run.ok');
    }

    /** Read-only terminal status facts for the Session panel section. */
    function TerminalStatusSection(props) {
      const { status, t } = props;
      if (status === null || typeof status !== 'object') {
        return h('div', { className: 'gt-panel' }, h('span', { className: 'gt-panel-empty' }, t('panel.noData')));
      }
      const persistent = status.persistent !== null && typeof status.persistent === 'object' ? status.persistent : undefined;
      const jobs = Array.isArray(status.jobs) ? status.jobs : [];
      const terminals = Array.isArray(status.terminals) ? status.terminals : [];
      const env = status.env !== null && typeof status.env === 'object' ? status.env : {};
      const dsh = Array.isArray(env.dsh) ? env.dsh : [];
      const run = status.run !== null && typeof status.run === 'object' ? status.run : undefined;
      const modeText = persistent === undefined ? '' : modeLabel(persistent.mode, t);
      const persistentValue = persistent === undefined
        ? t('panel.none')
        : `${t(persistent.enabled ? 'panel.persistentOn' : 'panel.persistentOff')}${modeText === '' ? '' : ` · ${modeText}`}${persistent.session_id ? ` · ${persistent.session_id}` : ''}${persistent.cwd ? ` · ${persistent.cwd}` : ''}`;
      const runModeText = run !== undefined && typeof run.mode === 'string' ? modeLabel(run.mode, t) : '';
      return h('div', { className: 'gt-panel' },
        h(StatusRow, { label: t('panel.shell'), value: status.shell ?? t('panel.none') }),
        h(StatusRow, { label: t('panel.cwd'), value: status.session_cwd ?? t('panel.none') }),
        h(StatusRow, { label: t('panel.persistent'), value: persistentValue }),
        h(StatusRow, { label: t('panel.jobs'), value: jobs.length === 0 ? t('panel.none') : jobs.map((job) => `${job.job_id} [${job.kind}] ${job.status}${job.detail ? ` (${job.detail})` : ''}`).join('\n') }),
        h(StatusRow, { label: t('panel.terminals'), value: terminals.length === 0 ? t('panel.none') : terminals.map((terminal) => `${terminal.session_id} [${terminal.name ?? terminal.type}] ${terminal.status}${terminal.control ? ` (${terminal.control})` : ''}`).join('\n') }),
        h(StatusRow, { label: t('panel.env'), value: dsh.length === 0 ? t('panel.none') : dsh.join(', ') }),
        h(StatusRow, {
          label: t('panel.lastRun'),
          value: run === undefined
            ? t('panel.none')
            : [runBadge(run, t), `${run.duration_ms}ms`, run.persistent === true ? 'persistent' : '', runModeText, run.stdout_truncated === true || run.stderr_truncated === true ? t('run.truncated') : ''].filter((part) => part !== '').join(' · '),
        }));
    }

    /** Localized label for one persistent mode value. */
    function modeLabel(mode, t) {
      if (mode === 'pty') return t('panel.modePty');
      if (mode === 'snapshot') return t('panel.modeSnapshot');
      if (mode === 'router') return t('panel.modeRouter');
      return '';
    }

    /** Inline terminal icon so the card does not import Harness Client values. */
    function TerminalIcon() {
      return h('span', { className: 'gt-icon', 'aria-hidden': true },
        h('svg', { viewBox: '0 0 16 16', width: 14, height: 14, fill: 'none', stroke: 'currentColor', strokeWidth: 1.2, strokeLinecap: 'round', strokeLinejoin: 'round' },
          h('path', { d: 'M2.5 4.5 6 8l-3.5 3.5' }),
          h('path', { d: 'M8 11.5h5.5' })));
    }

    /** Terminal card for a `term_run` call. */
    function TermRunRow(props) {
      const { toolName, block, cwd, inspect, useDisclosure, t } = props;
      const meta = resultMeta(block);
      const settled = block !== null && typeof block === 'object' && 'kind' in block;
      const phase = !settled ? block.phase : undefined;
      const running = phase === 'preparing' || phase === 'start';
      const command = argText(block, 'command') ?? '';
      const description = argText(block, 'description') ?? '';
      const background = argText(block, 'run_in_background') === true;
      const { expanded, toggle } = useDisclosure();
      const { copied, copy } = useCopy();
      const text = useMemo(() => resultText(block), [block]);
      const kind = meta !== undefined && typeof meta.kind === 'string' ? meta.kind : undefined;
      const isTerminal = settled && (kind === 'foreground' || (kind === undefined && !block.isError));
      const output = useMemo(() => {
        if (!settled) return '';
        if (isTerminal && meta !== undefined && typeof meta.headline === 'string') return terminalOutput(text, meta);
        return text;
      }, [block, isTerminal, meta, settled, text]);
      const ok = meta !== undefined ? meta.ok !== false && block.isError !== true : block !== null && typeof block === 'object' && block.isError !== true;
      const exitCode = meta !== undefined && typeof meta.exit_code === 'number' ? meta.exit_code : undefined;
      const signal = meta !== undefined && typeof meta.signal === 'string' ? meta.signal : undefined;
      const timedOut = meta !== undefined && meta.timed_out === true && typeof meta.timeout_ms === 'number';
      const summary = description !== '' ? description : command !== '' ? command.split(/\r?\n/u, 1)[0] : t('run.title');
      const badge = running
        ? t('run.running')
        : signal !== undefined
          ? t('run.signal', { signal })
          : timedOut
            ? t('run.timedOut', { ms: meta.timeout_ms })
            : kind === 'promoted'
              ? t('run.promoted')
              : exitCode !== undefined && exitCode !== 0
                ? t('run.exitCode', { code: exitCode })
                : ok ? t('run.ok') : t('run.failed');
      const expandable = output !== '' || command !== '';
      const open = expanded && expandable;
      const terminalView = isTerminal && typeof command === 'string' && command !== '';
      const body = open
        ? (terminalView
          ? h('div', { className: 'gt-body' },
            h('div', { className: 'gt-head' },
              h('div', { className: 'gt-prompt' },
                h('div', { className: 'gt-prompt-line' },
                  h('span', { className: 'gt-cwd' }, `$ ${meta !== undefined && typeof meta.cwd === 'string' ? meta.cwd : cwd ?? ''}`),
                  h('span', { className: 'gt-command' }, command))),
              timedOut || signal !== undefined || !ok
                ? h('span', { className: 'gt-status', 'data-ok': ok ? undefined : true }, badge)
                : undefined,
              h('button', {
                type: 'button',
                className: 'gt-copy',
                onClick: () => copy(output),
              }, copied ? t('run.copied') : t('run.copy'))),
            output !== ''
              ? h('div', { className: 'gt-output' }, output.split('\n').map((line, index) => h('div', { key: index, className: 'gt-line' }, line)))
              : h('div', { className: 'gt-empty' }, t('run.noOutput')))
          : h('div', { className: 'gt-io' },
            command !== '' && h('div', { className: 'gt-io-section' },
              h('span', { className: 'gt-io-label' }, t('run.command')),
              h('span', { className: 'gt-io-text' }, command)),
            command !== '' && output !== '' && h('div', { className: 'gt-io-divider' }),
            output !== '' && h('div', { className: 'gt-io-section' },
              h('span', { className: 'gt-io-label' }, t('run.output')),
              h('span', { className: 'gt-io-text', 'data-error': ok ? undefined : true }, output))))
        : undefined;
      return h('div', { className: 'gt-card', 'data-inspect-scope': true, 'data-tool': toolName },
        h('style', null, CSS),
        h('div', { className: 'gt-row', 'data-expandable': expandable || undefined, onClick: expandable ? toggle : undefined },
          h('button', {
            type: 'button',
            className: 'gt-leading',
            'aria-label': expanded ? t('run.collapse') : t('run.expand'),
            'aria-expanded': expandable ? open : undefined,
            onClick: (event) => {
              event.stopPropagation();
              if (expandable) toggle();
            },
          }, h(TerminalIcon)),
          h('span', { className: 'gt-title' }, t(background ? 'run.titleBackground' : 'run.title')),
          h('span', { className: 'gt-sep', 'aria-hidden': true }),
          h('span', { className: 'gt-summary', 'data-error': settled && !ok ? true : undefined, 'data-running': running ? true : undefined }, summary),
          h('span', { className: 'gt-badge', 'data-error': settled && !ok ? true : undefined }, badge)),
        body !== undefined && h('div', { className: 'gt-expanded' },
          body,
          typeof inspect === 'function'
            ? h('button', { type: 'button', className: 'gt-copy', onClick: inspect }, t('run.inspect'))
            : undefined));
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, DICTS), 'graceful-terminal: dictionaries');
        ctx.slots.inject('tool.call.toolview', () => ctx.slots.register(
          { name: 'tool.call.toolview', key: 'term_run', locale: NS },
          TermRunRow,
        ));
        ctx.slots.inject('conversation.session.panel.section', () => ctx.slots.register(
          {
            name: 'conversation.session.panel.section',
            id: 'graceful-terminal.status',
            order: 310,
            label: () => ctx.locale.bind(NS)('panel.title'),
            locale: NS,
          },
          TerminalStatusSection,
        ));
        // Terminal status as a Session panel activity: the read-only facts of
        // term_state.status_meta reported by the Host (tools/change) and the
        // runtime state of the latest term_run. The panel lists it beside
        // background jobs, whose tooling it mirrors.
        if (typeof ctx.inject === 'function') {
          ctx.inject(['sessionPanelActivities'], (scope) => {
            scope.effect(() => scope.sessionPanelActivities.register({
              id: 'graceful-terminal',
              order: 320,
              title: () => ctx.locale.bind(NS)('panel.title'),
              observe: (sessionId) => ({
                getSnapshot: () => buildActivityItems(readStatus(sessionId), ctx.locale.bind(NS)),
                subscribe: (listener) => subscribeStatus(sessionId, listener),
              }),
            }), 'graceful-terminal: activity');
          });
        }
        if (typeof ctx.on === 'function') {
          ctx.on('tools/change', (payload) => {
            const sessionId = payload !== null && typeof payload === 'object' ? payload.sessionId : undefined;
            const status = payload !== null && typeof payload === 'object' ? payload.status : undefined;
            if (sessionId === undefined || status === null || typeof status !== 'object') return;
            STATUS.set(sessionId, status);
            notifyStatus(sessionId);
          });
        }
      },
    };
  },
});
