# Graceful Terminal 实现备注

## 1. 当前阶段与状态

- 阶段：**V1 已实现**（纯 ESM JavaScript，无构建依赖），并已实现 V2 `term_session`、A9 同轮升级、L2 持久 shell（`enablePersistent`，默认开启）与 M3 体验打磨（更精细 `presentationMeta`、只读终端状态面板/活动、配置预设 `preset`）。源码在 `src/`，构建产物在 `lib/`（由 `scripts/build.mjs` 从 `src/` 复制生成，已加入 `.gitignore`）。
- 构建方式：`node scripts/build.mjs`（等价于 `npm run build`）把 `src/` 复制到 `lib/`；不依赖 TypeScript、tsdown 或任何 `@deepseek-ai/*` 宿主包。原因：本机 Desktop 0.2.2-rc.5 的 profile `node_modules` 里没有 `@deepseek-ai/dsh-*` 运行期包（只有第三方插件和 `cosmokit`/`schemastery` 等），第三方插件运行期 `import` 宿主包会模块解析失败。
- 测试：`node --test "tests/*.test.js"`（`npm test`），143 个用例覆盖配置校验、参数校验（含升级参数成对/枚举/空 justification 规则）、UTF-8 分页游标、渲染与展示（含升级提示与 `escalation_available` 元数据）、插件注册与默认隐藏、后台 job / promote / abort / 回退、脚本免落盘与解释器探针、升级审批编排（批准/拒绝/取消/不可用/非更宽/同模式免审批/名额占满降级下的批准策略透传）、`term_session`（参数校验、六个 action 分派、cwd 拼接、错误映射、渲染与卡片）、L2 持久 shell（`tests/persistent.test.js`：marker 包裹与解析、scrollback 翻页、每 Agent 串行与状态保留、超时/取消/send 失败/退出四类 reset、交互提示保留 shell、持久参数校验与 `term_state` 输出、结果渲染）、Client 模块（`tests/client.test.js`：模块协议、slot/locale 注册、无 import、字典键集合、终端卡片渲染结构），以及机制级组合测试：`tests/lifecycle.test.js`（模拟 Cordis 宿主经 `apply()` 卸载/重装、`disableHostTools: []` 共存、`preset: 'standard'` 隐藏、`term_session` 的 inject scope 随 terminals 服务释放/重注册）、`tests/composition.test.js`（完整组合下 `term_run`/`term_output`/`term_state`/`term_session` 端到端与稳定错误码）、`tests/approval.test.js`（经组合 `term_run` 的升级审批批准/拒绝/取消/不可用、非受限执行器不广告字段、仅 `term_run` 走审批）。另有 `scratch/hostvalidate/check.mjs` 用 0.2.2 宿主的 `assertSupportedJsonSchema` / `validateJsonSchemaValue` 校验四个工具的输出 schema 与实际输出（全部通过，含 `term_state` 的 `persistent` 字段）、`scratch/perf-baseline.mjs`（V3-8 机制级基线）、`scratch/bundle-probe.mjs`（Playwright headless Chrome 加载 `client.js` 的模块协议与注册断言）。
- 已按设计评审确定：工具名统一 `term_*`；`disableHostTools` 默认 `["bash", "pwsh"]`（默认隐藏宿主一次性工具）；`term_state` 列出环境变量名而不列出值；`term_run` 支持 `language: "python" | "node"` + `script` 免落盘执行。
- 其余设计问题已按推荐定稿（见 [DESIGN.md](DESIGN.md) §3.11）：`term_session` 与宿主 `terminal_*` 默认共存（指引优先推荐 `term_session`）；分页游标仅会话内有效；`enablePersistent` 自 M3 起默认 `true`（早期为 `false`）；`term_run` 不注册 `timeout-policy`，由执行器与 `on_timeout` 控制；V1 只支持 `script` 经 `stdin` 执行，不提供 `inputs`/`files` 参数；`preset`（`conservative`/`standard`/`full`）为配置起点，显式字段覆盖预设。

## 2. 目录约定

```
plugins/dsh-graceful-terminal/
├─ package.json          # 插件清单（dsh.bundle.patch、engines）
├─ cordis.patch.yml      # 一行 insert
├─ locale/en.json        # 插件页元数据（英文）
├─ locale/zh.json        # 插件页元数据（中文）
├─ icon.svg              # 插件图标
├─ docs/DETAIL.md        # 插件详情（引用 preview.svg）
├─ docs/DETAIL.zh.md     # 中文详情（引用 preview.zh.svg）
├─ docs/preview.svg      # 英文预览图 640×360
├─ docs/preview.zh.svg   # 中文预览图 640×360
├─ scripts/build.mjs     # src/ → lib/ 复制
├─ src/
│  ├─ index.js           # apply：注册工具 / 指引 section / 每 Agent 默认隐藏宿主工具
│  ├─ config.js          # Config（Standard Schema v1）含 disableHostTools 默认 ["bash","pwsh"]
│  ├─ errors.js          # HarnessError 及工具错误子类（稳定 code）
│  ├─ utf8.js            # UTF-8 字节边界工具
│  ├─ pages.js           # PageStore：按会话持有的分页游标
│  ├─ render.js          # 渲染文本与展示（presentCall/presentResult/presentationMeta）
│  ├─ shell.js           # 组装 ShellExecRequest、cwd/sandbox 解析、结果规整
│  ├─ scripts.js         # 脚本 prologue 与解释器引用（bash / pwsh 方言）
│  ├─ runtime.js         # python / node 解释器解析与 `--version` 探针
│  ├─ jobs.js            # attached job 封装（start / wait / promote / stop）
│  ├─ sessions.js        # term_session：对宿主 terminals 服务的单工具 action 封装
│  ├─ persistent.js      # L2 持久 shell：每 Agent 一个终端会话、marker 包裹与 reset 语义
│  └─ tools.js           # term_run / term_output / term_state
├─ lib/                  # 构建产物（git 忽略）
├─ tests/                # node:test 单元测试
├─ DESIGN.md
├─ V1-SPEC.md
├─ IMPLEMENTATION-NOTES.md（本文件）
└─ README.md
```

## 3. 安装与运行约束

- 先 `node scripts/build.mjs` 生成 `lib/`，再用 `plugin_manager` 的 `install_bundle`（target 为插件目录绝对路径 `D:\WorkSpace\DSHWorkSpace\DSH-PluginDevelop\plugins\dsh-graceful-terminal`）安装；**不要**手写 profile 的 `package.json` 或 `cordis.patch.yml`。
- 插件的 `cordis.patch.yml` 只插入一行：`id: graceful-terminal`、`name: dsh-graceful-terminal`；`package.json` 不声明任何运行期依赖或 peer 依赖。
- 运行期不 `import` 任何 `@deepseek-ai/*` 宿主包；`Config` 用自带的 Standard Schema v1 对象（Cordis 4 的 `resolveConfig` 通过 `Config['~standard'].validate` 校验并替换配置），工具参数/输出用宿主 0.2.2 `assertSupportedJsonSchema` 接受的 JSON Schema 子集（object 级 `required` 数组、`const` 必须带 `type`）。
- `engines.dsh` 写 `>=0.2.2-rc.5`（对应本机 Desktop）；插件只调用运行中宿主已核对的公开服务方法：`ctx.tools.register`、`ctx.get('tools').restrict`（经 `agent.ctx`，scoped）、`ctx.systemPrompt.section`、`ctx.get('shell')` 的 `resolve/execute`、`ctx.get('shellEnv').collect/list`、`ctx.get('workingDirectory').ensure`、`ctx.get('jobs')` 的 `start/wait/read/kill/remove/list`、`ctx.get('terminals')` 的 `list/spawn/startSend/read/signal/kill`、`ctx.get('agents').list`、`agent/created`、`agent.ctx.effect`。
- `ctx.tools.restrict` 在 0.2.2 中要求 scoped context：每个 Agent 创建时（或 apply 时已存在的 Agent）通过 `agent.ctx.tools.restrict({ deny: disableHostTools })` 隐藏宿主 `bash`/`pwsh`；插件自身注册在插件 ctx 的工具（`term_*`）对 Agent 可见、不被 deny 影响；`agent.ctx.effect` 与插件 effect 双方持有 disposer，任一释放即恢复。
- 输出 schema 与展示元数据遵循宿主 0.2.2 的 `presentCall`/`presentResult` 卡片协议（`terminal` 卡片用于前景命令结果，`generic` 用于后台/promoted/错误）。

