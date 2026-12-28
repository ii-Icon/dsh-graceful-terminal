# 更优雅的终端（Graceful Terminal）

> 状态：V1 已实现（`src/` → `lib/`，`node scripts/build.mjs` 构建；`node --test "tests/*.test.js"` 运行测试）。实现备注见 [IMPLEMENTATION-NOTES.md](IMPLEMENTATION-NOTES.md)。

DeepSeek Harness 插件：让 Agent 以更少、更准的调用使用终端命令行。

- 包名：`dsh-graceful-terminal`
- 显示名：`更优雅的终端` / `Graceful terminal`
- 开发规范：[IMPLEMENTATION-NOTES.md](IMPLEMENTATION-NOTES.md)（目录、构建、安装约束与验证）与 [DESIGN.md](DESIGN.md)（设计、配置与里程碑）

## 文档

| 文件 | 内容 |
|---|---|
| [DESIGN.md](DESIGN.md) | 背景、DSH 终端现状与痛点分析、解决方案、能力分层、数据流、痛点解决效果对比表、配置、风险、里程碑与已决问题 |
| [V1-SPEC.md](V1-SPEC.md) | V1 工具规格：`term_run`、`term_output`、`term_state`、指引 section、Config、测试清单、实现前待核对项 |
| [IMPLEMENTATION-NOTES.md](IMPLEMENTATION-NOTES.md) | 当前状态、目录约定、构建方式、安装约束、与规格的差异、真实宿主验证记录、风险 |

## 快速了解

**痛点**（详见 [DESIGN.md](DESIGN.md) §1.1）：

- 一次性 shell 每次全新，状态不保留；持久 shell 又"全有或全无"，出错即重置。
- 输出是原始文本，退出码、超时、截断、沙箱拒绝混在一起，模型要自己猜。
- 会话状态（cwd、活跃 job、终端会话）只能靠模型记忆。
- 长输出被截尾后需要模型自己找 spill 文件或猜分页。
- DSH 工具没有免文件的脚本执行入口，模型执行数据处理/解析/计算时习惯先 `write` 一个一次性 `.py` 再 `bash python script.py`，命令越多一次性脚本文件越多，极大降低任务效率。
- 交互型终端是 6 个实验性工具，门槛高；后台 job 与终端会话两套心智模型。
- 可调参数散落在执行器与工具包中，用户无法统一"终端偏好"。

**方案**（详见 [DESIGN.md](DESIGN.md) §3）：

- `term_run`：沿用宿主 `ctx.shell` 的一次性执行，但返回**结构化结果**（退出码/信号/超时/耗时/cwd/截断游标/沙箱拒绝/后台 job id）；并支持 `language: "python" | "node"` + `script` 直接执行多行脚本（bash 经 stdin，pwsh 嵌入单引号 here-string 后管道给解释器，均不落盘），不必先写 `.py` 文件。
- `term_output`：按游标读取被截断输出的下一页，不必打开 spill 文件。
- `term_state`：按 Agent 隔离的终端状态摘要（方言、cwd、活跃 job 与终端会话、已注入 `DSH_*` 变量名与最近一次快照的变量名，只列名不列值）。
- 宿主工具共存（V3 M4 起）：默认不隐藏宿主一次性 `bash`/`pwsh`（`disableHostTools` 默认 `[]`），模型可以同时使用原生工具与 `term_*`；想只保留 `term_*` 一套入口时用 `preset: standard` 或 `preset: full`（两者都隐藏 `bash`/`pwsh`）。
- 指引 section：告诉模型何时用 `term_run`/`term_output`/`term_state`，如何解读非零退出与沙箱拒绝，并明确"数据处理/解析/计算用 `term_run(language: "python", script)`，不要写一次性 `.py` 文件"。
- `term_session`：单一工具按 `action`（`open`/`send`/`read`/`signal`/`close`/`list`）封装宿主 `ctx.terminals` 的 6 个 `terminal_*` 能力（参数原样转发、结果保持宿主字段、失败映射为带 `code` 的 `HarnessError`）；通过 `ctx.inject(['terminals'], …)` 在终端服务可用时注册（服务晚于插件加载挂载也会补注册，服务卸载时自动移除；`enableSessions`：`auto` 默认 / `always` 要求挂载否则加载失败 / `never` 关闭），与宿主 `terminal_*` 默认共存，指引优先推荐 `term_session`。
- 持久 shell（`enablePersistent: true`，默认开启）：`term_run(persist: true)` 为每个 Agent 保留一个持久 shell。组合有 `ctx.terminals` 且后端匹配（`persistentMode: "auto"`）时用 PTY（`mode: "pty"`），否则退化为快照模式（`mode: "snapshot"`）：快照模式把 cwd 与导出变量作为环境变量附在一次性执行器上，跨调用保留（无交互能力，函数/alias 不保留）；任何超时、取消、send 失败或 shell 退出都会重置 shell 并在结果中标注 `reset: true` 与 `reset_reason`；命令停在交互提示时保留 shell、返回已打印内容并提示改用 `term_session`；`term_state` 显示 `persistent: { enabled, mode, shell }` 与只读的 `status_meta`。

