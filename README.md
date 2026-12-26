# ChatGPT Desktop Linux 动态汉化 + 启动守护

一个面向 **Linux 版 ChatGPT 桌面端**（内部名 Codex，RPM 包名 `chatgpt`）的非官方中文界面修复工具。

它**不修改应用安装包**，而是通过本机回环 Chrome DevTools Protocol（CDP）向用户目录里的 Statsig 本地缓存写入中文语言层开关；启动器附带后台守护，之后从桌面图标正常打开就会自动保持中文。

> 非 OpenAI 官方项目。仅处理本地界面语言，不涉及账号、订阅或网络访问限制。

## 解决的问题

ChatGPT Linux 桌面端自带简体中文语言资源，但界面是否加载中文受 Statsig Layer `72216192` 控制：

```js
const layer = client.getLayer("72216192");
const enabled = layer?.get("enable_i18n", false); // 默认 false
const localeSource = layer?.get("locale_source", "IDE");
```

离线、未登录、使用自定义 API 或服务端未下发远程配置时，`enable_i18n` 默认为 `false`。即使 `~/.codex/config.toml` 里已经写了 `localeOverride = "zh-CN"`，界面也会回落到英文。

本工具让渲染进程的 Statsig SDK 在启动时从本地缓存读到 `enable_i18n: true`，从而加载应用自带的 `zh-CN` 资源。

## 特性

- 不修改 `/usr/lib/chatgpt/resources/*.asar`，不动系统文件，不需要 root / `pkexec`
- 启动守护：每次通过启动器启动时检查语言层；缓存缺失或被远程配置覆盖时自动补写并刷新回中文
- 保留原始缓存备份，支持 `--restore` 恢复
- Node.js 22+ 无需第三方依赖（使用内置 `fetch` / `WebSocket`）
- 日志集中在 `~/.local/state/codex-zh-fix/`

## 适用环境

- Linux x64 桌面环境（X11 / Wayland）
- ChatGPT 桌面版（RPM 包 `chatgpt`，主程序 `/usr/bin/chatgpt`）
- 已验证版本：`chatgpt-26.1215.22330-1`（Electron/Chromium 159，Statsig SDK 4.2.0）
- Node.js 22 或更高版本
- `python3`（仅用于在启动时挑选随机空闲回环端口）
- 常用命令：`pgrep`、`nohup`、`readlink`、`stat`
- 用户数据目录默认为 `~/.config/Codex`（ChatGPT 桌面版默认值）

> 仅针对当前版本的内部 Statsig 接口与 Layer ID 做过验证；应用大版本更新后若接口变化，需要按守护日志和 DevTools 重新核对。

## 安装

```bash
git clone https://github.com/wzj1122/chatgpt-desktop-zh-linux.git
cd chatgpt-desktop-zh-linux
./install.sh
```

安装脚本会（都在当前用户下，不需要 sudo）：

1. 在 `~/.local/bin/` 创建 `chatgpt-zh-launcher` 和 `chatgpt-zh-cache` 软链接；
2. 写入用户级菜单入口 `~/.local/share/applications/chatgpt.desktop`（覆盖系统同名项）；
3. 更新已有的 `~/桌面/ChatGPT.desktop` 或 `~/Desktop/ChatGPT.desktop`，让桌面图标使用新启动器；
4. 刷新桌面数据库。

安装完成后，**完全退出 ChatGPT（若正在运行）**，然后从应用菜单或桌面图标打开即可。

首次启动时守护会自动检查并注入缓存；本机实测界面加载需要约 30~40 秒，请等待界面 mount 完成。

## 手动用法

```bash
# 从启动器正常启动（日常入口，等价于点击桌面图标）
chatgpt-zh-launcher

# 手动一次性注入并验证中文（需要先完全退出 ChatGPT）
chatgpt-zh-cache

# 恢复注入前的 Statsig 缓存（需要先完全退出 ChatGPT）
chatgpt-zh-cache --restore

# 查看守护日志
tail -f ~/.local/state/codex-zh-fix/guard.log
```

如果某次启动后界面仍是英文：

1. 先看 `~/.local/state/codex-zh-fix/guard.log`，确认是否有“中文语言层已生效（Cache:Recognized）”或报错；
2. 完全退出 ChatGPT 后运行 `chatgpt-zh-cache`；
3. 若应用版本升级导致 Statsig 接口变化，请按《工作原理》一节检查 `window.__STATSIG__.instances` 与 Layer `72216192` 是否仍存在。

## 工作原理

1. `chatgpt-zh-launcher.sh` 先判断 ChatGPT 是否已有实例在运行；已有则只激活/传参。
2. 否则挑选一个只绑定 `127.0.0.1` 的随机空闲端口，以
   `--remote-debugging-port=<PORT> --remote-allow-origins=*` 启动 `/usr/bin/chatgpt`，并后台拉起 `chatgpt-zh-guard.mjs`。
