# DSH Rescue

**MSEIYA 1.1.1** 与 `1.1.1-rc.2` 的运行代码相同。已使用 RC2 的用户可继续使用现有安装。首次安装请先双击 `verify.cmd`，再按下方说明安装。测试范围见 [Windows 验收说明](WINDOWS-CHECK.md)。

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
| 修完了 | 关掉浏览器标签页 | 空闲时约 **15 秒**后退出。运行中的任务默认最多额外等待 30 分钟 |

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
| DSH 0.2.2-rc.3 / rc.5 | 通过 `connection.admit()` 校验身份，用 `connection.authenticatedUrl()` 生成本机入口。已核对源码并做接口模拟 |
| DSH 0.3.0-rc.3 | 指定 `auth: 'required'`，校验 owner 身份，点击时调用 `ctx.emit(ctx.webServer, 'webserver/entry-url', base, entries)` 获取新入口。已核对源码并做接口模拟 |
| Node.js | 以所安装 dsh 版本的 `engines.node` 为准；安装器会读取并校验。默认版本的 0.2.2-rc.3 要求 `>=24.9.0`；0.3.0-rc.3 要求 `^24.22.3 \|\| >=26.13.1` |
| 平台 | Windows 10 / 11 x64 |

默认安装的应急副本沿用上游固定版本 `@deepseek-ai/dsh@0.2.2-rc.3`，不再默认装 `latest`。需要其他版本用 `--version`。

## 安装

### 环境要求

- Windows 10 / 11（x64）
- Node.js（满足所安装 dsh 版本的 `engines.node`，默认 `0.2.2-rc.3` 需要 **≥ 24.9.0**，带 npm）
- DeepSeek Harness 桌面端

### 从 1.1.1 候选版更新

先把新压缩包解压到单独的文件夹，不要直接解压到安装目录。双击新版 `verify.cmd`，确认全部通过后再更新。旧验收工具以对应候选版的文件为准。升级后请直接检查桌面插件和 Guard 的版本号。

默认安装且已有独立 CLI、快捷方式和计划任务时，先等所有任务完成，关闭 DSH 桌面端和应急网页，确认应急实例已经退出。若巡检已启动应急实例，请在确认没有进行中的任务后用 `node $ctl stop` 停止，再重新核对状态。手动停止将暂停自动启动，直到下次手动启动应急版。在解压目录打开 PowerShell，先备份再更新。每条命令都应成功后再继续。

```powershell
$root = "$env:LOCALAPPDATA\DshRescue"
node "$root\bin\rescue.mjs" status
# 检查 desktopRunning 和 rescueRunning 都为 false
node "$root\bin\rescue.mjs" backup
node .\install.mjs --no-task --no-shortcut
(Get-Content -Raw "$root\plugin\package.json" | ConvertFrom-Json).version
(Get-Content -Raw "$root\guard-plugin\package.json" | ConvertFrom-Json).version
```

更新后两处都应显示 `1.1.1`。再打开桌面端，检查侧栏和浏览器。该命令会复用已有 CLI，重新写入应急配置中的 Guard 注册信息，不重建快捷方式和计划任务。自定义安装请替换上面的路径，并在安装命令后加 `--data-dir "$root"`。如需退回此前的候选版，确认两端均已退出后，在保留的对应版本解压目录运行同一条安装命令。

安装器将浏览器打开逻辑写入控制器与桌面插件的入口。源码仍保留 `plugin/browser.mjs`。从 rc.1 更新时，只有安装清单有效、该文件内容与原版一致且不属于链接时才清理它。自行修改过的同名文件会保留。以后再使用 1.1.0 原版安装器回退时，它可以覆盖这两个入口。

### 首次安装步骤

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
  - 每个页面使用独立 ID。刷新后新页面在宽限期内恢复心跳，就会取消退出并重置任务等待计时。
- 在应急版里对话时，不要同时在桌面端打开同一条会话（会话是独占的）。

## 关页后的行为

打开页面后，守卫每 5 秒接收一次心跳。`pagehide` 时页面发送告别信号。如果浏览器崩溃，没有发出告别信号，心跳失效需要约 10 分钟。后台冻结的页面也可能超过这个时间。

最后一个页面离开后，Guard 检查 Agent 状态。空闲时等待 15 秒，再调用 `whenIdle()` 确认后台维护也已完成。若 Agent 正在运行，默认最多等 30 分钟，再开始 15 秒倒计时。仍在运行的任务届时可能中断。要延长上限，在启动应急版之前把环境变量 `DSH_RESCUE_GUARD_MAX_TASK_WAIT_MS` 设为所需毫秒数，例如两小时为 `7200000`。刷新或重连会重置计时。