## 启用步骤（持久 shell / term_session 所需的终端服务）

`term_session` 和 `term_run(persist: true)` 依赖宿主 `ctx.terminals`，而当前 Desktop 0.2.2 默认组合（`@deepseek-ai/dsh-base` + `@deepseek-ai/dsh-web-app`）**没有挂载终端服务**：插件自身的安装与 `term_run`/`term_output`/`term_state` 无需任何操作，这两项能力在未挂载时自动不注册（`enableSessions: "auto"`），`term_state.persistent.enabled` 为 `false`。

启用方式（Windows 上的 Desktop profile 为例，profile 目录为 `%USERPROFILE%\.dsh\profiles\<profile-name>`）：

1. **启用终端 bundle**：安装内已随 Desktop 带 `@deepseek-ai/dsh-experimental-terminal-bundle`（0.2.2-rc.5，默认关闭、不在插件页列表显示，见该包 README："在 profile 的 `package.json` 的 `dsh.profile.bundles` 加入 `@deepseek-ai/dsh-experimental-terminal-bundle`；重启该 profile 生效"）。它插入隔离的终端组，注册 `@deepseek-ai/dsh-terminal`（提供 `ctx.terminals`）、`@deepseek-ai/dsh-terminal-panel`（侧栏终端 + `shell` 后端；Windows 上优先 `pwsh` 再 `powershell`）与 `@deepseek-ai/dsh-tool-terminal`（6 个 `terminal_*` 工具）。
   - 推荐通过 DSH 自身工具/CLI 修改 profile 选择（不要手写 profile 的 `cordis.patch.yml`）：`plugin_manager` 的 `set_bundle`（`target: "@deepseek-ai/dsh-experimental-terminal-bundle"`, `enabled: true`；该 bundle 被插件管理器 `HIDDEN_BUNDLES` 隐藏于列表/详情，若工具拒绝或列表不可见，再按下方手工方式）；或退出 Desktop 后执行 `dsh plugin --profile <name> add @deepseek-ai/dsh-experimental-terminal-bundle`（Desktop profile 由 Electron 独占，运行中 `--dump-config`/管理命令会被拒绝）。
   - 手工等效方式：编辑 `%USERPROFILE%\.dsh\profiles\<name>\package.json` 的 `dsh.profile.bundles`，在数组中加入 `"@deepseek-ai/dsh-experimental-terminal-bundle"`，保存后**完全退出并重启 Desktop**（仅重载插件不会重新组合补丁层）。
   - 关闭：从 `dsh.profile.bundles` 移除该项并重启；不影响已安装的插件包。
   - 需要自定义时，后续层（profile `cordis.patch.yml` 或 `--patch` overlay）可按 id 覆盖 `optional-terminal-registry`/`optional-terminal-panel`/`optional-tool-terminal` 的 `config`（**整体替换，不深合并**；必须重述全部字段）。

