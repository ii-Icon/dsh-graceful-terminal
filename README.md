# 更优雅的终端（Graceful Terminal）

DeepSeek Harness 插件：让 Agent 以更少、更准的调用使用终端命令行——一次性命令、内联脚本、跨调用持久 shell、交互式终端会话，全部返回结构化结果。

## 它解决什么

Agent 用 shell 时常见的几个问题，这个插件分别给出处理：

- **状态不保留**：一次性 shell 每条命令都是新会话；持久 shell 又「全有或全无」。→ `term_run(persist: true)` 按 Agent 保留一个持久 shell，`cd` 与导出变量跨调用保留；超时、取消、shell 退出时自动重置并明确标注。
- **输出靠猜**：退出码、超时、截断、沙箱拒绝混在原始文本里。→ `term_run` 返回结构化字段（`ok`/`exit_code`/`signal`/`timed_out`/`killed`/`duration_ms`/`cwd`、截断游标、沙箱事实）。
- **长输出要翻文件**：截断后只能自己找 spill 文件或猜分页。→ 结果带 `cursor`，`term_output` 按游标续读下一页。
- **脚本文件爆炸**：模型处理数据时习惯先 `write` 一个一次性 `.py` 再执行。→ `term_run(language: "python" | "node", script)` 直接把脚本经 stdin 交给解释器，不落盘。
- **交互终端门槛高**：6 个实验性 `terminal_*` 工具、两套心智模型。→ `term_session` 用单一工具按 `action` 封装 `open`/`send`/`read`/`signal`/`close`/`list`。
- **配置分散**：超时、分页、指引、隐藏工具散落在各包。→ 插件 `Config` 集中所有偏好，并提供 `preset` 一行起点；与宿主 shell 共存时用一段系统提示固定分工（见「已知限制」）。

## 安装

前提：Node.js 与 pnpm（或 npm）。插件以源码目录形式安装。

```sh
# 1. 构建产物（lib/ 不进 git，安装前必须先构建）
node scripts/build.mjs

# 2. 用 DSH 安装到 profile（推荐，不要手写 profile 的 package.json / cordis.patch.yml）
dsh plugin --profile <profile-name> add <插件目录绝对路径>
```

也可以从本仓库克隆后安装：`git clone https://github.com/ii-Icon/dsh-graceful-terminal.git`，进入目录构建，再按第 2 步安装。

安装后在 DSH 的插件页可见「更优雅的终端」，可配置项在插件详情页编辑（由宿主持久化）。

## 启用步骤（持久 shell / term_session 所需的终端服务）

`term_session` 和 `term_run(persist: true)` 依赖宿主 `ctx.terminals`。当前 Desktop 默认组合没有挂载终端服务：插件本身的安装与 `term_run`/`term_output`/`term_state` 无需任何操作，这两项能力在未挂载时自动不注册，`term_state.persistent.enabled` 为 `false`。

启用方式（Windows Desktop profile 为例，profile 目录 `%USERPROFILE%\.dsh\profiles\<profile-name>`）：

1. **启用终端 bundle**：Desktop 安装内已带 `@deepseek-ai/dsh-experimental-terminal-bundle`（默认关闭、不在插件页显示）。推荐通过 `plugin_manager` 的 `set_bundle`（`target: "@deepseek-ai/dsh-experimental-terminal-bundle"`, `enabled: true`）；工具拒绝或列表不可见时，退出 Desktop 后执行 `dsh plugin --profile <name> add @deepseek-ai/dsh-experimental-terminal-bundle`，或手工在 profile `package.json` 的 `dsh.profile.bundles` 数组加入该包名并**完全退出并重启 Desktop**（仅重载插件不会重新组合补丁层）。该 bundle 提供 `ctx.terminals`、侧栏终端与 `terminal_*` 工具。
   - 需要自定义时，后续层（profile `cordis.patch.yml` 或 `--patch` overlay）可按 id 覆盖 `optional-terminal-registry`/`optional-terminal-panel`/`optional-tool-terminal` 的 `config`（**整体替换，不深合并**，必须重述全部字段）。

