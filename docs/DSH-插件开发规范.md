# DeepSeek Harness 插件开发规范（第三方插件 / Bundle）

本文档基于 `deepseek-harness/` 源码（0.4.0-alpha.1）、内置 `dsh-doc` 技能参考、升级指南，以及本机 Desktop 0.2.2-rc.5 已安装的真实第三方插件（dsh-ppt、dsh-plugin-rea、dsh-session-guard、dsh-design-studio 等）整理，用于在本工作区开发、构建、安装和发布 DSH 插件。

规范分三级：**必须**（平台契约，违反会加载失败或行为错误）、**应当**（官方工程规范，评审依据）、**建议**（本工作区约定）。

---

## 1. 术语与总体模型

| 术语 | 含义 |
|---|---|
| Cordis | DSH 的插件内核（源码 `vendor/cordis`，包名 `@deepseek-ai/cordis`）。所有功能都是 Cordis 插件。 |
| 插件（plugin） | 一个 ESM 模块，导出 `apply(ctx, config)`（function 形态）、对象 `{ name, inject, apply }` 或继承 `Service` 的类。 |
| Bundle | 一个 npm 包，在 `package.json` 中声明 `dsh.bundle.patch` 指向 `cordis.patch.yml`，向 profile 插入若干 Loader 行。插件市场安装的单位是 Bundle。 |
| Profile | 一个运行实例的配置目录（`$DSH_HOME/profiles/<name>`），`package.json` 的 `dsh.profile.bundles` 列出 bundle，`cordis.patch.yml` 是用户覆盖层。 |
| Host 半 / Client 半 | 同一包可同时含 Node 侧入口（`.`, 如 `lib/index.js`）和浏览器侧入口（`./client`, 如 `lib/client.js`）。Client 半由 `dsh.client` 声明。 |
| Slot | Web GUI 的 UI 扩展位（如 `conversation.composer.dock`、`settings.general.group.data.item`），由拥有者组件声明，插件注册组件进去。 |
| 服务（Service） | Cordis 单例能力，挂在 `ctx.<name>`；通过 `inject` 等待、`ctx.get(name)` 可选读取。 |
| 事件（Event） | `ctx.emit/waterfall/serial/parallel/bail` 的命名事件；`namespace/action` 形式。 |

一个典型插件的组成：

```
my-plugin/
├─ package.json          # name/version/type/exports/files/dsh/engines
├─ cordis.patch.yml      # - insert: [ { id, name, config? } ]
├─ index.js              # Host 半：export function apply(ctx, config)
├─ client.js             # （可选）Client 半：window.__ModuleLoader__.load(...)
├─ locale/en.json        # 插件页展示元数据（meta.title/description/detail）
├─ locale/zh.json
├─ icon.svg              # 可选插件图标
├─ docs/DETAIL.md        # 可选详情页
├─ docs/preview.svg      # 可选预览图（16:9）
└─ README.md
```

---

## 2. 插件形态与导出（必须）

1. **Service 包**：`export default class X extends Service { static inject = [...]; constructor(ctx) { super(ctx, 'serviceName') } }`，在 `constructor` 中完成注册。
2. **Function 插件**：具名导出 `name`、`inject`、`Config`、`apply`，**不得同时有 default export**。混用会让 Loader 丢弃具名命名空间（源码 postmortem 0001）。
3. **对象插件**：`export default { name, inject, apply(ctx, config) }`。
4. **可选服务只能 `ctx.get('name')` 读取**；`ctx.<name>` 属性代理只对已声明的 `inject` 生效（对拓扑敏感）。
5. 浏览器侧 Client 模块在 `window.__ModuleLoader__.load({ id, factory, meta })` 内返回 `{ inject, apply(ctx) }`；`factory` 不得有副作用，React 必须通过 `require('react')` 从浏览器模块表获取，禁止自带 React/UMD。
6. ESM：`"type": "module"`；包内相对 import 在源码中写显式扩展名。

### 2.1 Function 插件最小示例

```js
// index.js
export const name = 'my-plugin'
export const inject = ['tools']
export const Config = { /* Schema，见 §5 */ }

export function apply(ctx, config) {
  ctx.tools.register(defineTool({
    name: 'my_tool',
    description: '…',
    parameters: { /* JSON Schema DSL */ },
    async execute(args, exec) { return '…' },
  }))
}
```