2. **配置预设（可选）**：`preset` 是配置的一行起点，显式写出的字段会覆盖预设值（预设名：`compat` / `conservative` / `standard` / `full`）。
   - `compat`：不隐藏宿主 `bash`/`pwsh`、`enablePersistent: true`、`persistentMode: "auto"`（默认，等同不写 `preset`；与原生终端工具共存优先）。
   - `conservative`：`enablePersistent: false`、`enableSessions: "auto"`（只保留一次性工具与会话工具）。
   - `standard`：`enablePersistent: true`、`enableSessions: "auto"`、隐藏 `bash`/`pwsh`（只保留 `term_*` 一套入口）。
   - `full`：`enablePersistent: true`、`enableSessions: "always"`、`disableHostTools: ["bash", "pwsh"]`、`persistentMode: "pty"`（要求终端服务必须挂载）。
   - `persistentMode`：`auto`（默认，有 `ctx.terminals` 且后端匹配时用 PTY，否则用快照模式）、`pty`、`snapshot`（无终端服务时也能跨调用保留 cwd 与导出变量，无交互能力）。
   - `persistentPreference`（V5）：`snapshot`（默认，快照优先；普通命令走快照快速路径，函数/alias/`source`/交互程序自动路由到 PTY 并从快照状态播种）、`pty`（全部走 PTY，`preset: full` 默认）、`off`（保持 V4 行为，由 `persistentMode` 决定）。
   ```yaml
   - id: graceful-terminal
     name: dsh-graceful-terminal
     config:
       preset: full
       pageSizeBytes: 32768
   ```
   例如 `preset: conservative` 或显式写 `enablePersistent: false` 可关闭持久 shell。`enablePersistent` 默认是 `true`；若组合未挂载 `ctx.terminals`，插件仍正常加载，`persist: true` 调用返回带 `code` 的错误并提示挂载终端服务。profile（或 `--patch` overlay）的同 id 行可写 `config`，例如：
     ```yaml
     - id: graceful-terminal
       name: dsh-graceful-terminal
       config:
         enablePersistent: true
     ```
     注意 `id` 必须与插件 `cordis.patch.yml` 中的行 `id`（`graceful-terminal`）一致，且 config 整体替换、需写全所有要改的字段（未写的字段用默认值，不是继承旧值）。
   - 或在插件详情页的配置入口（slot `plugins.bundle.config`）修改（若该 profile 的插件 UI 显示了可编辑项），由宿主持久化。
   `enablePersistent` 为 `true` 时：
   - `term_run` 增加 `persist` 参数（仅 `language: "shell"` 的前景调用可用；与脚本、`run_in_background`、`stdin` 互斥）；每 Agent 一个持久 shell，使用的 `ctx.terminals` 后端由 `terminalBackendType` 配置（默认 `shell`，必须是已注册后端）；`cd` 与导出变量跨调用保留（同一 shell 内的变量不保证导出到宿主环境）。
   - 遇到超时、取消、send 失败或 shell 退出，插件重置持久 shell，并在结果中带 `reset: true` 与 `reset_reason`；命令停在交互提示时保留 shell、返回已打印内容并提示改用 `term_session`。
   - `term_state` 显示 `persistent: { enabled, shell }`。
   - 持久 shell 后端方言取自宿主 `shell` 服务的 `program.dialect`（Windows 若宿主用 bash 则用 bash）；pwsh 下初始化改发 `$ProgressPreference = 'SilentlyContinue'` 并以单行 `Invoke-Expression` 包装命令、剥离回显、退出码取 `$LASTEXITCODE`。

3. **建议的方言配置**：终端后端 `@deepseek-ai/dsh-terminal-bash` 的 `shellDialect` 默认恒为 `bash`（Windows 也如此）。若在 Windows 上希望持久 shell 用 pwsh，需在同一补丁层覆盖 `optional-terminal-registry` 的 `config`。`optional-terminal-panel` 的 `preferredShells` 影响侧栏终端的壳选择，与 `term_session`/持久 shell 的 `shell` 后端方言不是同一件事。建议用 profile 的 `cordis.patch.yml` 在组内按 id 覆盖（或在 `--patch` overlay 中）；仅当两者一致时，插件的 pwsh 包装才与后端一致。

