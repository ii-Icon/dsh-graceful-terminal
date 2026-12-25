# 更优雅的终端（Graceful Terminal）

> 状态：V1 已实现（`src/` → `lib/`，`node scripts/build.mjs` 构建；`node --test "tests/*.test.js"` 运行测试）。实现备注见 [IMPLEMENTATION-NOTES.md](IMPLEMENTATION-NOTES.md)。

DeepSeek Harness 插件：让 Agent 以更少、更准的调用使用终端命令行。

- 包名：`dsh-graceful-terminal`
- 显示名：`更优雅的终端` / `Graceful terminal`
- 规范：[工作区根规范](../../docs/DSH-插件开发规范.md)

## 文档

| 文件 | 内容 |
|---|---|
| [DESIGN.md](DESIGN.md) | 背景、DSH 终端现状与痛点分析、解决方案、能力分层、数据流、痛点映射、配置、风险、里程碑与已决问题 |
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
- 默认隐藏宿主一次性 `bash`/`pwsh`（`disableHostTools` 可配置，默认 `["bash", "pwsh"]`），模型只看到 `term_*` 一套入口；持久工具、`job_*`、`terminal_*` 不受影响。
- 指引 section：告诉模型何时用 `term_run`/`term_output`/`term_state`，如何解读非零退出与沙箱拒绝，并明确"数据处理/解析/计算用 `term_run(language: "python", script)`，不要写一次性 `.py` 文件"。
- V2 计划：`term_session` 统一封装 `terminal_*`（与宿主 `terminal_*` 默认共存，指引优先推荐 `term_session`），可选持久 shell 封装（`enablePersistent` 默认关闭）。

## V1 暂定工具一览

| 工具 | 说明 |
|---|---|
| `term_run` | 执行一条命令或一段脚本，返回结构化结果；支持 `language`（`shell`/`python`/`node`）、`command`/`script`、`workdir`、`timeout`、`on_timeout`（`promote`/`kill`）、`max_bytes`、`stdin`（仅 shell） |
| `term_output` | 用 `cursor` 续读截断输出的一页 |
| `term_state` | 返回当前 Agent 的 shell 方言、session cwd、后台 job、终端会话摘要，以及环境变量名清单（`env.dsh`/`env.session`） |

## 已知限制

- 安装前需先 `node scripts/build.mjs` 生成 `lib/`；运行期不依赖任何宿主 `@deepseek-ai/*` 包，错误类与 Config 校验自带（见 [IMPLEMENTATION-NOTES.md](IMPLEMENTATION-NOTES.md) §7）。
- 公开 API 以运行中 DSH 的 0.2.2-rc.5 为准；源码参考版本为 0.4.0-alpha.1。V1 未使用实验 API（`terminal_*`、`run_code`）。
- 不修改宿主的沙箱、审批、`ctx.shell`/`ctx.terminals`/`ctx.jobs` 语义，也不接管用户手动终端。
- 0.2.2 的 `JobRegistry` 没有 `detach()`：`on_timeout: "promote"` 在超时时降级为停止任务（返回 `killed`、`timed_out`、`note: "timed out"`），不会变成后台任务；`run_in_background: true` 不受影响。
- 默认隐藏 `bash`/`pwsh` 通过 `agent.ctx.tools.restrict({ deny: [name] })` 逐名应用，只在工具存在时生效，`tools/change` 时重试；设 `disableHostTools: []` 恢复共存。
- 脚本解释器默认取 PATH 上的 `python`/`node`（Windows 上 `python` 可能是旧版 PATH 项），可用 `pythonPath`/`nodePath` 指定；探针失败返回 `SCRIPT_RUNTIME_UNAVAILABLE`，不回退 shell。
- 真实宿主验证（Desktop 0.2.2-rc.5）记录在 [IMPLEMENTATION-NOTES.md](IMPLEMENTATION-NOTES.md) §8；未在真实会话中实测的项已在该节列出。
