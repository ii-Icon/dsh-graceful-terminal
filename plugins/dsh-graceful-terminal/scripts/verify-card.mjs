// Reproduce a tool facet list as it is persisted in a session and let the
// plugin's client module render a term_run card. This is a headless fixture
// for the client card checks (visual check is done separately in the browser); it
// prints the React element tree and asserts the visible copy and states.
//
// Usage: node scripts/verify-card.mjs            (asserts, prints a summary)
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8');
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

function loadClient() {
  let payload;
  const window = { __ModuleLoader__: { load(entry) { payload = entry; } } };
  new Function('window', source)(window);
  return payload;
}

const rendered = [];
const React = {
  createElement: (type, props, ...children) => {
    const node = { type, props: props ?? {}, children };
    rendered.push(node);
    return node;
  },
  useMemo: (factory) => factory(),
  useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
  useRef: (initial) => ({ current: initial }),
  useEffect: () => {},
  useCallback: (fn) => fn,
};

const payload = loadClient();
const mod = payload.factory((name) => {
  assert.equal(name, 'react');
  return React;
});
let component;
let sectionComponent;
let dictionaries;
let activityRegistration;
const ctx = {
  effect: (fn) => fn(),
  inject: (_names, callback) => callback({
    effect: (fn) => fn(),
    sessionPanelActivities: { register: (registration) => { activityRegistration = registration; return () => {}; } },
  }),
  on: () => () => {},
  locale: { register: (_ns, dicts) => { dictionaries = dicts; return () => {}; }, bind: () => (key) => key },
  slots: {
    inject: (_name, callback) => callback(),
    register: (options, value) => {
      if (options.name === 'tool.call.toolview') component = value;
      if (options.name === 'conversation.session.panel.section') sectionComponent = value;
      return () => {};
    },
  },
};
mod.apply(ctx);
assert.equal(typeof component, 'function');
assert.equal(typeof sectionComponent, 'function');
assert.equal(typeof activityRegistration?.observe, 'function');

function translator(lang) {
  return (key, params) => {
    let value = dictionaries[lang][key] ?? key;
    if (params !== undefined) for (const [name, param] of Object.entries(params)) value = value.replace(`{${name}}`, String(param));
    return value;
  };
}

function summarize(node, depth = 0) {
  if (Array.isArray(node)) return node.map((child) => summarize(child, depth + 1)).filter((part) => part !== '').join(' ');
  if (node === null || node === undefined || typeof node !== 'object') return String(node ?? '');
  if (typeof node.type === 'function') {
    // Function components render through the fake React: call them to expand.
    return summarize(node.type({ ...node.props, children: node.children }), depth + 1);
  }
  const { props, children } = node;
  if (node.type === 'style' || typeof children === 'string') {
    // `style` children are the CSS text of the card; nested raw strings are
    // output text such as file names or the terminal command.
    if (node.type === 'style') return '';
    return children;
  }
  const classList = typeof props?.className === 'string' ? ` [${props.className}]` : '';
  const text = (children ?? []).map((child) => summarize(child, depth + 1)).filter((part) => part !== '').join(' ');
  const name = typeof node.type === 'function' ? node.type.name : node.type;
  return `${name}${classList}${text === '' ? '' : ` ${text}`}`;
}

/** Build a term_run tool-result block like the host persists it. */
function block(kind, meta, textOverride) {
  const headline = meta.shell === undefined ? '' : `${meta.shell} · cwd ${meta.cwd} · timeout ${meta.timeout_ms}ms`;
  const lines = [headline, meta.ok ? 'ok' : 'failed', `exit code ${meta.exit_code ?? 'null'}`, `${meta.duration_ms}ms`].filter(Boolean);
  if (textOverride !== undefined) lines.push(textOverride);
  return {
    kind: 'tool-result',
    isError: meta.ok === false,
    args: {
      text: (name) => (name === 'command' ? meta.command : name === 'description' ? meta.description : undefined),
    },
    content: [{ type: 'text', text: lines.join('\n') }],
    meta: {
      kind: meta.kind,
      ok: meta.ok,
      exit_code: meta.exit_code ?? null,
      signal: meta.signal ?? null,
      timed_out: meta.timed_out === true,
      killed: meta.killed === true,
      duration_ms: meta.duration_ms,
      shell: meta.shell ?? 'pwsh',
      language: meta.language ?? 'shell',
      cwd: meta.cwd,
      timeout_ms: meta.timeout_ms ?? 120000,
      ...(meta.sandbox !== undefined ? { sandbox: meta.sandbox } : {}),
      ...(meta.persistent !== undefined ? { persistent: meta.persistent } : {}),
      ...(meta.reset === true ? { reset: true, reset_reason: meta.reset_reason } : {}),
      headline,
      truncated: false,
    },
  };
}