4. **（必需）与隔离的终端组共享 `terminals` 隔离域**：`@deepseek-ai/dsh-experimental-terminal-bundle` 把 `@deepseek-ai/dsh-terminal`（提供 `ctx.terminals`）插在一个 `isolate: { terminals: true }` 的组里（Cordis 的 LocalRealm，只对组内子插件可见）。`dsh-graceful-terminal` 是 profile 顶层的独立条目（组外），所以看不到组的 `ctx.terminals`：`term_session` 不会注册、`term_run(persist: true)` 直接失败。修复是在 profile `cordis.patch.yml`（patch 层的目标 id 已存在时，覆盖可写任意字段）让两者使用同一个**字符串** isolate 标签（Cordis 的 GlobalRealm，同标签即同一隔离域；组外其他插件仍看不到）：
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
   等价替代：用 patch 的 `insert` 把 `dsh-graceful-terminal` 插入 `optional-persistent-terminals` 组，并把顶层 `graceful-terminal` 条目 `disabled: true`（组内子条目继承组 isolate 域）。

5. **验证**：**完全退出并重启 Desktop**（不重载插件不行）后新建会话，`term_state` 的 `terminals` 非空、`persistent.enabled` 为 `true`；调用 `term_session(action: "list")` 应返回列表；`term_run(description, command: "cd ...", persist: true)` 后再一次 `persist: true` 的 `term_run` 应保留 cwd。若未生效：确认 profile 是 Desktop 实际加载的那个、profile `cordis.patch.yml` 里两处 `isolate.terminals` 写的是同一标签、插件目录已 `node scripts/build.mjs` 且由 `plugin_manager` 安装/启用到该 profile。

> 说明：以上面 3 步的隔离域共享是必要的；否则启用终端 bundle 后 `term_session` 与 `persist: true` 仍不可用（实测，见 IMPLEMENTATION-NOTES.md）。
## 工具一览（已实现）

| 工具 | 说明 |
|---|---|
| `term_run` | 执行一条命令或一段脚本，返回结构化结果；支持 `language`（`shell`/`python`/`node`）、`command`/`script`、`workdir`、`timeout`、`on_timeout`（`promote`/`kill`）、`max_bytes`、`stdin`（仅 shell）；`enablePersistent: true` 时另有 `persist`（跨调用保留 `cd` 与导出变量）；组合有沙箱执行器时另有 `sandbox_permissions` + `justification`（一次性同轮升级，需用户审批，见下） |
| `term_output` | 用 `cursor` 续读截断输出的一页 |
| `term_state` | 返回当前 Agent 的 shell 方言、session cwd、后台 job、终端会话摘要、环境变量名清单（`env.dsh`/`env.session`），以及只读的 `status_meta`（`schema: 1`，供 Web 终端状态面板显示：`shell`/`session_cwd`/`persistent`/`jobs`/`terminals`/`env`/最近一次 `term_run` 的 `run` 徽标） |
| `term_session` | 持久终端会话的单一入口（`action` 分派）：`open`（`type`/`name`/`cwd`）、`send`（`sessionId`/`text`/`submit`）、`read`（`sessionId`/`offset`/`count`）、`signal`（`sessionId`/`signal`）、`close`（`sessionId`）、`list`；在宿主 `ctx.terminals` 服务可用时出现（`ctx.inject`，服务晚挂载也会补注册） |

## 持久 shell 模式对照（V4 M7）

`enablePersistent: true` 时 `term_run(persist: true)` 由 `persistentMode` 决定实现：`auto`（默认）在组合有 `ctx.terminals` 且后端匹配时用 PTY，否则退化为快照模式；也可显式指定 `pty` 或 `snapshot`。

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

**V5 自动路由（`persistentPreference: "snapshot"` 默认）**：组合同时有 `ctx.terminals` 与 `ctx.shell` 时，`term_run(persist: true)` 的普通命令（`echo`、`cd`、`export`）仍走快照快速路径（每次一次 `shell.execute`）；遇到快照无法承载的命令——函数/alias 定义（`f() {}`、`alias ll=...`）、`source`/`.`、交互程序（`read`/`select`/`vim`/`ssh` 等）或 `sudo`/`doas`——自动路由到 PTY 持久 shell，并在首次路由前用快照的 cwd 与导出变量播种 PTY shell，结果为 `routed to the PTY persistent shell (原因)` 带 `note`；此后该 Agent 的默认后端为 PTY，脚本与后台命令沿用。`persistentPreference: "pty"` 全部走 PTY；`"off"` 保持 V4 由 `persistentMode` 决定。`term_state.persistent.mode` 报告 Agent 当前默认后端。

