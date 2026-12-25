# 工作区约定

本工作区用于开发 DeepSeek Harness 插件。开发前必读 [docs/DSH-插件开发规范.md](docs/DSH-插件开发规范.md)。

- `deepseek-harness/` 是只读参考源码，禁止修改或提交。
- 每个插件放在 `plugins/<name>/`；临时文件放 `scratch/`。
- 安装/卸载/启停插件使用 DSH 的 `plugin_manager` 工具（或 `dsh plugin --profile <name> add|remove`），不要手写 profile 的 `package.json` 或 `cordis.patch.yml`。
- 插件必须：ESM；function 插件不得有 default export；所有注册走 `ctx.effect`/`ctx.on` 并可清理；可调参数放 `Config`（Schemastery）不硬编码；模型可见内容可记录；错误用 `HarnessError` 带稳定 `code`；Client 模块只用主题 token、文案走 locale、不运行时导入其它插件包的值。
- 交付前按规范 §12 自查并记录安装方式、所需服务、配置字段、限制与已知问题，以及各痛点/目标的当前解决效果（状态、验证依据、未实现项）；实现或降级语义变化时同步更新。