3. 守护轮询 `http://127.0.0.1:<PORT>/json`，连接 `app://` 页面，读取 `window.__STATSIG__.instances` 中的客户端实例和 `getLayer("72216192")`。
4. 若 `enable_i18n` 不为 `true`：
   - 用 `dataAdapter._getCacheKey(inst._user)` 计算当前用户的缓存键；
   - 在原有缓存基础上合并写入 `layer_configs["72216192"]`（以及 `dynamic_configs["72216192"]`）：
     `{ enable_i18n: true, locale_source: "IDE" }`，`rule_id: "local-zh"`；
   - 把原始缓存备份到 `__chatgpt_zh_cache_backup__.<key>`；
   - 通过 SDK 自己的 `dataAdapter._writeToCache(key, envelope)` 写入。
5. 启动后 3 分钟内若需要修复，会 `Page.reload` 并等待中文界面加载；中文生效后继续低频守护，不再刷新。
6. ChatGPT 主进程退出后守护自动结束。

中文资源本来就随安装包提供，本地缓存位于 `~/.config/Codex/Default/Local Storage/leveldb/`；`dnf upgrade chatgpt` 只覆盖 `/usr/lib/chatgpt`，不会覆盖用户缓存，所以常规应用更新后一般无需重新打补丁。

## 安全说明

- 启动器会让本次 ChatGPT 会话持有 `127.0.0.1` 上的随机 CDP 调试端口，并带有 `--remote-allow-origins=*`。端口仅绑定回环地址，但请只在可信的本机环境使用；不要在不受信任的多用户机器上长期运行。
- 临时排查可禁用守护（此时没有调试端口，仅依赖之前写入的缓存）：

  ```bash
  CHATGPT_ZH_NO_GUARD=1 chatgpt-zh-launcher
  ```

- 工具只访问本机 `127.0.0.1` 上的调试端口，不发起外部网络请求。
- 依赖未公开的 Statsig SDK 内部接口（`window.__STATSIG__.instances`、`_getCacheKey`、`_writeToCache`）以及 Layer ID `72216192`。应用更新后这些结构可能变化，届时需适配。

## 环境变量

| 变量 | 作用 |
|---|---|
| `CHATGPT_BIN` | 自定义 ChatGPT 可执行文件路径（默认 `/usr/bin/chatgpt`） |
| `CHATGPT_ZH_NODE` | 自定义 Node.js 可执行文件路径（默认从 `PATH`、`~/.nvm` 等常见位置查找） |
| `CHATGPT_ZH_NO_GUARD=1` | 启动器只启动应用，不启用守护与调试端口 |
| `XDG_STATE_HOME` | 自定义状态目录根路径（日志位于其下的 `codex-zh-fix/`） |

## 卸载

```bash
chatgpt-zh-cache --restore          # 先完全退出 ChatGPT
rm -f ~/.local/bin/chatgpt-zh-launcher ~/.local/bin/chatgpt-zh-cache
rm -f ~/.local/share/applications/chatgpt.desktop
rm -f ~/桌面/ChatGPT.desktop ~/Desktop/ChatGPT.desktop   # 按实际存在的桌面目录删除
rm -rf ~/.local/state/codex-zh-fix
update-desktop-database ~/.local/share/applications 2>/dev/null || true
```

> 删除项目目录即可移除脚本本身；`~/.config/Codex` 下的用户数据由 ChatGPT 自己管理。

## 文件说明

| 文件 | 用途 |
|---|---|
| `chatgpt-zh-launcher.sh` | 启动入口：选择随机回环端口以临时 CDP 模式启动 ChatGPT，并拉起守护 |
| `chatgpt-zh-guard.mjs` | 启动守护：轮询调试页面、检查语言层、自动注入缓存并在必要时刷新 |
| `chatgpt-zh-cache.mjs` | 一次性注入/恢复器：手动注入中文语言层缓存并验证；`--restore` 恢复 |
| `install.sh` | 用户级安装脚本：软链接、菜单入口、桌面图标 |
| `README.md` | 本说明 |

## 已知限制

- 仅在 `chatgpt-26.1215.22330-1` 上验证；其他版本或发行版布局可能不同。
- 依赖 ChatGPT 渲染进程中的 Statsig 客户端与内部缓存格式，版本大改可能失效。
- 切换账号、清除应用数据或卸载重装后，缓存可能被重置；重新通过启动器打开即可由守护重新注入。
- 远程 Statsig 若成功返回真实评估并覆盖合成缓存，可能临时回到官方下发的语言状态；启动守护会在下次启动时修复。
- 本工具不是 OpenAI 官方产品，不包含 OpenAI/Microsoft 源代码或安装包。

## 参考与致谢

- [Antigravity-Hans](https://github.com/yuexps/Antigravity-Hans)：通过 CDP 运行时注入实现零改包汉化的思路
- [codex-desktop-zh](https://github.com/shibaweidu/codex-desktop-zh)：Codex Desktop 运行时汉化的实现参考
- [chatgpt-desktop-zh](https://github.com/bobjason2020/chatgpt-desktop-zh)：Statsig 本地缓存格式与验证思路