2. **（必需）共享 `terminals` 隔离域**：终端 bundle 把 `@deepseek-ai/dsh-terminal` 放在 `isolate: { terminals: true }` 的组里（Cordis LocalRealm，只对组内子插件可见）。本插件是 profile 顶层条目，看不到组内的 `ctx.terminals`：`term_session` 不会注册、`term_run(persist: true)` 直接失败。修复是让两者使用同一个**字符串** isolate 标签（GlobalRealm，同标签即同一隔离域）：

   ```yaml
   # profile cordis.patch.yml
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

   等价替代：用 patch 的 `insert` 把 `dsh-graceful-terminal` 插入 `optional-persistent-terminals` 组，并把顶层 `graceful-terminal` 条目 `disabled: true`（组内子条目继承组 isolate 域）。

3. **配置预设（可选）**：`preset` 是配置的一行起点，显式写出的字段会覆盖预设值：

   | 预设 | 内容 |
   |---|---|
   | `compat` | 不隐藏宿主 `bash`/`pwsh`、`enablePersistent: true`、`persistentMode: "auto"`（默认，等同不写 `preset`） |
   | `conservative` | `enablePersistent: false`、`enableSessions: "auto"`（只保留一次性工具与会话工具） |
   | `standard` | `enablePersistent: true`、`enableSessions: "auto"`、隐藏 `bash`/`pwsh`（只保留 `term_*` 一套入口） |
   | `full` | `enablePersistent: true`、`enableSessions: "always"`、`disableHostTools: ["bash", "pwsh"]`、`persistentMode: "pty"`（要求终端服务必须挂载） |

   同 id 行可写 `config` 覆盖任意字段（未写的字段用默认值，不是继承旧值）：

   ```yaml
   - id: graceful-terminal
     name: dsh-graceful-terminal
     config:
       preset: full
       pageSizeBytes: 32768
   ```

   - `persistentMode`：`auto`（默认，有 `ctx.terminals` 且后端匹配时用 PTY，否则用快照模式）、`pty`、`snapshot`（无终端服务时也能跨调用保留 cwd 与导出变量，无交互能力）。
   - `persistentPreference`：`snapshot`（默认，快照优先；普通命令走快照快速路径，函数/alias/`source`/交互程序自动路由到 PTY 并从快照状态播种）、`pty`（全部走 PTY，`preset: full` 默认）、`off`（保持原有行为，由 `persistentMode` 决定）。

4. **建议的方言配置**：终端后端 `@deepseek-ai/dsh-terminal-bash` 的 `shellDialect` 默认恒为 `bash`（Windows 也如此）。若在 Windows 上希望持久 shell 用 pwsh，需在同一补丁层覆盖 `optional-terminal-registry` 的 `config`。`optional-terminal-panel` 的 `preferredShells` 影响侧栏终端的壳选择，与 `term_session`/持久 shell 的 `shell` 后端方言不是同一件事。仅当两者一致时，插件的 pwsh 包装才与后端一致。

5. **验证**：**完全退出并重启 Desktop**（仅重载插件不行）后新建会话，`term_state` 的 `terminals` 非空、`persistent.enabled` 为 `true`；`term_session(action: "list")` 应返回列表；`term_run(description, command: "cd ...", persist: true)` 后再一次 `persist: true` 的 `term_run` 应保留 cwd。若未生效：确认 profile 是 Desktop 实际加载的那个、两处 `isolate.terminals` 写的是同一标签、插件目录已 `node scripts/build.mjs` 且由 `plugin_manager` 安装/启用到该 profile。

> 隔离域共享是必要的：否则启用终端 bundle 后 `term_session` 与 `persist: true` 仍不可用。

## 工具一览

| 工具 | 说明 |
|---|---|
| `term_run` | 执行一条命令或一段脚本，返回结构化结果；支持 `language`（`shell`/`python`/`node`）、`command`/`script`、`workdir`、`timeout`、`on_timeout`（`promote`/`kill`）、`max_bytes`、`stdin`（仅 shell）；`enablePersistent: true` 时另有 `persist`（跨调用保留 `cd` 与导出变量）；组合有沙箱执行器时另有 `sandbox_permissions` + `justification`（一次性同轮升级，需用户审批，见下） |
| `term_output` | 用 `cursor` 续读截断输出的一页 |
| `term_state` | 返回当前 Agent 的 shell 方言、session cwd、后台 job、终端会话摘要、环境变量名清单（`env.dsh`/`env.session`），以及只读的 `status_meta`（`schema: 1`，供 Web 终端状态面板显示：`shell`/`session_cwd`/`persistent`/`jobs`/`terminals`/`env`/最近一次 `term_run` 的 `run` 徽标） |
| `term_session` | 持久终端会话的单一入口（`action` 分派）：`open`（`type`/`name`/`cwd`）、`send`（`sessionId`/`text`/`submit`）、`read`（`sessionId`/`offset`/`count`）、`signal`（`sessionId`/`signal`）、`close`（`sessionId`）、`list`；在宿主 `ctx.terminals` 服务可用时出现（`ctx.inject`，服务晚挂载也会补注册） |

指引 section 会告诉模型何时用 `term_run`/`term_output`/`term_state`、如何解读非零退出与沙箱拒绝，并明确「数据处理/解析/计算用 `term_run(language: "python", script)`，不要写一次性 `.py` 文件」。

## 持久 shell 模式对照

`enablePersistent: true`（默认开启）时 `term_run(persist: true)` 由 `persistentMode` 决定实现：`auto`（默认）在组合有 `ctx.terminals` 且后端匹配时用 PTY，否则退化为快照模式；也可显式指定 `pty` 或 `snapshot`。

| 能力 | PTY 模式（`mode: "pty"`） | 快照模式（`mode: "snapshot"`） |
|---|---|---|
| 跨调用保留 cwd | 是 | 是 |
| 跨调用保留导出变量 | 是 | 是（仅相对宿主进程基线变化的条目） |
| 跨调用保留函数 / alias | 是 | 否（结果 `notes` 提示；需 PTY 模式） |
| 交互程序（REPL、密码提示） | 是（交互提示时保留 shell，建议改用 `term_session`） | 否（结果提示改用 `term_session`） |
| `run_in_background` 组合 | 是（`runBackground`：注册后台作业，轮询屏幕结束标记后提交 cwd） | 是（`runBackground`：一次性执行器 + `jobs.start`，完成后从输出提交快照） |
| `language: "python"\|"node"` 脚本组合 | 是（`runScript`：`persistentScriptCommand` 把脚本嵌进一行命令在当前持久 shell 中执行，cwd/导出变量跨调用保留；退出码取解释器自身状态） | 是（`runScript`：脚本 prologue 经报告行包裹） |
| 超时 / 取消 / 退出重置 | 关闭 PTY 并标 `reset: true` | 丢弃快照并标 `reset: true` |
| 依赖 | `ctx.terminals` + 匹配后端 | 仅 `ctx.shell` |
| 首条延迟 | 约 0.7–2.3s（屏幕轮询） | 单次一次性执行器调用（无轮询） |

**自动路由（`persistentPreference: "snapshot"` 默认）**：组合同时有 `ctx.terminals` 与 `ctx.shell` 时，`term_run(persist: true)` 的普通命令（`echo`、`cd`、`export`）仍走快照快速路径（每次一次 `shell.execute`）；遇到快照无法承载的命令——函数/alias 定义（`f() {}`、`alias ll=...`）、`source`/`.`、交互程序（`read`/`select`/`vim`/`ssh` 等）或 `sudo`/`doas`——自动路由到 PTY 持久 shell，并在首次路由前用快照的 cwd 与导出变量播种 PTY shell，结果为 `routed to the PTY persistent shell (原因)` 带 `note`；此后该 Agent 的默认后端为 PTY，脚本与后台命令沿用。`persistentPreference: "pty"` 全部走 PTY；`"off"` 保持原有行为，由 `persistentMode` 决定。`term_state.persistent.mode` 报告 Agent 当前默认后端。

持久 shell 细节：`persist` 仅用于 `language: "shell"` 的前景调用（与脚本、`run_in_background`、`stdin` 互斥）；后端默认 `shell`（`terminalBackendType` 可选其它已注册类型）；pwsh 下初始化发 `$ProgressPreference = 'SilentlyContinue'`，命令经单行 `Invoke-Expression` 包装、剥离回显、退出码取 `$LASTEXITCODE`。持久 shell 后端方言取自宿主 `shell` 服务的 `program.dialect`。

## 结构化结果字段

`term_run` 结果按 `kind` 分成三组字段集（`foreground`/`promoted`/`background`），每个分支 `additionalProperties: false`；`ok` 是派生字段（`exit_code === 0 && signal === null && !timed_out && !killed`）；`mode`（`"pty" | "snapshot"`）只在 `persistent: true` 的结果上出现；`routed: true` + `routed_reason` 只在命令被自动路由到 PTY 时出现（`note` 仍保留同义前缀供纯文本渲染）。`term_session` 结果原样转发宿主 `terminal_*` 字段，不重命名。`status_meta.schema`/`presentMeta.schema` 版本化为 `1`，客户端只读该版本；`term_state.reusable` 给出可复用的持久 shell 会话 id、打开的终端会话数与一句说明，让模型在开始新连接前先看到会话里已有的状态。

## 配置项一览

| 字段 | 默认 | 说明 |
|---|---|---|
| `preset` | `compat` | 一行起点：`compat` / `conservative` / `standard` / `full`，显式字段覆盖预设值 |
| `enablePersistent` | `true` | 是否启用持久 shell（`term_run(persist: true)`） |
| `persistentMode` | `auto` | `auto` / `pty` / `snapshot` |
| `persistentPreference` | `snapshot` | `snapshot`（默认）/ `pty` / `off` |
| `terminalBackendType` | `shell` | 持久 shell 使用的终端后端类型 |
| `enableSessions` | `auto` | `auto` / `always` / `never`：`term_session` 的注册条件 |
| `disableHostTools` | `[]` | 逐名隐藏宿主工具（`standard`/`full` 隐藏 `bash`/`pwsh`） |
| `pageSizeBytes` | 65536 | `term_run` 输出分页大小 |
| `maxBytes` | 1048576 | 单次输出上限 |
| `defaultTimeoutMs` | 120000 | 默认超时 |
| `pythonPath` / `nodePath` | PATH 上的 `python`/`node` | 脚本解释器路径 |

完整字段与取值以插件 `Config`（`src/config.js`）为准；插件详情页的配置入口可修改由宿主持久化的项。

## 界面

- `term_run` 结果渲染为终端卡片：前景命令 + 输出、输入输出块、展开/复制/查看调用、截断/超时/退出码/持久 shell 徽标。
- 会话面板注册只读「终端状态」面板（`graceful-terminal.status`），镜像 `term_state.status_meta` 的持久 shell/后台任务/终端会话。
- 文案随 locale（`en`/`zh`）切换。

## 已知限制

- 运行期不依赖任何宿主 `@deepseek-ai/*` 包（错误类与 Config 校验自带），但 `term_session` 与持久 shell 依赖宿主 `ctx.terminals`，需按「启用步骤」启用终端 bundle。
- 不修改宿主的沙箱、审批、`ctx.shell`/`ctx.terminals`/`ctx.jobs` 语义，也不接管用户手动终端。
- `sandbox_permissions` 与宿主 `dsh-tool-bash` 同规则：只在执行器声明默认沙箱模式（`shell.sandboxMode`）时出现在 `term_run` schema 中；同模式不审批直接放行，更宽模式需 `approval.request` 返回 `allowed-once`（`rejected`/`cancelled`/`unavailable` 都失败且不启动进程）；批准后的模式仅用于本次调用，不改变会话常驻策略。
- 与宿主 `bash`/`pwsh` 共存时，两者能力重叠，模型可能转向只走宿主工具、几乎不再调用 `term_run`。插件在 `disableHostTools` 为空时会追加一段系统提示，明确分工：普通一次性命令用宿主 shell，需要内联脚本/分页输出/`persist`/结构化结果时才用 `term_run`。只保留一套入口更稳定：`preset: standard`（或 `full`）隐藏宿主 `bash`/`pwsh`，指引也随卸载/重载自动撤回。
- 后台 job 受宿主并发上限约束（同一 Agent 最多 10 个 `running`/`stopping` job）：占满后 `run_in_background` 以 `JOB_LIMIT_REACHED` 失败；默认 `on_timeout: "promote"` 的前景调用在 job 占满时降级为 `on_timeout: "kill"` 的普通前景执行并在结果 note 中说明；`on_timeout: "kill"` 不注册 job、不受影响。
- 脚本解释器默认取 PATH 上的 `python`/`node`（Windows 上 `python` 可能是旧版 PATH 项），可用 `pythonPath`/`nodePath` 指定；探针失败返回 `SCRIPT_RUNTIME_UNAVAILABLE`，不回退 shell。
- 持久 shell 已声明的变量名未在 `term_state` 单独列出；`dsh-terminal-bash` 的 `shellDialect` 默认恒为 `bash`（Windows 也如此），若后端未显式配置 `pwsh` 而插件按平台推断为 `pwsh`，两者方言会不一致。
- 默认不隐藏宿主工具（`disableHostTools` 默认 `[]`）；要只保留 `term_*` 一套入口用 `preset: standard` 或 `preset: full`，它们通过 `agent.ctx.tools.restrict({ deny: [name] })` 逐名隐藏 `bash`/`pwsh`（只在工具存在时生效，`tools/change` 时重试）。
- 远程登录（如 `ssh`）的凭据由宿主的登录通道提供，插件不接收、不保存、不转发密码：用 ssh-agent、ControlMaster、`sshpass -f` 或 `plink -pwfile` 让登录自动完成，不要把密码作为 `term_session` 的 `text` 发送。一次远端命令用 `term_run` 执行 `ssh host <command>`，需要持续交互的远端 shell 用 `term_session` 打开 `ssh host` 并复用同一连接。
- 安装前先 `node scripts/build.mjs` 生成 `lib/`（不进 git）。

## 开发

```sh
node scripts/build.mjs            # 构建 lib/
node --test "tests/*.test.js"     # 运行测试
node scripts/verify-card.mjs      # 卡片渲染断言（机制级，不需要真实 GUI）
```

测试覆盖工具注册、参数校验、持久 shell 重置语义、快照/PTY 路由、卡片渲染与状态面板结构。

支持的运行环境：Node.js 22、24、26（ESM）。`main` 已修复 0.2.1 在 Linux CI 上的 PTY 超时测试（宿主的等待可能永不落地，运行现在以自己的截止时间结束等待）；该修复随下一个版本发布，0.2.1 的使用不受影响（只涉及超时路径的稳健性）。

## 许可证

MIT，见 [LICENSE](LICENSE)。