import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8');
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

/** Evaluate the module factory the way the browser module loader does. */
function loadClient() {
  let payload;
  const window = {
    __ModuleLoader__: {
      load(entry) {
        payload = entry;
      },
    },
  };
  const run = new Function('window', source);
  run(window);
  return payload;
}

function createFakeReact() {
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useMemo: (factory) => factory(),
    useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
    useRef: (initial) => ({ current: initial }),
    useEffect: () => {},
    useCallback: (fn) => fn,
  };
  return React;
}

test('client module loads through the module protocol and registers its view', () => {
  const payload = loadClient();
  assert.equal(payload.id, 'dsh-graceful-terminal');
  assert.equal(typeof payload.factory, 'function');
  const result = payload.factory((name) => {
    assert.equal(name, 'react');
    return createFakeReact();
  });
  assert.deepEqual(result.inject, ['slots', 'locale']);

  const calls = { locale: [], slots: [], injections: [] };
  const ctx = {
    effect(fn, label) {
      assert.equal(label, 'graceful-terminal: dictionaries');
      return fn();
    },
    inject(names, callback) {
      calls.injections.push({ names });
      return callback({ effect: (fn) => fn(), sessionPanelActivities: { register: () => () => {} } });
    },
    on(event, listener) {
      calls.events = calls.events ?? {};
      (calls.events[event] ??= []).push(listener);
      return () => {};
    },
    locale: {
      register(ns, dicts) {
        calls.locale.push({ ns, dicts });
        return () => {};
      },
      bind: (ns) => (key) => calls.locale[0]?.dicts.zh[key] ?? key,
    },
    slots: {
      inject(name, callback) {
        calls.slots.push({ name });
        return callback();
      },
      register(options, component) {
        calls.slots.push({ register: options, component });
        return () => {};
      },
    },
  };
  result.apply(ctx);

  assert.deepEqual(calls.locale.map((call) => call.ns), ['gracefulTerminal']);
  const [zh, en] = [calls.locale[0].dicts.zh, calls.locale[0].dicts.en];
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort());
  assert.deepEqual(calls.injections, [{ names: ['sessionPanelActivities'] }]);
  assert.equal((calls.events['tools/change'] ?? []).length, 1);
  assert.deepEqual(calls.slots.map((call) => call.name ?? call.register.name), ['tool.call.toolview', 'tool.call.toolview', 'conversation.session.panel.section', 'conversation.session.panel.section']);
  const registration = calls.slots[1];
  assert.deepEqual(registration.register, { name: 'tool.call.toolview', key: 'term_run', locale: 'gracefulTerminal' });
  assert.equal(typeof registration.component, 'function');
  const section = calls.slots[3];
  assert.equal(section.register.name, 'conversation.session.panel.section');
  assert.equal(section.register.id, 'graceful-terminal.status');
  assert.equal(section.register.order, 310);
  assert.equal(section.register.locale, 'gracefulTerminal');
  assert.equal(section.register.label(), '终端状态');
  assert.equal(typeof section.component, 'function');
});

test('client module has no imports and only uses the module table React', () => {
  assert.doesNotMatch(source, /^\s*import\s/m);
  assert.doesNotMatch(source, /\brequire\(\s*['"](?!react['"])/);
  assert.doesNotMatch(source, /@deepseek-ai\//);
  assert.equal(pkg.exports['./client'], './client.js');
  assert.equal(pkg.dsh.client.platform, 'web');
  assert.ok(pkg.files.includes('client.js'));
});

test('term_run view renders the command summary and terminal body', () => {
  const payload = loadClient();
  const React = createFakeReact();
  const { apply } = payload.factory(() => React);
  let component;
  const registered = [];
  apply({
    effect: (fn) => fn(),
    locale: { register: () => () => {}, bind: () => (key) => key },
    slots: {
      inject: (_name, callback) => {
        callback();
        return () => {};
      },
      register: (options, registeredComponent) => {
        registered.push({ options, component: registeredComponent });
        if (options.name === 'tool.call.toolview') component = registeredComponent;
        return () => {};
      },
    },
  });
  const t = (key, params) => {
    const zh = {
      'run.title': '运行命令',
      'run.titleBackground': '后台运行命令',
      'run.ok': '完成',
      'run.failed': '失败',
      'run.exitCode': '退出码 {code}',
      'run.timedOut': '超时 {ms}ms',
      'run.output': '输出',
      'run.copy': '复制',
      'run.collapsed': '展开',
    };
    let value = zh[key] ?? key;
    if (params !== undefined) for (const [name, param] of Object.entries(params)) value = value.replace(`{${name}}`, String(param));
    return value;
  };
  const tree = component({
    toolName: 'term_run',
    block: {
      kind: 'tool-result',
      isError: false,
      args: { text: (name) => (name === 'command' ? 'ls -la' : name === 'description' ? 'List files' : undefined) },
      content: [{ type: 'text', text: 'bash · cwd /w · timeout 120000ms\nok\nexit code 0\n312ms\nfile-a\nfile-b' }],
      meta: { kind: 'foreground', ok: true, exit_code: 0, signal: null, timed_out: false, killed: false, duration_ms: 312, timeout_ms: 120000, headline: 'bash · cwd /w · timeout 120000ms', cwd: '/w' },
    },
    cwd: '/w',
    useDisclosure: () => ({ expanded: true, toggle: () => {} }),
    t,
  });
  const json = JSON.stringify(tree);
  assert.match(json, /运行命令/);
  assert.match(json, /List files/);
  assert.match(json, /ls -la/);
  assert.match(json, /file-a/);
  assert.match(json, /file-b/);
  assert.doesNotMatch(json, /exit code 0/);
});
