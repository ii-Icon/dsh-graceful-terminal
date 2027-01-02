# 更优雅的终端 — 设计文档

## 1. 背景

DeepSeek Harness（DSH）当前的模型侧终端能力由以下几类工具构成：

| 工具 | 包 | 形态 |
|---|---|---|
| `bash` | `@deepseek-ai/dsh-tool-bash` | 一次性执行 `bash -c`，可进后台 job |
| `pwsh` | `@deepseek-ai/dsh-tool-pwsh` | 一次性执行 PowerShell，可进后台 job |
| `bash`（持久） | `@deepseek-ai/dsh-tool-bash-persistent` | 每个 Agent 一个持久 bash，状态跨调用保留，串行执行 |
| `pwsh`（持久） | `@deepseek-ai/dsh-tool-pwsh-persistent` | 同上，PowerShell 版 |
| `terminal_*`（6 个） | `@deepseek-ai/dsh-tool-terminal`（实验性，opt-in） | 持久 PTY：open/send/read/signal/close/list |
| `job_*`（3 个） | `@deepseek-ai/dsh-tool-jobs` | 后台 job：output/kill/list |

DSH Desktop 的 `desktop` profile 默认挂载一次性 `bash`/`pwsh` 与后台 job；持久工具与 `terminal_*` 为组合选项（`docs/reference/changes/terminal-bundle` 中 `packages/experimental/terminal-bundle` 才挂载）。

### 1.1 当前终端功能的痛点

以下每一条都对应源码 README、工具目录或实际行为中可查证的约束。

#### A. 模型侧（工具使用与结果解读）

1. **每次调用都是全新 shell，状态不保留。** `bash`/`pwsh` 每次 `bash -c` 新进程，`cd`、环境变量、venv 激活、函数都不保留；Agent 要么每条命令重复 `cd ... && ...` 和 `export ...`，要么改用持久工具；而持久工具不支持交互输入，且一旦出错会重置整个 shell。
2. **输出是原始文本，模型要自己"看"终端。** 没有统一的结构化结果：stdout/stderr/exit code/超时/截断/溢出文件/沙箱拒绝各以文本或约定标记混在一起。失败时模型常要再跑 `echo $?`、再读一遍输出，反复猜测。
3. **会话状态只能靠模型自己记。** 当前工作目录、已激活的环境、正在运行的 job、有没有未关闭的终端会话、环境变量有哪些，模型要在上下文里维护这些信息；一旦压缩或上下文丢失，就容易发出上下文错误的命令。虽然宿主通过 `ctx.shellEnv` 为每次命令注入可枚举的 `DSH_*` 变量，但模型看不到这些变量的清单，也不知道有哪些插件贡献了环境变量。
4. **持久工具是"全有或全无"。** `tool-bash-persistent` 超时、取消、`exit` 都会关闭 shell 并丢弃状态；交互式命令会一直跑到超时。对大多数任务来说，要么承受一次性 shell 的重复成本，要么承受持久 shell 的脆弱性。
5. **长输出与截断不友好。** 一次性 `bash` 的默认输出上限是 64,000 字节（`bash-local` 的 `maxOutputBytes`），超出截尾并报告 spill 文件；持久工具保前缀，并可能显式告知"前缀已被终端丢弃"。模型需要自己决定是否分页、读取 spill、改跑更窄的命令，缺少内建的"下一段"能力。
6. **脚本文件爆炸，一条命令一个一次性 Python 文件。** DSH 的模型工具里没有"直接跑一段脚本"的入口：`bash`/`pwsh` 只能传一条 `command` 字符串，`run_code`（PTC）只执行 TypeScript 且依赖 `ctx.ptcRuntime` 与专用注册表。于是模型在执行数据清洗、文本处理、解析、批处理、计算等任务时，习惯先把一小段 Python 写成文件（`write` 一个 `.py`），再 `bash "python script.py"` 运行，命令一多，工作区里就堆满一次性的 `script_1.py`、`tmp_parse.py` 等脚本文件：占用目录、污染 git 状态、拖慢文件搜索，还要额外写删除命令清理；每条命令多一次 `write` + 一次 `bash` 的往返，工具调用数和 token 数都翻倍，极大降低任务效率。宿主自带的 `load_workspace_dependencies` 只告诉模型随包 Python 的绝对路径，并不提供免文件的执行方式。
7. **交互和 TTY 场景门槛高。** `terminal_*` 有 6 个工具、带会话 id、控制权（用户接管后 Agent 只能读）、信号、分页与多种等待原因（`stdin_read`/`inferred_idle`/`timeout`/`session_exit`），对 REPL、调试器、需要密码/确认的程序来说确有必要，但对"跑一条命令看看输出"太重；同时它还是实验性 opt-in，默认组合里没有。
8. **后台任务与终端会话是两套心智模型。** `run_in_background` 与 `job_output`/`job_kill`/`job_list`；`terminal_*` 又有自己的 `terminal_send(run_in_background)`；`job_output` 的 `wait` 与 `terminal_send` 的等待原因语义不同，模型容易选错。
9. **平台差异导致命令方言选择。** Windows 上是 `pwsh`、POSIX 上是 `bash`，没有翻译；模型经常写错方言或路径分隔符，然后靠失败重试修正。
10. **沙箱升级要先撞墙。** 被拒绝后要用 `sandbox_permissions` + `justification` 重试同一条命令并触发用户审批；"先试再问"的次数多，用户等待也多。
11. **工具描述本身很长且固定。** `bash` 的 schema description 固化了一大段删除/移动路径安全提示与沙箱说明，占用每个请求的 token；而实际安全提示只在少数调用里相关。

#### B. 用户体验侧（Web GUI）

1. **终端工具调用在界面上是"一大段文本"。** `bash` 的结果卡片展示截断后的文本，长输出需要在对话里滚动；用户想看完整输出只能去 spill 文件或重新执行。
2. **Agent 的持久终端与人手开的终端相互独立。** 右侧栏终端是用户的（用户沙箱权限），Agent 终端（`terminal-panel`）需要额外挂载；用户很难在同一处看到 Agent 的执行状态和正在跑的命令。
3. **后台 job 列表显示所有运行中的前台命令**，且未区分哪一行仍是某次工具调用正在等待的（`tool-bash` Known Limitations），列表噪音偏高。
4. **会话重放对结果文本的解析依赖约定标记。** 某行内容恰好是 `[exit code: N]` 时会显示成错误的退出标记（`tool-bash` Known Limitations）。

#### C. 插件开发与配置侧

1. 可调参数分散在多个插件：`bash-local` 的 `timeoutMs=120000`/`maxTimeoutMs=600000`/`maxOutputBytes=64000`、`tool-bash` 的 `enableRunInBackground`/`promoteOnTimeout`、持久工具的 `timeoutMs=300000`/`maxOutputChars=16000`，用户很难在一个地方统一"终端偏好"（默认超时、输出计划、方言、后台阈值）。
2. 一次性工具与持久工具互斥地占据 `bash`/`pwsh` 工具名，无法在不重建整套组合的情况下"按任务类型自动切换"。
3. `terminal_*` 工具集与 `tool-terminal` 的引导 prompt 会推荐模型优先使用一次性工具，但并没有帮助模型在"一次性 / 持久 / 交互"之间做选择。

---

## 2. 插件目标

### 2.1 一句话目标

**让 Agent 用更少、更准的调用完成终端任务；结果一次看懂；状态显式可查；脚本不必落成一次性文件；可选交互能力统一入口。**

### 2.2 成功标准（可验证）

| 编号 | 标准 | 度量 |
|---|---|---|
| G1 | 一次调用完成"执行 + 状态理解" | 结果包含稳定字段：方言、cwd、退出码/信号、耗时、截断/分页信息、沙箱拒绝事实；不需要再跑 `echo $?` 或 `pwd` |
| G2 | 状态不再靠猜 | 提供显式的终端会话/环境摘要（当前 shell 类型、cwd、已导出的关键变量名、活跃 job/终端），模型随时可查 |
| G3 | 输出可分段阅读 | 长输出给出分页游标与"下一段"读取方式；不靠模型猜截断规则 |
| G4 | 安全默认不妥协 | 仍然走 `ctx.shell` 的沙箱执行器与 `ctx.tools.guard`/审批机制；不绕过任何现有限制 |
| G5 | 统一入口覆盖三类需求 | 一次性 / 持久 / 交互三类需求在模型侧有清晰的工具边界与选择指引 |
| G6 | 用户侧可见 | Web 端提供与 Agent 终端状态对应的视图（或与现有终端面板协作），不制造第二套不可见状态 |
| G7 | HMR 安全 | 卸载后工具、事件、定时器、服务全部释放；重新加载可再次注册 |
| G8 | 脚本免落盘 | 模型能用一次 `term_run` 直接执行多行脚本（`language: "python"` 等），不必先 `write` 一个 `.py` 再运行；脚本经 stdin 或临时文件执行，任务结束后不留下一次性脚本 |

