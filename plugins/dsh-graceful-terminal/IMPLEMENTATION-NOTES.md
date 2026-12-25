# Graceful Terminal 实现备注

## 1. 当前阶段与状态

- 阶段：**设计**（目录骨架 + 设计文档 + V1 规格）。没有可运行的 `lib/` 产物。
- 构建方式：V1 拟使用 TypeScript + `tsdown` 打包 Host 半（`src/index.ts` → `lib/index.js` + `lib/types`），Client 半（`lib/client.js`）在 V2 需要时再加；构建配置模仿 `deepseek-harness/packages/client/tsdown.client.ts` 的 `clientBundle` 预设只用于 Client 半，Host 半用普通 tsdown/tsc。
- `package.json` 中的 `main`/`exports` 指向 `./lib/index.js`；在 `pnpm run build` 产出前安装会被宿主拒绝（文件缺失），符合"Misconfiguration fails loud"。

## 2. 目录约定

```
plugins/dsh-graceful-terminal/
├─ package.json          # 插件清单（dsh.bundle.patch、engines、peer/dev 依赖）
├─ cordis.patch.yml      # 一行 insert；禁用 load：见 §3
├─ locale/en.json        # 插件页元数据（英文）
├─ locale/zh.json        # 插件页元数据（中文）
├─ icon.svg              # 插件图标
├─ docs/DETAIL.md        # 插件详情（引用 preview.svg）
├─ docs/DETAIL.zh.md     # 中文详情（引用 preview.zh.svg）
├─ docs/preview.svg      # 英文预览图 640×360
├─ docs/preview.zh.svg   # 中文预览图 640×360
├─ src/                  # 源码（待实现）
│  ├─ index.ts           # apply：注册服务/工具/section
│  ├─ config.ts          # Config Schema
│  ├─ state.ts           # 每 Agent 状态视图与游标
│  ├─ tools/term-run.ts
│  ├─ tools/term-output.ts
│  ├─ tools/term-state.ts
│  └─ adapters/          # shell / jobs / terminals 适配
├─ tests/                # 单元与 Loader 集成测试（待实现）
├─ DESIGN.md
├─ V1-SPEC.md
├─ IMPLEMENTATION-NOTES.md（本文件）
└─ README.md
```

## 3. 安装与运行约束

- `cordis.patch.yml` 直接插入本包行（`id: graceful-terminal`, `name: dsh-graceful-terminal`）。首次安装前先完成构建；安装用 `plugin_manager` 的 `install_bundle`（target 为插件目录绝对路径），不要手写 profile 文件。
- 宿主是 Desktop 0.2.2-rc.5（源码参考为 0.4.0-alpha.1）。实现时**只使用**运行中 DSH `dsh-doc` 参考列出的公开 API；`packages/experimental/tool-terminal` 一类的实验 API 不作为 V1 依赖。
- `package.json` 的 peer 依赖暂列 `@deepseek-ai/cordis`；随实现需要的 `@deepseek-ai/schemastery`、`@deepseek-ai/dsh-tools` 等放 `dependencies`（发布时由 npm 安装）或 `peerDependencies` + `devDependencies`（与宿主共享实例；按根规范 §3 判断）。V1 实现前需核对每个包在 npm 上的可安装性。
- `engines.dsh` 暂写 `>=0.2.2-rc.5`（对应本机 Desktop）；若宿主版本变化再调整。

## 4. 依赖与工具

- V1 计划使用：`@deepseek-ai/schemastery`（Config 校验）、TypeScript、`tsdown`（Host 打包）、`vitest`（测试，若新增测试需要）。这些都应放到 `devDependencies` 或 `dependencies`，**不要**把 `@deepseek-ai/dsh-*` 运行期核心包打进 bundle。
- 构建产物 `lib/index.js` 必须为 ESM，`export const name/inject/apply/Config`，**不得**同时有 default export（根规范 §2）。
- 不使用任何未在 `dsh-doc` 中列出的内部路径 import（例如 `@deepseek-ai/dsh-tools/src/...`）。

## 5. 样式 / Client 半

- V1 **不含** `client.js`；因此 `dsh.client` 与 `./client` 导出在 V1 的 `package.json` 中先不声明。当 V2 加入终端状态面板时，按根规范 §8 补齐 `dsh.client`、`exports["./client"]`、`clientBundle` 预设构建、主题 token 与 locale 文案。
- 预览图（`docs/preview.svg` / `preview.zh.svg`）只是插件页插图，不依赖 Client 运行时候选。

## 6. 第一次实现的具体顺序

1. 在运行中 DSH 里用 `dsh-doc` 核对 V1-SPEC §9 的 7 项公开接口。
2. `src/config.ts` + 测试（加载失败用例）。
3. `src/adapters/shell.ts`：封装 `ctx.shell.resolve/execute`，输出 `TermRunResult`（先不接 jobs promote，用 `'kill'` 验证主流程）。
4. `src/tools/term-run.ts`、`term-output.ts`、`term-state.ts` 及 `apply`。
5. 接入 jobs promote（复用宿主 `tool-bash` 的做法）与 sandbox 拒绝事实解析。
6. 指引 section（或按核对结果降级）。
7. 构建 → `plugin_manager` 安装 → 新会话真实任务验证（成功、非零退出、截断分页、超时 promote、沙箱拒绝、取消）。
8. 补 HMR 与配置测试。

## 7. 风险与待定

- **工具名先验**：`term_run` 不如 `bash` 直观，模型可能继续调用宿主 `bash`；指引 section 与描述需强调"结构化结果"，并在首个真实任务中观察模型选择。
- **promote 语义**：`on_timeout: 'promote'` 需要 `ctx.jobs` 的 attached/detach 能力；若 0.2.2-rc.5 未公开给第三方插件，V1 降级为 `'kill'` 并在 `notes`/文档标注，不阻塞发布。
- **游标容量**：被截断输出可能很大；V1 只保存续读所需引用（spill 路径 + 偏移）而不是复制全文；若执行器不提供 spill 路径，则需在插件内按页缓存并设置总上限，超限丢弃并返回 `CURSOR_EXPIRED`。
- **跨重启**：游标与会话内状态不跨进程重启保留；重启后 `term_output` 返回 `CURSOR_UNKNOWN` 并提示重新运行命令。
- **安全文本**：结果文本可能包含 ANSI 控制序列或敏感输出；`render` 按执行器原样返回文本，不做内容改写；不把输出写入插件外的地方。