## 4. 依赖与工具

- 运行期零第三方依赖（Node 内置 `node:util`、`node:path` 不使用；全部代码为普通 ESM）。
- 构建：`scripts/build.mjs`（Node 内置 `fs`）；测试：`node --test`；不需要 `pnpm install`。
- `lib/index.js` 为 ESM，具名导出 `name`/`inject`/`apply`/`Config`/`GUIDE_TEXT`，**没有** default export（根规范 §2）。

## 5. 样式 / Client 半

- 含 `client.js`（浏览器半，手写 `window.__ModuleLoader__.load`，无 `import`、只从模块表 `require('react')`）：`package.json` 已加 `"./client": "./client.js"` 导出与 `dsh.client: { platform: "web", inject: ["@deepseek-ai/dsh-client-ui-tool"] }`。`apply` 内 `ctx.effect(() => ctx.locale.register('gracefulTerminal', { zh, en }))`，并用 `ctx.slots.inject('tool.call.toolview', () => ctx.slots.register({ name: 'tool.call.toolview', key: 'term_run', locale: 'gracefulTerminal' }, TermRunRow))` 把 `term_run` 渲染为终端卡片（前景：命令 + 输出，剥离 headline 与状态行；后台/转入后台/错误：输入输出块；含展开、复制、查看调用）。样式只用 `--dsw-*`/`--dsh-content-font-*` token，不运行时导入任何 Harness Client 包值。Web 端真实渲染未目视验证（`tests/client.test.js` 用假 React 校验模块协议、注册参数、字典键集合与渲染结构）。
- 预览图（`docs/preview.svg` / `preview.zh.svg`）是插件页插图，不依赖 Client 运行时候选。

## 6. 实现的步骤与顺序

1. 核对 0.2.2 宿主公开接口（解包 `app.asar` 到 `scratch/dsh022-src/`，核对 `dsh-tool-bash`、`dsh-shell`、`dsh-tools`、`dsh-jobs`/`dsh-jobs-local`、`dsh-system-prompt`、`dsh-shell-env`、`dsh-working-directory`、`dsh-tool-jobs`）。
2. `src/config.js` + 测试（加载失败用例；`disableHostTools` 缺省为 `["bash","pwsh"]`）。
3. `src/shell.js`：封装 `ctx.shell.resolve/execute`，输出 `TermRunResult`；`language: "python" | "node"` 分支（`<python> -` / `<node> -` 经 stdin 传 `script`，方言化 prologue）。
4. `src/tools.js`：`term_run`、`term_output`、`term_state` 与 `apply`（默认 `disableHostTools` 隐藏宿主 `bash`/`pwsh`）。
5. 接入 jobs promote（attached job + 超时返回 `promoted`；0.2.2 `JobRegistry` 无 `detach()`，仅在存在时调用；无 controller 时回退普通前景）与 sandbox 事实。
6. 指引 section（`graceful-terminal.guide`，order 1050），文本包含"不要写一次性 .py 文件，改用 `term_run(language: "python", script)`"。
7. 构建 → 单元测试 → 宿主校验器 → `plugin_manager` 安装 → 新会话真实任务验证（成功、非零退出、截断分页、超时 promote、沙箱拒绝、取消、python 脚本免落盘不新增文件、默认隐藏 `bash`/`pwsh` 与卸载恢复）。
8. 补 HMR 与配置测试。

## 7. 实现与规格的差异（V1）

- **无宿主包 import**：错误类由插件自带（`HarnessError` 同名同 `code` 字段；`ToolArgsError` 带 `violations`；`ToolAbortedError` `name='AbortError'`）；`Config` 用 Standard Schema v1 而非 `@deepseek-ai/schemastery`，因为宿主的 schemastery 是 Cordis 内部依赖，第三方 profile 插件不应依赖其解析。
- **不提供结果 `CURSOR_EXPIRED` 错误码**：规格 §3.5 只有 `CURSOR_UNKNOWN`；驱逐与 clear 后统一返回 `CURSOR_UNKNOWN`。
- **`on_timeout` 默认 `promote`** 当 `ctx.jobs` 存在且能为该 Agent 启动 attached job 时生效：前景等待预算（`timeout`）到期后不杀进程，返回 `kind: "promoted"`、`job_id` 与已读到的增量，由宿主 `job_output`/`job_kill` 与完成通知接力。0.2.2 的 `JobRegistry` 没有 `detach()`，插件仅在存在时调用；宿主 `dsh-tool-jobs` 仍会为该 job 发布完成事件与通知（实测通过）。无 job registry 或无法启动 job 时回退普通前景等待（`onExpiry: 'none'`）；`on_timeout: 'kill'` 时 `onExpiry: 'kill'`。
- **宿主方言修正**：`pwsh` 不向外传播原生命令退出码，`shell` 语言命令追加 `\n; exit $LASTEXITCODE`（`shell.js` 的 `wrapCommand`）；pwsh 的脚本语言不能把正文经 stdin 传给原生子进程，故 prologue 把脚本嵌入单引号 here-string（`$__dsh_script = @'…'@`）后管道给解释器并 `exit $LASTEXITCODE`，此时请求不带 `stdin`；bash/sh 仍把正文放在 `stdin`（`cat | '<prog>' -`）。探针命令：pwsh `& '<prog>' --version; exit $LASTEXITCODE`，bash `command -v -- '<prog>' >/dev/null 2>&1 || exit 127; '<prog>' --version`。
- **`run_in_background`** 需要 `ctx.jobs` 且能为该 Agent 启动 job（缺或 `JOB_CONTROLLER_UNAVAILABLE` 等→`TOOL_CONTEXT_UNAVAILABLE`）；后台结果 `ok:false`、`exit_code:null`。
- **脚本解释器**：`pythonPath`/`nodePath` 配置优先；`node` 未配置时回退 `process.env.DSH_NODE_EXECUTABLE`（仅当以 `node` 或 `node.exe` 结尾），否则 `node`；`python` 默认 `python`。脚本执行前先以 `--version` 探针校验解释器，失败→`SCRIPT_RUNTIME_UNAVAILABLE`（不回退 shell）。prologue 按宿主方言生成（pwsh 用 `Get-Command` + `$input | Out-String | &`，bash 用 `command -v` + `cat |`）。
- **`term_state`**：`shell` 取 `ctx.shell.program?.dialect ?? ctx.shell.sandboxMode ?? null`；`workingDirectory.ensure` 失败写入 `notes` 而不让工具失败；`env.dsh` 优先 `shellEnv.list()`（仅插件贡献），再补 `shellEnv.collect(exec)` 中未收录的 `DSH_*` 键，`collect` 不可用时回退默认内置 6 个变量名；只输出名字。
- **`term_run` 输出 `promoted`**：`timeout_ms` 为前景等待预算（`timeout` 被 `maxTimeoutMs` 裁剪），`duration_ms` 为实际已等待时间；`stdout` 是 `jobs.read(id)` 读到的最新增量文本；若 job 已把输出写入 spill，`spill_path` 取 `read.job.output.spillPaths[0]`。
- **`presentationMeta`**：默认卡子的元数据按 SPEC §3.4 白名单输出（`kind`、`ok`、`exit_code`、`signal`、`timed_out`、`killed`、`duration_ms`、`shell`、`language`、`cwd`、`timeout_ms`、`stdout`/`stderr` 的 `bytes` 与 `truncated`，以及 `sandbox_denied`、`job_id`）；当组合声明了沙箱执行器时另加 `escalation_available: true`，供 Web 卡片在下一轮从持久化元数据判断是否显示同轮升级提示（与渲染文本的 hint 同一开关）。
- **`sandbox_permissions` / `justification`（A9 同轮升级）**：与宿主 `dsh-tool-bash` 同规则，仅当 `shell.sandboxMode` 存在（组合声明了沙箱执行器）时 `term_run` 的参数 schema 才声明这两个字段；校验也只在此时接受它们（拒绝 `not available in this composition`）。执行前顺序：`resolveSandboxPolicy(exec)` 得到本调用常驻策略 → 参数成对校验（`validateEscalationArgs`，`runTerm` 入口兜底）→ 同模式不审批直接运行 → 非严格更宽（如从 `danger-full-access` 请求 `workspace-write`）报 `SANDBOX_ESCALATION_INVALID_ARGUMENT` → 无 `approval` 服务或无 `agent` 报 `SANDBOX_ESCALATION_UNAVAILABLE` → `approval.request({agent, toolName:'term_run', callId, reason, displayReason, signal})`；`allowed-once` 返回 `{...standingPolicy, mode: requestedMode}` 仅用于本次请求的 `sandboxPolicy`（不修改常驻策略），`rejected`/`cancelled`/`unavailable` 分别抛 `SANDBOX_ESCALATION_REJECTED`/`CANCELLED`/`UNAVAILABLE`，均不启动进程。结果渲染：`sandbox.denied === true` 且组合声明升级可用时，在 `sandbox: file access denied under <mode> mode` 之后追加与 `dsh-sandbox` 逐字一致的提示行 `[sandbox: escalation available — retry this exact command once with sandbox_permissions (the narrowest wider mode that suffices) + justification; the approval prompt asks the user]`；未声明的组合不追加。声明升级可用时，前景/promoted/preparation-timeout 结果在没有执行器沙箱事实的情况下也会补 `sandbox: {mode, denied:false}`，保证输出对象结构与 schema 稳定相等。
- **`term_session`（V2 A6）**：单一工具按 `action` 分派 `open`/`send`/`read`/`signal`/`close`/`list`，调用宿主 `ctx.terminals` 的 `spawn`/`startSend`/`read`/`signal`/`kill`/`list`（参数原样转发，结果保留宿主字段，只加 `action`；`open` 在宿主快照外增加 `motd` 字段，与宿主 spawn 结果一致）。`enableSessions`：`auto`（默认）经 `ctx.inject(['terminals'], scope => scope.tools.register(...))` 在终端服务可用时注册（服务可晚于插件加载挂载，服务卸载/替换时注册随 scope 自动清理）；`always` 缺失时 `apply` 直接抛错；`never` 不注册。运行期服务或 Agent 缺失抛 `TOOL_CONTEXT_UNAVAILABLE`（code 稳定）；宿主错误带 `code` 时保留（如 `USER_CONTROLS`、`SESSION_CLOSING`），无 code 映射为 `TERMINAL_OPERATION_FAILED`，`cause` 保留。`open` 的 `cwd` 相对路径以 `workingDirectory.ensure(agent)` 得到的 session cwd 拼接，绝对路径直接用。与宿主 `terminal_*` 默认共存，指引优先推荐 `term_session`。当前 Desktop 0.2.2 组合未挂载 `ctx.terminals`，该工具在真实会话中不出现，仅由单测与宿主 schema 校验覆盖。
- **指引与描述精简（A10）**：`GUIDE_TEXT` 压缩为 6 行 550 字符（`term_run` 优先、一次性 python/node 脚本不落盘、`term_output` 游标续读、`term_state` 摘要、超时 promote 用 `job_output`/`job_kill`、交互程序用 `term_session`）；`term_run`/`term_output`/`term_state`/`term_session` 的 description 与参数 description 去掉与指引重复的说明并缩短（如 `term_run.description` 去掉了 "Prefer this over writing one-off script files"）；`presentCall`/`presentResult`/schema 结构不变。精简后模型是否仍正确选用工具未在真实会话实测。
- **并发名额占满与升级的组合**：`on_timeout: "promote"` 前景因 `JOB_LIMIT_REACHED` 降级 `runPlain(on_timeout:'kill')` 时，已批准的 `sandboxPolicy` 仍随请求下发（`shell.calls[0].sandboxPolicy.mode` 为批准模式），结果保留该模式的 `sandbox` 事实并附降级 note（单测覆盖）。