### 2.3 非目标

- 不修改 `deepseek-harness/` 源码，不改变 `ctx.shell`、`ctx.terminals`、`ctx.jobs` 等核心服务语义。
- 不接管用户手动的右侧栏终端，不改变 `terminal-controller` 的控制权模型。
- 不做跨 Agent 状态共享。
- 不做命令方言翻译（`bash`↔`pwsh`）。
- 不绕过沙箱与审批；不引入第二套进程执行器；不引入 Python 运行时依赖（Python 本身由用户环境或宿主随包 Python 提供）。
- 不自动删除工作区里已有的脚本文件；只保证本插件产生的脚本不留盘。

---

## 3. 解决方案

### 3.1 核心思路

插件作为 **Consumer 侧的编排层**：

1. **Executor 适配**：通过 `ctx.shell`（`resolve(request)` + `execute(spec)`）执行一次性和后台命令，复用宿主已挂载的 `bash-sandbox`/`pwsh-sandbox` 执行器与 `ctx.shellEnv` 的 `DSH_*` 环境；通过 `ctx.terminals`（若已挂载）驱动持久/交互终端；通过 `ctx.jobs` 统一后台 job。
2. **结果结构化**：所有终端工具返回统一的结构化结果（规范 JSON 值），并通过 `output.render` 渲染成紧凑文本；同时用 `output.presentationMeta` 提供可重放的卡片元数据（web 端可展示退出码、耗时、截断、游标），满足"宿主 presenter 纯函数"要求。
3. **脚本免落盘**：`term_run` 支持 `language` 参数：缺省 `"shell"` 时按当前方言执行 `command`；`"python"`/`"node"` 时把 `script` 文本经 stdin 直接交给该解释器执行，工作区不生成一次性脚本文件。
4. **状态模型**：在插件内维护一个按 Agent（`exec.agent`）隔离的终端状态视图（只存派生事实，不复制 session log 内容）：最近一次命令的 cwd/方言、长期 shell 状态（如启用了持久后端）、未关闭的终端会话与 job 的句柄清单。会话事件只作为重建来源，遵循 DSH "session log 唯一真相"和 `ctx.sessionProjections` 优先的原则。
5. **模型指引**：用 `ctx.systemPrompt.section()` 注册一段"终端工具选择指引"（一次性 / 脚本 / 持久 / 交互 / 后台），替代在每条命令的描述里重复安全条款；安全条款仍保留在工具 schema 的必要处，但更短。

### 3.2 能力设计（三个层次）

#### L1 结构化执行工具（默认，替代裸 `bash` 的日常用法）

新增/调整一组模型侧工具（工具名统一 `term_*`，见 §3.4）：

- `term_run`（一次性，等价于当前 `bash`/`pwsh` 但结构化）：
  - 参数：`description`（5–10 词，active voice）、`command`（`language` 缺省或为 `"shell"` 时必选；当前方言下的命令）、`language`（可选：`"shell"`（默认）| `"python"` | `"node"`）、`script`（`language` 非 `"shell"` 时必选：多行脚本正文）、可选 `workdir`、可选 `timeout`、可选 `on_timeout: "promote" | "kill"`（默认 promote 到后台 job）、可选 `max_bytes`/`max_lines`、可选 `stdin`（仅 `language: "shell"` 时可用，小文本，避免 heredoc 样板）。
  - 结果字段：`ok`、`exit_code`、`signal`、`timed_out`、`duration_ms`、`shell`（bash/pwsh）、`language`（shell/python/node）、`cwd`（解析后的绝对路径）、`stdout`/`stderr`（或合并流，带 `truncated: { reason, original_bytes, spill_path?, next_cursor? }`）、`sandbox: { mode, denied }`、`job_id?`。
  - 方言由组合决定：挂载哪个执行器就暴露哪个方言（`bash` 或 `pwsh`），工具描述相应变化；不再要求模型自己猜。
- `term_output`：读取某次被截断结果的下一段（按游标分页），不需要模型去读 spill 文件路径。
- `term_state`：返回当前 Agent 的终端状态摘要：方言、session cwd、最近命令状态、活跃后台 job 与终端会话（ids、状态、cwd、前台进程）、已注入的 `DSH_*` 变量名清单；若启用了持久 shell，还包含其已声明的变量名（只列名，不列值）。只读。

#### L2 持久与交互层（可选，按需打开）

- 体验上的默认选择：**一次调用独立**（L1），需要跨调用状态时显式声明。V1 提供 `term_persist.ensure` 类的"首次调用自动建立持久 shell、后续调用沿用"语义，规则为：每个 Agent 一个持久 shell，任何超时/取消/exit 都明确告知"shell 已重置"，并在结果中标注 `reset: true`；交互式程序（检测到 stdin 等待）不进入持久 shell，而是引导到 `term_session`。持久 shell 的真实工作目录由包装命令在结束标记后打印的 `__DSH_GRACEFUL_CWD:` 行回传（bash 用 `$PWD`，pwsh 用 `(Get-Location).ProviderPath`），解析时剥离、不进 stdout；结果的 `cwd` 与 `term_state.persistent.shell.cwd` 随 `cd` 更新，不再固定为 spawn 时的初始目录。
- `term_session`（对 `terminal_*` 的薄封装/统一入口）：`open`/`send`/`read`/`signal`/`close`/`list` 的能力通过一个工具 + `action` 分派，减少工具数量与模型选择成本；若宿主未挂载 `ctx.terminals` 则给出结构化错误 `TERMINAL_UNAVAILABLE` 并提示安装 `terminal-bundle`。
- 控制权语义完全沿用 `terminal-panel`：用户接管后 Agent 只能读，返回明确原因 `USER_CONTROLS`；不强改。

#### L3 后台与平台感知

- 后台 job 统一走 `ctx.jobs`：`term_run(on_timeout: "promote")` 在超时后自动成为 job；`term_run(background: true)` 直接返回 job id；读取/停止继续走既有 `job_output`/`job_kill`/`job_list`，不在插件内另造一套。
- 后台 job 的内容读取通过 `job_output` 的独立游标，保证"≤1 次重复读"（见 §5 的宿主已知行为）。

### 3.3 痛点 → 方案映射