## 结构化结果字段（评审结论，见 DESIGN.md §7）

`term_run` 结果按 `kind` 分成三组字段集（`foreground`/`promoted`/`background`），每个分支 `additionalProperties: false`；`ok` 是派生字段（`exit_code === 0 && signal === null && !timed_out && !killed`）；`mode`（`"pty" | "snapshot"`）只在 `persistent: true` 的结果上出现；`routed: true` + `routed_reason` 只在命令被自动路由到 PTY 时出现（`note` 仍保留同义前缀供纯文本渲染）。`term_session` 结果原样转发宿主 `terminal_*` 字段，不重命名。`status_meta.schema`/`presentMeta.schema` 版本化为 `1`，客户端只读该版本。
| `term_state.persistent.mode` / `status_meta.persistent.mode` / `presentMeta.mode` | `pty` | `snapshot` |

## 痛点的解决效果（V1 当前实现）

逐条的当前实现行为、验证依据与剩余边界见 [DESIGN.md](DESIGN.md) §3.3 的「痛点解决效果」表；真实会话实测输出见 [IMPLEMENTATION-NOTES.md](IMPLEMENTATION-NOTES.md) §8。按 Desktop 0.2.2-rc.5 实测汇总：

| 痛点 | 状态 | 说明 |
|---|---|---|
| A2 输出靠猜 | 已解决 | `term_run` 返回结构化字段并渲染紧凑首行；`node -e "process.exit(3)"` 显示 `failed exit code 3` |
| A5 长输出不友好 | 已解决 | 截断结果带 `cursor`/`spill_path`，`term_output` 按游标续读（实测 16/16/18 字节三页），未知游标 `CURSOR_UNKNOWN` |
| A11 脚本文件爆炸 | 已解决 | `term_run(language: "python" \| "node", script)` 免落盘执行（bash 经 stdin，pwsh 用 here-string），运行不新增 `.py` 文件；指引禁止写一次性 `.py` |
| C2 工具名冲突 | 已解决 | 默认逐名隐藏宿主 `bash`/`pwsh`，工具表只出现 `term_*`；`disableHostTools: []` 恢复共存（单测覆盖；真机切换需改 profile 配置并重启 Desktop，未实测） |
| A3 状态靠记 | 部分解决 | `term_state` 提供方言、session cwd、jobs、terminals 与 `DSH_*` 变量名（只列名）；`env.dsh` 依赖宿主 `shellEnv.list()`，缺失时回退内置 6 个名字 |
| A7 两套心智模型 | 已解决 | `run_in_background` 返回 `job_id`、读取走宿主 `job_output`；超时 `promote` 在 0.2.2 上同样转成后台 job（不杀进程，返回 `job_id`，完成后有系统通知） |
| A8 平台方言 | 部分解决 | 方言取宿主执行器并回显，pwsh 退出码与 stdin 差异已修正；不翻译命令文本 |
| A10 提示词臃肿 | 部分解决 | 精简指引 section（order 1050，6 行 550 字符静态文本）与工具/参数描述；模型是否因此更准确选择工具未在真实会话实测 |
| B1/B4 界面与重放 | 部分解决 | `presentationMeta` 白名单跟随结构化字段，并新增 `headline` 与 `truncated`（M3：退出码、耗时、截断徽标数据）；`client.js` 经 `tool.call.toolview` key 为 `term_run` 渲染终端卡片（前景命令 + 输出、输入输出块、展开/复制/查看调用、截断/超时/退出码/持久 shell 徽标），宿主 `presentResult` 对前景返回 `terminal` 卡片；`conversation.session.panel.section` 注册只读「终端状态」面板（`id: graceful-terminal.status`，order 310），`sessionPanelActivities` 注册 `graceful-terminal` 活动（order 320）镜像 `term_state.status_meta` 的持久 shell/后台任务/终端会话；Web 端真实渲染待人工目视验证（单测用假 React 校验结构与 locale 字典），见 VALIDATION.md D（`node scripts/verify-card.mjs` 渲染断言 4/4 + 状态面板 zh/en/空态 通过，GUI 目视待人工） |
| C1 配置分散 | 部分解决 | 插件 `Config` 集中超时/分页/指引/隐藏工具/解释器路径/会话/持久 shell 开关等偏好，并新增 `preset`（`conservative`/`standard`/`full`）作为一行起点，显式字段覆盖预设；不覆写执行器配置 |
| A6 交互门槛高 | 部分解决 | `term_session(action)` 单一工具把 6 个 `terminal_*` 收敛为一个入口（参数/结果保持宿主字段，失败映射为带 `code` 的 `HarnessError`）；在宿主 `ctx.terminals` 服务可用时出现（`enableSessions: "auto"`，经 `ctx.inject` 等待服务挂载）；需启用终端服务组合（启用步骤见「启用步骤」节）；与宿主 `terminal_*` 默认共存 |
| A1 每次新 shell | 部分解决 | L2 持久 shell：`enablePersistent: true`（默认开启）时 `term_run(persist: true)` 为每个 Agent 保留一个宿主终端后端会话（默认 `shell`，`terminalBackendType` 可配），`cd` 与导出变量跨调用保留；`term_state` 显示 `persistent: { enabled, shell }`；包装命令在结束标记后打印持久 shell 的真实 cwd（`__DSH_GRACEFUL_CWD:` 行，解析时剥离，不进 stdout），结果的 `cwd` 与 `term_state.persistent.shell.cwd` 随之更新（不再等于外层 session cwd）；真机验证 `cd` 跨调用保持（`Set-Location scratch` 后 `Get-Location` 返回 `scratch`），当前 Desktop 默认组合未挂载 `ctx.terminals`（启用步骤见「启用步骤」节），无终端服务时 `persist: true` 报带 `code` 的错误；真机复测 `term_run(persist: true)` 返回 ok/exit code 0，结果 `cwd` 与 `term_state.persistent.shell.cwd` 均为 `...\scratch`，stdout 无包装行，再次 `Get-Location` 仍保持 `...\scratch`（session cwd 不变） |
| A4 持久工具语义 | 部分解决 | 超时、取消、send 失败、shell 退出都会重置持久 shell，结果标 `reset: true`/`reset_reason`/`note`；命令停在交互提示（`stdin_read`）时保留 shell、返回已打印内容并提示改用 `term_session`；完成判定以终端屏幕上的 END 标记、状态行、`__DSH_GRACEFUL_CWD:` 行与随后的提示符行为准（宿主 `promptSilenceMs` 内完成的命令会以 `stdin_read` 结算且 `viewport` 为空，仍能正确完成；半截屏幕继续轮询，仍未完整则带 `UNFINISHED_NOTE` 返回已打印内容）；真机验证（Desktop 0.2.2-rc.5，pwsh）：首条命令 736–740ms，修复前新 shell 首条 4175/4147ms（均 ok、无包装行、cwd 一致）；超时重置 timeout 1500 实测 2268ms 返回 reset/timeout 语义；`exit` 后 reset 并新建 shell；用户中止（GUI 停止按钮）由单测覆盖，待人工补测 |
| B2/B3 | 未动 | 沿用宿主行为 |
| A9 沙箱拒绝 | 部分解决 | `term_run` 结果带 `sandbox` 事实；组合声明沙箱执行器时 schema 声明 `sandbox_permissions`/`justification` 并在拒绝结果中给出同轮升级提示（与宿主 `bash` 同款文案），升级前强制执行一次 `approval.request`，仅对本次调用生效；未在真实会话中完成一次用户审批实测（当前审批策略为 never），没有沙箱执行器的组合作降级回退 |

