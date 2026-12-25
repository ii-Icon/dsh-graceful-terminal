# 插件开发目录

每个插件一个子目录：`plugins/<name>/`，结构见 [../docs/DSH-插件开发规范.md](../docs/DSH-插件开发规范.md)。

- 目录名使用 kebab-case，与 `package.json` 的 `name` 对应（如 `dsh-hello-plugin`）。
- 安装时把插件目录的绝对路径交给 `plugin_manager` 的 `install_bundle`。