| 痛点 | 方案 | 说明 |
|---|---|---|
| A1 每次新 shell | L2 持久 shell + `term_run(persist: true)`；一次性默认保持干净 | 模型可以按需选择，无需理解两种工具的完整差异；`term_state` 显示当前模式 |
| A2 输出靠猜 | L1 结构化结果字段 | 退出码/信号/超时/截断/沙箱拒绝均为一等字段；`render` 生成紧凑文本 |
| A3 状态靠记 | `term_state` + 结果中的 `cwd`/`reset`/`job_id`，并列出 `DSH_*` 变量名 | 状态由插件从执行结果与服务中派生，不要求模型记忆 |
| A4 持久工具全有或全无 | 明确的 reset 语义与原因；交互式等待被检测并转给 `term_session` | 不修补未知状态，而是显式重置并告知 |
| A5 长输出不友好 | `truncated.next_cursor` + `term_output` | 分页读取无需打开 spill 文件；仍报告 spill 路径以便用户核查全量 |
| A6 交互门槛高 | `term_session(action)` 单一工具 + 组合指引 | 工具数量从 6 降到 1；能力不缩减（signal/close/list 等全部保留） |
| A7 两套心智模型 | 插件统一输出模型：`job_id` 只在后台时出现，读取统一走 `job_output`；指引区说明二者关系 | 不新造 job 体系 |
| A8 平台方言 | 按已挂载执行器决定方言；`term_state` 显示 `shell`；不翻译 | 错误提示包含当前方言与示例 |
| A9 沙箱升级 | 沿用宿主审批；结构化结果中的 `sandbox.denied` 清楚标明"这是策略拒绝不是命令失败"，并提供最小升级建议 | 是否升级仍由用户审批决定；插件不自动提权 |
| A10 提示词臃肿 | 台账式 `systemPrompt.section()` 指引替代重复描述；工具描述聚焦参数与返回值 | section 放在固定 order，内容随配置静态生成，保持 KV 缓存友好 |
| A11 脚本文件爆炸 | `term_run(language: "python" \| "node", script)` 直接执行多行脚本；指引区要求"数据处理/解析/计算一律走 `term_run(language: "python", script)`，不要 `write` 一个 `.py` 再 `bash python script.py`" | 不引第二套执行器：脚本正文经 stdin 交给 `<python> -` / `<node> -`，仍走 `ctx.shell` 的沙箱与审批；`stdin` 留给 shell 方言以避免被脚本误用；`workdir` 下不产生一次性脚本文件 |
| B1 界面文本墙 | `presentationMeta` 结构化卡片：退出码、耗时、截断、游标；`render` 文本仍保持可读 | Web 端由现有 presenter 派生，插件不写纯视觉内容进 session log |
| B2 两套终端 | V1 先使用 `terminal-panel` 的既有能力；L3 可提供与终端面板一致的只读状态摘要 | 是否新增可视面板在 V2 评估 |
| B4 重放标记误解析 | 结构化字段进入 `presentationMeta`，不再依赖解析结果文本中的 `[exit code: N]` | 插件自己的结果始终带结构化退出信息 |
| C1 配置分散 | 插件 `Config` 统一"终端偏好"：默认超时、输出上限与分页大小、后台策略偏好、指引区开关；执行器本身的 `Config` 仍以宿主为准 | 插件不覆写执行器的 `maxTimeoutMs` 等强约束，只在其允许范围内表达偏好 |
| C2 工具名冲突 | V1 使用 `term_*` 新工具名，并且**默认隐藏**宿主的一次性 `bash`/`pwsh`（`disableHostTools` 默认 `["bash","pwsh"]`，通过 `ctx.tools.restrict()` 隐藏），让模型只看到 `term_*` 一套入口；持久工具、`job_*`、`terminal_*` 不受影响 | 不修改宿主源码；用户可把 `disableHostTools` 设成 `[]` 恢复共存 |

### 3.3.1 实际落地后的痛点解决效果

> 以下为 V1（`dsh-graceful-terminal` 0.1.0，Desktop 0.2.2-rc.5 实测）+ V2 `term_session` + L2 持久 shell（`enablePersistent`，默认关闭）的事实记录，依据见 [IMPLEMENTATION-NOTES.md](IMPLEMENTATION-NOTES.md) §8。
> 状态：**已解决** = 真实会话验证闭合；**部分解决** = 机制已实现但有明确边界；**未动** = 未做（见 §2.3 或后续里程碑）。

| 痛点 | 状态 | 实际做了什么 | 验证依据 / 边界 |
|---|---|---|---|
| A1 每次调用全新 shell | 部分解决 | L2 持久 shell：`enablePersistent: true` 时 `term_run(persist: true)` 为每个 Agent 保留一个持久 shell（`ctx.terminals` 的终端后端，默认 `shell`，`terminalBackendType` 可配），`cd`/导出变量跨调用保留；`term_state` 新增 `persistent: { enabled, shell }`；一次性调用仍走宿主一次性执行器 | 持久语义与 reset 语义由 `tests/persistent.test.js` 覆盖（单测假终端）；默认关闭，需显式开启；当前 Desktop 0.2.2 默认组合未挂载 `ctx.terminals`，启用 `@deepseek-ai/dsh-experimental-terminal-bundle` 并重启 profile 后才出现（步骤见 §3.8.1）；真机已验证 cwd/环境跨调用保持、首条命令计时（736–740ms）与超时/退出重置（见 VALIDATION.md、IMPLEMENTATION-NOTES.md §8），用户中止（GUI 停止按钮）待人工补测；仅 shell 命令可用（`persist` 与脚本/后台/`stdin` 互斥） |
| A2 输出靠猜 | 已解决 | `term_run` 返回结构化字段（`exit_code`/`signal`/`timed_out`/`killed`/`duration_ms`/`shell`/`language`/`cwd`/`timeout_ms`/`stdout`/`stderr`/`sandbox`），并渲染为紧凑首行 | `node -e "process.exit(3)"` → `failed exit code 3`；`python sys.exit(7)` → `exit code 7` 且 stdout/stderr 分块 |
| A3 状态靠记 | 部分解决 | `term_state` 给出 `shell`、`session_cwd`、`persistent`、`jobs[...]`、`terminals[...]`、`env.dsh`（变量名，只列名不列值）与 `notes` | 实测输出 `shell: workspace-write`、`session cwd: …`、`DSH_* names: DSH_HOME … DSH_WEB_URL`、`session names: DSH_SESSION_ID`；`env.dsh` 依赖宿主 `shellEnv.list()`，缺失时回退内置 6 个名字并在 `notes` 说明；持久 shell 的已声明变量名未单独列出 |
| A4 持久工具全有或全无 | 部分解决 | 持久 shell 的任何超时、取消、send 失败、shell 退出都会重置 shell 并在结果中标注 `reset: true`、`reset_reason` 与 `note`（下一次 `persist` 调用重新开始）；命令停在交互提示（`stdin_read`）时保留 shell、返回已打印内容并提示改用 `term_session` | `tests/persistent.test.js` 覆盖超时/取消/send 失败/退出四类 reset 与交互保留（91 个单测）；真机验证：超时 timeout 1500 → reset（2268ms，含宿主 kill 等待上限）、`exit` → reset 并新建 shell、超时后旧 pty 不在 `term_session list`；用户中止（B3）待人工补测 |
| A5 长输出与截断不友好 | 已解决 | 截断结果附 `truncated`、`cursor`、`spill_path`；`term_output(cursor, max_bytes)` 续读，按 UTF-8 字节边界分页，游标用完返回 `CURSOR_UNKNOWN` | `max_bytes:16` 输出 50 字节 → 三页 16/16/18 字节，末页 `[end of output; …]`；未知游标 `cursor is no longer available: nonexistent-cursor` |
| A6 交互和 TTY 门槛高 | 部分解决 | `term_session(action)` 单一工具封装宿主 `ctx.terminals` 的 `open`/`send`/`read`/`signal`/`close`/`list`（`enableSessions`：`auto` 默认 / `always` / `never`），与宿主 `terminal_*` 共存、指引优先推荐 | 参数校验、六个 action 分派、错误映射、输出 schema 由 `tests/sessions.test.js` 与宿主校验器（假终端服务）覆盖；经 `ctx.inject` 在 `ctx.terminals` 可用时注册（服务晚于插件加载也能补注册）；启用 `@deepseek-ai/dsh-experimental-terminal-bundle` 并重启 profile 后才会出现（步骤见 §3.8.1），未对真实 PTY 端到端验证 |
| A7 后台 job 与终端两套心智 | 已解决 | `term_run(run_in_background:true)` 返回 `job_id` 与 `note` 指引 `job_output`/`job_kill`；超时 `on_timeout:promote`（默认）在 0.2.2 上同样转成后台 job（不杀掉进程，返回 `kind: "promoted"` 与 `job_id`），读取仍走宿主 job 工具，不另造体系；达到每 Agent 并发上限时 `run_in_background` 报 `JOB_LIMIT_REACHED`，默认 promote 的前景运行降级为普通前景并在超时杀掉 | 实测立即返回 `background job term_run-…`，0.5s 后完成事件、`job_output` 读到 `status: completed, exit code: 0`；`timeout:120` 的 `node -e "setTimeout(..., 1500)"` → `still running; moved to background job term_run-c453f01e9ce24134`，约 1.5s 后完成事件带输出 `promoted job finished`，`term_state` 列出 `completed (exit code: 0)`；`JOB_LIMIT_REACHED` 降级由单测覆盖 |
| A8 平台方言 | 部分解决 | 方言取自宿主执行器 `shell.program?.dialect`，并在结果中返回 `shell`；pwsh 修正退出码传播（`; exit $LASTEXITCODE`）与 `pwsh -Command` 不转发 stdin 的差异 | 实测 pwsh 7.7：`node -e "process.exit(3)"` 退出码 3；`shell` 命令进入结果 `shell: pwsh`；不翻译命令文本（仍由模型按方言书写） |
| A9 沙箱升级要先撞墙 | 部分解决 | 同轮升级：`term_run` 在前景且执行器支持 `sandbox_permissions` 时接受 `sandbox_permissions`/`justification`，拒绝后结果附 `escalation_available` 与 `sandbox` 事实；仍沿用宿主 `sandboxPolicy` 与审批，不自动提权 | 参数校验、升级参数暴露、schema 与结果字段由单测和宿主校验器覆盖；审批策略为 never 的会话中拒绝路径仅单测，未在真实 Desktop 会话实测 |
| A10 提示词臃肿 | 部分解决 | 精简指引 section（`graceful-terminal.guide`，固定 order 1050，静态文本 6 行 550 字符，KV 缓存友好）；工具 description 与参数 description 已压缩（去掉与指引重复的说明）；宿主 `bash`/`pwsh` 默认隐藏后其长描述不再进入模型工具表 | 指引覆盖 `term_run` 优先、脚本免落盘、`term_output`、`term_state`、超时 promote 与 `term_session`；工具描述与参数说明逐条精简，单测与宿主校验器通过；精简后模型是否仍正确选用工具未在真实会话实测 |
| A11 脚本文件爆炸 | 已解决 | `term_run(language:"python" \| "node", script)` 直接执行多行脚本：bash 方言把正文经 stdin 交给 `<prog> -`，pwsh 方言把正文嵌入单引号 here-string（`@'…'@`）后管道给解释器；不创建脚本文件；指引明确要求不要写一次性 `.py` | 实测 `python` 脚本（print 两行 + `sys.exit(0)`）输出 `python 3 8`/`standard input script works`、`exit code 0`；`node` 脚本输出 `node v24.14.0`；运行不新增 `.py` 文件；解释器缺失/探针失败返回 `SCRIPT_RUNTIME_UNAVAILABLE` 并提示 `pythonPath`/`nodePath` |
| B1 界面文本墙 | 部分解决 | `presentationMeta` 输出白名单字段（`kind`/`ok`/`exit_code`/`signal`/`timed_out`/`killed`/`duration_ms`/`shell`/`language`/`cwd`/`timeout_ms`/`stdout`/`stderr` 的 `bytes` 与 `truncated`/`sandbox_denied`/`job_id`/`persistent`/`reset`）；`presentCall`/`presentResult` 选择 terminal/generic 卡片；Web 端另有 `client.js` 注册 `tool.call.toolview` 的 `term_run` 视图（`TermRunRow`，折叠/复制/查看调用，只用 `--dsw-*` 主题 token，文案走 locale 字典） | 卡片元数据与 Client 视图结构由单测覆盖；Web 真实浏览器渲染未目视验证 |
| B2 两套终端 | 未动 | 不新增可视面板，不改 `terminal-panel` | 属后续评估项 |
| B3 后台 job 列表噪音 | 未动 | 沿用宿主 `job_list` 行为 | 非 V1 范围 |
| B4 重放标记误解析 | 部分解决 | `term_run` 的结果文本不含 `[exit code: N]` 标记，退出状态只在结构化字段与 `presentationMeta` 中传递（首行 `exit 0 · bash · …` 仍含文本表示） | 单元测试覆盖 `presentMeta` 白名单；重放卡片展示未在真实会话目视验证 |
| C1 配置分散 | 部分解决 | 插件 `Config` 统一：`defaultTimeoutMs`、`maxTimeoutMs`、`pageSizeBytes`、`guide`、`disableHostTools`、`pythonPath`、`nodePath`、`pumpIntervalMs`、`enableSessions`、`enablePersistent`；非法配置加载时失败（Standard Schema v1 校验） | 单元测试覆盖合法/非法与未知字段；执行器自身参数仍以宿主配置为准，插件不覆写 |
| C2 工具名冲突 | 已解决 | `term_run`/`term_output`/`term_state` 与宿主 `bash`/`pwsh` 不重名；默认通过 `agent.ctx.tools.restrict({ deny: [name] })` 逐名隐藏宿主 `bash`/`pwsh`（0.2.2 restrict 只作用于 scoped ctx），随 `tools/change` 重试，卸载时 disposer 恢复；`disableHostTools: []` 可恢复共存 | 实测当前会话工具表出现 `term_run`/`term_output`/`term_state`、无 `bash`/`pwsh`；`disableHostTools: []` 的切换与 HMR 卸载恢复仅有单元测试，未在真实会话实测 |