### 2.2 生命周期与副作用（必须）

- 所有注册都是副作用：通过 `ctx.effect(() => disposer)`、`ctx.on(event, fn)`、`ctx.tools.register(...)`（返回 disposer）完成。**禁止**在模块顶层或 `apply` 外做全局副作用。
- fiber 状态：`PENDING → LOADING → ACTIVE → UNLOADING → DISPOSED`（失败为 `FAILED`）。`inject` 缺失时插件保持等待；依赖服务消失时插件自动卸载，恢复后自动重载。
- 异步清理并发执行；有顺序要求的清理放在同一个 `effect` 回调里按顺序 `await`。
- 实例内共享状态挂在服务或插件实例上；禁止模块级缓存、全局 `WeakMap`、`globalThis`/`window.__X__` 单例。
- 插件必须能安全卸载/重载（HMR），用测试证明注册被释放。

---

## 3. package.json 契约（必须）

第三方 Bundle 的 `package.json` 至少包含：

```json
{
  "name": "dsh-hello-plugin",
  "version": "0.1.0",
  "type": "module",
  "main": "./lib/index.js",
  "exports": {
    ".": "./lib/index.js",
    "./client": "./lib/client.js",
    "./locale/*.json": "./locale/*.json",
    "./cordis.patch.yml": "./cordis.patch.yml",
    "./package.json": "./package.json"
  },
  "files": ["lib", "locale", "cordis.patch.yml", "docs", "icon.svg", "README.md", "LICENSE"],
  "dsh": {
    "bundle": { "patch": "./cordis.patch.yml" },
    "client": { "platform": "web", "inject": ["@deepseek-ai/dsh-client-locale"] }
  },
  "engines": { "dsh": ">=0.2.2-rc.3" }
}
```

规则：

1. `dsh.bundle.patch` 指向 patch 文件（单个字符串或有序数组）。没有 `dsh.bundle` 的包只是普通依赖，安装时会警告。
2. 有浏览器侧时：`exports` 必须有 `./client`，`dsh.client` 必须有 `platform: "web"`；`dsh.client.inject` 只用于客户端模块到达顺序/组合提示，**不是** Cordis 服务依赖声明（服务依赖写在 Client 模块的 `inject` 数组）。
3. `files` 必须覆盖所有运行时相对 import 与资源（`lib`、`locale/*.json`、`cordis.patch.yml`、`docs`、图标等），否则发布后加载失败。
4. 展示元数据：`exports` 增加 `"./locale/*.json"` 与（有图标时）`"./icon"`；`icon` 字段也可指向包内 SVG（如 `"icon": "./icon.svg"`）。
5. `engines.dsh` 声明与宿主兼容的 SemVer 范围（如 `">=0.2.2-rc.3 <0.3.0-0"`）。存在 `engines.dsh` 时 DSH 只用它检查兼容性（忽略 `@deepseek-ai/dsh*` peer）；缺失时回退检查 peer 范围。`engines.dsh` 中**不得**写 `workspace:`。
6. 依赖声明：
   - 与宿主共享实例的 `@deepseek-ai/*`（如 `@deepseek-ai/cordis`、`@deepseek-ai/schemastery`、Client UI 包）放 `peerDependencies`，并镜像到 `devDependencies`，范围保持一致。
   - 与宿主无关的第三方库（如 `@office-kit/pptx`）放 `dependencies`；浏览器侧专用第三方代码放 `devDependencies` 并被内联进 `client.js`。
   - 本地开发用 `link:<绝对路径>` 安装时，peer 依赖从宿主 profile 的 `node_modules` 解析。
7. 源码仓库内部包另有约束（私有、版本与根一致、`exports["."].types/default` 等），见 §11。

---

## 4. cordis.patch.yml 与组合（必须）

Bundle 通过 patch 把 Loader 行插入 profile：

```yaml
- insert:
    - id: hello
      name: dsh-hello-plugin
      config: {}
```

