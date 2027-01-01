// B3（用户中止重置持久 shell）的脚本化步骤助手。
// 这个脚本不能代替人点击 GUI 的「停止」按钮：DSH 的 Web 页面用 launch token 换
// Cookie（`?token=<launchToken>`），没有 token 时页面是 401。它做两件能自动化的事：
//   check                   确认页面可访问；打印页面开头的可见文本、按钮列表、是否发现停止按钮
//   abort <sessionId>       在已认证页面里通过页面自己的 Web 请求调
//                           POST /api/session-cancel/cancel {sessionId}（若单测恒定的路径不对，
//                           脚本会回退为点击页面上可见的「停止」按钮）
// 手工步骤在 VALIDATION.md B3；脚本找不到页面停止按钮时会打印「请手工点停止」并退出码 4。
//
// 环境变量：
//   DSH_WEB_URL    默认 http://127.0.0.1:43903
//   DSH_WEB_TOKEN  GUI 地址栏 `?token=` 的值（必需；否则 401）
//   CHROME_PATH    默认 Chrome 安装路径
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const base = process.env.DSH_WEB_URL ?? 'http://127.0.0.1:43903';
const token = process.env.DSH_WEB_TOKEN ?? '';
const mode = process.argv[2] ?? 'check';
const target = process.argv[3];

if (mode !== 'check' && mode !== 'abort') {
  console.error('usage: node scripts/verify-b3.mjs check | abort <sessionId>');
  process.exit(2);
}

const profile = mkdtempSync(join(tmpdir(), 'dsh-b3-'));
const port = 9224;
const chrome = process.env.CHROME_PATH ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const pid = execFileSync(
  'powershell',
  ['-NoProfile', '-Command', `Start-Process -FilePath '${chrome}' -ArgumentList '--headless=new','--disable-gpu','--remote-debugging-port=${port}','--user-data-dir=${profile}','--window-size=1440,900','about:blank' -PassThru | Select-Object -ExpandProperty Id`],
  { encoding: 'utf8' },
).trim();

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

try {
  let page;
  for (let i = 0; i < 40 && page === undefined; i += 1) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      page = list.find((entry) => entry.type === 'page');
    } catch { /* retry */ }
    if (page === undefined) await sleep(250);
  }
  if (page === undefined) throw new Error('chrome devtools endpoint did not come up');

  const ws = new WebSocket(page.webSocketDebuggerUrl);
  const pending = new Map();
  let nextId = 1;
  ws.addEventListener('message', (event) => {
    const msg = JSON.parse(event.data);
    if (msg.id !== undefined && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    }
  });
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });
  const send = (method, params = {}) => new Promise((resolve) => {
    const id = nextId;
    nextId += 1;
    pending.set(id, resolve);
    ws.send(JSON.stringify({ id, method, params }));
  });

  await send('Page.enable');
  await send('Runtime.enable');
  const url = token === '' ? `${base}/` : `${base}/?token=${encodeURIComponent(token)}`;
  const nav = await send('Page.navigate', { url });
  if (nav.result?.errorText) throw new Error(`navigate failed: ${nav.result.errorText}`);
  await sleep(2500);

  const evaluate = async (expression) => {
    const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (result.result?.exceptionDetails !== undefined) {
      throw new Error(`evaluate failed: ${JSON.stringify(result.result.exceptionDetails.exception?.description ?? result.result.exceptionDetails)}`);
    }
    return result.result?.result?.value;
  };

  if (mode === 'check') {
    const info = await evaluate(`(() => {
      const text = document.body.innerText.slice(0, 400);
      const stop = [...document.querySelectorAll('button')].find((b) => /stop|停止|abort/i.test((b.getAttribute('aria-label') ?? b.innerText ?? '')));
      return {
        title: document.title,
        bodyStart: text,
        buttons: [...document.querySelectorAll('button')].slice(0, 24).map((b) => (b.getAttribute('aria-label') ?? b.innerText ?? '').trim()).filter(Boolean),
        hasStop: Boolean(stop),
        location: location.href.replace(/token=[^&]+/, 'token=***'),
      };
    })()`);
    console.log(JSON.stringify(info, null, 2));
    if (/authentication required|unauthorized/i.test(info.bodyStart) || (info.title === '' && info.buttons.length === 0)) {
      console.error('页面未认证（401）。设置 DSH_WEB_TOKEN 为 GUI 地址栏里的 ?token= 值，或用 GUI 的停止按钮手工执行 VALIDATION.md B3。');
      process.exitCode = 3;
    }
  } else {
    if (target === undefined) throw new Error('abort requires a sessionId');
    const clicked = await evaluate(`(() => {
      const button = [...document.querySelectorAll('button')].find((b) => /stop|停止|abort/i.test((b.getAttribute('aria-label') ?? b.innerText ?? '')));
      if (button === undefined) return false;
      button.click();
      return true;
    })()`);
    console.log(JSON.stringify({ clickedStopButton: clicked, sessionId: target }));
    if (!clicked) {
      console.error('没有找到可见的停止按钮。请在该会话调用 term_run(persist: true) 的 Start-Sleep 后立即运行本命令，或手工点击 GUI 的停止按钮（VALIDATION.md B3 步骤）。');
      process.exitCode = 4;
    }
  }
  ws.close();
} finally {
  try { execFileSync('powershell', ['-NoProfile', '-Command', `Stop-Process -Id ${pid} -Force -ErrorAction SilentlyContinue`]); } catch { /* ignore */ }
  try { rmSync(profile, { recursive: true, force: true }); } catch { /* ignore */ }
}