`DshRescueReaper` 每分钟巡检一次。桌面端在运行且两分钟无人连接，或桌面端消失且应急版闲置 30 分钟时，巡检向本次启动的 Guard 写入一份短时有效的检查请求。Guard 决定是否退出。无法读取任务状态或 Guard 失效时，进程可能继续保留。此时确认任务已结束，再手动停止。

桌面端连续消失 5 分钟后，默认会自动启动应急实例。Guard 正常自动退出后，桌面端仍然缺席时进入 60 分钟冷却。桌面端返回即清除冷却。手动 `stop` 会暂停自动启动，直到下一次手动 `start` 或 `open`。要长期禁用自动启动，设 `DSH_RESCUE_AUTOSTART=0` 或在 `reaper.json` 中设置 `"autoStart": false`。

## 应急配置备份

默认安装完成后，在 PowerShell 运行以下命令。自定义安装时将第一行替换为对应控制器路径。

```powershell
$ctl = "$env:LOCALAPPDATA\DshRescue\bin\rescue.mjs"
node $ctl backup
```

备份命令会打印文件名。将下方文件名替换成实际值，再按需校验或恢复。

```powershell
node $ctl verify-backup profile-实际编号.json
# 仅在需要恢复时使用。先保存工作并等待正在运行的任务完成。
node $ctl stop
node $ctl restore profile-实际编号.json
node $ctl open
```

只处理 `~/.dsh/profiles/rescue/package.json`。快照在安装目录的 `profile-backups`，包含原文和 SHA-256 校验值。校验可发现意外损坏，无法鉴别遭恶意替换的文件，请只用自己的备份。恢复前自动保留现有文件原文，文件名以 `before-restore-` 开头。即便旧 JSON 已损坏也会保留原文。卸载保留备份。此功能不备份共享的会话、登录数据或完整的桌面端配置。

### 撤销一次配置恢复

`verify-backup` 和 `restore` 都可直接使用恢复时打印的 `before-restore-实际编号.json`，包括 rc.1 生成的有效副本。请使用完整文件名，不要传入路径。先确认任务结束、应急实例已停止。

```powershell
node $ctl verify-backup before-restore-实际编号.json
# 只有校验通过且确实要撤销时才执行下一行
node $ctl restore before-restore-实际编号.json
```

撤销前也会保留当前文件。文件名和备份类型必须匹配。损坏的 JSON、缺少 Guard 的配置或校验失败的副本均不能恢复，当前配置保持不变。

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

卸载前请先等待任务结束并退出手动启动的 watch。停止实例、核对及移除计划任务、核对及移除快捷方式中的任一步失败，程序返回非零退出码并中止后续清理。已完成的步骤不会自动撤销。

另外请在 DSH 的插件页停用/移除「应急版入口」；如不再需要，可删除 `%USERPROFILE%\.dsh\profiles\rescue`。

## 安全说明

- `/rescue/open`、`/rescue-guard/*` 只接受本机已认证 owner 的 POST。打开请求成功时宿主将登录入口交给默认浏览器，HTTP 仅返回 204。旧版 GET 和跳转方式已移除。成功交给系统不能证明页面已加载。
- 新写的 `state.json`、`status` 输出不包含登录 URL。DSH 自己输出的 `logs\web-*.log` 仍含登录凭据，禁止公开分享。启动前若无法收紧日志目录权限会停止启动。安装升级前请妥善处理旧状态及日志。
- 进程退出前核对 PID、监听端口、命令行和进程创建时间。某个 PID 在同一轮中有一次核验失败就不会再次尝试结束它。手动停止会强制结束通过校验的进程树，请先等任务完成。

## 开发与测试

```bat
npm run check
npm test
```

可直接在 Windows 双击 `verify.cmd`。测试使用临时目录和模拟 DSH 服务。非 Windows 系统会跳过需要 Windows 原生命令的 8 项。真机验收请参阅 [WINDOWS-CHECK.md](WINDOWS-CHECK.md)。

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
- 应急副本和桌面端共享同一个 `~/.dsh`：如果坏的是 `~/.dsh` 本身（配置损坏、凭据失效），应急版也会受影响；配置备份只覆盖 rescue 配置档的 package.json。
- 应急副本与桌面端同时写 `~/.dsh/storages/workspace.json` 时，后写的会覆盖排序/标题（会话文件各自独立）；我们只对自身状态文件做原子写入，无法修改 dsh 核心的共享配置写入。
- 未收到告别信号时会等待约 10 分钟，之后再检查任务。未加载 Guard 时需手动确认状态。
- 页面关闭/刷新使用浏览器生命周期事件；如果刷新耗时超过 15 秒，实例可能先退出，需要重新双击图标。
- 版本较新且迭代快，DSH 的插件 API 可能变化；如遇不兼容请提 issue。

## License

MIT，见 `LICENSE`。