1. 行字段：`id`（全局唯一，惯例 `<bundle>-<role>`）、`name`（npm 包名、`包名/子路径` 或相对路径）、`config`、`disabled`、`inject`、`intercept`、`isolate`。
2. 一个 bundle 可以插入多行（如 `dsh-design-studio` 插入主行、`-auto`、`-offline`、`-annotations`、`-tool`、`-skill`、preset 行），每行在插件页有独立开关。
3. 补丁方言：`- insert: [rows]` 追加行；带 `id` 的行覆盖已有行，**`config` 整体替换不深合并**，覆盖时须重述全部字段。
4. `!!js` 表达式（YAML 标签，必须双叹号，不能写 `!js`）只允许出现在 `config` 和 `disabled` 字段；表达式中只有 `ctx` 在作用域（`ctx.get('service')` 读取服务）。
5. 路径必须用正斜杠、可移植（相对包根或 `ctx` 推导）；不要硬编码用户机器绝对路径。
6. 层序（后者胜）：各 bundle patch（按 `dsh.profile.bundles` 顺序）→ profile `cordis.patch.yml` → `$DSH_HOME/cordis.patch.yml` → 命令行 `--patch` overlay。
7. **插件不得读写 profile 的 `cordis.patch.yml`**。运行时改配置用 `ctx.get('configEditor').edit(entry, current => ({ ...current, field: value }))`；凭据用 `ctx.credentials.modifyRecord()`。
8. 嵌套分组：`group: true` + `name: cordis:group` 行内嵌 `config` 列表；`isolate: { serviceName: true }` 隔离服务实例。Agent preset 用 `@deepseek-ai/dsh-agent-preset` 行，`config.id` 用小写字母数字连字符，Loader 行 id 惯例 `preset-<id>`。
9. 纯配置型 Bundle（如 MCP）插入已安装的 `@deepseek-ai/dsh-mcp-client` 行，配置 `serverName`、`transport`（`streamable-http` 或 `stdio`）、`url` 或 `command`/`args`/`env`/`cwd`、`failOnStartupError: true`；工具名形如 `mcp__<serverName>__<tool>`。

---

## 5. 配置（Config）与校验（必须）

```ts
export interface Config {
  greeting: string
  maxRetries: number
  verbose?: boolean
}
export const Config: Schema<Config> = Schema.object({
  greeting: Schema.string().default('Hello'),
  maxRetries: Schema.number().default(3),
  verbose: Schema.boolean().default(false),
})
export function apply(ctx: Context, config: Config) { /* … */ }
```

1. 默认值写在 schema 字段里；**禁止硬编码可调参数**（部署间会变化的取值必须是可校验的 `Config` 字段）。协议常量、外部规范、安全不变量保持固定。
2. `Config` 必须是 Schema 对象（`@deepseek-ai/schemastery` 的 `Schema.object`），不能导出普通对象。
3. 配置非法时在加载时失败（fiber `FAILED`），错误信息要可定位到字段。
4. 热更新：普通字段改动热替换插件实例；`.volatile()` 字段原地更新，用 `config.x.get()` 读取。
5. 嵌套/复杂默认值用 `Schema.object` 的默认对象；不要用隐藏的 `?? default` 在 `apply` 里兜底。
6. 边界处的输入（配置、工具 JSON 参数、文件、进程、wire 数据）必须校验；同进程 TypeScript 已保证的类型不要重复运行时校验。

---

## 6. 工具开发规范（必须）

工具定义使用 `@deepseek-ai/dsh-tools` 的 `defineTool`：

```ts
ctx.tools.register(defineTool({
  name: 'greet',
  description: 'Greet someone by name.',
  parameters: {
    name: { type: 'string', required: true, description: 'The name to greet' },
  },
  output: {
    schema: { type: 'string' },
    render: (_args, value) => [{ type: 'text', text: value }],
  },
  async execute(args, exec) {
    return `Hello, ${args.name}!`
  },
}))
```