const cases = [
  {
    name: 'ok long output',
    lang: 'zh',
    meta: { kind: 'foreground', ok: true, exit_code: 0, duration_ms: 312, cwd: '/w', timeout_ms: 120000,
      description: 'List files', command: 'ls -la', shell: 'bash',
      text: Array.from({ length: 30 }, (_, i) => `file-${i + 1}`).join('\n') },
    expect: [/运行命令/, /List files/, /ls -la/, /file-1/, /完成/],
  },
  {
    name: 'failed exit code',
    lang: 'zh',
    meta: { kind: 'foreground', ok: false, exit_code: 3, duration_ms: 210, cwd: '/w', description: 'Fail on purpose', command: 'node -e "process.exit(3)"', shell: 'pwsh', text: 'boom' },
    expect: [/退出码 3/, /node -e/, /boom/],
  },
  {
    name: 'timeout reset',
    lang: 'zh',
    meta: { kind: 'foreground', ok: false, exit_code: null, timed_out: true, killed: true, duration_ms: 2268, cwd: '/w', timeout_ms: 1500,
      description: 'force a persistent command timeout', command: 'Start-Sleep -Seconds 30', shell: 'pwsh', persistent: true, reset: true, reset_reason: 'persistent shell command timed out', text: 'partial' },
    expect: [/超时 1500ms/, /Start-Sleep/, /partial/],
  },
  {
    name: 'promoted to background',
    lang: 'en',
    meta: { kind: 'promoted', ok: true, exit_code: null, duration_ms: 120, cwd: '/w', timeout_ms: 100, description: 'promote me', command: 'sleep 5', text: 'still running' },
    expect: [/Moved to background/, /promote me/, /sleep 5/],
  },
];

for (const entry of cases) {
  rendered.length = 0;
  const t = translator(entry.lang);
  const node = component({
    toolName: 'term_run',
    block: block(entry.meta.kind, entry.meta, entry.meta.text),
    cwd: '/w',
    useDisclosure: () => ({ expanded: true, toggle: () => {} }),
    t,
  });
  const text = summarize(node);
  for (const pattern of entry.expect) assert.match(text, pattern, `${entry.name}: missing ${pattern}`);
  assert.doesNotMatch(text, /__DSH_GRACEFUL_/, `${entry.name}: wrapper leaked into the card`);
  console.log(`PASS ${entry.name}: ${text.replace(/\s+/g, ' ').slice(0, 160)}`);
}

// Terminal status panel: the section renders term_state.status_meta facts
// and the read-only activity mirrors them for the Session panel.
const status = {
  schema: 1,
  shell: 'pwsh',
  session_cwd: '/w',
  persistent: { enabled: true, mode: 'snapshot', session_id: 'pty-1', cwd: '/w' },
  jobs: [{ job_id: 'term_run-abc', kind: 'term_run', status: 'running', detail: '2s' }],
  terminals: [{ session_id: 'pty-1', name: null, type: 'shell', status: 'running', control: 'agent' }],
  env: { dsh: ['DSH_HOME', 'DSH_SESSION_ID'], session: ['DSH_SESSION_ID'] },
  run: { kind: 'foreground', ok: false, exit_code: 3, signal: null, timed_out: false, killed: false, duration_ms: 210, cwd: '/w', persistent: true, reset: false, stdout_truncated: true, stderr_truncated: false },
};
for (const lang of ['zh', 'en']) {
  const t = translator(lang);
  const text = summarize(sectionComponent({ status, t }));
  assert.match(text, /Shell/);
  assert.match(text, lang === 'zh' ? /已启用/ : /Enabled/);
  assert.match(text, lang === 'zh' ? /快照模式/ : /Snapshot mode/);
  assert.match(text, /pty-1/);
  assert.match(text, /term_run-abc/);
  assert.match(text, /DSH_HOME/);
  assert.match(text, lang === 'zh' ? /退出码 3/ : /Exit code 3/);
  assert.match(text, lang === 'zh' ? /已截断/ : /Truncated/);
  console.log(`PASS status panel (${lang}): ${text.replace(/\s+/g, ' ').slice(0, 160)}`);
}
assert.match(summarize(sectionComponent({ status: null, t: translator('zh') })), /尚无终端状态数据/);
const activity = activityRegistration.observe('session-1');
assert.equal(activity.getSnapshot().length, 0);
console.log('PASS status panel empty state and activity registration');
