#!/usr/bin/env node
/**
 * DSH Rescue installer (Windows).
 *
 *   node install.mjs                 install / repair with the default settings
 *   node install.mjs --version X.Y.Z pin the standalone rescue copy to a version
 *   node install.mjs --force-cli     reinstall the standalone copy
 *   node install.mjs --no-shortcut   skip the desktop shortcut
 *   node install.mjs --no-task       skip the Windows scheduled task
 *   node install.mjs --data-dir DIR  install somewhere other than %LOCALAPPDATA%\DshRescue
 *
 * What it sets up:
 *   <data-dir>\cli            an independent @deepseek-ai/dsh installation
 *   <data-dir>\bin            rescue.mjs + launchers
 *   <data-dir>\plugin         desktop bundle (sidebar button / rescue_web tool)
 *   <data-dir>\guard-plugin   guard bundle for the rescue profile (exit when the tab closes)
 *   ~/.dsh/profiles/rescue    a clean profile created from the shipped `web` template
 *   Desktop shortcut + the DshRescueReaper scheduled task
 *
 * It never touches the desktop app's own install directory or the desktop profile.
 */
import { spawnSync } from 'node:child_process'
import {
  cpSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { homedir, platform } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = dirname(fileURLToPath(import.meta.url))
const argv = process.argv.slice(2)
const hasFlag = (name) => argv.includes(name)
const option = (name) => {
  const index = argv.indexOf(name)
  return index >= 0 ? argv[index + 1] : undefined
}
const log = (message) => console.log(`\n[rescue] ${message}`)
const fail = (message) => {
  console.error(`\n[rescue] 失败：${message}`)
  process.exit(1)
}

if (platform() !== 'win32') {
  fail('目前只支持 Windows。')
}

const [major, minor] = process.versions.node.split('.').map(Number)
if (major < 24 || (major === 24 && minor < 9)) {
  console.warn(`[rescue] 警告：@deepseek-ai/dsh 要求 Node.js >= 24.9.0，当前是 ${process.versions.node}。`)
}

const dataDir = resolve(option('--data-dir')
  ?? join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'DshRescue'))