1. 输入参数走参数 DSL，运行时自动校验；无法用 DSL 表达的约束在 `execute` 中校验并抛 `HarnessError` 子类（带稳定 `code`）。抛出的 `HarnessError` 会被标记 `isError`；其它异常也视为错误但会丢失 `name`/`code`。
2. `execute` 契约：不得修改 `args`/`exec`；`exec.token`/`exec.identity` 不可变；返回值必须是一个规范 JSON 值；必须遵守 `exec.signal` 取消信号。
3. 模型可见的文本（`description`、工具结果、诊断）只写任务相关概念，**不出现 UI、传输或实现词汇**；从模型视角编写。
4. `output.presentationMeta(args, value)` 返回可重放的 JSON 卡片元数据；`presentCall`/`presentResult` 返回 `card` 标签的 render intent（`generic`/`terminal`/`diff`/`read`/`search`/`web`）。这些函数必须是纯函数（会话重放时会运行），不得访问文件系统、网络或进程状态。
5. 工具不导入 UI/传输类型；UI 展示由 Host presenter + Web 卡片从原始事件和持久化结果元数据派生。
6. 会话内注入上下文：`exec.agent.inject({ content, source: { kind: 'my-plugin' } })` 追加持久上下文但**不唤醒**空闲 agent；`agent.followup()` 会唤醒。`source.kind` 必须在 `MessageSourceMap` 中声明合并。
7. 长任务用 `ctx.jobs.start({ kind, label, owner: exec.agent, run })`，返回如 `{ kind: 'background', jobId }` 的句柄，不阻塞工具调用。
8. 限制/拒绝工具调用：优先用 `ctx.tools.restrict()`（仅移除工具）、`ctx.tools.guard()`（同步拒绝）、`tools/pre-execute`（可询问用户）。权限决策必须在真正执行的操作处强制，不能只靠 schema 省略或提示过滤。
9. PTC（程序化工具调用）模式下工具自动可用，无需额外声明。
10. 工具 `name` 用 snake_case，全局唯一（通常带插件前缀）；`description` 与参数 `description` 必须写清行为与返回值。

---

## 7. 服务、事件与扩展点（应当/必须）

### 7.1 服务

- 能力按三角色设计：**Service Definition**（抽象服务与 Request/Result 类型）、**Service Provider**（实现）、**Consumer**（使用方）。Consumer 与 Provider 互不依赖，都依赖 Definition；不要预先拆分，仅在角色独立演化时拆。
- 提供服务：类继承 `Service`，`super(ctx, 'name')`，并通过 `declare module '@deepseek-ai/cordis' { interface Context { name: MyService } }` 声明合并。
- 公开服务方法要有 JSDoc（参数与非 void 返回值）。
- 显式 `resolve(request): Spec` 步骤完成默认值填充，不在 `run()` 里藏 `?? default`。
- 不要为单个内部调用者新增公开服务方法（用私有闭包）；公共操作集需要有当前消费者证据。

### 7.2 事件

- 事件名 `namespace/action`；用声明合并扩展 `Events`，JSDoc 标注 `@mode` 与 `@param`。
- 模式语义：`emit` 同步广播；`bail` 返回首个非 `null`/`false`/`undefined`；`serial` 有序 await 首个非空结果并停止；`waterfall` 是 around 中间件，**监听器必须调用 `next()` 委派**，否则短路整条链。
- 修改决策对象时必须展开原对象（`return { ...decision, allow: true }`），不得原地修改。
- `turn/*`、`step/*`、`tool/call`、`tool/result`、`compaction/*` 是**持久化 session 事件类型**，不是 Cordis 事件；要观察它们，监听 `session/event` 并检查 `event.type`。
- 不要监听 `system-prompt/assemble` 增删工具或文本，改用 `ctx.systemPrompt.section()`。

### 7.3 扩展点优先

- 新行为挂在文档化扩展点上，**不修改 agent-loop**。优先用最弱的合适机制：registry 注册 > 事件监听 > `tools/guard`/`restrict` > `pre-execute` waterfall。
- 业务规则放在独立包/插件里，通过注册面接入；运行时/管理器/网关只做通用编排。
- 不要用新的 session 事件 `type` 追加记录；第三方插件用 `appendPluginRecord()` 的场景仅限 DSH 实验包。
- per-agent 行为在 `agent/created` 中注册到 `agent.ctx`，同时挂在插件自身 effect 上以便卸载时清理。
- 不要轮询 agent 状态；由生命周期事件驱动（如 `agent/status`、`agent/created`）。
- 模型可见 ⟺ 已记录：任何进入模型请求的内容都必须能从 session log 重建；新增模型可见输入需要 session 事件（或 `inject`/`followup` 的消息记录）。

---

## 8. Web Client（浏览器侧）插件规范（必须/应当）

### 8.1 模块注册

```js
window.__ModuleLoader__.load({
  id: '@local/my-decoration',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    function Decoration() {
      return h('svg', { viewBox: '0 0 64 64', width: 48, height: 48, 'aria-hidden': true }, /* … */)
    }
    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('conversation.composer.dock', () =>
          ctx.slots.register({ name: 'conversation.composer.dock', id: 'my-decoration', order: 5 }, Decoration))
      },
    }
  },
})
```