- **M3 体验打磨**：
  - ① `presentMeta` 新增 `headline`（与 `renderRunResult` 首行一致）与 `truncated`（stdout 或 stderr 被截断时为 true，否则省略）；
  - ② `term_state` 新增 `status_meta`（`schema: 1`，`terminalStatusMeta(state)` 生成：`shell`/`session_cwd`/`persistent{enabled,session_id,cwd}`/`jobs`/`terminals`/`env{dsh,session}`/`run` 最近一次 `term_run` 徽标或 `null`），与 `terminal-panel` 的只读状态字段对齐；
  - ③ `client.js` 在 `conversation.session.panel.section` 注册只读「终端状态」段（`id: graceful-terminal.status`, order 310）并在 `sessionPanelActivities` 注册 `graceful-terminal` 活动（order 320），由 `tools/change` 事件携带的 `{sessionId,status}` 更新；
  - ④ 配置 `preset`（`conservative`/`standard`/`full`）与 `enablePersistent` 默认 `true`。`scripts/verify-card.mjs` 对状态面板 zh/en 与空态做渲染断言。
- **沙箱升级（A9）**：参数、审批顺序、拒绝提示与元数据见 §7「`sandbox_permissions` / `justification`（A9 同轮升级）」。审批结果仅对本次调用生效，不改会话常驻策略；不修改宿主 `approval`/`sandboxPolicy`/`shell` 服务语义。
- **L2 持久 shell（A1/A4）**：`enablePersistent: true`（默认 `true`；显式 `false` 关闭）时，`apply` 创建 `createPersistentRegistry`（`src/persistent.js`）并把 `persistent` 传给 `term_run`/`term_state`；`term_run` 参数 schema 此时才声明 `persist: boolean`（未启用时传入报 `$.persist: persistent shell is not enabled; set enablePersistent: true in the dsh-graceful-terminal config`）。`persist: true` 仅允许 `language: "shell"` 的前景调用（与 `run_in_background`/`stdin`/`script` 互斥）。每个 Agent 一个持久 shell：经 `ctx.get('terminals')` 的 `shell` 后端 `spawn`，初始化按方言取 `startupLine(dialect)`（bash 发 `stty -echo; set +H`；pwsh 发 `$ProgressPreference = 'SilentlyContinue'`，因为 pwsh 后端已在启动前装好提示符）；每次调用先发一次空写清掉旧 marker，再以随机 marker 包裹命令（bash `eval --` + `printf`；pwsh 单物理行的 `Invoke-Expression` 包装——命令体内的反引号/双引号/`$`/换行按 PowerShell 转义，退出码优先取 `$LASTEXITCODE`、回退到 `$?`，并从捕获文本中剥离 PSReadLine 回显的字面包装行），「完整捕获」要求 `END` 后的状态行、紧随其后的 `CWD_MARKER` 行以及 shell 提示符行全部出现在 `terminals.read` 回滚缓冲中（`commandOutput` 的 `complete` 字段；宿主 `stdin_read` 结算可能早于这些行渲染，半截时继续轮询而非冻结首条结果），从 `terminals.read` 的 scrollback 取 marker 之间的输出与退出码（`retainedScrollback` 按 `lineEnd` 递增的 offset 向旧翻页，与 `dsh-terminal-bash` 的 newest-relative 分页语义一致）；命令串行执行（每 Agent 一条队列）。任何超时、取消、send 失败、shell 退出都会 `terminals.kill` 并删记录，结果带 `persistent: true`、`reset: true`、`reset_reason` 与 `note`（下一次 `persist` 调用重新从 workspace 开始）；命令停在交互提示（`waitReason: "stdin_read"` 且无 end marker，先等 25ms 再看一次 marker）时保留 shell、返回已打印内容并附 `note` 指引改用 `term_session`。`term_state` 输出新增 `persistent: { enabled, shell: { session_id, cwd } | null }`，并在文本中给出 `persistent shell: enabled|disabled; …`。结果 schema 的前景分支新增 `persistent`/`reset`/`reset_reason`，`presentationMeta` 同步输出 `persistent`/`reset`；渲染在首行区显示 `persistent shell` 与 `shell reset: … — the next persist call starts fresh`。默认 Desktop 0.2.2 组合未挂载 `ctx.terminals`（启用 terminal bundle 并共享隔离域后可用，见 §8「终端隔离域」），未启用时真实会话不可用，由 `tests/persistent.test.js`（11 个用例，假终端）与宿主校验器覆盖；启用后已在真机 pwsh 持久 shell 上验证 `Set-Location`/`Get-Location` 跨调用保持、cwd 回填与包装行剥离（见 §8）。宿主 `dsh-terminal-bash` 的 `shellDialect` 默认恒为 `bash`（Windows 也如此）。插件取宿主 `ctx.shell` 已解析的 `program.dialect` 作为方言（`shellDialectOf`，仅在 executor 未给出时按平台回退），因此执行器与终端后端各自声明的方言不一致时，终端持久 shell 的包装与初始化会与后端实际方言错配；启用终端后端时请确认其 `shellDialect` 与宿主执行器一致。官方 `@deepseek-ai/dsh-experimental-terminal-bundle` 已在安装内（默认隐藏、不在 Plugins 列表），其 patch 插入 `@deepseek-ai/dsh-terminal`、`dsh-terminal-panel`、`dsh-tool-terminal`；启用该 bundle 并重启后 `ctx.terminals` 可用。持久 shell 的已声明变量名未在 `term_state` 单独列出。