> 汇总（V1 实测 + V2 `term_session` 单测 + L2 持久 shell 单测，Desktop 0.2.2-rc.5）：**已解决 5 项**——A2（输出结构化）、A5（分页续读）、A7（后台与超时 promote 统一走宿主 job）、A11（脚本免落盘）、C2（工具名与默认隐藏）；**部分解决 9 项**——A1/A4（L2 持久 shell 与 reset 语义已实现，`enablePersistent` 默认关闭且真实终端服务未挂载，仅单测）、A3（状态摘要，env 名字依赖宿主）、A6（`term_session` 单工具封装已实现，真实组合未挂载终端服务）、A8（方言取宿主动态值、pwsh 退出码已修，但不翻译命令文本）、A9（同轮升级参数与提示已加，审批路径仅单测）、A10（精简指引与工具/参数描述已压缩，模型选择行为未实测）、B1/B4（卡片元数据与 Web 视图已有，真实浏览器渲染未目视验证）、C1（配置集中，不覆盖执行器配置）；**未动 2 项**——B2/B3（属后续或沿用宿主行为）。核心收益集中在「一次调用看懂结果」「长输出续读」「脚本免落盘」「单一入口」；持久与可视化已有实现，待真实组合验证。

### 3.4 与现有工具共存的策略

- **默认隐藏宿主一次性工具**：`Config.disableHostTools` 默认 `["bash", "pwsh"]`。插件在 `apply` 内对已挂载执行器对应的方言名调用 `ctx.tools.restrict()`，使模型只看到 `term_run`；卸载时 `ctx.tools.restrict()` 随 effect 失效，宿主工具自动恢复。持久工具（`tool-bash-persistent` 等若挂载）、`job_*`、`terminal_*` 不受影响。
- **可配置共存**：把 `disableHostTools` 设为 `[]` 即回到"默认共存"：`term_run` 与宿主 `bash`/`pwsh` 同时可见，由指引区告诉模型优先使用 `term_run`。
- **不接管**：不替换 `job_output`/`job_kill`/`job_list`，后台一体沿用；不重命名 `terminal_*`（若宿主已挂载 `tool-terminal` 与 `term_session` 同时存在，指引区优先推荐 `term_session`）。

### 3.5 数据流与架构

```
模型
  │ (term_run / term_output / term_state / term_session)
  ▼
GracefulTerminal 插件（Host 半）
  ├─ TerminalService（ctx 服务：每个 Agent 的状态视图 + 配置解析）
  ├─ Tool 注册（defineTool，结构化输出 + render + presentationMeta）
  ├─ 终端指引 section（systemPrompt.section）
  └─ 适配器
       ├─ ShellAdapter   ──► ctx.shell (resolve/execute)  ──► bash-sandbox / pwsh-sandbox
       ├─ ScriptAdapter  ──► Python 解释器（stdin 执行）/ Node（stdin 执行）  ──► 经 ctx.shell 同一执行器
       ├─ JobAdapter     ──► ctx.jobs（promote/collect/kill 由宿主 job 工具完成）
       └─ TerminalAdapter──► ctx.terminals (open/send/read/signal/close/list) ──► terminal-bash / terminal-panel
```

所有适配器都是"薄"的：插件不直接 spawn 进程，不持有 raw PTY；`ctx.shell`、`ctx.terminals` 的沙箱、owner 隔离、清理、错误类型完全沿用。

### 3.6 会话记录与可重放性

- 插件不新增 session 事件类型；工具结果本身会作为 session 记录的一部分（宿主工具结果），`presentationMeta` 作为结果元数据被保存以支持重放。
- 不在会话记录里写入纯视觉数据；`term_state` 的输出给出的是当前派生摘要，不改变历史。
- 长输出续读（`term_output`）返回的内容是新工具结果，不是对旧结果的修改；游标是插件内部状态（按 `session`/`agent` 维度），属于可丢弃的视图缓存，不跨重启保证。
- 脚本正文作为 `term_run` 的工具参数进入会话记录（与 `command` 同等）；不以文件名进入工作区。