- `factory` 必须无副作用；返回 `{ inject, apply }`；注册全部放在 `apply` 内，清理走 `ctx.effect`/`ctx.on` 返回的 disposer。
- React 从模块表 `require('react')` 获取；禁止 UMD/自带 React；可用的基线模块（`react`、`react-dom`、`@deepseek-ai/cordis`、`zod`、`@deepseek-ai/dsh-client-store`、`ui-slots`、`ui-primitives`、`ui-dockkit`）不要写入 `dsh.client.external`。
- **不得**运行时 import 或重导出其它 feature 插件包的值（`import type` 导入声明可以）；共享运行时代码放在 `client/store` 或浏览器安全 `util/` 包。
- 不得导入 Harness Client 包的值（如 `@deepseek-ai/dsh-client-ui-primitives`、`dsh-client-ui-conversation`）——它们的声明只能 `import type`；不要声明 `dsh.client.external` 来获得这些值。
- 使用插件自带构建时，参考 `deepseek-harness/packages/client/tsdown.client.ts` 的 `clientBundle` 预设（`clientBundle(import.meta.dirname, ['lib/types/index.js'])`）产出符合模块协议的 `lib/client.js`（含 `meta.stylesheets`）；0.2.2-rc.2 起带 `meta` 的 bundle 需用匹配的预设重建。构建完成后 registry 才提供 `lib/client.js`。

### 8.2 Slot 使用

- 只注册到已声明的 slot；渲染未声明 slot 或重复声明在激活时失败。`root` 由 shell 唯一渲染。
- 跨包注册用 `ctx.slots.inject(key, () => ctx.slots.register(...))`；需要原子多注册时返回生成器逐个产出注册。
- 只 `import type` 其它包的 slot 声明（如 `import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'`）。
- 子 slot 只能在拥有并渲染该位置的组件中声明；业务/传输状态放 Cordis 服务或 Client model；slot store 只放共享的查看/交互状态。
- 常用 slot：`conversation.composer.dock`（输入框下方）、`conversation.session.header.actions`（会话头部操作）、`settings.general.group.data.item`（设置行）、`shell.overlay`、`conversation.chat.node`、`plugins.bundle.config`（插件详情配置区）、`plugins.bundle.settings`、`plugins.bundle.activation`、`sidebar.panellist.actions`、`plugins.add.actions` 等；完整清单以运行中 DSH 的 `dsh-doc` 参考 `references/ui-plugin.md` 与 `docs/subsystems/slots.md` 为准。
- Chat 业务行：注册一个 `ConversationNodeDefinition` 及其 `conversation.chat.node` 渲染器；不要给 `Session`/`SessionManager` 增加功能开关。

### 8.3 组件与状态

- 组件永远拿不到 `ctx`、React Context 或手动订阅；props 只从派生类型获取（`PropsRuntime<K>`、`PropsRenderSlots<S>`、`PropsStore<H>`、inject face、locale face）。
- 数据获取顺序：框架 hooks（`useSession`、`useProjection`、`useSessions`、`useWorkspaces`、`useTheme`、`useMediaQuery` 等）→ 声明式 store（`useStore`/`actions`）→ inject 回调 → 升级框架。
- 使用 `createXXXStore()` 在 `apply` 内实例化；不要在模块级创建 store 句柄；测试中可直接调用 `.create()`。
- 保持 observable source 与 snapshot 身份稳定；重建发布值必须同步重发布；`notifyNow` 只用于用户手势的直接回显，结构更新用 `markDirty`。

### 8.4 样式、文案与可访问性

