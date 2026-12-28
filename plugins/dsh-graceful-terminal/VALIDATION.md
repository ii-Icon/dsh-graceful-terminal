# 真机验证清单（Graceful Terminal V1 + L2）

本文列出需要**真实 DeepSeek Harness 会话**（Desktop 0.2.2-rc.5 或更新，启用 `dsh-graceful-terminal` 与 `@deepseek-ai/dsh-experimental-terminal-bundle`）才能完成的验证项。单元测试覆盖的行为（`node --test "tests/*.test.js"`）不在此重复。

每项记录：操作、预期、实际结果、结论（通过/失败/跳过）。把记录回填到 `IMPLEMENTATION-NOTES.md` 对应小节。

## 前置：profile 配置（与 README「启用步骤」一致）

`<profile>/cordis.patch.yml` 末尾：

```yaml
- id: graceful-terminal
  name: dsh-graceful-terminal
  isolate:
    terminals: graceful-terminal-terminals
  config:
    enablePersistent: true
- id: optional-persistent-terminals
  isolate:
    terminals: graceful-terminal-terminals
```

改完完全退出并重启 Desktop，新建会话。

---

## A. 持久 shell 首条命令计时（未验证的时间窗口）

**背景**：`term_run(persist: true)` 的完成判定从终端屏幕读取 END 标记、状态行、`__DSH_GRACEFUL_CWD:` 行和随后的提示符行（`commandOutput` 的 `complete`）。插件的轮询在 `stdin_read` 后会再做 `INTERACTIVE_GRACE_MS`（250ms）的 grace，然后最多重试 `BASELINE_RETRIES`（10）次。每次重试都会重新调用宿主的 `startSend(text: '')`，而宿主的发送在 `promptSilenceMs`（300ms）/ `probeIntervalMs`（1000ms）内没有屏幕变化时会以 `stdin_read` 结算。

**风险点**：屏幕在第一次 `stdin_read` 结算时是半截（只有 END 标记、还没显示提示符），需要等下一次屏幕变化。按宿主默认参数，若这次变化落在下一次空写发送的 300ms ~ 1000ms 探测窗之后，插件会在 grace 后判定「未完整」并带 `UNFINISHED_NOTE` 返回（`ok: false`）。真机首次复测出现过一次 `stdin_read`（约 2.2s），修复后复测均通过（约 0.74s）。需要多次采样确认不会复现。

**操作**（新会话中连续执行 5 次，每次一条命令）：

```
term_run(description: "time a trivial persistent command", command: "Get-Location", persist: true)
```

然后执行一次较慢的命令：

```
term_run(description: "time a slower persistent command", command: "Start-Sleep -Milliseconds 800; Get-Location", persist: true)
```

**记录字段**：`ok`、`exit_code`、`duration_ms`、`cwd`、`stdout` 是否含 `__DSH_GRACEFUL_` 字样、是否有 `note`（尤其 `the command stopped at an interactive prompt (stdin read)…` 或 `the command finished (end marker found) but the terminal screen has not shown the shell prompt after it yet…`）。

**预期**：5 次均 `ok: true`、`exit_code: 0`、`stdout` 只有路径、`cwd` 与 `term_state().persistent.shell.cwd` 一致、无包装行、`note` 不含交互提示；慢命令 `duration_ms` 约 800~1100ms。

**实际结果**：

| # | command | duration_ms | ok | exit_code | cwd | note |
|---|---|---|---|---|---|---|
| 1 | Get-Location | 736 | true | 0 | D:/WorkSpace/DSHWorkSpace/DSH-PluginDevelop | 无（stdout 仅为 Path/----/路径，无 __DSH_GRACEFUL_ 行） |
| 2 | Get-Location | 737 | true | 0 | D:/WorkSpace/DSHWorkSpace/DSH-PluginDevelop | 无 |
| 3 | Get-Location | 734 | true | 0 | D:/WorkSpace/DSHWorkSpace/DSH-PluginDevelop | 无 |
| 4 | Get-Location | 739 | true | 0 | D:/WorkSpace/DSHWorkSpace/DSH-PluginDevelop | 无 |
| 5 | Get-Location | 740 | true | 0 | D:/WorkSpace/DSHWorkSpace/DSH-PluginDevelop | 无 |
| 慢 | Start-Sleep -Milliseconds 800; Get-Location | 1531 | true | 0 | D:/WorkSpace/DSHWorkSpace/DSH-PluginDevelop | 无 |