const dshHome = process.env.DSH_HOME ? resolve(process.env.DSH_HOME) : join(homedir(), '.dsh')
const profileDir = join(dshHome, 'profiles', 'rescue')
const binDir = join(dataDir, 'bin')
const cliDir = join(dataDir, 'cli')
const cliBin = join(cliDir, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
const launchCmd = join(binDir, '打开应急版.cmd')
const reapVbs = join(binDir, 'reap.vbs')
const desktopPlugin = join(dataDir, 'plugin')
const guardPlugin = join(dataDir, 'guard-plugin')

const shell = process.env.ComSpec ?? 'cmd.exe'
const quote = (value) => `"${value}"`
const runLine = (line, options = {}) => {
  const result = spawnSync(shell, ['/d', '/s', '/c', line], { stdio: 'inherit', ...options })
  if (result.error) throw result.error
  if (result.status !== 0) fail(`命令执行失败（退出码 ${result.status}）：${line}`)
}
const normalizeLineEndings = (text) => text.replace(/\r?\n/g, '\r\n')

function copyScript(sourceName, targetPath) {
  const source = join(REPO, 'runtime', sourceName)
  if (!existsSync(source)) fail(`找不到 ${source}`)
  const text = readFileSync(source, 'utf8')
  const normalized = sourceName.endsWith('.mjs') ? text.replace(/\r\n/g, '\n') : normalizeLineEndings(text)
  writeFileSync(targetPath, normalized, 'utf8')
}

function npmViewVersion() {
  const npm = join(dirname(process.execPath), 'npm.cmd')
  const result = spawnSync(shell, ['/d', '/s', '/c', `${quote(npm)} view @deepseek-ai/dsh version`], {
    encoding: 'utf8',
    windowsHide: true,
  })
  if (result.status !== 0) return undefined
  return result.stdout.trim().split(/\s+/).pop()
}

function installCli() {
  if (existsSync(cliBin) && !hasFlag('--force-cli')) {
    log(`独立安装已存在，跳过安装：${cliDir}（需要重装请加 --force-cli）`)
    return
  }
  const version = option('--version') ?? npmViewVersion() ?? 'latest'
  log(`安装 @deepseek-ai/dsh@${version} 到 ${cliDir}（约 1 GB，需要几分钟）…`)
  mkdirSync(cliDir, { recursive: true })
  writeFileSync(join(cliDir, 'package.json'), `${JSON.stringify({
    name: 'dsh-rescue-cli',
    private: true,
    dependencies: { '@deepseek-ai/dsh': version },
  }, null, 2)}\n`, 'utf8')
  const npm = join(dirname(process.execPath), 'npm.cmd')
  if (!existsSync(npm)) fail(`找不到 npm：${npm}`)
  runLine(`${quote(npm)} install --prefix ${quote(cliDir)} --no-audit --no-fund --ignore-scripts --loglevel=error`)
  if (!existsSync(cliBin)) fail('安装结束后没有找到 dsh 的入口文件')
}

function installRuntime() {
  log('复制运行脚本…')
  mkdirSync(binDir, { recursive: true })
  copyScript('rescue.mjs', join(binDir, 'rescue.mjs'))
  copyScript('打开应急版.cmd', launchCmd)
  copyScript('reap.vbs', reapVbs)
  log(`复制插件到 ${desktopPlugin} 和 ${guardPlugin} …`)
  for (const [source, target] of [['plugin', desktopPlugin], ['guard-plugin', guardPlugin]]) {
    const from = join(REPO, source)
    if (!existsSync(from)) fail(`找不到 ${from}`)
    // 覆盖文件而不是整目录删除：保留插件目录里已装好的 node_modules。
    mkdirSync(target, { recursive: true })
    cpSync(from, target, { recursive: true, force: true })
  }
}

function ensureRescueProfile() {
  if (existsSync(join(profileDir, 'package.json'))) return
  log(`创建 rescue 配置档：${profileDir}`)
  const result = spawnSync(process.execPath, [
    cliBin, '--profile', 'rescue', '--from-default-profile', 'web', '--dump-config',
  ], {
    env: { ...process.env, DSH_HOME: dshHome },
    encoding: 'utf8',
    windowsHide: true,
  })
  if (result.status !== 0 || !existsSync(join(profileDir, 'package.json'))) {
    fail(`创建 rescue 配置档失败：${(result.stderr || result.stdout || '').slice(0, 400)}`)
  }
}

function installGuardPlugin() {
  mkdirSync(profileDir, { recursive: true })
  const scopeDir = join(profileDir, 'node_modules', '@local')
  mkdirSync(scopeDir, { recursive: true })
  const linkPath = join(scopeDir, 'dsh-rescue-guard')
  if (!existsSync(linkPath)) {
    try {
      symlinkSync(guardPlugin, linkPath, 'junction')
    } catch (error) {
      fail(`无法把 guard 插件加入 rescue 配置档：${error.message}`)
    }
  }
  const pkgPath = join(profileDir, 'package.json')
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
  pkg.name ||= 'dsh-profile-rescue'
  pkg.dependencies ||= {}
  pkg.dependencies['@local/dsh-rescue-guard'] = `link:${guardPlugin.replace(/\\/g, '/')}`
  pkg.dsh ||= {}
  pkg.dsh.profile ||= {}
  const bundles = Array.isArray(pkg.dsh.profile.bundles) ? pkg.dsh.profile.bundles : []
  if (!bundles.includes('@local/dsh-rescue-guard')) bundles.push('@local/dsh-rescue-guard')
  pkg.dsh.profile.bundles = bundles
  writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8')
}

function installShortcut() {
  if (hasFlag('--no-shortcut')) return
  const icon = join(process.env.LOCALAPPDATA ?? '', 'Programs', 'DeepSeek Harness', 'DeepSeek Harness.exe')
  const script = `
$ws = New-Object -ComObject WScript.Shell
$desktop = [Environment]::GetFolderPath('Desktop')
$lnk = $ws.CreateShortcut((Join-Path $desktop 'DSH 应急版.lnk'))
$lnk.TargetPath = $env:RESCUE_CMD
$lnk.WorkingDirectory = $env:RESCUE_BIN
$lnk.Description = 'DSH rescue copy - open in browser'
if ($env:RESCUE_ICON -and (Test-Path -LiteralPath $env:RESCUE_ICON)) { $lnk.IconLocation = $env:RESCUE_ICON + ',0' }
$lnk.Save()
`
  log('创建桌面快捷方式「DSH 应急版」…')
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    stdio: 'inherit',
    env: { ...process.env, RESCUE_CMD: launchCmd, RESCUE_BIN: binDir, RESCUE_ICON: existsSync(icon) ? icon : '' },
  })
  if (result.status !== 0) fail('创建桌面快捷方式失败')
}