- 样式只用共享主题 token（`--dsw-*` / `--dsw-alias-*`），使用 CSS Modules + `clsx`；禁止字面颜色（图标/预览 artwork 除外）、禁止 Tailwind/组件库；组件样式随 bundle 打包（`*.module.css`）。
- 菜单（含自定义 listbox）使用 `Menu`/`MenuSurface` 保持透明与模糊。
- UI 文案归 locale 所有：英文用 sentence case；不得硬编码文案；通过 Client locale 服务注册字典（`ctx.locale.register(NS, { zh, en, ... })`，字典键集合以 `zh` 为准），或用带完整 label props 的 Cordis-free 原始组件。
- 用户搜索匹配规则：名称/标题/标签按子串或词首模糊子序列匹配；描述/路径/不透明 id 只按连续子串；忽略大小写、全半角、变音符号；多词 AND；排序为名称前缀 > 名称子串 > 模糊名称 > 文本子串。用户可见列表需覆盖当前语言及该值携带的所有语言。
- 响应式：在窄屏（如 390px）无横向溢出，明暗主题都可读；遵守 `dsh-responsive-ui` 与 `dsh-client-ui-ux` 规范。
- 预览图/图标：SVG 自包含（无 `<text>`、`<script>`、`<style>`、`<foreignObject>`、远程资源、动画），文字转路径；预览图 `640×360`、`viewBox="0 0 640 360"`，英文中文成对（`docs/preview.svg` 与 `docs/preview.zh.svg`）；图标 `viewBox="0 0 36 36"`、无背景瓦片、无阴影发光，≤256 KiB。

---

## 9. 插件页展示元数据（应当）

- `locale/en.json`：`{ "meta": { "title": "…", "description": "…", "detail": "docs/DETAIL.md" } }`；`locale/zh.json` 同结构；标题英文用 sentence case。`meta.detail` 指向包内 Markdown 文档（缺省回退 README）。
- 详情文档只包含一行图片引用：`![A blue circle below the message composer](preview.svg)`（中文文档引用 `preview.zh.svg`）。
- 限制：详情文档 1 MiB（`pluginManager.detailMaxBytes`），详情图片 5 MiB（`detailImageMaxBytes`）。
- 图标支持 SVG/PNG/JPEG/WebP，路径在包内；官方插件图标遵循 `dsh-official-plugin-artwork` 流程。

---

## 10. 安装、本地开发与发布

### 10.1 本地开发安装（推荐流程）

1. 插件放在工作区 `plugins/<name>/`，先 `pnpm install`（如有依赖）并 `pnpm run build` 产出 `lib/index.js` 与 `lib/client.js`。
2. 通过 DSH 的 `plugin_manager` 工具安装：`action: "install_bundle"`，`target` 为插件目录绝对路径（或在 DSH 界面 Plugins > Add plugin 选择本地目录）。**不要手写** profile 的 `package.json` 或 `cordis.patch.yml`。
3. 看返回的 `application` / `warnings`：新 Host 插件或客户端 bundle 通常需要新会话或重启（`RestartReason`: `no-hmr`、`host-module`、`package-moved` 等）。
4. 首次安装即做真实预览，不做 mock HTML 代替。
5. 安装脚本被 pnpm 拦截时，把 `pendingBuilds` 报给用户；仅在用户明确同意后带 `approvedBuilds` 重试。
6. 同名包已安装时再装会报 `already-installed`：先 `remove_bundle` 再安装，或用 `set_plugin` 重载。
7. 命令行等价方式（独立 profile 调试）：`dsh plugin --profile <name> add <spec>`（spec 可为 npm 名/版本、git URL、tarball URL、本地目录），`dsh --profile <name>` 启动验证。

### 10.2 发布与升级

- 发布到 npm（`pnpm pack` 生成 tarball 也可安装）；`engines.dsh` 声明兼容范围。
- 安装 git 来源需要 `prepare` 脚本并在 pnpm 配置 `allowBuilds`。
- 升级 DSH 后按升级指南检查：`engines.dsh`、Client 模块 `meta` 兼容、`lib/client.js` 是否需重建；已发布格式/会话数据不可降级读取。
- 可移植性：不依赖用户机器的绝对路径；`!!js` 中只有 `ctx`；默认 `DSH_HOME` 为 `<home>/.dsh`。

---

## 11. 官方源码仓库（deepseek-harness/）内部包额外规范

> 本节仅适用于向 `deepseek-harness/packages/` 贡献包；本工作区只读引用。