- **风险**：当前审批策略为 `never` 时 `approval.request` 没有真实交互通道，升级请求只会得到 `unavailable` 并以 `SANDBOX_ESCALATION_UNAVAILABLE` 失败、不启动进程；用户切换到需要审批的模式后，模型在拒绝结果里看到提示行才会发起带 `sandbox_permissions` + `justification` 的重试（是否重试由模型决定，插件不会自动重试）。升级路径只由 mock 单测覆盖（批准/拒绝/取消/不可用/非更宽/同模式/缺 justification）。

## 8. 真实宿主验证记录（Desktop 0.2.2-rc.5）

- 安装方式：`plugin_manager` `install_bundle`（target 插件目录绝对路径）；按返回的 `application`/`warnings` 确认，必要时重启后在新会话验证。
- 安装后新会话验证项与结果（Desktop 0.2.2-rc.5，pwsh 7.7 宿主，profile `desktop`）：
  - 默认工具列表无 `bash`/`pwsh`，出现 `term_run`/`term_output`/`term_state`（`tools/change` 回调 + `agent.ctx.tools.restrict({deny:[name]})` 逐名生效）。
  - `term_run` 前景成功：`node -e "console.log('foreground ok')"` → `ok:true exit_code:0`，首行 `pwsh · cwd … · timeout 120000ms`。
  - 非零退出：`node -e "process.exit(3)"` → `failed exit code 3`（pwsh `exit $LASTEXITCODE` 修正后）。
  - `python` 脚本：`term_run(language:"python", script:"import sys\nprint('python', sys.version_info[0], sys.version_info[1])\nprint('standard input script works')\nsys.exit(0)")` → 输出 `python 3 8` 与 `standard input script works`，`exit code 0`；探针 `python --version` 通过（宿主 PATH 上为 Python 3.8.0）。窗口结束后未在插件目录新增 `.py` 文件（插件本身不写脚本文件；工作区 89 个 `.py` 为已有资料）。
  - 脚本失败：Python `sys.exit(7)` → `failed exit code 7`，stdout 与 stderr 分块呈现。
  - 截断分页：`term_run(command:"node -e \"process.stdout.write('x'.repeat(50))\"", max_bytes:16)` → 第一页 `xxxxxxxxxxxxxxxx` + `[stdout truncated: 16 bytes shown so far; call term_output with cursor "c5-ejvrqb" for more]`；两次 `term_output(cursor, max_bytes)` 依次得到后续 16 字节与剩余 18 字节 `[end of output; …]`；未知游标返回 `CURSOR_UNKNOWN`。
  - 超时：`timeout:1000` 的 `python -c "import time; time.sleep(10)"` 在 promote 恢复前的版本上返回 `failed`/`exit code 1`/`killed by on_timeout`；现版本 `timeout:120`（`on_timeout` 默认 `promote`）的 `node -e "setTimeout(() => console.log('promoted job finished'), 1500)"` → `failed`、`timed out after 120ms`、`222ms`、`still running; moved to background job term_run-c453f01e9ce24134`，约 1.5s 后系统完成事件 `[status: completed, exit code: 0]`、输出 `promoted job finished`；`term_state` 列出 `term_run-c453f01e9ce24134 [term_run] completed (exit code: 0)`。其它短任务（`setTimeout(..., 30000)` 等）同样在超时后继续运行并完成。`on_timeout: "kill"` 仍按执行器到期终止（单测覆盖）。
  - 后台：`run_in_background:true` → 立即返回 `background job term_run-…`，0.5s 后完成事件（`completed, exit code: 0`）并输出 `background done`；`job_output` 读取到 `status: completed, exit code: 0`；`term_state` 列出 job（`term_run-10cdc1d822e94d6d [term_run] killed (timed out; timed out)`、`term_run-ade797669b73484c [term_run] completed (exit code: 0)`）。
  - `term_state`：`shell: workspace-write`、`session cwd: D:\WorkSpace\DSHWorkSpace\DSH-PluginDevelop`、`DSH_* names: DSH_HOME, DSH_INSTALL_DIR, DSH_NODE_EXECUTABLE, DSH_PROFILE, DSH_PROFILE_DIR, DSH_SESSION_ID, DSH_SHELL, DSH_WEB_URL`、`session names: DSH_SESSION_ID`，只列名字。
  - 未在本会话完成：`disableHostTools: []` 恢复 `bash` 的配置切换、真实会话中的沙箱拒绝/取消路径（已有单元测试覆盖，未在 Desktop 中实测）；HMR 卸载恢复已有单元测试（disposer 调用与注销）。`job_kill` 对 promoted job 的模型侧调用未实测：本会话工具表没有宿主 `job_kill`/`job_output`/`job_list`，之前用 `Stop-Process` 清理残留 `node.exe` 代替队列干预。
  - 升级路径：本轮加了 `sandbox_permissions`/`justification` 参数与同轮升级提示（见 §7），但当前会话的审批策略为 `never`，没有真实审批通道，未在真实会话中完成一次用户批准/拒绝流程；审批编排由 5 个 mock 单测覆盖（批准、拒绝、取消、不可用、非更宽模式、同模式免审批、缺 justification）。重新加载插件（`remove_bundle` → `install_bundle`）后 `term_run` 冒烟 `ok/exit 0`，59 个单测与宿主 schema 校验全部通过。
  - Client 半（`client.js`）：已随插件重载（`remove_bundle` → `install_bundle` 成功、`warnings: []`）；Web GUI 需认证，无法用 HTTP 直接确认模块被浏览器加载，**真实浏览器渲染（终端卡片、明暗主题、窄屏）未目视验证**，仅由 `tests/client.test.js` 用假 React 校验模块协议、slot/locale 注册、字典键集合与终端卡片结构（72 个单测全部通过）。
  - `term_session`（V2）：0.2.2 Desktop 默认组合未挂载 `ctx.terminals`，重载后工具表不出现 `term_session`（`enableSessions: "auto"`）；启用 `@deepseek-ai/dsh-experimental-terminal-bundle` 后新会话可见 `terminal_*`，但曾出现工具表里没有 `term_session`——原因是 `apply` 时一次性 `ctx.get('terminals')` 判断，Cordis 并行启动兄弟 fiber 时终端服务可能晚于本插件挂载；现改为 `ctx.inject(['terminals'], scope => scope.tools.register(createSessionTool(...)))` 在服务可用时注册（服务卸载/替换时随 scope 清理），并新增 `tests/plugin.test.js` 的延迟挂载测试；真机验证：在 profile `cordis.patch.yml` 与终端组共享 `terminals` 隔离标签并完全重启 Desktop 后新建会话，工具表出现 `term_session`（open/send/read/signal/close/list）；`term_session(action: "list")` 返回 `(no terminal sessions)`；`term_run(persist: true)` 先 `Set-Location scratch; pwd` 再 `Get-Location`，后续调用保持 `D:\WorkSpace\DSHWorkSpace\DSH-PluginDevelop\scratch`（当时外层 `cwd` 字段仍为初始目录；其后已让包装命令在结束标记后打印 `CWD_MARKER`+`$PWD` / `Get-Location`，`commandOutput` 解析为 `cwd` 并剥离该行不进 stdout，结果的 `cwd` 与 `registry.state`/`term_state.persistent.shell.cwd` 随之更新，见 `tests/persistent.test.js` 的 cwd 用例；真机复测已通过：结果 `cwd` 与 `term_state.persistent.shell.cwd` 均为 `...\scratch`，stdout 无包装行）。6 个 action 的参数校验、输出 schema 与错误映射由 `tests/sessions.test.js`（8 个用例）与 `scratch/hostvalidate/check.mjs` 的假终端服务覆盖；启用后已在真机验证 `term_session` 出现与 `list` 返回空列表，`open`/`send`/`read` 等 OT 往返以单测为主。
  - L2 持久 shell：同样依赖 `ctx.terminals`，当前 Desktop 默认组合未挂载，`enablePersistent` 默认 `true` 但无服务时 `persist: true` 报带 `code` 的错误；启用步骤见 §8 与插件 README「启用步骤」节（启用 `@deepseek-ai/dsh-experimental-terminal-bundle` 并重启 profile）。已在真机会话中开启并验证（见 §8「终端隔离域」与「持久 shell 首条命令读到半截屏幕」），`tests/persistent.test.js`（假终端）与宿主校验器覆盖 `term_state` 的 `persistent` 字段。开启方式：启用安装内的 `@deepseek-ai/dsh-experimental-terminal-bundle`（会插入 `@deepseek-ai/dsh-terminal`、`dsh-terminal-panel`、`dsh-tool-terminal`）或在组合里另挂 `@deepseek-ai/dsh-terminal` 与 shell 后端，并在 profile 的插件配置里设 `enablePersistent: true` 后重启会话。启用实验 bundle 后请确认后端 `shellDialect`：`dsh-terminal-bash` 的默认值恒为 `bash`。

