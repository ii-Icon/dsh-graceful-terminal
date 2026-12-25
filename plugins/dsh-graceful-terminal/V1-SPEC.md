# Graceful Terminal v1 规格

本文件定义 `dsh-graceful-terminal` 第一个可用版本的工具、配置、结果字段与验收标准。实现必须遵守工作区根目录 [DSH-插件开发规范](../../docs/DSH-插件开发规范.md)（下称"根规范"），并在实现前用运行中 DSH 的 `dsh-doc` 参考核对下列公开接口。

## 1. 范围

V1 交付三个模型侧工具和一个 system prompt section：

| 交付物 | 必选 | 依赖的宿主服务 |
|---|---|---|
| `term_run` | 是 | `tools`、`shell`、`systemPrompt`（`shellEnv` 可选；`jobs` 可选） |
| `term_output` | 是 | `tools` |
| `term_state` | 是 | `tools`（`shell`/`terminals`/`jobs` 可选） |
| 指引 section | 由 `Config.guide` 控制（默认开） | `systemPrompt` |

V1 **不包含** `term_session`（放到 V2，见 [DESIGN.md](DESIGN.md) §3.2）。V1 **不**注册持久 shell 工具。

## 2. `Config`（Schemastery）

```ts
export interface Config {
  /** 首选的超时毫秒数；执行器若配置更小的上限会裁剪，不会突破执行器上限。 */
  defaultTimeoutMs: number
  /** term_output 单页读取的字节上限（UTF-8 边界截断）。 */
  pageSizeBytes: number
  /** 是否注册 system prompt 终端使用指引。 */
  guide: boolean
  /** 隐藏的宿主工具名；仅允许 bash/pwsh。 */
  disableHostTools: string[]
}
```

- `defaultTimeoutMs`：默认 `120000`（与 `bash-local`/`pwsh-local` 的 `timeoutMs` 默认值一致；以运行中 DSH 的配置目录为准核对）。仅在 `term_run.timeout` 缺省时作为请求值传给 `ctx.shell.resolve`。
- `pageSizeBytes`：默认 `16384`，最小 256。
- `guide`：默认 `true`。
- `disableHostTools`：默认 `[]`；每个元素只能是 `bash` 或 `pwsh`；在 `apply` 内用 `ctx.tools.restrict()` 隐藏，卸载自动失效。
- 非法配置（如 `pageSizeBytes < 256`、`disableHostTools` 含未知值）必须在加载时失败。

## 3. `term_run`

### 3.1 参数（`parameters`）

| 参数 | 类型 | 必选 | 说明 |
|---|---|---|---|
| `description` | string | 是 | active voice，5–10 词，展示在 UI；非空 |
| `command` | string | 是 | 当前方言下的命令（bash 或 pwsh，由组合决定） |
| `workdir` | string | 否 | 相对路径基于 Session 当前目录解析 |
| `timeout` | number | 否 | 毫秒；执行器裁剪到 `[1, maxTimeoutMs]`；缺省用 `Config.defaultTimeoutMs` |
| `on_timeout` | `"promote" \| "kill"` | 否 | 默认 `promote`：超时后命令留在后台成为 job；`kill` 则终止 |
| `max_bytes` | number | 否 | 本次结果中 stdout/stderr 各自的展示上限（不超过执行器输出上限） |
| `stdin` | string | 否 | 小文本写入 stdin 后关闭；缺省不写 |

`description` 在 schema 中的顺序在 `command` 之前。

### 3.2 返回值（规范 JSON，`output.schema`）

```ts
type TermRunResult =
  | {
      kind: 'foreground'
      ok: boolean
      exit_code: number | null
      signal: string | null
      timed_out: boolean
      killed: boolean
      duration_ms: number
      shell: 'bash' | 'pwsh'
      cwd: string
      stdout: OutputChunk
      stderr: OutputChunk
      sandbox: { mode: string; denied: boolean }
    }
  | {
      kind: 'background'
      job_id: string
      shell: 'bash' | 'pwsh'
      cwd: string
      note: string
    }
  | {
      kind: 'promoted'
      job_id: string
      shell: 'bash' | 'pwsh'
      cwd: string
      note: string
    }

type OutputChunk = {
  text: string
  bytes: number
  truncated: boolean
  cursor: string | null   // 非 null 时可用 term_output 读取后续
  spill_path: string | null
}
```

- `ok`：`exit_code === 0 && !signal && !timed_out && !killed`。非零退出不是工具错误结果（沿用宿主约定 `[exit code: N]` 语义，但以结构化字段呈现）。
- `cwd`：`ctx.shell.resolve()` 解析后的绝对工作目录（`spec.workdir`）。
- `shell`：由挂载的执行器决定。判断方式以 `ctx.shell.spawnSpec`/执行器自身公开字段或 `process.platform` 为准；实现处必须写注释说明获取途径。
- `sandbox.denied`：结果文本或结果结构中存在沙箱拒绝事实时置 `true`（如 `[sandbox: file access denied under <mode> mode]`）；`mode` 取自本次会话的沙箱策略/拒绝文本。拒绝是策略事实，不是命令失败。
- 截断：`OutputChunk.truncated` 为真时必须有 `cursor`；游标是插件内不透明字符串，按 `session`/`agent` 维度保存被截断的输出（存 spill 文件时由执行器给出路径；插件只存续读所需的引用/偏移）。
- `duration_ms`：从 `execute()` 开始到 `result()` 结束的时间；`kind: 'promoted'` 时记录前台等待已用的时间。

