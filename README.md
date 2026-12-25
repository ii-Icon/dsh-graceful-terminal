# DeepSeek Harness 插件开发工作区

本工作区用于开发第三方 DSH 插件（Bundle）。

- 规范文档：[docs/DSH-插件开发规范.md](docs/DSH-插件开发规范.md)
- `plugins/`：每个插件一个目录，按规范开发、构建，并用 DSH 的 `plugin_manager` 安装本地目录预览。
- `scratch/`：临时试验目录（不入库）。
- `deepseek-harness/`：DSH 源码只读参考，禁止修改，已从本仓库忽略。

## 快速开始

1. 复制或参照 [docs/DSH-插件开发规范.md](docs/DSH-插件开发规范.md) §2–§4 的骨架在 `plugins/<name>/` 新建插件。
2. 在插件目录执行 `pnpm install && pnpm run build`（如需要）。
3. 在 DSH 会话中调用 `plugin_manager`：`action: "install_bundle"`，`target` 为插件目录绝对路径；或按规范 §10 用 `dsh plugin --profile <name> add <dir>`。
4. 新会话验证，并按规范 §12 完成测试与验收。