- 启用终端服务的步骤（README「启用步骤」节、DESIGN §3.8.1）：`term_session`/持久 shell 依赖 `ctx.terminals`。Desktop 0.2.2 默认组合（`@deepseek-ai/dsh-base` + `@deepseek-ai/dsh-web-app`）未挂载该服务；随附的 `@deepseek-ai/dsh-experimental-terminal-bundle`（0.2.2-rc.5，默认关闭，插件管理器 `HIDDEN_BUNDLES` 隐藏）在 profile `package.json` 的 `dsh.profile.bundles` 加入后完全重启 Desktop 生效，它插入隔离组 `optional-persistent-terminals`（`optional-terminal-registry`=`@deepseek-ai/dsh-terminal`、`optional-terminal-panel`=`@deepseek-ai/dsh-terminal-panel`、`optional-tool-terminal`=`@deepseek-ai/dsh-tool-terminal`）。另需在插件行 id `graceful-terminal` 的 `config`（profile `cordis.patch.yml`/`--patch` overlay，整体替换不深合并）或插件配置 UI 中将 `enablePersistent` 设为 `true`。方言：持久 shell 取宿主 `shell` 服务方言（`shellDialectOf`）；`@deepseek-ai/dsh-terminal-bash` 的 `shellDialect` 默认恒为 `bash`（Windows 也如此），`preferredShells` 只影响侧栏终端。真实 PTY/pwsh 持久 shell 端到端未在本工作区实测（启用会改 profile 并重启 Desktop，留待确认后执行）。
- **终端隔离域（`term_session` 在启用 terminal bundle 后仍不出现的根因）**：`@deepseek-ai/dsh-experimental-terminal-bundle/cordis.patch.yml` 的组 `optional-persistent-terminals` 带 `isolate: { terminals: true }`。按 Cordis loader 实现，这给组一个 LocalRealm（suffix `#<entry.id>`）：`ctx.terminals` 及其 store 只有组内子插件能读（终端面板与 `terminal_*` 工具正是组内条目，所以它们出现）。`dsh-graceful-terminal` 由插件 `cordis.patch.yml` 插在 profile 顶层（组外），因此 `ctx.inject(['terminals'])` 永远等不到、`ctx.get('terminals')` 为 undefined：即便 `ctx.inject` 修复（bcdb144）在真实 Cordis 上验证过晚挂载会补注册，也跨不过隔离。隔离域共享修复：profile `cordis.patch.yml` 的 patch 层（`cordis-plugin-include` 的 `applyPatches`：非 insert 且目标 id 存在时 `for (const [key, value] of Object.entries(overrides)) target[key] = value`，可覆盖任意字段）给 `graceful-terminal` 与 `optional-persistent-terminals` 都写 `isolate: { terminals: graceful-terminal-terminals }`（字符串标签 → GlobalRealm `realms[label]`，同标签即同一隔离域，组外仍不可见）。等价替代：用 patch 的 `insert` 把条目插进组并 `disabled: true` 顶层条目。验证：`scratch/cordis-smoke/isolate.mjs`（对照组 3 工具 → 修复后含 `term_session`）与 `scratch/cordis-smoke/profile-iso.mjs`（共享标签 `graceful-terminal-terminals` → `['term_run','term_output','term_state','term_session']`）在真实 Cordis 4.1.0 下通过；真机验证：Desktop 完全重启后新建会话，工具表出现 `term_session`，`term_session(action: "list")` 返回 `(no terminal sessions)`，`term_run(persist: true)` 先 `Set-Location scratch; pwd` 再 `Get-Location` 保持 `D:\WorkSpace\DSHWorkSpace\DSH-PluginDevelop\scratch`（外层 `cwd` 字段当时仍为初始目录；其后 cwd 回填已在 pwsh 真机复测通过，见下两条）。
- **持久 shell 完成检测在 pwsh 下误判交互提示（m19238 真机复测）**：`term_run(persist: true)` 执行 `Set-Location scratch; pwd` 返回 failed，提示 `the command stopped at an interactive prompt (stdin read)`，约 2.2s；结果与 `term_state` 的 cwd 仍为初始目录，`term_session(read, pty-1)` 中可见包装行和 `__DSH_GRACEFUL_START/END/ CWD` 行，shell 停在 `PS ...> `。根因在宿主 `@deepseek-ai/dsh-terminal-panel` 的 `PanelSend.run`：命令在 `promptSilenceMs`（默认 300ms）内完成、到 `probeIntervalMs`（默认 1000ms）首次探测时无新输出且前台组为 shell 自身，则 `settle(reader, "stdin_read")`，此时 `reader.remainder()`（→ `result.viewport`）为空；插件原先只在 `operation.readOutput()` / `result.viewport` 里找标记，于是 `stdin_read` 分支首次 250ms grace 后即返回交互提示。修复：每轮 poll 直接对 `terminals.read` + `retainedScrollback` 的终端屏幕文本调 `commandOutput`（要求 `END` 后状态行，不只 `END` 子串）判断完成，主循环与 `stdin_read` 两处都改用该判断，并在完成时用解析出的 `cwd` 更新 `shell.cwd`（`test: persistent shell completes on markers even when the host send reports stdin_read with no viewport`）。单测 90 通过；初次真机复测通过；随后发现首条命令半截屏幕问题，见下条。
- **持久 shell 首条命令读到半截屏幕（m00005 真机复测）**：重启后第一次 `term_run(persist: true)` 执行 `Set-Location scratch; pwd` 仍报 `stdin_read` 交互提示、耗时 1.9s，`pty-2` 屏幕实际已有完整 `START / 路径 / END:0 / CWD:scratch / PS …scratch>`；随后 `Get-Location` 返回 `cwd` 已为 `scratch` 且无包装行。根因：宿主 `startSend` 的 `stdin_read` 结算发生在新输出（END 状态行、CWD 行、新提示符）尚未进入 `terminals.read` 的回滚缓冲之前，主循环里 `commandOutput` 已看到 `END`+状态行（尚无 CWD 行），在 25ms 轮询里提前返回了不带 `cwd` 的半截捕获（工作目录没写回、`firstPoll` 分支没走到）。修复：`commandOutput` 增加 `complete` 判定——要求状态行后紧跟 `CWD_MARKER` 行且其后出现 shell 提示符行（`> # % $` 结尾）才视为完整捕获；主循环与 `stdin_read` 的 grace/再检查分支都只在 `complete === true` 时返回，半截时继续轮询（`BASELINE_RETRIES = 10` 次 grace 兜底），仍未完整则以 `UNFINISHED_NOTE` 返回已打印内容而不是误报交互提示。真机复测：修复并 `node scripts/build.mjs` 后调用 `term_run(persist: true)` `Set-Location ..\..\scratch; pwd` 返回 `ok`/`exit code 0`/`cwd ...\scratch`，stdout 仅 `Path / ---- / D:\WorkSpace\DSHWorkSpace\DSH-PluginDevelop\scratch`，无 `__DSH_GRACEFUL_*` 行；再调 `Get-Location` 仍 `cwd ...\scratch`、输出仅路径。`node --test tests/*.test.js` 90 通过。

