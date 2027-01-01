# 更优雅的终端（Graceful terminal）

更少、更准的终端调用：`term_run` 一次执行返回结构化结果（退出码/信号/超时/耗时/cwd/分页输出/沙箱事实），`term_output` 续读截断输出，`term_state` 汇总 Agent 的终端状态，`term_session` 封装交互式终端，`term_run(persist: true)` 按 Agent 保留持久 shell（PTY 或快照模式，V5 起快照优先、按需自动路由到 PTY）。

## 能力一览

- **一次性执行与脚本**：`term_run` 支持 `language: "shell" | "python" | "node"`，`command`/`script` 免落盘（脚本经 stdin 交给解释器），`timeout` + `on_timeout`（`promote` 转后台 / `kill` 终止），`max_bytes` 分页。
- **结构化结果**：`ok`/`exit_code`/`signal`/`timed_out`/`killed`/`duration_ms`/`cwd`，`stdout`/`stderr` 带 `bytes`/`truncated`/`cursor`/`spill_path`；按 `kind`（`foreground`/`promoted`/`background`）分字段集，`additionalProperties: false`。
- **持久 shell**：`term_run(persist: true)` 保留 `cd` 与导出变量；`persistentMode: auto | pty | snapshot`；`persistentPreference: snapshot | pty | off` 让普通命令走快照快路径、函数/alias/`source`/交互程序自动路由到 PTY 并从快照状态播种。
- **交互终端**：`term_session(action)` 在宿主 `ctx.terminals` 可用时注册，封装 `open`/`send`/`read`/`signal`/`close`/`list`。远程 shell 通过宿主的登录通道（ssh-agent、ControlMaster、`sshpass -f` 或 `plink -pwfile`）完成登录；插件不接收、不保存、不转发密码。
- **观测与卡片**：`term_state.status_meta`（schema 1）驱动 Web 终端状态面板与活动项；`term_run` 结果带 `headline`/`truncated`/`sandbox_denied` 等展示元数据。
- **沙箱升级**：执行器支持时接受 `sandbox_permissions` + `justification`，经宿主审批服务做同轮一次性升级。

## 版本定位

`0.1.0`：首个可用版本。自动化验证：单元测试与卡片检查通过；界面渲染、宿主热重载与性能测量在机制层面验证，未在真实桌面会话中逐项计时。

## 依赖与降级

- 一次性工具只需宿主 `ctx.shell`。
- `term_session` 与 `term_run(persist: true)` 需要 `ctx.terminals`（来自 `@deepseek-ai/dsh-experimental-terminal-bundle`）；未挂载时自动降级：`term_session` 不注册，持久 shell 走快照模式（需 `ctx.shell`），`term_state.notes` 说明原因。
- 在 Desktop profile 中启用终端 bundle 时，需让插件与 `optional-persistent-terminals` 使用同一 `isolate.terminals` 标签（见仓库 `README.md`「启用步骤」）。