- 目录：`packages/<group>/<pkg>/`（组见 `packages/README.md`）；包名 `@deepseek-ai/dsh-<name>`（Client 包 `@deepseek-ai/dsh-client-<name>`）；内部 workspace 依赖 `workspace:*`，vendor/native 用 `workspace:~`。
- `tsconfig.json` 继承 `tsconfig.base.json`（Client 继承 `tsconfig.base.client.json`），`rootDir: src`，`outDir: lib/types`，references 依赖包；新包需注册到 `tsconfig.base` paths 与 `tsconfig.host.json` / `tsconfig.client.json`。
- 导出：`exports["."] = { types: "./lib/types/index.d.ts", default: "./lib/index.js" }`；Client 包另导出 `./client`；`files` 列 `lib/index.js`、`lib/types/**/*.d.ts(.map)`、`lib/**/*.js.map`、`src`。
- 源码内相对 import 用显式 `.ts`；`src/types.ts` 只放类型；测试在包级 `tests/` 下；`pnpm run typecheck && pnpm run lint && pnpm run duplication`；`build` = `build:artifacts` + `build:check`。
- 文档：包 README 写 Config、语义、限制、扩展点与 Model Experience；JSDoc 用 `@param`/`@returns`；`docs/AGENTS.md` 规定一段一物理行、类型引用 `ts type-equiv`、双语成对。
- 测试：产品可见插件需经 Loader + 真实入口的组合测试；registry 贡献需 HMR 卸载安全测试；模型/用户可见变化更新无密钥录制会话快照；GUI 改动用 `pnpm run test:gui`、`DSH_SNAPSHOT=replay pnpm run test:web`。
- 编码：`strict: true`；禁止 `as unknown`；禁止无说明的空 `catch`；switch 穷尽用 `assertNever`；错误用 `HarnessError` 结构化并给出可操作报告；注释直接具体、不用比喻；每文件末尾恰好一个换行。
- 领域规则：`packages/AGENTS.md`（导出形式、`ctx.get`、发起者私有链、单一生命周期控制器、共享状态有主、边界、限制作用于完整结果、命名规则）；`packages/client/AGENTS.md`（slot 命名、导出纪律、分层红线、依赖声明、模块图、Conversation Node、样式与本地化、搜索过滤）；`AGENTS.md` 根规则。

---

## 12. 测试与验收（必须）

插件交付前至少满足：

1. **加载验收**：安装后 `application` 无错误、`warnings` 已处理；新会话中 Host 服务/工具/事件可观测；Client 模块在浏览器中挂载且无 slot 崩溃。
2. **单元测试**：插件逻辑纯函数化并单测；工具测试通过 `ctx.tools` 或真实 Loader 调用，覆盖参数校验失败与 `HarnessError` 路径。
3. **HMR 安全**：注册贡献后卸载插件，断言所有 registry/slot/事件/定时器被释放；重新加载后无重复注册错误。
4. **配置测试**：非法配置在加载时失败并报出字段；默认值生效；`.volatile()` 字段热更新。
5. **UI 验收**（如有 Client 半）：在明/暗主题与窄屏（如 390px）检查无溢出、无硬编码颜色（仅主题 token）、无 Harness Client 值导入、无其它 feature 插件值导入；文案走 locale 且中英文键集合一致；菜单使用 `Menu`/`MenuSurface`。
6. **预览元数据**（如声明）：`locale/en.json` 与 `locale/zh.json` 存在且含 `meta.title`/`meta.description`；预览图满足 640×360 自包含 SVG 要求；`files`/`exports` 覆盖全部运行时文件，`npm pack --dry-run` 无遗漏。
7. **兼容性**：`engines.dsh` 与当前 Desktop 版本（0.2.2-rc.5）兼容；peer 依赖范围与宿主一致。
8. **痛点/目标效果记录**：插件文档（DESIGN.md 或 README）必须有一节记录「每个设计痛点/目标在**当前实现**中的解决效果」——逐条标明状态（已解决 / 部分解决 / 未解决或 V2 计划）、当前实现行为、验证依据（真实会话实测输出或单元测试）与剩余边界/未实测项；未实现或降级的功能要据实写明（例如宿主接口缺失导致的降级），不得把设计意图写成已实现。实现或降级语义变化时同步更新该节。

---

## 13. 本工作区约定（初始化结果）

- `plugins/`：每个插件一个目录（`plugins/<name>/`），源码与构建产物同目录，安装时用绝对路径交给 `plugin_manager`。
- `scratch/`：临时试验目录（不入库）。
- `docs/`：规范与设计文档；本文件为 `docs/DSH-插件开发规范.md`。
- `deepseek-harness/`：只读参考源码，**禁止修改**；已在 `.gitignore` 中排除。
- 交付每个插件前，按 §12 逐项自查并在插件 README 中记录：安装方式、所需服务、配置字段、限制与已知问题，以及各痛点/目标的当前解决效果（状态、验证依据、未实现项）。