### VALIDATION.md 真机验证（Desktop 0.2.2-rc.5，2026-12-27，当前构建）

- 前置：profile 的 `cordis.patch.yml` 已含 `graceful-terminal`（`isolate.terminals: graceful-terminal-terminals`，`config.enablePersistent: true`）与 `optional-persistent-terminals`（同 isolate）；`@deepseek-ai/dsh-experimental-terminal-bundle` 已启用；每次改 lib 后 `node plugins/dsh-graceful-terminal/scripts/build.mjs`，经 `http://127.0.0.1:<port>/dsh-powerup/api/restart` POST `{"force":true,"resume":true}` 重启加载（调用会被中断即重启成功）。
- 本轮修复（均在 src/persistent.js，91 单测通过并 build 到 lib/）：
  1. 新 shell 首条命令误报 interactive prompt：宿主在发命令后约 0.8s 以 `stdin_read` 提前 settle，此时屏幕只完成了回显、marker 尚未渲染；stdin_read 分支在 deadline 前继续轮询（含 start marker 在屏即等 end marker），不再在 STDIN_READ_SETTLE_MS 后直接返回交互提示。spawn 后先 `await pause(600)` 等提示符再发初始化行。真机新 shell 首条 `Get-Location` 由 failed ~3.3s 变为 ok 4175/4147ms。
  2. 超时重置报告过慢：`reset()` 等待宿主 `kill()` 直到运行中的命令自然结束（timeout 1500 实测 4519ms，timeout 5000 实测 6014ms）；现 `close()` 用 `Promise.race([terminals.kill, 500ms])`、`reset()` 用 `Promise.race([close(), 100ms])`，并让 deadline 触发的宿主 cancel 在 catch 中返回 `timed_out: true / killed: true / reset: true / reset_reason: "persistent shell command timed out"` 的结果。真机 timeout 1500 实测 2268ms（含宿主 ~0.7s 基底）。
  3. turn abort：新增 abortWait 监听，`exec.signal` 中止时取消当前 host operation + `commandController.abort`，随后 `reset(owner, 'persistent shell command aborted')` 并抛 `ToolAbortedError`（单测覆盖）。
- VALIDATION.md 实际结果：
  - A：5 次 `Get-Location` persist 全部 ok/exit 0/时长 736、737、734、739、740ms（当前构建新 shell 首条 4175/4147ms，另一次 4255ms），stdout 仅 Path/----/路径、无 `__DSH_GRACEFUL_` 行、note 为空、cwd 与 `term_state().persistent.shell.cwd` 一致（D:\WorkSpace\DSHWorkSpace\DSH-PluginDevelop）；慢命令 `Start-Sleep -Milliseconds 800; Get-Location` ok 1531ms（单测/宿主发送基底 ~0.7s + 600ms spawn 等待，高于清单预期的 800~1100ms）。
  - B1：`Start-Sleep -Seconds 30, persist:true, timeout:1500` → failed、`timed out after 1500ms`、`killed by on_timeout`、2268ms、`reset: true`、`reset_reason: persistent shell command timed out`、note 含 was reset；随后 `Get-Location` 在新 pty-N 上 ok exit 0。
  - B2：`term_session(action:"list")` 返回 `(no terminal sessions)`（旧 pty 不在列表）；`term_state` 为新 pty-N running、cwd 正确。
  - B3：用户 m25356 手工在 GUI 点击停止：`Start-Sleep -Seconds 20` persist 运行中被中止，未留下可用旧会话；随后 `Get-Location` persist 返回 ok/exit 0（新 pty-N），`term_state` 无终端会话、持久 shell 可用。通过。
  - B4：`exit` persist → failed、`exit code 0`、498ms、`reset: true`、`persistent shell exited with code 0 and was reset`、reset_reason `persistent shell exited`；随后 `Get-Location` persist 在新 shell 成功。
  - C：跳过（`term_state` 显示 shell: workspace-write、审批策略 never，schema 无 `sandbox_permissions`；升级编排由 5 个 mock 单测覆盖）。
  - D：跳过（需要人工在 Web GUI 目视卡片分页/折叠/深浅色并刷新验证重放；单测覆盖卡片结构与 locale 字典）。
  - E：跳过（需改 `cordis.patch.yml` 的 `disableHostTools: []` → 完全重启 Desktop → 新会话对比工具表；默认配置下工具表仅 `term_run`/`term_output`/`term_state`/`term_session` 已真机确认；共存路径由单测覆盖）。附带：本会话工具表无 `bash`/`pwsh`，确认默认隐藏生效。
  - F：跳过（需 `plugin_manager` `set_plugin` 禁用/重载后在 GUI 新会话目视 `term_*` 消失与宿主 `bash`/`pwsh` 恢复；单测覆盖注销/清理与重新启用无重复注册）。
- 结论：A、B1、B2、B4 真机通过；B3 需用户点 GUI 停止按钮补测；C/D/E/F 因自动化会话权限与 GUI 目视限制跳过（均已有单测覆盖），详见 [VALIDATION.md](VALIDATION.md) 结论汇总。

### 脚本化验证步骤（B3 / D）

- **B3（用户中止）**：`scripts/verify-b3.mjs` 是页面检查/点击停止按钮的助手，不能替代人在 GUI 里点停止。`node scripts/verify-b3.mjs check` 需要 `DSH_WEB_URL`（当前 GUI 地址）与 `DSH_WEB_TOKEN`（GUI 地址栏 `?token=` 的 launch token，DSH `host-authentication-token` 用它换 Cookie）；无 token 时页面返回 401（`dsh web authentication required; reopen the URL printed by dsh web.`）并退出码 3。流程：先发起 `term_run(persist: true, command: "Start-Sleep -Seconds 20")`，在 20 秒内运行 `DSH_WEB_URL=... DSH_WEB_TOKEN=... node scripts/verify-b3.mjs abort <sessionId>`（点击可见的 停止/abort 按钮）或手工点 GUI 停止按钮；随后用 `term_run(persist: true, command: "Get-Location")` 与 `term_state()` 检查：新 `pty-N`、旧 pty 不在 `term_session list`、下一次调用 `ok: true`；详见 VALIDATION.md B3 步骤表。
- **D（客户端卡片）**：`node scripts/verify-card.mjs` 用 fake React 加载 `client.js`，对 4 个持久化 `term_run` 结果块（成功长输出、失败退出码、超时 reset、promoted 后台）渲染并断言中英文文案与无 `__DSH_GRACEFUL_` 包装行——当前 4/4 PASS；GUI 目视/重放需人工按 VALIDATION.md D 的步骤在浏览器执行。截图辅助 `scratch/verify-d.mjs shot <out.png>` 用 headless Chrome + CDP（`DSH_WEB_URL`、`DSH_WEB_TOKEN`），无 token 时页面 401 只会得到认证提示页。
- 本轮提交：`fix(graceful-terminal): stabilize persistent shell spawn and completion, record real-host validation`（含 `src/persistent.js`、`tests/persistent.test.js` 与 docs）；其后为 VALIDATION/README/NOTES 的措辞修补与脚本化验证步骤。

## 9. 风险与待定