## 已知限制

- 安装前需先 `node scripts/build.mjs` 生成 `lib/`；运行期不依赖任何宿主 `@deepseek-ai/*` 包，错误类与 Config 校验自带（见 [IMPLEMENTATION-NOTES.md](IMPLEMENTATION-NOTES.md) §7）。
- 公开 API 以运行中 DSH 的 0.2.2-rc.5 为准；源码参考版本为 0.4.0-alpha.1。V1 未使用实验 API（`terminal_*`、`run_code`）。
- 不修改宿主的沙箱、审批、`ctx.shell`/`ctx.terminals`/`ctx.jobs` 语义，也不接管用户手动终端。
- `sandbox_permissions` 与宿主 `dsh-tool-bash` 同规则：只在执行器声明默认沙箱模式（`shell.sandboxMode`）时出现在 `term_run` schema 中；同模式不审批直接放行，更宽模式需 `approval.request` 返回 `allowed-once`（`rejected`/`cancelled`/`unavailable` 都失败且不启动进程）；批准后的模式仅用于本次调用，不改变会话常驻策略。当前审批策略为 never 时没有真实审批通道，升级路径只由单元测试覆盖。
- 默认不隐藏宿主工具（`disableHostTools` 默认 `[]`，V3 M4 起）；要只保留 `term_*` 一套入口用 `preset: standard` 或 `preset: full`，它们通过 `agent.ctx.tools.restrict({ deny: [name] })` 逐名隐藏 `bash`/`pwsh`（只在工具存在时生效，`tools/change` 时重试）；`disableHostTools: []` 恢复共存。
- 后台 job 受宿主并发上限约束（同一 Agent 最多 10 个 `running`/`stopping` job）：占满后 `run_in_background` 以 `JOB_LIMIT_REACHED` 失败；默认 `on_timeout: "promote"` 的前景调用降级为 `on_timeout: "kill"` 的普通前景执行并在结果 note 中说明；`on_timeout: "kill"` 不注册 job、不受影响。
- 脚本解释器默认取 PATH 上的 `python`/`node`（Windows 上 `python` 可能是旧版 PATH 项），可用 `pythonPath`/`nodePath` 指定；探针失败返回 `SCRIPT_RUNTIME_UNAVAILABLE`，不回退 shell。
- 持久 shell（`enablePersistent: true`，默认开启）依赖宿主 `ctx.terminals` 的后端（默认 `shell`，`terminalBackendType` 可选其它已注册类型）；当前 Desktop 0.2.2 组合未挂载终端服务。官方 `@deepseek-ai/dsh-experimental-terminal-bundle`（已在安装内，默认隐藏）插入 `@deepseek-ai/dsh-terminal`、`dsh-terminal-panel`、`dsh-tool-terminal`；在 profile 启用该 bundle 并重启后，`ctx.terminals` 才可用（`term_session` 同时出现）。也可在组合里另挂 `@deepseek-ai/dsh-terminal` 与 shell 后端。`persist` 仅用于 `language: "shell"` 的前景调用（与脚本、`run_in_background`、`stdin` 互斥）。启动时 init 按方言选择：bash 发 `stty -echo; set +H`，pwsh 发 `$ProgressPreference = 'SilentlyContinue'`（pwsh 回显的包装行由插件剥离，命令经单行 `Invoke-Expression` 包装，退出码取 `$LASTEXITCODE`）。pwsh 持久 shell 已在真机启用并验证（见痛点表 A1/A4 行）；`dsh-terminal-bash` 的 `shellDialect` 默认恒为 `bash`（Windows 也如此），若后端未显式配置 `pwsh` 而插件按平台推断为 `pwsh`，两者方言会不一致。持久 shell 已声明的变量名未在 `term_state` 单独列出。
- 真实宿主验证（Desktop 0.2.2-rc.5）记录在 [IMPLEMENTATION-NOTES.md](IMPLEMENTATION-NOTES.md) §8；未在真实会话中实测的项已在该节列出。
- `term_session` 依赖宿主 `ctx.terminals`（`@deepseek-ai/dsh-tool-terminal`）；未挂载该服务时工具不注册（`enableSessions: "auto"`），`ctx.inject` 会在服务（含晚于插件加载的挂载）可用后自动注册；若用官方 `@deepseek-ai/dsh-experimental-terminal-bundle` 挂载，该服务位于 `isolate: { terminals: true }` 的组内，须按「启用步骤」第 4 步在 profile `cordis.patch.yml` 中与组共享同一 `terminals` 隔离标签，否则组外插件永远看不到它（`term_run(persist: true)` 同受影响）。需要时在组合里挂载终端工具包，或设 `enableSessions: "always"` 让加载显式失败。启用后已在真机验证 `term_session` 出现与 `list` 返回空列表（见痛点表 A6 行），各 action 的完整 OT 往返由假终端服务单测与宿主 schema 校验覆盖。

## 许可证

MIT，见 [LICENSE](LICENSE)。