### 3.3 执行流程

1. 校验参数（`description` 非空、`timeout > 0`、`on_timeout` 合法、`max_bytes > 0`）。
2. 构造 `ShellExecRequest`：`command`、`workdir`、`timeoutMs`、`onExpiry: on_timeout === 'kill' ? 'kill' : 'none'`、`stdin`、`signal: exec.signal`、`stdoutMaxBytes`，如有 `ctx.shellEnv` 则附加 `dshEnv` 快照。
3. `const spec = ctx.shell.resolve(request)` 后调用 `ctx.shell.execute(spec)`。`timeout` 超限由执行器裁剪。
4. `on_timeout: 'promote'` 且存在 `ctx.jobs` 时：命令一开始就注册为 attached job（或按宿主 `tool-bash` 的同等做法），等待到 `timeout`；超时后 detach 并返回 `kind: 'promoted'` 与 `job_id`，已产生的输出作为该 job 的首次可读输出。
   - 若 `ctx.jobs` 不存在或 `promoteOnTimeout` 不可能（无 job registry），则回退为执行器的 `'kill'` 超时路径，结果 `timed_out: true, killed: true`。
5. `on_timeout: 'kill'`：直接使用执行器的 `'kill'` 策略，返回 `kind: 'foreground'` 且 `timed_out` 可能为真。
6. `exec.signal` 触发时：停止等待，按宿主约定让工具返回被中止（抛出/返回中止错误，遵循根规范"遵守 `exec.signal`"）。
7. 基础设施失败（如工作目录不可用、shell 不存在）由 `ctx.shell.execute`/`result()` reject；插件把它转为带稳定 `code` 的 `HarnessError` 子类（如 `SHELL_UNAVAILABLE`、`WORKDIR_UNAVAILABLE`），而不是吞掉。
8. **只读结果**：写入 `ctx.jobs` 与游标状态，不能修改 session log；不依赖全局可变状态。

### 3.4 渲染与展示

- `output.render(_args, value)`：生成紧凑文本，例如：

  ```
  exit 0 · bash · 312ms · cwd D:\WorkSpace\proj
  <stdout text>
  <stderr text，非空时才出现>
  [truncated 40000 of 132000 bytes; call term_output with cursor "c-…" for the next page]
  ```

  不生成重复的 `[exit code: N]` 行（结构化字段已经给出）。
- `output.presentationMeta(_args, value)`：纯函数，返回可重放 JSON：

  ```ts
  { kind, exit_code, signal, timed_out, killed, duration_ms, shell, cwd,
    truncated: boolean, cursor: string | null, sandbox_denied: boolean,
    job_id?: string }
  ```

  不包含 stdout/stderr 正文（避免大体积元数据）；不包含时间戳等不可重放内容。
- `presentCall` / `presentResult`（若 V1 需要，遵循宿主批准：`card` render intent 纯函数；V1 可先返回 `undefined`/通用卡片，等待 UI 评估）。

### 3.5 错误码

| 情况 | 类型 | code |
|---|---|---|
| 参数非法 | `ToolArgsError` | `INVALID_ARGS` |
| 无调用 Agent（需要 owner 时） | `ToolContextUnavailableError` | `TOOL_CONTEXT_UNAVAILABLE` |
| 取消 | 宿主中止约定 | `ABORTED` |
| shell 不可用 | `HarnessError` 子类 | `SHELL_UNAVAILABLE` |
| 工作目录不可用 | `HarnessError` 子类 | `WORKDIR_UNAVAILABLE` |
| 游标不存在/过期 | `HarnessError` 子类 | `CURSOR_UNKNOWN` |
| 宿主无 `ctx.terminals`（V2 用） | `HarnessError` 子类 | `TERMINAL_UNAVAILABLE` |

## 4. `term_output`

### 4.1 参数

| 参数 | 类型 | 必选 | 说明 |
|---|---|---|---|
| `cursor` | string | 是 | 来自 `term_run`/上一页 `term_output` 的 `cursor` |
| `max_bytes` | number | 否 | 本页字节上限；缺省 `Config.pageSizeBytes` |

### 4.2 返回

```ts
{
  text: string
  bytes: number
  cursor: string | null   // 还有后续页时为新游标
  done: boolean           // 无后续页时为 true
}
```