- **工具名与默认隐藏**：`term_run` 不如 `bash` 直观；默认隐藏宿主 `bash`/`pwsh` 后模型只看到 `term_run`，若模型不认可用 `disableHostTools: []` 恢复共存。首个真实任务中观察模型选择。
- **promote 语义**：0.2.2 `JobRegistry` 无 `detach()`，promotion 后不杀进程、不 remove job；实测完成通知带出输出、完成后 `term_state` 可见 `completed`。`job_kill` 对已 promote job 的真实会话实测待补（单测覆盖服务端 kill）：宿主 `dsh-tool-jobs` 的 `job_kill`/`job_output`/`job_list` 未出现在本会话工具表，模型侧无法直接调用；宿主内部按 owner 清理。
- **并发后台 job 上限（实测）**：同一个 Agent 同时 `running`/`stopping` 的 job 上限为 10（宿主 `dsh-jobs-local` 的 `maxConcurrentJobsPerOwner` 默认 10）。占满后 `term_run` 的 `jobs.start` 报 `JOB_LIMIT_REACHED`；插件对该拒绝做降级：`run_in_background: true` 以 `HarnessError`（`code: "JOB_LIMIT_REACHED"`，提示用 `job_kill` 或等待完成）失败，不启动进程；默认 `on_timeout: "promote"` 的前景调用不再注册 job，改为按 `on_timeout: "kill"` 的普通前景执行（到期限由执行器杀掉），结果附 note「background job limit reached; ran without promotion and stopped at the deadline」；`on_timeout: "kill"` 本来就不注册 job，不受影响。实测中未清理的 promote 探测 job 占满槽位后所有默认调用都失败，需等待完成或由宿主 `job_kill` 释放；该情况促进了后续的降级处理（见上）。插件自身不改变该上限，也不自动回收长时间 `running` 的 job（完成通知、状态查看仍靠宿主 job 工具与 `term_state`）。
- **promote 后的输出分页**：promoted 返回值带 `stdout`/`stderr` 分页（与前景结果同结构），但返回的 `term_output` 游标仅指向 `term_run` 内置 `pages` 存储；若模型把 `job_id` 交给宿主 `job_output` 则读的是宿主 job 读取游标。实测中把 `job_id` 当 `cursor` 传给 `term_output` 返回 `CURSOR_UNKNOWN`，两者概念不同，需在指引中明确。
- **游标容量**：`PageStore` 按会话持有：默认最多保留 `max(8 MiB, pageSizeBytes × 8)` 字节与 64 个来源；超出按最旧驱逐，被驱逐的 cursor 返回 `CURSOR_UNKNOWN`；插件卸载/clear 后全部失效。
- **跨重启**：游标不跨进程重启；重启后 `term_output` 返回 `CURSOR_UNKNOWN` 并提示重新运行命令。
- **脚本解释器**：Windows 上默认 `python`/`node` 来自 PATH，可能不是随包运行时；未配置且探针失败时返回 `SCRIPT_RUNTIME_UNAVAILABLE`，用 `pythonPath`/`nodePath` 指定（例如 `D:\Tools\DeepSeekHarness\resources\runtime\primary-runtime\dependencies\python\python.exe`）。
- **安全文本**：结果文本可能包含 ANSI 控制序列或敏感输出；`render` 按执行器原样返回文本，不做内容改写；不把输出写入插件外的地方。

## 10. V3 实现记录（M4–M6）

- **M4 兼容与默认**：默认 `disableHostTools: []`（不再隐藏宿主 `bash`/`pwsh`），新增 `preset: "compat"`（不隐藏 + 持久 shell auto）为默认起点，`standard`/`full` 仍隐藏；新增 `src/host-adapter.js`（`probeHost`/`capabilityNotes`/`resolvePersistentMode`），启动时探测可选服务并把缺失项写入 `term_state.notes`；新增 `src/persistent-snapshot.js`，无 `ctx.terminals`（或 `persistentMode: "snapshot"`）时 `persist` 走快照模式：包装命令末尾打印 `__DSH_GRACEFUL_SNAPSHOT_<nonce>|cwd|env|status` 报告行，提交快照并在下一次调用以 `__DSH_GRACEFUL_STATE`/`__DSH_GRACEFUL_NONCE` env 传入；超时/取消/无报告/退出即丢弃快照，交互提示保留快照；`term_state.persistent` 增加 `mode`（`pty`/`snapshot`/`null`），`status_meta.persistent` 增加 `mode`，`term_run` 结果的 `presentMeta` 增加 `mode`。
- **M5 性能与能力**：新增 `src/persistent-plan.js`（`changesPersistentState`/`planPersistentCommand`）：含 `cd`/`set-location`/`export`/`$env:`/赋值/未闭合引号/heredoc 等状态变更语法的命令在快照模式下仍走一次性执行器 + 报告行，函数/alias/`source` 标记 `pty-only` 并在结果 `notes` 说明无法跨调用保留；快照模式新增 `runBackground`（`persist: true` + `run_in_background: true`，通过 `jobs.start` 挂后台，完成后从任务输出提交快照）与 `runScript`（`persist: true` + `language: "python"|"node"`，脚本 prologue 经报告行包裹）；PTY 模式仍不支持 background/脚本 persist，运行时返回带说明的 `TOOL_ARGS_ERROR`；`validateRunArgs` 放开 `persist` 与 `run_in_background`、脚本的组合（`stdin` 仍互斥）。
- **M6 稳健性与验证**：新增 `src/contract.js`（`PRESENTATION_META_VERSION = 1`、`STATUS_META_VERSION = 1`、字段集常量、`checkMetaContract`）；`presentMeta` 输出 `schema: 1`，`terminalStatusMeta` 输出 `schema: 1`，`client.js` 只读 `status_meta.schema === 1`；新增 `tests/contract.test.js`、`tests/persistent-plan.test.js`、`tests/snapshot.test.js`。测试总数 110，全部通过；`scripts/verify-card.mjs` 7 项 PASS。
- **未做/已知限制**：C/E/F 与 GUI 目视按用户 m21317「先跳过测试，继续推进」跳过（单测覆盖）；快照模式不保留函数/alias 定义（已用 `notes` 提示，需 PTY 模式）；`persistentMode: "pty"` 且无 `ctx.terminals` 时 `persist` 调用报 `TOOL_CONTEXT_UNAVAILABLE`；PTY 模式已支持 `persist` + `run_in_background`（`runBackground`：`jobs.start` 注册作业 + 轮询屏幕结束标记后提交 cwd/退出码），PTY 模式脚本 persist 已实现（`persistentScriptCommand`：bash here-doc / pwsh here-string 嵌进一行命令，在当前持久 shell 执行，cwd/导出变量跨会话保留，退出码取解释器自身状态；`tests/persistent-script.test.js` 覆盖）。

## 11. V4 实现记录（M7–M8）

- **M7 快照模式可观测与对称**：客户端状态面板显示 `panel.modePty`/`panel.modeSnapshot`（PTY 模式/快照模式）徽标（`modeLabel`），最近一次运行的 `run.mode` 也进入「最近一次命令」行；`scripts/verify-card.mjs` 状态面板断言加入快照模式徽标（zh/en）；README 新增「持久 shell 模式对照（V4 M7）」表（cwd、导出变量、函数/alias、交互、后台、脚本、重置、依赖、首条延迟、mode 字段）；PTY 模式脚本 persist 返回带说明的 `TOOL_ARGS_ERROR`（可路由，未实现脚本经 PTY 包裹）。
- **M8 宿主契约回归网**：`tests/contract.test.js` 扩展 `probeHost` 逐服务缺失矩阵、`resolvePersistentMode` 全部组合、`capabilityNotes` 每条缺失对应一条 note、无 `get`/`on` 的 ctx 容错；新增 `tests/host-contract.test.js`：快照 registry 最小 shell 桩（run/state/envFor/缺 shell 缺 jobs 缺 shell 的 coded error）、PTY registry 最小 terminals 桩（spawn/startSend/read/kill 完成一次 run、缺 terminals/缺 jobs 的 coded error）、`term_run`/`term_state` 最小宿主降级与 `notes`、`presentMeta` 对残缺值的容错。
- **测试**：`node --test "tests/*.test.js"` 118/118 通过；`node scripts/verify-card.mjs` 7 项 PASS；`node scripts/build.mjs` 已重建 `lib/`。

## 12. V5 实现记录（M10–M12）

- **M10 快照优先 + 自动路由**：原 PTY 实现迁到 src/persistent-pty.js，src/persistent.js 只保留再导出（既有测试导入路径不变）。新增 src/persistent-router.js：classifyPersistentCommand 判断函数/alias 定义（persistent-plan.js 的 pty-only）、source/.、交互程序（read/select/vim/ssh 等）与 sudo/doas；seedCommand 从快照状态生成 cd/Set-Location + export/$env: 播种命令；createPersistentRouter 按 persistentPreference（默认 snapshot）路由：普通命令走快照快速路径，需要真 shell 的命令首次自动路由到 PTY 并播种，之后该 Agent 的默认后端为 PTY（脚本与后台沿用）。persistentPreference: 'off' 保持 V4 行为（由 persistentMode 决定，mode() 报告 pty/snapshot 而非 router）。src/index.js 改用 router；src/persistent-snapshot.js 增加 raw(owner) 供播种。
- **M11 观测**：tools.js 的 term_state.persistent.mode 报告 Agent 默认后端（有状态取 shell.default_mode，否则 noticeMode()），shell 在默认后端为 PTY 时报告 PTY 会话；client.js modeLabel 支持 router（panel.modeRouter zh/en）；noticeMode() 在 snapshot 偏好下报告快照、在 pty 偏好且 PTY 不可用时报告快照供 capabilityNotes 降级说明。
- **配置**：src/config.js 增加 persistentPreference（snapshot/pty/off，默认 snapshot；full 预设为 pty；compat/conservative/standard 为 snapshot），resolveConfig 校验非法值。
- **验证**：node --test "tests/*.test.js" 132 通过（新增 tests/persistent-router.test.js 11 个用例）；node scripts/verify-card.mjs 7 项 PASS；node scripts/build.mjs 重建 lib/。

