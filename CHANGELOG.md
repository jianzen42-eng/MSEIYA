# Changelog

## 1.1.0 — 2026-12-17（代码审查整改）

基于审查版本 `6188f77` 的 28 项清单，按 P0 → P1 → P2 整改；保留独立安装、配置隔离、会话共享、心跳与孤儿恢复设计。

### P0

- **#07 进程管理**：`stop` 前联合校验 PID 存活、端口监听者、命令行中的 CLI 路径 / `--profile rescue` / `--port`、进程启动时间；核验失败拒绝终止并保留状态。
- **#08 卸载安全**：新增安装清单 `.dsh-rescue-install.json`；`--purge` 仅删除清单内已知条目，拒绝目录遍历与未知条目，目录/home/驱动器根目录拒绝清理；缺少清单时拒绝 `--purge`。安装器拒绝写入非空且不像已有安装的目录。
- **#09 凭据安全**：`rescue.log`、`plugin.log` 统一脱敏（`token=…`、`Bearer …`）；`status` 不再输出带 token 的 URL；`state.json` / `reaper.json` 原子写入并收紧为当前用户权限；`logs` 目录权限收紧；旧 `web-*.log` 最多保留 20 份。
- **#10 API 兼容**：适配 DSH 0.3.x（已核实 0.3.0-rc.3 移除 `connection.authenticatedUrl()`）：监听 `webserver/entry-url` 捕获带签名入口 URL；所有本机路由声明 `auth: 'anonymous'`；两者都不可用时返回明确的 503 提示而非崩溃；`rescue_web status` 报告当前认证机制。
- **#11 自动回收**：自动停止后写入 60 分钟冷却并重置缺席计时；同一轮巡检不会重新拉起；桌面端回来时清除冷却；支持 `DSH_RESCUE_AUTOSTART=0` / `reaper.json` 的 `autoStart:false`。
- **#12 终止失败处理**：`taskkill` 退出码检查 + 轮询确认进程退出；失败时保留状态文件并返回非零；`stopAll` 不再无条件清除状态。

### P1

- **#13 任务保护**：守卫插件检测运行中的 agent（`agent.status === 'running'`），最后标签页关闭后等任务完成再退出，最长 30 分钟。
- **#14 页面刷新**：宽限期由 5 秒延长到 15 秒；标签页 id 存入 `sessionStorage`，刷新后复用同一 id 重新心跳。
- **#15 主线程阻塞**：桌面插件调用 `rescue.mjs` 由 `spawnSync`（最长 150 秒）改为异步 `spawn`，带超时与结果收集。
- **#16 并发启动**：启动器增加原子文件锁（`open('wx')`）、过期锁回收与并发等待合并，连续启动只产生一个实例。
- **#17 重复打开**：`rescue_web open` 改为 `start` 后只由插件统一打开一次浏览器；`/rescue/open` 路由仍只跳转/打开一次。
- **#18 安装路径**：安装器写入 `~/.dsh/rescue-home` 指针；桌面插件按 env → 指针 → 默认路径解析 `--data-dir` 安装。
- **#19 Node.js 兼容性**：安装器读取已安装 dsh 的 `engines.node` 并做 semver 范围校验（支持 `^ ~ >= <= > < = ||`）。
- **#20 版本管理**：默认固定为已验证版本 `@deepseek-ai/dsh@0.2.2-rc.3`，不再默认 `latest`；升级/回滚用 `--version <ver> --force-cli`。
- **#21 数据一致性**：自身状态文件改为原子写入；新增状态权限收紧。说明：dsh 核心对共享 `workspace.json` 的写入无法由本插件控制，仍列为已知限制。
- **#22 自动化测试**：新增 `node:test` 回归测试（双开/心跳/任务保护/并发/PID 复用/端口冲突/卸载保护/0.3 认证模拟等）与 Windows GitHub Actions CI。

### P2

- **#23 桌面端检测**：默认按 EXE 名检测，可用 `DSH_DESKTOP_IMAGE` / `DSH_DESKTOP_EXE` 覆盖；未命中时按默认安装路径 GET 进程路径后备。
- **#24 日志管理**：`rescue.log` 超过 1 MB 轮换为 `.1`；`web-*.log` 仅保留最近 20 份。
- **#25 错误反馈**：关键失败路径保留日志与原因；日志脱敏；`stop` 失败返回非零并保留状态。
- **#26 提示一致**：启动提示使用 `START_TIMEOUT_MS` 常量（默认 120 秒）。
- **#27 状态信息**：`status` 增加副本版本、rescue 配置档完整度、自动启动开关、冷却时间、最近巡检时间；`rescue_web status` 增加认证能力；未新增独立 UI 面板（留作后续）。
- **#28 故障恢复**：暂未实现配置备份/恢复模式；README 明确列为剩余风险。

### 兼容性说明

- DSH 0.2.x（含 0.2.2-rc.5）：保持 `connection.authenticatedUrl()` 路径。
- DSH 0.3.x（0.3.0-rc.3 接口）：`webserver/entry-url` + `auth: 'anonymous'`，仅按源码/模拟验证，未做真机端到端。
- Node.js：按所安装 dsh 的 `engines.node` 检查；默认版本要求 `>=24.9.0`；0.3.0-rc.3 要求 `^24.22.3 || >=26.13.1`。