### 3.7 安全与权限

- 执行路径只经 `ctx.shell`/`ctx.terminals`，因此沙箱模式（read-only / workspace-write / danger-full-access）、网络与文件控制、审批升级全部由宿主强制；插件不得绕过或复刻策略判断。脚本执行同样经 `ctx.shell.resolve/execute`，因此沙箱与审批一致生效。
- `term_run` 不新增提权参数；被沙箱拒绝时在结果中明确返回 `sandbox.denied` 与当前模式，并在指引区引导模型只在真实拒绝后按宿主方式申请最小升级。
- 输出内容不写入任何提示词之外的持久存储；spill 文件由执行器管理。
- `term_session` 控制权规则由 `terminal-panel`/`terminal_controller` 决定，插件只转述结构化错误（如 `USER_CONTROLS`）。
- `term_state` 只暴露变量**名**，不暴露变量值；`term_run(language: "python" | "node", script)` 的脚本正文只经 stdin 传给解释器，不落盘。

### 3.8 配置（草拟）

| 字段 | 默认 | 含义 |
|---|---|---|
| `defaultTimeoutMs` | 获得执行器的 `timeoutMs` 默认值（不覆盖执行器） | 仅仅作为工具描述中展示的默认值；实际上限仍由执行器裁剪 |
| `pageSizeBytes` | 16384 | `term_output` 分页读取的单页上限（受执行器溢出上限约束） |
| `enablePersistent` | true | 是否向模型提供持久 shell 选项（`term_run` 的 `persist` 参数） |
| `terminalBackendType` | `shell` | 持久 shell 使用的 `ctx.terminals` 后端类型（必须是已注册后端之一） |
| `enableSessions` | auto | `auto` = `ctx.terminals` 可用时提供 `term_session`（经 `ctx.inject`，服务晚于插件加载挂载也会补注册，服务卸载时移除）；`always` 要求它，否则加载失败 |
| `guide` | true | 是否注册 system prompt 指导 section |
| `disableHostTools` | `["bash", "pwsh"]` | 要隐藏的宿主工具名（仅限 `bash`/`pwsh`）；默认隐藏一次性宿主工具，设 `[]` 恢复共存 |
| `preset` | 未设置 | 一行配置起点：`conservative`（持久 shell 关、会话 auto）、`standard`（持久 shell 开、会话 auto，等同默认）、`full`（持久 shell 开、会话 always、隐藏宿主 `bash`/`pwsh`）；显式写出的字段覆盖预设值 |

### 3.8.1 启用终端服务与持久 shell

`term_session` 与 `term_run(persist: true)` 依赖宿主 `ctx.terminals`。当前 Desktop 0.2.2 默认组合（`@deepseek-ai/dsh-base` + `@deepseek-ai/dsh-web-app`）未挂载终端服务，因此这两个能力默认不出现（`enableSessions: "auto"`）。`term_session` 经 `ctx.inject(['terminals'], …)` 注册：Cordis 并行启动兄弟 fiber，终端服务可能晚于本插件加载才挂载，`ctx.inject` 回调会在服务可用时执行并在服务卸载时清理注册（因此不会因加载顺序丢失 `term_session`）。

1. **启用 `@deepseek-ai/dsh-experimental-terminal-bundle`**（Desktop 0.2.2-rc.5 已随附，默认关闭且不在插件页列表显示）：在 profile 的 `package.json` 中把 `@deepseek-ai/dsh-experimental-terminal-bundle` 加入 `dsh.profile.bundles`，然后完全退出并重启 Desktop profile。该 bundle 的 `cordis.patch.yml` 插入隔离组 `optional-persistent-terminals`：
   - `optional-terminal-registry`（`@deepseek-ai/dsh-terminal`）提供 `ctx.terminals` 服务；
   - `optional-terminal-panel`（`@deepseek-ai/dsh-terminal-panel`，`preferredShells` 在 Windows 为 `['pwsh', 'powershell']`）是托管侧栏终端的后端，持久 shell 的 `shell` 后端由其提供；
   - `optional-tool-terminal`（`@deepseek-ai/dsh-tool-terminal`）注册 6 个 `terminal_*` 工具。
   优先用 DSH 工具/CLI 改 profile 选择（`plugin_manager` 的 `set_bundle`，或退出 Desktop 后用 `dsh plugin --profile <name> add @deepseek-ai/dsh-experimental-terminal-bundle`）；Desktop profile 由 Electron 独占，运行中管理命令会被拒绝。该 bundle 在插件管理器 `HIDDEN_BUNDLES` 中，`list_bundles` 可能看不到，此时按该包 README 写明的方式编辑 `dsh.profile.bundles` 并重启。插件自身不读写 profile 的 `cordis.patch.yml`（规范 §4）。
2. **开启插件持久 shell**：`enablePersistent` 默认 `true`；要关闭可写 `enablePersistent: false` 或 `preset: conservative`。在 profile `cordis.patch.yml`（或 `--patch` overlay）按插件行 id `graceful-terminal` 写 `config: { enablePersistent: true }`，或在插件配置 UI 修改。覆盖时 config 整体替换、不深合并，需重述全部要改的字段。
3. **方言与后端**：持久 shell 的后端类型由 `terminalBackendType` 配置（默认 `shell`，须已注册）；方言取宿主 `shell` 服务的 `program.dialect`（Windows 若宿主用 bash 则用 bash）。`@deepseek-ai/dsh-terminal-bash` 的 `shellDialect` 默认恒为 `bash`（Windows 也如此），`preferredShells` 只影响侧栏终端的壳选择；若需要 pwsh 方言的持久 shell，应在补丁层按 id 覆盖相应行（`config` 整体替换）。
4. **与隔离组共享 `terminals` 隔离域（必需）**：该组带 `isolate: { terminals: true }`，`ctx.terminals` 只对组内子插件可见；本插件是 profile 顶层条目（组外），必须让两者使用同一个字符串 isolate 标签才能看到同一 `terminals` 实例（profile `cordis.patch.yml` 覆盖 `graceful-terminal` 与 `optional-persistent-terminals` 的 `isolate: { terminals: graceful-terminal-terminals }`；或把插件条目 `insert` 进组并禁用顶层条目）。这是 Cordis 的 LocalRealm（`true`，按 entry id）与 GlobalRealm（字符串标签，同标签共享）之别。组外其他插件仍看不到该实例。
5. **边界**：bundle 启用后改变运行中会话的工具列表（新增 `terminal_*`），会令其已缓存请求前缀失效一次（bundle README 所述）。`enablePersistent` 与 `enableSessions` 依赖同一个 `ctx.terminals` 服务。真实 PTY 端到端与 pwsh 持久 shell 尚未在本工作区实测，现有验证为假 `ctx.terminals` 单测与宿主 schema 校验。
### 3.9 与宿主工具的边界与风险

| 风险 | 说明 | 应对 |
|---|---|---|
| 工具重复 | 默认隐藏 `bash`/`pwsh` 后只剩 `term_run`；若用户把 `disableHostTools` 设为 `[]` 则模型同时看到两套 | `disableHostTools` 默认隐藏；共存时由指引区明确优先级 |
| 上下文成本 | 新增工具与 section 占用 token | 保持工具少量（V1 共 3 个）、描述精简；section 固定文本 prefix-stable |
| 会话重放 | 新 `presentationMeta` 字段需纯函数、可重放 | `presentationMeta` 纯函数化并测试 |
| 版本兼容 | 源码版本（0.4.0-alpha.1）与本机运行版本（0.2.2-rc.5）可能 API 细节不同 | 实现前用运行中 DSH 的 `dsh-doc` 参考核对；仅使用 `dsh-doc` 中列出的公开接口 |
| 用户接管终端 | 用户输入后 Agent `terminal_send` 被拒 | 返回结构化原因并提示在终端栏交还控制权，不自动抢回 |
| 后台 job 无超时 | 后台进程没有执行器超时 | 沿用 `job_kill`/owner 释放；提示模型及时清理 |
| 脚本解释器缺失 | 目标机器没有 `python`/`node` 可执行文件时脚本执行失败 | 返回 `SCRIPT_RUNTIME_UNAVAILABLE`，指引模型回退为 `language: "shell"` 或先确认解释器路径；V1 不内置解释器 |