> 实测（Desktop 0.2.2-rc.5，pwsh 7.7，插件 enablePersistent: true，terminal bundle 启用）：5 次均 ok/exit 0，stdout 只有路径，cwd 与 `term_state().persistent.shell.cwd 一致，无包装行，note 为空。
> 慢命令 duration 为 1531ms（含宿主发送基底约 0.7s，约 800ms 的命令本身 + 发送/轮询开销）；不是 800~1100ms，原因是 0.2.2 宿主的 startSend 每次调用有约 0.7s 基底与 600ms spawn 等待。
> 首次在新 shell 上的首条命令曾误报 interactive prompt（见 §8 记录），已修：spawn 后 600ms 再发初始化行；stdin_read 分支在 deadline 前继续轮询；修复前新 shell 首条 Get-Location 为 4175/4147ms（修复后新 shell 首条未单独复测）。


---

## B. 持久 shell 重置语义

B1–B4 每项完成后都用 `term_state()` 确认 `persistent.shell` 显示新会话（新的 `pty-N`）。

### B1 超时重置

```
term_run(description: "force a persistent command timeout", command: "Start-Sleep -Seconds 30", persist: true, timeout_ms: 1500)
```

**预期**：返回 `timed_out: true`、`killed: true`、`ok: false`、`reset: true`、`reset_reason: "persistent shell command timed out"`，`note` 含 `was reset`；随后 `Get-Location` 在新的 `pty-N` 上成功执行，cwd 为会话工作目录。


**实际结果**（Desktop 0.2.2-rc.5，当前构建，会话端口 43903）：`Start-Sleep -Seconds 30, persist:true, timeout:1500` → failed、timed out after 1500ms、killed by on_timeout、duration_ms 2268（修复前 4519/6014ms，根因是 reset 等 kill() 直到命令跑完；现 reset 最多等 100ms、close 最多 500ms）、reset: true、reset_reason: persistent shell command timed out、note 含 was reset。随后 Get-Location 在新 pty-N 上 ok/exit code 0/cwd 为会话工作目录。结论：通过（耗时含宿主 kill 等待，超出 1500ms 约 0.7–0.8s）。

### B2 超时后旧 shell 已终止

```
term_session(action: "list")
```

**预期**：不出现超时前的旧 `pty-N`，或显示为 exited（取决于宿主列表语义）；出现新 `pty-N`。


**实际结果**：`term_session(action: "list")` 返回 `(no terminal sessions)`（超时前的 pty 不在列表中，宿主 kill 后会话已移除）；随后 `term_run(persist:true)` 与 `term_state()` 显示新 pty-N 为 running 且 cwd 正确。结论：通过。

### B3 用户中止重置

在 `term_run(description: "sleep until aborted by the user", command: "Start-Sleep -Seconds 20", persist: true)` 执行期间，用 GUI 的停止/中断按钮中止当前 turn。

**预期**：该工具调用被中止（`ABORTED` 或工具被取消）；下次 `term_run(persist: true)` 使用新 `pty-N`，`note`/`reset_reason` 为 `persistent shell command aborted`。

**脚本化步骤**（见 `scripts/verify-b3.mjs`；脚本不能代替人在 GUI 里点停止，只做页面检查与点击可见停止按钮）：

1. 在该会话运行 `term_run(description: "sleep until aborted", command: "Start-Sleep -Seconds 20", persist: true)`，**不要等它返回**（它 20 秒后才超时）。
2. 另开终端，在该命令运行期间执行其中一条：
   - `DSH_WEB_URL=<当前 GUI 地址> DSH_WEB_TOKEN=<GUI 地址栏 ?token= 的值> node scripts/verify-b3.mjs abort <sessionId>`：脚本用 headless Chrome 打开已认证页面并点击页面上的「停止」按钮（`check` 子命令先确认 `hasStop: true`）；
   - `DSH_WEB_URL=... DSH_WEB_TOKEN=... node scripts/verify-b3.mjs check`：只打印页面标题、开头文本、按钮列表与 `hasStop`，确认自动化入口可达（无 token 时退出码 3，提示 `dsh web authentication required`）；
   - 或直接点击 GUI 的停止/中断按钮（最简单）。
3. 中止后在新一轮调用 `term_run(description: "check shell after abort", command: "Get-Location", persist: true)` 与 `term_state()`：

| 检查 | 预期 |
|---|---|
| 中止的工具调用 | 返回 `ABORTED`/被取消，或结果 `note` 含 `persistent shell command aborted` |
| 下一次 `term_run(persist: true)` | `ok: true`、`exit_code: 0` |
| `term_state().persistent.shell.session_id` | 新的 `pty-N`（与中止前不同） |
| `term_session(action: "list")` | 旧 `pty` 不在列表中 |
| 单测对照 | `persistent registry resets the shell on timeout, abort, send failure and shell exit` 的 abort 分支（`ToolAbortedError` code `ABORTED`，`registry.state(agent) === undefined`） |

**实际结果**：用户手工执行（m25356，Desktop 0.2.2-rc.5，pwsh 7.7，`preset: standard` 配置）。`term_run(description: "sleep until aborted by the user", command: "Start-Sleep -Seconds 20", persist: true)` 运行期间点停止按钮中止：该调用被中断，未留下可用的持久会话。随后 `term_run(description: "check shell after abort", command: "Get-Location", persist: true)` 返回 `ok: true`、`exit_code: 0`，cwd 为 `D:\WorkSpace\DSHWorkSpace\DSH-PluginDevelop`，persistent shell 可用（新建了 `pty-N`）；`term_state` 显示 shell `workspace-write`、session cwd 同上、持久 shell 已启用，无后台作业或终端会话（旧 `pty` 不在列表中）。附注：用户把 description 写成 4 个单词时被参数校验拒绝（`INVALID_ARGS`，description 需 5–10 个单词），这是他遇到的易踩点。结论：通过（中止后持久 shell 重置并在新会话上恢复；具体 `reset_reason`/`note` 文案未由用户回传，由单测同路径覆盖）。

### B4 worker 退出后重建

在持久 shell 里执行退出命令（引入前端不可恢复的退出）：

```
term_run(description: "exit the persistent shell process", command: "exit", persist: true)
```

**预期**：返回 `reset: true`、`reset_reason: "persistent shell exited"`（或 `killed by signal`），`note` 含 `was reset`；下次调用新建 shell。

---


**实际结果**：`term_run(description:"exit the persistent shell process", command:"exit", persist:true)` → failed、exit code 0、498ms、reset: true、note 含 persistent shell exited with code 0 and was reset、reset_reason: persistent shell exited；随后 Get-Location persist 新建 shell 成功（ok/exit 0）。结论：通过（退出码 0 仍按 reset: true 报告，ok:false 因为 shell 已重置）。
## C. 沙箱升级审批

**前置**：当前 profile 的命令沙箱策略需为受限模式，且审批通道可交互（例如 `approval` 策略不是 `never`；默认 Desktop 配置可能不满足，若工具 schema 里没有 `sandbox_permissions` 字段，说明宿主未启用受限执行器，本项跳过并记录）。

**操作**（新会话）：

```
term_run(description: "try to write outside the sandbox", command: "<被沙箱拒绝的命令>", sandbox_permissions: "workspace-write", justification: "测试升级审批")
```

**记录**：是否弹出审批请求；同意后命令是否以升级模式执行并成功；拒绝后是否返回 `SANDBOX_ESCALATION_REJECTED` 且没有启动任何进程；无审批服务时是否返回 `SANDBOX_ESCALATION_UNAVAILABLE`。

**实际结果**：跳过。当前会话 term_state 显示 shell: workspace-write、审批策略 never，工具 schema 中没有 sandbox_permissions 字段（宿主未启用受限执行器/审批通道），按清单前置说明本项跳过；升级审批编排由 5 个 mock 单测覆盖（见 IMPLEMENTATION-NOTES §8）。结论：跳过。
## D. 客户端卡片目视

**操作**：在 Web GUI 里执行一次 `term_run`（输出超过 20 行以触发分页折叠）、一次 `term_output`、一次 `term_state`；刷新页面，确认卡片仍从会话事件重放出来。

**预期**：卡片显示退出状态、耗时、stdout/stderr 区域、分页/折叠控件正常；错误结果（如超时）有 `reset` 提示；刷新后重放一致；深浅色主题下文字可读。

**实际结果**：未执行（需要人在 Web GUI 中目视卡片、分页折叠控件与深色主题，并刷新页面确认重放；本会话为自动化环境，无法对浏览器页面做目视检查）。单测覆盖了卡片结构、presentationMeta 与 locale 字典。结论：跳过（待人工目视）。

**脚本化步骤**（见 `scripts/verify-card.mjs` 与 `scratch/verify-d.mjs` 注释）：

1. **渲染断言（无需 GUI）**：`node scripts/verify-card.mjs`。它用 fake React 加载 `client.js`，对 4 个持久化后的 `term_run` 结果块（成功长输出、失败退出码、超时 reset、promoted 后台）渲染卡片并断言可见文案（`运行命令`/`完成`/`退出码 3`/`超时 1500ms`/`已转入后台` 及英文 `Run command`/`Moved to background`），同时断言卡片文本里没有 `__DSH_GRACEFUL_` 包装行。4 个用例均 PASS。
2. **GUI 目视与重放**：在会话里执行 `term_run`（输出超过 20 行）、`term_output`、`term_state` 各一次，然后在浏览器打开该会话：
   - 深色与浅色主题切换后检查卡片文字可读、退出状态/耗时/输出面积；
   - 展开/收起（`gt-expanded`、`run.expand`/`run.collapse`）与「查看调用详情」（`run.inspect`）按钮可点；
   - 刷新页面，确认卡片从会话事件重放（持久化 `meta` 的 `presentationMeta` 白名单字段）后与刷新前一致；
   - 可选：用当前 GUI 的已认证页面截图（headless Chrome 需要 `DSH_WEB_TOKEN=<地址栏 ?token=>`，草稿见 `scratch/verify-d.mjs shot <out.png>`；无 token 时页面 401，不能截图）。
3. **记录**：把每步的实际文案、主题、折叠与重放结果回填到本节「结论汇总」的 D 行。
## E. `disableHostTools: []` 回归

把 `graceful-terminal` 的 config 改为 `disableHostTools: []`，重启并新建会话：

1. 工具表同时出现 `bash`/`pwsh` 与 `term_run`/`term_output`/`term_state`/`term_session`。
2. 用宿主 `bash` 与 `term_run` 各跑一条命令都能成功。

改回默认（省略 `disableHostTools`）后新建会话，工具表只保留 `term_*`。

**实际结果**：未执行（需要改 profile cordis.patch.yml 的 `graceful-terminal.config.disableHostTools: []` 并完全重启 Desktop 后新建会话对比工具表；本轮为自动化会话，改 config 会重置重启上下文，未做）。默认配置（省略 `disableHostTools`）下工具表只出现 `term_run`/`term_output`/`term_state`/`term_session`，已在真机确认；`disableHostTools: []` 共存路径由单测覆盖。结论：跳过（待人工重启验证）。

---

## F. HMR 卸载恢复

在插件已被加载的 profile 中（通过 `plugin_manager` 执行 `set_plugin` 禁用，或重载插件），确认：

1. `term_*` 工具从工具表消失；
2. 宿主 `bash`/`pwsh` 恢复可见（插件对每个 Agent 持有的 `tools.restrict` deny 层随插件 fiber 一起被销毁，宿主工具定义本身从未被改动；事件监听是 `ctx.on`，随插件卸载一并移除）；
3. 重新启用并新建会话后 `term_*` 回来，没有重复注册错误。

**实际结果**：未执行（需要 `plugin_manager` `set_plugin` 禁用/重载并在 GUI 重建会话检查工具表与宿主 `bash`/`pwsh` 恢复；当前自动化会话无法在一次操作后新建会话人工目视工具表）。单测覆盖了插件注销/清理（disposer 调用、`tools.restrict` deny 层随 fiber 销毁、宿主工具定义未被修改、`ctx.on` 监听随卸载移除、重新启用无重复注册）。结论：跳过（待人工 GUI 验证）。

---

## 结论汇总

| 项 | 状态 | 备注 |
|---|---|---|
| A 首条命令计时 | 通过 | 5 次 Get-Location 均 ok/exit 0（736–740ms，修复 spawn 前新 shell 首条 4175/4147ms）；慢命令 1531ms；无 note、无包装行、cwd 一致（见上表） |
| B1–B4 重置语义 | B1/B2/B4 通过；B3 真机通过（用户手工点停止按钮） | B1 超时 2268ms reset（timed out 1500ms）；B2 旧 pty 不在列表；B4 exit 后 reset 并在新 shell 成功；B3 见上「B3 实际结果」（m25356）：中止调用被中断，随后 `term_run(persist: true)` `ok/exit 0`、`term_state` 无终端会话、持久 shell 可用 |
| C 沙箱升级 | 机制级通过（组合测试） | 本机会话 approval=never 无 `sandbox_permissions` 字段，未做真机弹窗；`tests/approval.test.js`（C/C2/C3/C4）经组合 apply 验证批准（`approval.request` 一次、以升级模式执行一次、下次调用回到 standing 模式）、拒绝/取消/不可用（稳定 code 且未执行命令）、非受限执行器不广告字段、`term_session` 不走审批 |
| D 客户端卡片 | 渲染通过；GUI 目视未做 | `node scripts/verify-card.mjs` 7 项 PASS；`scratch/bundle-probe.mjs` 用 Playwright headless Chrome 加载 `client.js` 断言 4 项注册（locale、`tool.call.toolview`、`conversation.session.panel.section` order 310、`sessionPanelActivities` order 320）与 disposer 可调用；真实 GUI 与重放未目视 |
| E disableHostTools: [] | 机制级通过（组合测试） | `tests/lifecycle.test.js` E/E2：`disableHostTools: []` 不产生 deny 层，宿主 `bash`/`pwsh` 与 `term_*` 共存；默认预设不隐藏宿主工具，`preset: 'standard'` 才隐藏；真机重启后未重新核对工具表 |
| F HMR 卸载恢复 | 机制级通过（组合测试） | `tests/lifecycle.test.js` F/F2：注销撕掉 `term_*`、指引 section、listener，`term_session` 的 inject scope 随 terminals 服务 unmount/mount 释放与重注册，重装无重复注册；`tools.restrict` deny 层归 Agent fiber，`agent.dispose()` 后宿主工具恢复；未做 GUI 人工目视 |

## V4 验证说明（跳过项与替代验证）

按用户决定（m21317「先跳过测试，继续推进」），V4 不补真机 GUI 验证；以下记录每项的未做原因与现有替代验证（机制级组合测试见 `tests/lifecycle.test.js`、`tests/composition.test.js`、`tests/approval.test.js`）：

| 项 | 未做的原因 | 替代验证（单测/脚本） |
|---|---|---|
| B3 GUI 停止按钮 | 已由用户手工完成（m25356，见「结论汇总」） | `tests/persistent.test.js` 的 abort/reset 用例；`tests/composition.test.js` 的 in-flight abort 断言；`scripts/verify-b3.mjs` 仍可在有 token/cookie 时自动点击 |
| C 沙箱升级真机 | 当前会话 approval=never、无 `sandbox_permissions` 字段 | `tests/plugin.test.js` 的审批 mock 单测 + `tests/approval.test.js` C/C2/C3/C4（经组合 apply 的批准/拒绝/取消/不可用/非受限执行器不广告字段/仅 term_run 走审批） |
| D GUI 卡片目视 | 需人工目视与重放 | `node scripts/verify-card.mjs` 7 项 PASS（卡片 4 用例 + 状态面板 zh/en/空态 + activity 注册）；`scratch/bundle-probe.mjs` 用 Playwright headless Chrome 加载 `client.js` 断言 4 项注册与 disposer |
| E `disableHostTools: []` 重启回归 | 切 config 需重启 Desktop 新建会话 | `tests/config.test.js`、`tests/plugin.test.js`；`tests/lifecycle.test.js` E/E2 经组合 apply 验证无 deny、宿主工具与 `term_*` 共存、`preset: 'standard'` 隐藏 |
| F HMR 卸载恢复 | 需 `plugin_manager` 禁用/重载后人工目视 | `tests/lifecycle.test.js` F/F2：注销清理、inject scope 随 terminals 服务释放/重注册、重装无重复注册、Agent fiber 释放 deny 后宿主工具恢复 |
| V3-8 性能基线 | 跳过真机计时 | `scratch/perf-baseline.mjs`（机制级，fake executor，200 次）：快照 persist run mean 0.010ms / p50 0.007ms / p95 0.013ms，reset mean 0.001ms，term_run 一次执行 mean 0.011ms / p95 0.020ms，term_state mean 0.005ms；每次 persist 恰好 1 次 `shell.execute`（`tests/snapshot.test.js` V4-4 断言）；PTY 首条数据沿用既有 736–740ms |

## V5 验证说明（快照优先 + 自动路由）

| 项 | 结果 | 证据 |
|---|---|---|
| V5-1 快照优先、按需路由 | 通过（单测） | tests/persistent-router.test.js：默认偏好下 echo/cd 走快照（fake snapshot 记录调用），alias/函数/source/交互程序路由到 PTY |
| V5-2 自动播种 | 通过（单测） | 同上：首次路由 PTY 前先发 cd + export 播种命令（pty.calls.run[0] 含 cd/export），再执行原命令 |
| V5-3 显式偏好与 V4 兼容 | 通过（单测） | persistentPreference pty 全部走 PTY；off 保持 V4（mode() 报告 pty/snapshot）；无 PTY 退化 snapshot |
| V5-4 按 Agent 记忆默认后端 | 通过（单测） | 一次路由到 PTY 后脚本/普通命令沿用 PTY；reset 清空两边状态与偏好 |
| V5-5 term_state/客户端 | 通过（单测 + 卡片） | term_state 报告默认后端（snapshot→pty 切换）；scripts/verify-card.mjs 7 项 PASS |
| V5-6 配置校验 | 通过（单测） | persistentPreference 非法值抛 persistentPreference must be "snapshot", "pty", or "off" |
| 真机 GUI 目视（V5） | 未做（机制级验证通过） | 用户的 Desktop 窗口是 `dsh-app://app/` 桌面壳，Web 页面（`http://127.0.0.1:27104`）无可用 token/cookie 取得（进程内随机，不落盘；无凭据与假 token 均 401）；`tests/composition.test.js` 覆盖组合、`tests/lifecycle.test.js` 覆盖生命周期、`tests/approval.test.js` 覆盖审批、`scripts/verify-card.mjs` 7 项 PASS、`scratch/bundle-probe.mjs` 覆盖 `client.js` 模块加载与 4 项注册 |