- 按 UTF-8 边界截断；不拆分多字节字符。
- 游标状态按 Agent 隔离；卸载插件时清除全部游标（对象释放即可）。
- 游标不存在或已过期 → `CURSOR_UNKNOWN`；不返回其他 Agent 的输出。

### 4.3 渲染

`output.render` 直接输出 `text`，并在 `done === false` 时追加一行 `[more; cursor "…"]`。`presentationMeta` 返回 `{ bytes, done, cursor }`。

## 5. `term_state`

### 5.1 参数

无参数（`parameters: {}`）。

### 5.2 返回

```ts
{
  shell: 'bash' | 'pwsh' | null
  session_cwd: string | null
  jobs: { job_id: string; kind: string; status: string }[]   // 来自 ctx.jobs，若可用；仅当前 Agent 可读的 job
  terminals: { sessionId: string; name: string; status: string; cwd?: string; control?: 'agent' | 'user' }[]  // 来自 ctx.terminals.list()（若可用）
  notes: string[]  // 例如 ["persistent shell not enabled in v1", "jobs service unavailable"]
}
```

- 只读；不修改任何状态。
- 可选服务一律 `ctx.get('name')`；不可用时对应字段为空数组并写入 `notes`。
- `session_cwd`：Session 当前工作目录（来自宿主工作目录服务或最近一次 `term_run` 的解析结果；以运行中 DSH 可用的公开接口为准）。
- 终端列表仅返回当前 Agent 拥有的会话；用户控制态用 `control: 'user'` 表示（V2 再细化）。
- 不返回环境变量值；V1 不暴露变量名。

## 6. 指引 section

通过 `ctx.systemPrompt.section()` 注册（名称如 `graceful-terminal.guide`，order 取固定值；具体 API 以运行中 `dsh-doc` 参考核对）。内容（英文，sentence case，静态文本）：

```
Prefer term_run for shell commands; it returns exit code, cwd, truncation, and sandbox facts as structured fields.
Read a truncated result with term_output and its cursor instead of re-running the command.
Call term_state when you need the current shell, session directory, or background jobs.
A non-zero exit code is a result to interpret, not a tool error; check sandbox.denied before retrying with broader access.
```

- 指引文本随 `Config.guide` 开关和已挂载执行器方言生成，其余保持静态，保证 prefix-stable。
- 不在此 section 增删工具定义或系统提示的其他内容。

## 7. HMR 与清理

- 所有工具注册、section 注册、`ctx.tools.restrict()` 调用、事件监听、定时器都在 `apply` 内经 `ctx.effect`/registry disposer 注册。
- 卸载后再次加载：工具不重复、`restrict` 不残留、游标状态重新为空。
- 适配器不持有 `setInterval`；等待 promotion 的超时用可取消的 timer 并随 `exec.signal` 清理。

## 8. 测试清单

| 层 | 用例 |
|---|---|
| 单元 | 参数校验各失败路径；`on_timeout` 两值；`max_bytes` 分页与 UTF-8 边界；游标隔离（两个 Agent 互读不到）；`presentationMeta` 只含白名单字段且为纯函数 |
| 集成（Loader 真实组合） | `term_run` 返回结构化字段；非零退出 `ok=false`；截断后 `term_output` 续读直到 `done`；`on_timeout: promote` 产生 `job_id` 且 `job_output` 可读；`on_timeout: kill` 返回 `timed_out`；沙箱拒绝结果 `sandbox.denied=true`；`term_state` 在无 `jobs`/无 `terminals` 时返回空数组 + notes |
| HMR | 加载→注册→卸载→断言工具/section/restrict 全部释放→再次加载成功 |
| 配置 | 非法 `Config` 加载失败；`disableHostTools: ["bash"]` 后 `bash` 不可见、`pwsh` 仍可见；`guide: false` 不注册 section |
| 取消 | 前台运行中 abort `exec.signal`，工具中止且不残留 job/timer |
| 可重放 | 保存结果后重放，`presentationMeta` 与 `render` 输出与首次一致 |

## 9. 待核对项（实现前，用运行中 DSH 的 `dsh-doc` / 源码）

1. `ctx.shell` 的准确方法签名与 `ShellRunResult` 字段名（`exitCode`、`signal`、`timedOut`、`stdout.text` 等）在 0.2.2-rc.5 的可用性。
2. `ctx.jobs` 的 `start`/`detach` 接口是否对第三方插件开放（`tool-bash` 使用了它）。
3. `ctx.systemPrompt.section()` 的注册形式；若不可用，回退为宿主允许的其他静态提示机制或不做指引（并在文档标注）。
4. `ctx.tools.restrict()` 的准确签名与作用域（是否仅影响当前 Agent）。
5. `ctx.shellEnv` 的可选字段/读取方式；`dshEnv` 需要哪些键。
6. 宿主是否对第三方工具应用 `timeout-policy`；`term_run` 是否需要暴露自身的工具级超时。
7. 运行中 DSH 是否存在 `ctx.workingDirectory` 或 Session cwd 的等价公开接口，用于 `term_state.session_cwd`。
