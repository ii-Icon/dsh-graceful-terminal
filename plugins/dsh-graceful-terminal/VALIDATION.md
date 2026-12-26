# 真机验证清单（Graceful Terminal V1 + L2）

本文列出需要**真实 DeepSeek Harness 会话**（Desktop 0.2.2-rc.5 或更新，启用 `dsh-graceful-terminal` 与 `@deepseek-ai/dsh-experimental-terminal-bundle`）才能完成的验证项。单元测试覆盖的行为（`node --test "tests/*.test.js"`，90 项）不在此重复。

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
| 1 | | | | | | |
| 2 | | | | | | |
| 3 | | | | | | |
| 4 | | | | | | |
| 5 | | | | | | |
| 慢 | | | | | | |

---

## B. 持久 shell 重置语义

B1–B4 每项完成后都用 `term_state()` 确认 `persistent.shell` 显示新会话（新的 `pty-N`）。

### B1 超时重置

```
term_run(description: "force a persistent command timeout", command: "Start-Sleep -Seconds 30", persist: true, timeout_ms: 1500)
```

**预期**：返回 `timed_out: true`、`killed: true`、`ok: false`、`reset: true`、`reset_reason: "persistent shell command timed out"`，`note` 含 `was reset`；随后 `Get-Location` 在新的 `pty-N` 上成功执行，cwd 为会话工作目录。

### B2 超时后旧 shell 已终止

```
term_session(action: "list")
```

**预期**：不出现超时前的旧 `pty-N`，或显示为 exited（取决于宿主列表语义）；出现新 `pty-N`。

### B3 用户中止重置

在 `term_run(description: "sleep until aborted by the user", command: "Start-Sleep -Seconds 20", persist: true)` 执行期间，用 GUI 的停止/中断按钮中止当前 turn。

**预期**：该工具调用被中止（`ABORTED` 或工具被取消）；下次 `term_run(persist: true)` 使用新 `pty-N`，`note`/`reset_reason` 为 `persistent shell command aborted`。

### B4 worker 退出后重建

在持久 shell 里执行退出命令（引入前端不可恢复的退出）：

```
term_run(description: "exit the persistent shell process", command: "exit", persist: true)
```

**预期**：返回 `reset: true`、`reset_reason: "persistent shell exited"`（或 `killed by signal`），`note` 含 `was reset`；下次调用新建 shell。

---

## C. 沙箱升级审批

**前置**：当前 profile 的命令沙箱策略需为受限模式，且审批通道可交互（例如 `approval` 策略不是 `never`；默认 Desktop 配置可能不满足，若工具 schema 里没有 `sandbox_permissions` 字段，说明宿主未启用受限执行器，本项跳过并记录）。

**操作**（新会话）：

```
term_run(description: "try to write outside the sandbox", command: "<被沙箱拒绝的命令>", sandbox_permissions: "workspace-write", justification: "测试升级审批")
```

**记录**：是否弹出审批请求；同意后命令是否以升级模式执行并成功；拒绝后是否返回 `SANDBOX_ESCALATION_REJECTED` 且没有启动任何进程；无审批服务时是否返回 `SANDBOX_ESCALATION_UNAVAILABLE`。

**实际结果**：

---

## D. 客户端卡片目视

**操作**：在 Web GUI 里执行一次 `term_run`（输出超过 20 行以触发分页折叠）、一次 `term_output`、一次 `term_state`；刷新页面，确认卡片仍从会话事件重放出来。

**预期**：卡片显示退出状态、耗时、stdout/stderr 区域、分页/折叠控件正常；错误结果（如超时）有 `reset` 提示；刷新后重放一致；深浅色主题下文字可读。

**实际结果**：

---

## E. `disableHostTools: []` 回归

把 `graceful-terminal` 的 config 改为 `disableHostTools: []`，重启并新建会话：

1. 工具表同时出现 `bash`/`pwsh` 与 `term_run`/`term_output`/`term_state`/`term_session`。
2. 用宿主 `bash` 与 `term_run` 各跑一条命令都能成功。

改回默认（省略 `disableHostTools`）后新建会话，工具表只保留 `term_*`。

**实际结果**：

---

## F. HMR 卸载恢复

在插件已被加载的 profile 中（通过 `plugin_manager` 执行 `set_plugin` 禁用，或重载插件），确认：

1. `term_*` 工具从工具表消失；
2. 宿主 `bash`/`pwsh` 恢复可见（插件对每个 Agent 持有的 `tools.restrict` deny 层随插件 fiber 一起被销毁，宿主工具定义本身从未被改动；事件监听是 `ctx.on`，随插件卸载一并移除）；
3. 重新启用并新建会话后 `term_*` 回来，没有重复注册错误。

**实际结果**：

---

## 结论汇总

| 项 | 状态 | 备注 |
|---|---|---|
| A 首条命令计时 | | |
| B1–B4 重置语义 | | |
| C 沙箱升级 | | |
| D 客户端卡片 | | |
| E disableHostTools: [] | | |
| F HMR 卸载恢复 | | |