### 3.10 验收与里程碑

**M0 设计（本阶段）**：目录骨架、设计文档、V1 规格、实现备注。

**M1 最小可用**：
- `term_run`（一次性，结构化结果、截断游标、`language: "shell" | "python" | "node"` 脚本免落盘）、`term_output`、`term_state`（含 `DSH_*` 变量名）、默认隐藏宿主 `bash`/`pwsh`；
- 指引 section；
- HMR 安全测试、参数校验测试、`presentationMeta` 纯函数测试；
- 经 `plugin_manager` 安装并在新会话里用真实任务验证（构建、既有沙箱模式、截断分页、超时 promote、脚本免落盘、`disableHostTools` 隐藏与卸载恢复）。

**M2 持久与交互**：
- `term_session`（基于 `ctx.terminals`；未挂载时自动不注册并给出配置说明）；
- `enablePersistent` 下的持久 shell 封装与 reset 语义。

**M3 体验打磨**（已实现）：
- 更精细的 `presentationMeta` 卡片数据（`headline`、`truncated`、退出码、耗时、截断徽标建议）；
- 与 `terminal-panel` 的只读状态对齐（`term_state.status_meta`）；终端状态面板（只读，`conversation.session.panel.section` 的 `graceful-terminal.status` 段 + `sessionPanelActivities` 的 `graceful-terminal` 活动，镜像持久 shell/后台任务/终端会话与最近一次 `term_run` 徽标）；
- 配置预设（`preset: conservative | standard | full`，显式字段覆盖预设）。

### 3.11 已决问题

已决（按用户反馈定稿）：

1. **工具名统一用 `term_*`**。`term_*` 与宿主实验性 `terminal_*` 区分清晰：本插件是一次性/编排层入口，宿主 `terminal_*` 是 PTY 交互底层。
2. **可以默认隐藏宿主一次性 `bash`/`pwsh`**（`disableHostTools` 默认 `["bash", "pwsh"]`）。
3. **`term_state` 可以显示变量名**：只显示变量名，不显示变量值；包括 `ctx.shellEnv.list()` 的 `DSH_*` 变量与持久 shell 已声明的变量名。

已决（按推荐定稿）：

4. **`term_session` 与宿主 `terminal_*` 默认共存**，不隐藏宿主工具。
   - 理由：`terminal_*` 是实验性 PTY 工具，可能被用户或其它插件直接调用；插件隐藏非自己注册的工具风险大，且 `ctx.tools.restrict()` 的隐藏范围需先核对。
   - 指引区声明优先级："优先用 `term_session`；只有需要按键/TUI、多终端并行、或显式复用已有终端时才用宿主 `terminal_*`"。
   - `term_state` 的 `notes` 列出两者共存。
5. **分页游标只在当前会话内有效**，不跨进程重启保留。游标是内存视图缓存，重启后 `term_output` 返回 `CURSOR_UNKNOWN` 并提示重新执行命令；V1 不引入持久化游标（避免会话外状态与残留文件）。
6. **`enablePersistent` 默认 `true`**（M3 起；早期 V1/M2 为 `false`）。持久 shell 的 `persist` 是 `term_run` 的可选参数，不写 `persist` 时仍走一次性执行器；超时/取消/退出会重置并在结果中明示 `reset: true`；要关闭可显式 `enablePersistent: false` 或 `preset: conservative`。
7. **`term_run` 不注册 `timeout-policy`**。V1 由执行器超时与 `on_timeout` 控制；工具级 `timeout-policy` 的语义与执行器超时不同，且对第三方插件工具是否生效尚未核对（见 [V1-SPEC.md](V1-SPEC.md) §9），核对结果出来前不做第二个超时层。`timeout` 参数仍映射为请求的 `timeoutMs`，上限由 `ctx.shell.resolve` 裁剪。
8. **V1 只支持 `script` 经 stdin 执行**，不提供 `inputs` 内联数据与 `files` 临时目录参数。
   - 理由：大多数解析/计算任务可由脚本内嵌常量或经 `stdin` 完成；`files` 会重新引入"落盘临时文件"的问题，与 G8 冲突。
   - 需要文件输入时模型可把数据写入工作区文件或经 `shell` 管道传入。

---

## 4. V3 规划：消除与原生终端工具的弊端

> 本阶段的目标是缩小与 DSH 原生终端工具（`bash`/`pwsh`、`bash-persistent`/`pwsh-persistent`、`terminal_*`、`job_*`）相比的弊端。依据见 §3.9 与 README「已知限制」。总体判断：**约七成弊端可通过 V3 改掉，两成依赖宿主组合，剩下一成是结构性取舍（只能减轻）**。

### 4.1 弊端清单与可行性

| 编号 | 弊端 | 能否消除 | 方案 | 可行性 |
|---|---|---|---|---|
| D1 | 默认隐藏宿主 `bash`/`pwsh`，与模型既有习惯冲突 | 基本消除 | 默认改为不隐藏（`disableHostTools: []`），`standard` 预设仍隐藏（兼容性优先）；需要收敛入口的用户显式用 `preset: full` | 高，纯配置与文档 |
| D2 | 持久 shell 完成判定靠屏幕轮询，慢且脆（0.7–2.3s） | 基本消除 | `persist: true` 增加快照快速路径：无状态变更的命令走 `ctx.shell`（`ShellExecRequest.env` 携带插件维护的 shell 状态），只有含状态变更语法的命令才走 PTY | 中高，需“环境快照 + 状态提交”逻辑；语法判断不完备时回退 PTY |
| D3 | 依赖 `ctx.terminals`，Desktop 默认组合不可用 | 减轻 | 两条路径：无 `terminals` 时 `persist` 退化为“环境快照模式”（跨调用保留 cwd 与导出变量，无交互能力）；有 `terminals` 时用完整 PTY；`term_session` 仍按 `auto` 不注册 | 中高，需明确快照模式的 reset 语义 |
| D4 | 覆盖小于原生持久工具（函数、alias、后台 job 跨调用） | 部分消除 | PTY 路径允许 `persist: true` 与 `run_in_background` 组合（标记包裹 + 后台 job 句柄）；函数/alias 在 PTY 路径天然保留；快照路径只承诺 cwd 与导出变量并在 `notes` 明示 | 中，PTY 轮询与后台 job 叠加复杂 |
| D5 | `persist` 仅 `language: "shell"` 前景可用，与脚本/`stdin` 互斥 | 部分消除 | `language: "python"\|"node"` 脚本也可 `persist`（把状态快照作为 env 传给一次性执行器）；`stdin` 保持互斥 | 中 |
| D6 | 依赖 0.2.2-rc.5 行为，宿主升级易断 | 减轻 | 抽出 `host-adapter`：启动时探测 `ctx.terminals`、`tools.restrict`、`tools/change`、`systemPrompt.section` 是否可用，缺失时降级并在 `notes` 说明；增加宿主契约测试 | 中高 |
| D7 | 多一层 UI/元数据契约维护 | 减轻 | 把 `presentationMeta`/`status_meta` 收敛为一个显式版本化 schema 文件，`client.js` 按版本读取；单测校验字段集与 schema 同步 | 高 |
| D8 | C/E/F 与 GUI 未真机验证 | 消除 | 补齐真机验证：C 需切换审批策略，E 改 config 重启，F 用 `plugin_manager` 禁用/重载，GUI 目视用带 token 的 `verify-b3.mjs`/截图脚本 | 中高，取决于 GUI 是否可认证 |
| D9 | 不翻译命令方言、不绕过沙箱、不改宿主源码 | 不可消除 | 保持非目标 | — |

### 4.2 V3 成功标准（可验证）