## 13. 验证缺口补齐（机制级宿主组合测试）

真机 GUI 目视、HMR 人工目视与性能计时仍不可自动化（Web GUI 需进程内随机 launch token，不落盘；Desktop 不可观察），因此用模拟 Cordis 宿主经真实 `apply()` 的组合测试补上行为路径；真机未做的项继续在 [VALIDATION.md](VALIDATION.md) 标注，不伪称通过。

- **测试宿主**（`tests/helpers/host-env.js`）：`makeEnv()` 模拟 Cordis 的 services / tools / fibers / inject / listeners / agents，`env.install(config)` 调用插件真实 `apply(fiber.fiberCtx, config)`；`tools.restrict(filter)` 返回 Agent fiber 拥有的 disposer（`agent.dispose()` 时释放 deny 层，插件卸载不释放）；`ctx.inject(names, cb)` 在服务齐备时运行回调、服务消失或 fiber 释放时撤销 scope 内注册；`makeShell()` / `makeTerminals()` 为最小宿主桩。
- **F/E（`tests/lifecycle.test.js`）**：F 无 terminals 安装 → dispose → 重装：`term_*`、指引 section、listener 全部清空，重装无重复注册。F2 有 terminals 且 `disableHostTools: ['bash','pwsh']`：安装后隐藏；dispose 后 Agent 限制仍在，`agent.dispose()` 后宿主工具恢复；重装重新隐藏；`terminals` 服务 unmount 时 `term_session` 消失，再 mount 后恢复。E `disableHostTools: []` 不产生 deny 层、宿主 `bash`/`pwsh` 与 `term_*` 共存；E2 默认预设不隐藏宿主工具，`preset: 'standard'` 才隐藏。
- **C（`tests/approval.test.js`）**：经组合 `term_run` 传入 `sandbox_permissions` + `justification`，`ctx.get('approval').request` 被调用一次（`toolName: 'term_run'`、`callId`、`reason`、`displayReason`），批准后 `shell.execute` 收到升级策略且下一次调用回到 standing 模式（不记忆）；拒绝/取消/不可用分别返回 `SANDBOX_ESCALATION_REJECTED`/`SANDBOX_ESCALATION_CANCELLED`/`SANDBOX_ESCALATION_UNAVAILABLE` 且不执行命令；无受限执行器的组合不广告该字段、传参为 `INVALID_ARGS`；`term_session` 不走审批。
- **M8（`tests/composition.test.js`）**：完整组合（shell + terminals + 宿主 `bash`/`pwsh` + `disableHostTools: []`）下 `term_run` 走宿主 shell 一次、`term_output` 未知游标 `CURSOR_UNKNOWN`、`term_state` 报告 `persistent.mode` 与 `notes`、`term_session` 的 open/list/send/signal/close 端到端；宿主有 code 的拒绝保留 code，无 code 映射 `TERMINAL_OPERATION_FAILED`；已中止调用在宿主操作前抛 `ABORTED`，进行中的 send 在宿主操作 settle 后抛 `ABORTED`；无 terminals 时不注册 `term_session`；`enableSessions: 'always'` 且无 terminals 时 `apply()` 抛错（fail-loud）。
- **V3-8 机制级基线**（`scratch/perf-baseline.mjs`，fake executor，每次 200 次调用，不含宿主 IPC）：快照 persist run（routed）mean 0.010ms / p50 0.007ms / p95 0.013ms；快照 reset mean 0.001ms；`term_run` 一次性执行 mean 0.011ms / p50 0.007ms / p95 0.020ms；`term_state` mean 0.005ms；每次 persist 恰好 1 次 `shell.execute`（与 `tests/snapshot.test.js` 的 V4-4 断言一致）。真机 PTY 计时沿用 A/B1 的 736–740ms / 2268ms。
- **客户端模块加载**（`scratch/bundle-probe.mjs`，Playwright headless Chrome）：加载 `client.js`（模块 id `dsh-graceful-terminal`，`inject: ['slots','locale']`）并调用 `apply`，断言 4 项注册：locale `gracefulTerminal`、`tool.call.toolview` 的 `term_run`、`conversation.session.panel.section` 的 `graceful-terminal.status`（order 310）、`sessionPanelActivities` 的 `graceful-terminal`（order 320），以及 2 个 disposer 可调用；`scripts/verify-card.mjs` 7 项 PASS 覆盖卡片与面板渲染文案。
- **未做项**：真实 GUI 目视与刷新重放、真机 HMR 禁用/启用、真机重启后工具表对比、真机审批弹窗、真机停止按钮；原因与替代验证见 [VALIDATION.md](VALIDATION.md)。
- **验证**：`node --test "tests/*.test.js"` 143/143 通过；`node scripts/verify-card.mjs` 7 项 PASS。
- **清单修正**：`package.json` 删除重复的 `description` 键（保留一条英文描述，与仓库根 `package.json` 一致；中文展示由 `locale/zh.json` 提供）。`private: true` 保留，未改发布可见性。

## 14. V6 实现记录（交互化引导 + SSH 凭据指引，0.2.0）

- **S1 提示段**（`src/index.js`）：新增 `graceful-terminal.interactive`（order 1070）与 `graceful-terminal.credentials`（order 1080），`SHARED_GUIDE_TEXT` 追加第三句「Once an interactive flow starts, keep it in one session instead of rewriting it as a new one-off script.」。`enableSessions === 'never'` 时 interactive 段改用 `INTERACTIVE_PERSIST_TEXT`，只提 `term_run` + `persist: true`，不提 `term_session`。`guide: false` 时三段都不注册。
- **S2 可复用摘要**（`src/tools.js`、`src/render.js`、`src/contract.js`）：`term_state` 输出新增 `reusable`（`persistent_shell`、`terminal_sessions`、`note`），按同一份 `persistent`/`terminals` 事实派生；`status_meta.reusable` 同步投影，schema 仍为 1（新增可选字段）。`persistent.mode === 'interactive'` 的 shell 超时即重置，因此不计为可复用。
- **S3 工具描述**（`src/sessions.js`）：`term_session` 描述补充「ssh 用系统登录通道，不要把密码当 text」。
- **S5 文档**：README「已知限制」与 `docs/DETAIL.md`/`DETAIL.zh.md` 补凭据边界；README 结构化结果字段补 `term_state.reusable`。
- **版本**：`package.json` 升到 `0.2.0`；发布流程复用 `.github/workflows/publish.yml`（tag 触发）。
- **验证**：`node --test "tests/*.test.js"` 146/146 通过（新增 interactive/credentials 段落测试与 `reusable` 契约测试，更新 section 计数到 4）；`node scripts/verify-card.mjs` 7 项 PASS；`npm pack --dry-run` 31 文件、78.0 kB。

## 15. 0.2.1 修正：工具输出 schema 关键字

`term_state` 输出 schema 的 `reusable.terminal_sessions` 一度写成 `{ type: 'integer', minimum: 0 }`。宿主只接受 `type`/`oneOf`/`properties`/`required`/`additionalProperties`/`items`/`enum`/`const` 再加 `description`/`title`/`default`/`examples` 注解（`deepseek-harness/packages/core/tools/src/json-schema.ts`），`minimum` 会让安装时报 `schema.properties.reusable.properties.terminal_sessions.minimum is not a supported keyword`，因此改为 `{ type: 'integer' }`。

- 全量扫描：用 `tests/helpers/host-env.js` 组合安装后遍历 `term_run`/`term_output`/`term_state`/`term_session` 的 `parameters` 与 `output.schema`，没有任何取值约束关键字（`scratch/check-schema-subset.mjs`）。
- 回归测试：`tests/composition.test.js` 在组合测试中断言 `term_state.reusable` 的初始值（`persistent_shell: null`、`terminal_sessions: 0`、note 文本）。
- 版本：`0.2.1`（发布包装修复，不改变行为）。