function xmlEscape(value) {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

function installScheduledTask() {
  if (hasFlag('--no-task')) return
  const user = `${process.env.USERDOMAIN}\\${process.env.USERNAME}`
  const now = new Date()
  const pad = (n) => String(n).padStart(2, '0')
  const start = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}T${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`
  const wscript = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'wscript.exe')
  const xml = `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>DSH rescue: auto cleanup after the browser tab closes; auto start when the desktop app is gone</Description>
  </RegistrationInfo>
  <Principals>
    <Principal id="Author">
      <UserId>${xmlEscape(user)}</UserId>
      <LogonType>InteractiveToken</LogonType>
    </Principal>
  </Principals>
  <Settings>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <StartWhenAvailable>true</StartWhenAvailable>
    <ExecutionTimeLimit>PT2M</ExecutionTimeLimit>
    <Enabled>true</Enabled>
  </Settings>
  <Triggers>
    <TimeTrigger>
      <StartBoundary>${start}</StartBoundary>
      <Repetition>
        <Interval>PT1M</Interval>
      </Repetition>
    </TimeTrigger>
    <LogonTrigger>
      <Enabled>true</Enabled>
      <UserId>${xmlEscape(user)}</UserId>
    </LogonTrigger>
  </Triggers>
  <Actions Context="Author">
    <Exec>
      <Command>${xmlEscape(wscript)}</Command>
      <Arguments>"${xmlEscape(reapVbs)}"</Arguments>
      <WorkingDirectory>${xmlEscape(binDir)}</WorkingDirectory>
    </Exec>
  </Actions>
</Task>
`
  const xmlPath = join(binDir, 'reap-task.xml')
  writeFileSync(xmlPath, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(xml, 'utf16le')]))
  log('创建每分钟运行的 Windows 计划任务 DshRescueReaper…')
  const result = spawnSync('schtasks.exe', ['/Create', '/TN', 'DshRescueReaper', '/XML', xmlPath, '/F'], { stdio: 'inherit' })
  if (result.status !== 0) fail('创建计划任务失败（可以稍后手动用管理员终端重试，或加 --no-task 跳过）')
}

try {
  installCli()
  installRuntime()
  ensureRescueProfile()
  installGuardPlugin()
  installShortcut()
  installScheduledTask()
} catch (error) {
  fail(error?.message ?? String(error))
}

log(`安装完成。目录：${dataDir}`)
console.log(`
下一步（一次性）：
  1. 打开 DeepSeek Harness 桌面端 → 设置/插件页 → 「添加插件」→ 选择本地目录：
       ${desktopPlugin}
     启用「应急版入口」。
  2. 侧栏设置按钮旁边会出现「在浏览器打开」。
  3. 桌面会出现「DSH 应急版」图标；关掉它的浏览器标签页后约 5 秒实例自动退出。

提示：
  · 应急副本使用独立安装，不会跟随桌面端更新；要更新它，重新运行：
      node install.mjs --version <版本号> --force-cli
  · 卸载：node uninstall.mjs
  · 常见问题与原理见 README.md
`)