| 编号 | 标准 | 度量 |
|---|---|---|
| V3-1 | 默认不隐藏宿主工具 | `resolveConfig({}).disableHostTools` 为 `[]`；新会话工具表同时出现 `bash`/`pwsh` 与 `term_*`（真机验证） |
| V3-2 | 快照快速路径可用 | 无 `cd`/`export` 等状态变更的 `term_run(persist: true)` 走 `ctx.shell`，首条命令 p95 < 100ms，且 `cwd`/导出变量跨调用保留 |
| V3-3 | 无 `ctx.terminals` 可降级 | 未挂载终端服务时 `persist: true` 不再失败：cwd 与导出变量跨调用保留，结果带 `persistent: true` 与 `mode: "snapshot"`，交互命令返回提示改用 `term_session`（不可用时 `notes` 说明） |
| V3-4 | PTY 路径支持后台 job 与脚本持久 | `persist: true` + `run_in_background: true` 返回 `job_id`；`persist: true` + `language: "python"` 成功且状态跨调用保留（单测 + 真机） |
| V3-5 | 宿主能力探测与降级 | 缺失任一可选服务时插件仍加载成功，`term_state.notes` 说明降级；契约测试覆盖 4 个可选服务 |
| V3-6 | 元数据契约版本化 | `presentationMeta` 与 `status_meta` 共享一份版本化 schema 常量，单测断言字段集与 schema 一致 |
| V3-7 | 真机验证补齐 | C/E/F 与 GUI 目视在 VALIDATION.md 有实际结果（非“跳过”）；或记录无法验证的具体原因 |
| V3-8 | 性能基线 | 快照路径首条 < 100ms、PTY 首条 < 1s（Desktop 0.2.2-rc.5 实测写入 VALIDATION.md） |

### 4.3 里程碑

**M4 兼容与默认（低风险，先做）——已实现**
1. D1：默认 `disableHostTools: []`；`standard` 预设仍隐藏 `bash`/`pwsh`；新增 `preset: "compat"`（不隐藏宿主 + 持久 shell 走快照）作为默认起点；README 说明“想收敛入口用 `preset: full`”。
2. D6：新增 `src/host-adapter.js`，启动时探测 `ctx.terminals`、`tools.restrict`、`tools/change`、`systemPrompt.section`，缺失时降级并在 `term_state.notes` 写说明；补契约测试。
3. D3：无 `terminals` 时 `persist` 退化为环境快照模式（`mode: "snapshot"`），有 `terminals` 时用 PTY（`mode: "pty"`）；reset 语义两条路径统一（超时/取消/退出即丢弃快照或重置 shell）。

**M5 持久 shell 性能与能力——已实现（快照路径）**
4. D2：快照快速路径——`persist: true` 先判断命令是否无状态变更（不含 `cd`/`set-location`/`export`/`$env:`/`set`/`source`/`. ` 前缀/函数或 alias 定义/未闭合结构），走 `ctx.shell` 并以 `ShellExecRequest.env` 携带快照；否则走 PTY。实现：`src/persistent-plan.js` 的 `changesPersistentState`/`planPersistentCommand` 分类；快照模式（`mode: "snapshot"`）下所有 `persist` 命令都走一次性执行器 + 快照 env（状态由包裹命令的报告行提交），PTY 模式（`mode: "pty"`）保留原有 PTY 路径；分类用于决定快照模式下是否附 `notes` 提示函数/alias 定义无法跨调用保留。
5. D4：PTY 路径支持 `persist: true` + `run_in_background: true`；函数/alias 保留写入测试；快照路径对这类命令返回 `notes` 说明。实现：快照模式 `runBackground`（一次性执行器 + `jobs.start`，完成后从任务输出提交快照）；PTY 模式仍不支持 background（`run_in_background` 参数在无 jobs 注册时不下发，运行时若持久 registry 无 `runBackground` 返回 `TOOL_ARGS_ERROR` 提示需 PTY 后端）。
6. D5：`persist: true` 与 `language: "python"|"node"` 的脚本组合（env 快照传递）；`stdin` 保持互斥。实现：快照模式 `runScript`（脚本 prologue 包裹进报告命令，脚本输出 + 状态行解析后提交快照）；PTY 模式 `runScript`（`persistentScriptCommand` 把脚本嵌进一行命令在当前持久 shell 中执行，cwd/导出变量跨调用保留，退出码取解释器自身状态；`exit` 只在缺失解释器的子 shell 中）。

**M6 稳健性与验证**
7. D7：`presentationMeta`/`status_meta` 版本化 schema 常量 + 契约测试；`client.js` 按版本读取。实现：`src/contract.js` 导出 `PRESENTATION_META_VERSION = 1`、`STATUS_META_VERSION = 1`、`PRESENTATION_META_FIELDS`、`STATUS_META_FIELDS`、`assertMetaContract()`；`presentMeta` 与 `terminalStatusMeta` 输出 `schema` 版本字段，`client.js` 只读 `schema === 1` 的 `status_meta`；`tests/contract.test.js` 断言字段集与常量一致、schema 版本随输出携带。
8. D8：真机补测 C/E/F 与 GUI 目视（需要时使用带 token 的 `verify-b3.mjs`/截图脚本）；无法验证的项记录具体原因。状态：按用户 m21317「先跳过测试，继续推进」跳过（单测覆盖：沙箱升级审批编排、`disableHostTools` 切换、HMR 注销/重新注册、客户端卡片与状态面板渲染断言）。
9. V3-8 性能基线写入 VALIDATION.md；更新 README/IMPLEMENTATION-NOTES。状态：性能基线未实测（跳过）；快照路径设计为单次一次性执行器调用，PTY 路径沿用既有首条 736–740ms 数据。

### 4.4 不建议做的

- 不追求复刻 `bash-persistent` 的全部语义（函数/后台 job 跨调用在快照路径做不到，在 PTY 路径成本高、收益低）。
- 不做命令方言翻译、不绕过沙箱、不引入第二套执行器——保持 §2.3 的非目标。
- 不改 `deepseek-harness/` 源码；需要宿主配合的能力（如 `ctx.terminals` 默认挂载）只能通过 profile 组合配置或向宿主提出，不在插件内绕过。

---

## 5. V4 规划（下一阶段）

> V3 已把与原生终端工具相比的弊端收窄到“快照模式不保留函数/alias、PTY 模式不支持脚本 persist、宿主版本依赖、GUI/真机验证未做”。V4 聚焦三件事：把快照模式做成默认可用且可观测、补齐 PTY/快照两条路径的对称能力、以及为宿主升级提供回归网。

### 5.1 目标与成功标准

| 编号 | 目标 | 可验证标准 |
|---|---|---|
| V4-1 | 快照模式可观测（已完成） | `term_state.status_meta` 与 `term_run` 结果带 `mode`；`term_state.notes` 明确快照模式限制；客户端状态面板显示快照/PTY 徽标（`panel.modePty`/`panel.modeSnapshot`） |
| V4-2 | 两条路径能力对称（已完成） | `persist: true` 的 `run_in_background` 与脚本在快照（`tests/snapshot.test.js`）、PTY（`tests/persistent-script.test.js`）两种模式都有单测；不支持的组合在参数校验或运行时给出可路由错误 |
| V4-3 | 宿主升级回归网（已完成） | `tests/contract.test.js` 扩展为宿主能力探测矩阵；`tests/host-contract.test.js` 提供 `ctx.shell`/`ctx.terminals`/`ctx.jobs` 的最小接口桩，缺失时走降级而非崩溃 |
| V4-4 | 性能与体积 | 快照路径 `term_run(persist: true)` 的包裹命令不超过 2 次 shell 往返（单测计时断言：`tests/snapshot.test.js` 断言每次 persist 恰好 1 次 `shell.execute`）；`src/` 单文件不超过 60KB（当前最大 `src/tools.js` 约 50KB、`src/persistent.js` 约 43KB） |
| V4-5 | 用户文档 | README「已知限制」与 VALIDATION 的跳过项都有具体原因与替代验证方式 |

### 5.2 里程碑

**M7 快照模式可观测与对称——已实现**
1. 快照模式的 `term_state.persistent.mode`、`status_meta.persistent.mode`、`presentMeta.mode` 已在 M4/M6 完成；客户端状态面板增加快照/PTY 徽标文案（zh/en 字典）。
2. 快照模式与 PTY 模式的能力对照表写入 README（脚本、后台、函数/alias、交互、重置语义）。
3. 补齐 PTY 模式脚本 persist：已实现 `persistentScriptCommand` + `runScript`（脚本嵌进一行命令在当前持久 shell 执行；bash 用 here-doc、pwsh 用 here-string 管道；缺失解释器报 `DSH_TERM_RUNTIME_MISSING` 并返回 127 而不退出 shell）。

