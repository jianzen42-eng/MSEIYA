# DSH Rescue

> **DeepSeek Harness 更新炸了，也能接着干活。**
> 一份独立于桌面端的应急副本：一键用浏览器打开、共用你的会话、用完关标签页就自己退出。

[![Windows 10/11](https://img.shields.io/badge/platform-Windows%2010%2F11-0078D4)](#)
[![Node.js engines](https://img.shields.io/badge/Node.js-dsh%20engines.node-339933)](#)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

DSH 更新是原地覆盖的，插件生态又还在快速变化。更新完一个插件版本没跟上，就可能出现「工作区还在、会话全空」「窗口打不开」「服务不可用」。偏偏这时候，手里能用来修它的入口也坏了——只能去找别的 AI。

**DSH Rescue 在平时就给你备好第二条命。**

## 30 秒看懂

| 情况 | 你点什么 / 做什么 | 结果 |
|---|---|---|
| 应用正常，只想在浏览器里干活 | 侧栏「在浏览器打开」 | 用默认浏览器打开**同一个应用**（同一进程、同一批会话） |
| 应用更新坏了 / 窗口打不开 | 桌面「DSH 应急版」 | 启动**另一份独立安装**的 DSH，在浏览器里继续 |
| 修完了 | 关掉浏览器标签页 | 约 **15 秒**后应急实例自动退出，释放会话锁（正在跑任务时会等任务结束） |

两份 DSH 共用 `~/.dsh`：工作区、历史会话、登录凭据都在，打开应急版看到的就是你平时那批东西（干净的 `rescue` 配置档，不含第三方插件）。

## 它不是「再开一个 dsh web」

`dsh web` 要由同一份安装启动——桌面端本身坏了，这个命令也跟着不可用。DSH Rescue 的应急副本是一份**完全独立的 CLI 安装**，桌面端怎么坏都不影响它；而且它**不会跟随桌面端更新**，可以一直留在一个已知能用的版本当安全绳。

> 目前只支持 **Windows**（安装器依赖 `.cmd` / VBScript / 计划任务）。

## 它解决什么问题

DSH 桌面端是原地更新的，升级后常常出现：

- 官方插件 / 第三方插件版本没跟上，导致会话列表空白、某些服务不可用；
- 某个插件把客户端搞崩，桌面窗口打不开；
- 想修的时候发现没有能对话的入口——只能去用别的 AI。

这个项目在平时就准备一份**独立的 DSH**：

| 部件 | 位置 | 作用 |
|---|---|---|
| 应急副本 CLI | `%LOCALAPPDATA%\DshRescue\cli` | 独立安装的 `@deepseek-ai/dsh`，和桌面端目录完全分开 |
| 控制器 | `...\bin\rescue.mjs` | 启动、停止、巡检、查状态 |
| 桌面端插件 | `...\plugin` | 侧栏「在浏览器打开」按钮 + `rescue_web` 工具 |
| 守卫插件 | `...\guard-plugin` | 关掉标签页 → 自动退出；有任务在跑时等任务完成 |
| 应急配置档 | `~/.dsh/profiles/rescue` | 用官方 `web` 模板创建，干净、没有第三方插件 |
| 桌面图标 | 「DSH 应急版」 | 双击启动应急副本并在浏览器打开 |

应急副本和桌面端**共用 `~/.dsh`** 的会话、工作区列表和登录凭据，所以打开后看到的是同一批工作区和历史会话，模型也已经是配置好的。

## 两条入口

- **侧栏「在浏览器打开」**：在桌面端点一下，用系统浏览器打开**同一个应用**的网页版（同一个进程，会话完全一致）。适合“想在浏览器里干活”，不抗应用自身损坏。
- **桌面「DSH 应急版」**：启动**另一份独立安装**的应急版并打开浏览器。桌面端彻底坏了也能用。

两个入口都在浏览器里显示，区别是背后哪个进程在跑。

## 兼容性

| 组件 | 状态 |
|---|---|
| DSH **0.2.x**（当前桌面端 0.2.2-rc.5） | 支持。侧栏按钮使用 `connection.authenticatedUrl()` |
| DSH **0.3.x**（0.3.0-rc.3 起） | 支持。`authenticatedUrl()` 已移除，改为监听 `webserver/entry-url` 捕获带签名的入口 URL；所有本机路由声明 `auth: 'anonymous'`（旧版忽略该字段）。已按 0.3.0-rc.3 源码接口实现并有模拟测试，**尚未在 0.3 桌面端上做真机端到端验证** |
| Node.js | 以所安装 dsh 版本的 `engines.node` 为准；安装器会读取并校验。默认版本的 0.2.2-rc.3 要求 `>=24.9.0`；0.3.0-rc.3 要求 `^24.22.3 \|\| >=26.13.1` |
| 平台 | Windows 10 / 11 x64 |

默认安装的应急副本固定为**已验证版本** `@deepseek-ai/dsh@0.2.2-rc.3`，不再默认装 `latest`。需要其他版本用 `--version`。

## 安装

### 环境要求

- Windows 10 / 11（x64）
- Node.js（满足所安装 dsh 版本的 `engines.node`，默认 `0.2.2-rc.3` 需要 **≥ 24.9.0**，带 npm）
- DeepSeek Harness 桌面端

### 步骤

1. 下载或 clone 本仓库。
2. 在仓库目录运行：

```bat
node install.mjs
```

或者双击 `install.cmd`。

安装器会：

- 在 `%LOCALAPPDATA%\DshRescue\cli` 安装一份独立的 `@deepseek-ai/dsh`（默认固定 `0.2.2-rc.3`，约 1 GB，需要几分钟）；
- 读取安装版本 `engines.node` 并校验当前 Node.js；
- 复制运行脚本和两个插件到 `%LOCALAPPDATA%\DshRescue`；
- 创建 `~/.dsh/profiles/rescue`（官方 `web` 模板），并把守卫插件挂进去；
- 创建桌面快捷方式「DSH 应急版」；
- 创建每分钟运行的计划任务 `DshRescueReaper`（自动回收/拉起应急实例）；
- 写入安装清单 `.dsh-rescue-install.json` 和路径指针 `~/.dsh/rescue-home`（供自定义 `--data-dir` 使用）。

如果目标目录非空且不像已有安装，安装器会拒绝写入，避免影响已有文件。

可用参数：

```bat
node install.mjs --version 0.2.2-rc.5    :: 固定应急副本版本
node install.mjs --force-cli             :: 重装独立副本（升级/回滚用）
node install.mjs --no-shortcut           :: 不建桌面快捷方式
node install.mjs --no-task               :: 不建计划任务
node install.mjs --data-dir D:\DshRescue :: 换个安装目录（插件通过 ~/.dsh/rescue-home 找到它）
```

3. 打开 DeepSeek Harness 桌面端 → 插件页 → 「添加插件」→ 选择本地目录：

```
%LOCALAPPDATA%\DshRescue\plugin
```

启用「应急版入口」。侧栏设置按钮旁边会出现「在浏览器打开」。

## 使用

- **应用还正常、只想换浏览器**：点侧栏「在浏览器打开」。
- **应用坏了 / 打不开**：双击桌面「DSH 应急版」，等约 10 秒，浏览器自动打开应急版。
- **修完了**：直接关掉浏览器标签页。约 **15 秒**后应急实例自动退出、释放会话锁。
  - 如果还有 AI 任务在跑，守卫会等任务结束（最多 30 分钟）再退出。
  - 刷新页面不会误杀：同一标签页用同一个会话内 id 重新心跳，落在宽限期内即取消退出。
- 在应急版里对话时，不要同时在桌面端打开同一条会话（会话是独占的）。

## 自动收尾是怎么工作的

- 页面开着时，守卫插件每 5 秒向应急实例报一次心跳；
- 关标签页时页面通过 `sendBeacon` 发送告别信号；
- 最后一个标签离开后，守卫等 15 秒宽限期（若还有 `running` 状态的 agent 任务则继续等），然后应急实例自己退出；
- 刷新页面：旧页告别、新页在 1～2 秒内用同一个 id 重新报到，不会退出。

兜底：计划任务 `DshRescueReaper` 每分钟运行 `rescue.mjs reap`：

- 桌面端在运行、应急实例连续 2 分钟没有任何浏览器连接 → 自动关闭；
- 桌面端不在：应急实例闲置 30 分钟 → 自动关闭；之后进入 **60 分钟冷却**，不会在同一轮巡检或紧接着被自动拉起；
- 桌面端连续消失 5 分钟 → 自动拉起应急实例（不打开浏览器）；
- 自动拉起可用环境变量 `DSH_RESCUE_AUTOSTART=0` 关闭，或在 `reaper.json` 里写 `"autoStart": false`。

> 注意：如果应急版里还有对话正在跑，关闭标签页会等任务结束后再退出。极端卡死的任务最多等 30 分钟（可用 `DSH_RESCUE_GUARD_MAX_TASK_WAIT_MS` 调整）。

## 应急副本的更新与回滚

应急副本是**刻意独立、不跟随桌面端更新**的。升级/回滚：

```bat
node install.mjs --version <新版本号> --force-cli
```

升级前请确认 Node.js 满足新版本的 `engines.node`（安装器会检查）。回滚就是把版本号改回旧的再加 `--force-cli`。旧版本可能仍在 `cli/package.json` / GitHub 历史中可查。

## 卸载

```bat
node uninstall.mjs            :: 停实例、删计划任务和桌面快捷方式（保留文件）
node uninstall.mjs --purge    :: 按安装清单删除文件，不递归删除整个目录
```

`--purge` 只会删除安装清单 `.dsh-rescue-install.json` 里列出的条目（`bin`、`cli`、`plugin`、`guard-plugin`、`logs`、`state.json`、`reaper.json`）；目录里其他文件会保留。缺少安装清单时会拒绝 `--purge`。目录/home/驱动器根目录会被拒绝清理。

另外请在 DSH 的插件页停用/移除「应急版入口」；如不再需要，可删除 `%USERPROFILE%\.dsh\profiles\rescue`。

## 安全说明

- 应急实例监听 `127.0.0.1` 的 55800 起端口；`/rescue/open`、`/rescue-guard/*` 是本机回环匿名路由。
- 带 token 的启动 URL 仍会写入 `state.json`（`rescue_web`/复用实例需要），并收紧为当前用户权限；我们的日志（`rescue.log`、`plugin.log`）已脱敏，不再记录 token。
- dsh 自身打印到 `logs\web-*.log` 的启动行含 token；该目录权限已收紧到当前用户，旧日志最多保留最近 20 份。
- 不会把本机端口暴露到非回环地址，请不要把本机端口转发到不可信网络。

## 开发与测试

```bat
node --check install.mjs
node --test tests/rescue.test.mjs tests/guard.test.mjs tests/plugin.test.mjs tests/install-uninstall.test.mjs
```

测试覆盖：token 脱敏、模型/身份校验（PID 复用拒绝终止）、启动锁与并发启动合并、端口冲突自动换端口、停止失败保留状态、孤儿状态恢复、自动关闭冷却、心跳/刷新/任务保护、DSH 0.3 认证路径模拟、卸载清单保护、Node 版本范围校验。GitHub Actions 的 Windows CI 会运行同一组测试。

## 文件结构

```
.
├─ install.mjs / install.cmd      安装器
├─ uninstall.mjs                  卸载器（按清单清理）
├─ CHANGELOG.md
├─ runtime/
│  ├─ rescue.mjs                  应急实例控制器（open/start/stop/status/reap/watch）
│  ├─ 打开应急版.cmd               桌面图标入口（ASCII + CRLF）
│  └─ reap.vbs                    计划任务入口（静默运行）
├─ plugin/                        桌面端插件：侧栏按钮、/rescue/open、rescue_web 工具
├─ guard-plugin/                  应急配置档守卫：心跳、关页退出、任务保护
├─ tests/                         node:test 回归测试
└─ .github/workflows/ci.yml       Windows CI
```

## 已知限制

- 应急副本用的是 `rescue` 配置档，**没有**桌面端装的第三方插件；模型会话、文件读写、命令执行等核心能力都在（模型供应商和凭据来自共享的 `~/.dsh`）。
- 应急副本和桌面端共享同一个 `~/.dsh`：如果坏的是 `~/.dsh` 本身（配置损坏、凭据失效），应急版也会受影响；本版本**没有**配置备份/恢复模式。
- 应急副本与桌面端同时写 `~/.dsh/storages/workspace.json` 时，后写的会覆盖排序/标题（会话文件各自独立）；我们只对自身状态文件做原子写入，无法修改 dsh 核心的共享配置写入。
- 浏览器被强制杀死等没有发出告别信号的情况由计划任务在 2～3 分钟内兜底回收。
- 页面关闭/刷新使用浏览器生命周期事件；如果刷新耗时超过 15 秒，实例可能先退出，需要重新双击图标。
- 版本较新且迭代快，DSH 的插件 API 可能变化；如遇不兼容请提 issue。

## License

MIT，见 `LICENSE`。