**M8 宿主契约回归网——已实现**
4. 扩展 `tests/contract.test.js`：`probeHost` 对每个可选服务缺失的降级矩阵、`resolvePersistentMode` 的 4 种组合、`capabilityNotes` 每条缺失对应一条 note。
5. 给 `src/shell.js`/`src/persistent.js`/`src/persistent-snapshot.js` 增加“宿主接口最小桩”测试：只提供必需方法的假服务也能完成一次 run/state/reset。

**M9 文档与发布准备——已完成**
6. README/DESIGN/VALIDATION 同步 V4 状态；`lib/` 重建；提交前跑 `node --test "tests/*.test.js"` 与 `scripts/verify-card.mjs`。

### 5.3 明确不做

- 不在插件内实现第二套 PTY 或进程执行器；只复用宿主 `ctx.shell`/`ctx.terminals`/`ctx.jobs`。
- 不修改 `deepseek-harness/`；宿主默认组合未挂载 `ctx.terminals` 时只降级，不绕过。
- 不把快照模式伪装成完整 PTY：函数/alias/交互程序仍要求 PTY 模式，文档明确。

## 6. V5 规划：快照优先 + 自动路由

> V4 已把 PTY 与快照两条路径的能力补齐（快照默认不隐藏宿主工具、PTY 后台与脚本 persist、元数据版本化）。V5 要解决的是 V4 遗留的三个体验弊端：**快照优先**（简单命令走快照快路径，需要真 shell 的命令自动路由到 PTY 并从快照状态播种）、**函数/alias 自动切换**（不再要求模型手动区分）、**终端状态面板显示可路由模式**。所有改变都是附加配置与路由层，不重写 V1–V4 的 PTY 实现。

### 6.1 目标与成功标准

| 编号 | 目标 | 可验证标准 |
|---|---|---|
| V5-1 | 快照优先，PTY 按需 | persistentPreference（默认 snapshot）下，term_run(persist: true) 的普通命令（echo、cd、export）走快照快速路径，每次只有一次 shell.execute；函数/alias 定义、source、交互程序（read/select/vim/ssh 等）首次出现时自动路由到 PTY（tests/persistent-router.test.js） |
| V5-2 | 自动播种不丢状态 | 首次路由到 PTY 前用快照状态（cwd + 导出变量）播种 PTY shell（seedCommand，bash/pwsh 方言），结果为 routed to the PTY persistent shell (...) 带 note；播种命令计入 PTY 调用（tests/persistent-router.test.js：默认偏好路由用例） |
| V5-3 | 显式偏好与 V4 兼容 | persistentPreference: 'pty' 全部命令走 PTY（full 预设默认）；'off' 保持 V4 行为（persistentMode 全权决定，mode() 报告 pty/snapshot 而非 router）；PTY 不可用时路由退化到快照并在 term_state.notes 说明（tests/contract.test.js、tests/host-contract.test.js） |
| V5-4 | 按 Agent 记忆默认后端 | 一旦某 Agent 路由到 PTY，后续脚本与普通命令沿用 PTY 默认后端（state(owner).default_mode）；reset 清空两边状态与偏好（tests/persistent-router.test.js） |
| V5-5 | term_state/客户端可观测 | term_state.persistent.mode 报告 Agent 当前默认后端（无状态时报告有效模式）；状态面板 modeLabel 识别 router（panel.modeRouter zh/en）；term_run 结果卡片沿用既有 terminal 卡片（scripts/verify-card.mjs） |
| V5-6 | 配置校验 | persistentPreference 只接受 snapshot/pty/off，非法值启动时报错（tests/persistent-router.test.js 末用例） |

### 6.2 里程碑

**M10 快照优先与自动路由——已实现**
1. src/config.js 增加 persistentPreference（默认 snapshot；full 预设为 pty；compat/conservative/standard 为 snapshot），resolveConfig 校验。
2. 原 PTY 实现迁到 src/persistent-pty.js，src/persistent.js 只做再导出，既有 tests/persistent.test.js 与 tests/persistent-script.test.js 的导入路径不变。
3. 新增 src/persistent-router.js：classifyPersistentCommand（函数/alias 定义、source/.、交互程序、sudo/doas）、seedCommand（cd/Set-Location + export/$env:）、createPersistentRouter（run/runScript/runBackground/reset/state/mode/noticeMode）。
4. src/index.js 改用 router（快照与 PTY 两个注册表都传入）；src/persistent-snapshot.js 增加 raw(owner) 供播种。
5. tests/persistent-router.test.js 覆盖分类、播种、默认/pty/off 偏好、无 PTY 退化、脚本/后台路由、reset、term_state、term_run 端到端、配置校验。

**M11 状态与观测——已实现**
6. src/tools.js 的 term_state：persistent.mode 报告 Agent 默认后端（term_state 有状态时取 shell.default_mode，否则取 noticeMode()）；shell 在默认后端为 PTY 时报告 PTY 会话。
7. client.js modeLabel 支持 router，字典增加 panel.modeRouter（zh/en），状态面板不显示无标签的模式。
8. noticeMode()：snapshot 偏好下报告快照（有效默认），pty 偏好下在 PTY 不可用时报告快照（供 capabilityNotes 降级说明）。

**M12 验证与文档——已完成**
9. node --test "tests/*.test.js"（132 通过）、node scripts/verify-card.mjs（7 项 PASS）、node scripts/build.mjs（lib/ 重建）。
10. README 配置表与模式说明、IMPLEMENTATION-NOTES §12、VALIDATION 的 V5 验证条目同步。

### 6.3 明确不做

- 不在插件内实现第二套 PTY 或进程执行器；只复用宿主 ctx.shell/ctx.terminals/ctx.jobs。
- 不给快照模式模拟函数/alias/交互程序：这些命令直接路由到 PTY（或没有 PTY 时保持快照并标注限制）。
- 不改变宿主工具的默认隐藏策略（disableHostTools 默认仍为 []）。
- 不把后台 job 路由到 PTY 快照以外的新执行器；后台命令按同一命令路由判断选择后端。

## 7. 结构化结果字段约定（V5 后评审）

> 结论：`term_run` 的结果字段已经是「核心 + 按 kind 分叉 + 可选扩展」的结构，不再增加新的必填字段；需要优化的是**可选字段的判别式与文档化**，以及让模型/卡片/脚本三者使用同一套字段语义。以下各项均只做附加与文档化，不改已有字段类型。

### 7.1 已确认的约定

| 项 | 约定 | 落点 |
|---|---|---|
| `ok` | 派生字段：`exit_code === 0 && signal === null && !timed_out && !killed`，不独立存储 | `finalizeForeground` |
| `mode` | **仅 `persistent: true` 的结果**出现：快照为 `"snapshot"`，PTY 为 `"pty"`；一次性 run 不带 | `RUN_RESULT_SCHEMA`（新增 `mode` 枚举字段） |
| `routed` / `routed_reason` | 仅路由到 PTY 的调用出现：`routed: true` + 原因（与 `note` 前缀一致）；`note` 仍保留，供纯文本渲染 | `RUN_RESULT_SCHEMA`（可选字段）+ router `routedNote` |
| 按 kind 的字段集 | `foreground`：`stdout`/`stderr`/`sandbox`/`note`/`persistent`/`mode`/`routed`/`routed_reason`/`reset`/`reset_reason`；`promoted`：`job_id`/`stdout`/`stderr`/`sandbox`；`background`：`job_id`/`note` | `RUN_RESULT_SCHEMA` 的 oneOf 三分支 |
| `additionalProperties: false` | 每个分支封闭，未知字段由 schema 拒绝；新增字段先加 schema 再加实现 | `RUN_RESULT_SCHEMA` |
| `status_meta.schema` | 版本化（当前 `1`），客户端只读该版本；`presentMeta.schema` 同样版本化 | `contract.js` |

### 7.2 不做的改动（评审结论）

- 不把 `ok` 拆成 `status: "succeeded" | "failed" | "timed_out" | "killed" | "signal"`：现有四个布尔字段已能区分且卡片/渲染依赖它们，拆分是破坏性变更。
- 不在 `stdout`/`stderr` 上增加 `lines` 计数或摘要：字节数与 `truncated` 已够用，摘要会让同一内容有两份事实源。
- 不把 `term_session` 结果的宿主字段重命名/扁平化：它们原样转发宿主 `terminal_*` 结果，保持透传语义。
- 不给 `background`/`promoted` 补 `stdout`/`stderr`：后台输出通过 `term_output`/`term_state` 读取，保持三 kind 的字段集差异是刻意的。
