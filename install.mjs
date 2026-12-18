#!/usr/bin/env node
/**
 * DSH Rescue installer (Windows).
 *
 *   node install.mjs                 install / repair with the tested default version
 *   node install.mjs --version X.Y.Z pin the standalone rescue copy to a version
 *   node install.mjs --force-cli     reinstall the standalone copy
 *   node install.mjs --no-shortcut   skip the desktop shortcut
 *   node install.mjs --no-task       skip the Windows scheduled task
 *   node install.mjs --data-dir DIR  install somewhere other than %LOCALAPPDATA%\DshRescue
 *
 * Safety:
 *   - refuses to install into a non-empty directory that is not an existing DSH Rescue install;
 *   - writes an install manifest (.dsh-rescue-install.json) used by `uninstall.mjs --purge`;
 *   - writes a pointer file (~/.dsh/rescue-home) so the desktop plugin finds custom --data-dir installs.
 *
 * It never touches the desktop app's own install directory or the desktop profile.
 */
import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { homedir, platform } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const REPO = dirname(fileURLToPath(import.meta.url))
const PROFILE_NAME = 'rescue'
const TASK_NAME = 'DshRescueReaper'
const MANIFEST_NAME = '.dsh-rescue-install.json'
const POINTER_NAME = 'rescue-home'
const INSTALL_MANIFEST_SCHEMA = 1
/** Version this project has actually been tested against; override with --version. */
export const RECOMMENDED_DSH_VERSION = '0.2.2-rc.3'
/** Entries created by the installer (relative to the install directory). */
export const INSTALL_ENTRIES = ['bin', 'cli', 'plugin', 'guard-plugin', 'logs', 'state.json', 'reaper.json']

function log(message) { console.log(`\n[rescue] ${message}`) }
function fail(message) { console.error(`\n[rescue] 失败：${message}`); process.exit(1) }

// ---------- Node version check ----------

export function parseVersion(value) {
  const match = String(value ?? '').trim().replace(/^v/, '').match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/)
  if (!match) return null
  return {
    major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]),
    prerelease: match[4] ? match[4].split('.') : [],
  }
}

function compareIdentifier(a, b) {
  const an = /^\d+$/.test(a)
  const bn = /^\d+$/.test(b)
  if (an && bn) return Number(a) - Number(b)
  if (an) return -1
  if (bn) return 1
  return a < b ? -1 : (a > b ? 1 : 0)
}

export function compareVersions(left, right) {
  const a = typeof left === 'string' ? parseVersion(left) : left
  const b = typeof right === 'string' ? parseVersion(right) : right
  if (!a || !b) throw new Error(`无法比较版本：${left} / ${right}`)
  for (const key of ['major', 'minor', 'patch']) {
    if (a[key] !== b[key]) return a[key] - b[key]
  }
  const ap = a.prerelease || []
  const bp = b.prerelease || []
  if (ap.length === 0 && bp.length === 0) return 0
  if (ap.length === 0) return 1
  if (bp.length === 0) return -1
  const length = Math.max(ap.length, bp.length)
  for (let i = 0; i < length; i += 1) {
    if (ap[i] === undefined) return -1
    if (bp[i] === undefined) return 1
    const cmp = compareIdentifier(ap[i], bp[i])
    if (cmp !== 0) return cmp
  }
  return 0
}

/** Supports ^ ~ >= <= > < = and space-separated AND, '||' OR. Good enough for engines.node. */
export function satisfiesNode(version, range) {
  if (!range || !String(range).trim()) return true
  const current = parseVersion(version)
  if (!current) return false
  return String(range).split('||').some((part) => {
    const tokens = part.trim().split(/\s+/).filter(Boolean)
    if (tokens.length === 0) return true
    return tokens.every((token) => satisfiesComparator(current, token))
  })
}

function satisfiesComparator(current, token) {
  const match = token.match(/^(\^|~|>=|<=|>|<|=)?(.+)$/)
  if (!match) return false
  const operator = match[1] || '='
  const target = parseVersion(match[2])
  if (!target) return token === '*' || token === 'x'
  const cmp = compareVersions(current, target)
  if (operator === '>=') return cmp >= 0
  if (operator === '<=') return cmp <= 0
  if (operator === '>') return cmp > 0
  if (operator === '<') return cmp < 0
  if (operator === '=') return cmp === 0
  if (operator === '~') {
    return cmp >= 0 && current.major === target.major && current.minor === target.minor
  }
  if (operator === '^') {
    if (cmp < 0) return false
    if (target.major > 0) return current.major === target.major
    if (target.minor > 0) return current.major === 0 && current.minor === target.minor
    return current.major === 0 && current.minor === 0 && current.patch === target.patch
  }
  return false
}

// ---------- Path safety ----------

export function isSafeInstallPath(dir) {
  const resolved = resolve(dir)
  const root = resolve(resolved, '..')
  if (resolved === root) return false // drive root / filesystem root
  const home = resolve(homedir())
  if (resolved.toLowerCase() === home.toLowerCase()) return false
  const protectedDirs = [
    process.env.SystemRoot || 'C:\\Windows',
    process.env.ProgramFiles || 'C:\\Program Files',
    process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)',
    process.env.USERPROFILE || home,
  ].filter(Boolean).map((p) => resolve(p).toLowerCase())
  if (protectedDirs.includes(resolved.toLowerCase())) return false
  return true
}

/** An existing directory is ours if it has the install marker or the old-layout signature. */
export function looksLikeRescueDir(dir) {
  if (!existsSync(dir)) return false
  if (existsSync(join(dir, MANIFEST_NAME))) return true
  return existsSync(join(dir, 'bin', 'rescue.mjs')) || existsSync(join(dir, 'cli', 'node_modules', '@deepseek-ai', 'dsh', 'package.json'))
}

// ---------- Installer steps ----------

const shell = process.env.ComSpec ?? 'cmd.exe'
const quote = (value) => `"${value}"`
const runLine = (line, options = {}) => {
  const result = spawnSync(shell, ['/d', '/s', '/c', line], { stdio: 'inherit', ...options })
  if (result.error) throw result.error
  if (result.status !== 0) fail(`命令执行失败（退出码 ${result.status}）：${line}`)
}
const normalizeLineEndings = (text) => text.replace(/\r?\n/g, '\r\n')

function copyScript(repo, sourceName, targetPath) {
  const source = join(repo, 'runtime', sourceName)
  if (!existsSync(source)) fail(`找不到 ${source}`)
  const text = readFileSync(source, 'utf8')
  writeFileSync(targetPath, normalizeLineEndings(text), 'utf8')
}

function installCli(ctx) {
  const { cliDir, cliBin } = ctx
  if (existsSync(cliBin) && !ctx.flags.forceCli) {
    let installed = null
    try {
      installed = JSON.parse(readFileSync(join(cliDir, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'), 'utf8')).version
    } catch { /* 无法读取 */ }
    if (installed && installed !== ctx.version) {
      log(`提示：已安装 @deepseek-ai/dsh@${installed}，与指定的 ${ctx.version} 不同；升级/回滚请加 --force-cli。`)
    }
    if (installed) ctx.version = installed
    log(`独立安装已存在，跳过安装：${cliDir}（需要重装请加 --force-cli）`)
    return
  }
  const version = ctx.version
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

function checkNodeCompatibility(cliDir) {
  const pkgPath = join(cliDir, 'node_modules', '@deepseek-ai', 'dsh', 'package.json')
  let engines
  try { engines = JSON.parse(readFileSync(pkgPath, 'utf8')).engines } catch { engines = undefined }
  const required = engines?.node
  if (!required) {
    log('提示：无法从已安装的 dsh 读取 engines.node，跳过 Node 版本校验。')
    return
  }
  if (!satisfiesNode(process.versions.node, required)) {
    fail(`当前 Node.js ${process.versions.node} 不满足已安装 dsh 的要求（engines.node = ${required}）。`
      + ' 请升级 Node.js 后重试，或使用 --version 换成兼容的 dsh 版本。')
  }
  log(`Node.js ${process.versions.node} 满足该 dsh 版本要求（${required}）。`)
}

// The 1.1.0 installer only overwrites names it knows. Keep the installed layout
// compatible with it, without making the controller import the desktop Host.
export function runtimeEntries(repo = REPO) {
  const source = (...parts) => readFileSync(join(repo, ...parts), 'utf8').replaceAll('\r\n', '\n')
  const helper = source('plugin', 'browser.mjs')
  const header = "import { spawn } from 'node:child_process'\n"
  if (!helper.startsWith(header)) throw new Error('浏览器模块结构不符，安装已中止')
  const functions = helper.slice(header.length).trim()
    .replace(/^export function localEntry\(/m, 'function localEntry(')
    .replace(/^export async function openBrowser\(/m, 'async function openBrowser(')
  if (!/^function localEntry\(/m.test(functions) || !/^async function openBrowser\(/m.test(functions)
      || /^(?:import|export) /m.test(functions)) throw new Error('浏览器模块不完整，安装已中止')
  const build = (text, path) => {
    const target = "import { localEntry, openBrowser } from '" + path + "'\n"
    if (text.split(target).length !== 2 || !/^import \{ spawn[, }]/m.test(text)) {
      throw new Error('入口脚本结构不符，安装已中止')
    }
    // Append declarations at module scope. Both entry points already import spawn.
    const output = text.replace(target, '').trimEnd() + '\n\n' + functions + '\n'
    const syntax = spawnSync(process.execPath, ['--input-type=module', '--check'], {
      input: output, encoding: 'utf8', windowsHide: true, timeout: 15000,
    })
    if (syntax.status !== 0) throw new Error('安装入口语法检查失败，安装已中止')
    return output
  }
  return {
    controller: build(source('runtime', 'rescue.mjs'), '../plugin/browser.mjs'),
    desktop: build(source('plugin', 'index.js'), './browser.mjs'),
  }
}

function replaceEntry(file, text) {
  const tmp = file + '.' + randomUUID() + '.tmp'
  try {
    writeFileSync(tmp, text, { flag: 'wx' })
    renameSync(tmp, file)
  } finally { rmSync(tmp, { force: true }) }
}

// Only remove the exact rc.1 helper (LF or CRLF) in an existing managed
// installation. Never derive a deletion path from a manifest or scan for extras.
const RC1_BROWSER = new Set([
  '30fedc97e88a5558d24bf1b2f5db6627af5aaa31799bf07024224302a8aab07a',
  'faf598018aec017e7457be2cf2248981a0cc7dd659939056f814a446ce912115',
])

function ownedBrowser(dataDir) {
  const plugin = join(dataDir, 'plugin')
  const file = join(plugin, 'browser.mjs')
  const manifest = join(dataDir, MANIFEST_NAME)
  try {
    if (!lstatSync(dataDir).isDirectory() || !lstatSync(plugin).isDirectory() || !lstatSync(manifest).isFile()) return false
    const info = lstatSync(file)
    if (!info.isFile() || info.nlink !== 1 || info.size > 4096) return false
    const meta = JSON.parse(readFileSync(manifest, 'utf8'))
    return meta.schema === 1 && meta.name === 'dsh-rescue' && Array.isArray(meta.entries)
      && meta.entries.includes('plugin') && RC1_BROWSER.has(createHash('sha256').update(readFileSync(file)).digest('hex'))
  } catch { return false }
}

export function installRuntime(ctx) {
  log('复制运行脚本…')
  const { controller, desktop } = runtimeEntries(ctx.repo)
  for (const dir of [ctx.dataDir, ctx.binDir, ctx.desktopPlugin, ctx.guardPlugin]) {
    const info = lstatSync(dir, { throwIfNoEntry: false })
    if (info && !info.isDirectory()) throw new Error('安装目录不是普通目录，已停止复制')
  }
  const clean = ownedBrowser(ctx.dataDir)
  mkdirSync(ctx.binDir, { recursive: true })
  replaceEntry(join(ctx.binDir, 'rescue.mjs'), controller)
  copyScript(ctx.repo, '打开应急版.cmd', ctx.launchCmd)
  copyScript(ctx.repo, 'reap.vbs', ctx.reapVbs)
  mkdirSync(ctx.desktopPlugin, { recursive: true })
  const pluginSource = join(ctx.repo, 'plugin')
  for (const name of readdirSync(pluginSource)) {
    if (name === 'index.js' || name === 'browser.mjs') continue
    cpSync(join(pluginSource, name), join(ctx.desktopPlugin, name), { recursive: true, force: true })
  }
  replaceEntry(join(ctx.desktopPlugin, 'index.js'), desktop)
  cpSync(join(ctx.repo, 'guard-plugin'), ctx.guardPlugin, { recursive: true, force: true })
  // Keep rc.1 intact until both replacements have succeeded.
  if (clean && ownedBrowser(ctx.dataDir)) {
    unlinkSync(join(ctx.dataDir, 'plugin', 'browser.mjs'))
  }
}

function ensureRescueProfile(ctx) {
  if (existsSync(join(ctx.profileDir, 'package.json'))) return
  log(`创建 rescue 配置档：${ctx.profileDir}`)
  const result = spawnSync(process.execPath, [
    ctx.cliBin, '--profile', PROFILE_NAME, '--from-default-profile', 'web', '--dump-config',
  ], {
    env: { ...process.env, DSH_HOME: ctx.dshHome },
    encoding: 'utf8',
    windowsHide: true,
  })
  if (result.status !== 0 || !existsSync(join(ctx.profileDir, 'package.json'))) {
    fail(`创建 rescue 配置档失败：${(result.stderr || result.stdout || '').slice(0, 400)}`)
  }
}

function installGuardPlugin(ctx) {
  mkdirSync(ctx.profileDir, { recursive: true })
  const scopeDir = join(ctx.profileDir, 'node_modules', '@local')
  mkdirSync(scopeDir, { recursive: true })
  const linkPath = join(scopeDir, 'dsh-rescue-guard')
  if (!existsSync(linkPath)) {
    try {
      symlinkSync(ctx.guardPlugin, linkPath, 'junction')
    } catch (error) {
      fail(`无法把 guard 插件加入 rescue 配置档：${error.message}`)
    }
  }
  const pkgPath = join(ctx.profileDir, 'package.json')
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
  pkg.name ||= `dsh-profile-${PROFILE_NAME}`
  pkg.dependencies ||= {}
  pkg.dependencies['@local/dsh-rescue-guard'] = `link:${ctx.guardPlugin.replace(/\\/g, '/')}`
  pkg.dsh ||= {}
  pkg.dsh.profile ||= {}
  const bundles = Array.isArray(pkg.dsh.profile.bundles) ? pkg.dsh.profile.bundles : []
  if (!bundles.includes('@local/dsh-rescue-guard')) bundles.push('@local/dsh-rescue-guard')
  pkg.dsh.profile.bundles = bundles
  writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8')
}

function installShortcut(ctx) {
  if (ctx.flags.noShortcut) return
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
    env: { ...process.env, RESCUE_CMD: ctx.launchCmd, RESCUE_BIN: ctx.binDir, RESCUE_ICON: existsSync(icon) ? icon : '' },
  })
  if (result.status !== 0) fail('创建桌面快捷方式失败')
}

function xmlEscape(value) {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

function buildTaskXml(ctx) {
  const user = `${process.env.USERDOMAIN}\\${process.env.USERNAME}`
  const now = new Date()
  const pad = (n) => String(n).padStart(2, '0')
  const start = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}T${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`
  const wscript = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'wscript.exe')
  return `<?xml version="1.0" encoding="UTF-16"?>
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
      <Arguments>"${xmlEscape(ctx.reapVbs)}"</Arguments>
      <WorkingDirectory>${xmlEscape(ctx.binDir)}</WorkingDirectory>
    </Exec>
  </Actions>
</Task>
`
}

function installScheduledTask(ctx) {
  if (ctx.flags.noTask) return
  const xmlPath = join(ctx.binDir, 'reap-task.xml')
  const xml = buildTaskXml(ctx)
  writeFileSync(xmlPath, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(xml, 'utf16le')]))
  log(`创建每分钟运行的 Windows 计划任务 ${TASK_NAME}…`)
  const result = spawnSync('schtasks.exe', ['/Create', '/TN', TASK_NAME, '/XML', xmlPath, '/F'], { stdio: 'inherit' })
  if (result.status !== 0) fail('创建计划任务失败（可以稍后手动用管理员终端重试，或加 --no-task 跳过）')
}

function writeManifestAndPointer(ctx) {
  const now = new Date().toISOString()
  const manifest = {
    schema: INSTALL_MANIFEST_SCHEMA,
    name: 'dsh-rescue',
    installedAt: now,
    dshVersion: ctx.version,
    entries: INSTALL_ENTRIES,
  }
  writeFileSync(join(ctx.dataDir, MANIFEST_NAME), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  mkdirSync(ctx.dshHome, { recursive: true })
  writeFileSync(ctx.pointerFile, `${ctx.dataDir}\n`, 'utf8')
}

async function main() {
  if (platform() !== 'win32') fail('目前只支持 Windows。')
  const argv = process.argv.slice(2)
  const hasFlag = (name) => argv.includes(name)
  const option = (name) => {
    const index = argv.indexOf(name)
    return index >= 0 ? argv[index + 1] : undefined
  }
  const dataDir = resolve(option('--data-dir')
    ?? join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'DshRescue'))
  if (!isSafeInstallPath(dataDir)) {
    fail(`拒绝安装到受保护的路径：${dataDir}（请换一个独立目录，例如 ${join(process.env.LOCALAPPDATA ?? '', 'DshRescue')}）`)
  }
  if (existsSync(dataDir)) {
    let entries = []
    try { entries = readdirSync(dataDir) } catch { /* 无法读取 */ }
    if (entries.length > 0 && !looksLikeRescueDir(dataDir)) {
      fail(`目录 ${dataDir} 非空且不像已有的 DSH Rescue 安装（缺少安装标记或旧布局），拒绝写入以免影响现有文件。`)
    }
  }

  const dshHome = process.env.DSH_HOME ? resolve(process.env.DSH_HOME) : join(homedir(), '.dsh')
  const profileDir = join(dshHome, 'profiles', PROFILE_NAME)
  const binDir = join(dataDir, 'bin')
  const cliDir = join(dataDir, 'cli')
  const ctx = {
    repo: REPO,
    flags: { forceCli: hasFlag('--force-cli'), noShortcut: hasFlag('--no-shortcut'), noTask: hasFlag('--no-task') },
    dataDir, dshHome, profileDir, binDir, cliDir,
    dshVersion: option('--version') ?? RECOMMENDED_DSH_VERSION,
    version: option('--version') ?? RECOMMENDED_DSH_VERSION,
    cliBin: join(cliDir, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'),
    launchCmd: join(binDir, '打开应急版.cmd'),
    reapVbs: join(binDir, 'reap.vbs'),
    desktopPlugin: join(dataDir, 'plugin'),
    guardPlugin: join(dataDir, 'guard-plugin'),
    pointerFile: join(dshHome, POINTER_NAME),
  }

  if (!process.env.DSH_RESCUE_SKIP_NODE_CHECK) {
    const [major, minor] = process.versions.node.split('.').map(Number)
    if (major < 24 || (major === 24 && minor < 9)) {
      log(`警告：当前 Node.js ${process.versions.node} 低于已测试的 24.9.0；安装后会按 dsh 的 engines.node 再校验一次。`)
    }
  }
  if (!option('--version')) {
    log(`使用已验证的版本 @deepseek-ai/dsh@${RECOMMENDED_DSH_VERSION}（需要别的版本请加 --version）。`)
  }

  try {
    installCli(ctx)
    checkNodeCompatibility(cliDir)
    installRuntime(ctx)
    ensureRescueProfile(ctx)
    installGuardPlugin(ctx)
    installShortcut(ctx)
    installScheduledTask(ctx)
    writeManifestAndPointer(ctx)
  } catch (error) {
    fail(error?.message ?? String(error))
  }

  log(`安装完成。目录：${dataDir}`)
  console.log(`
下一步（一次性）：
  1. 打开 DeepSeek Harness 桌面端 → 设置/插件页 → 「添加插件」→ 选择本地目录：
       ${ctx.desktopPlugin}
     启用「应急版入口」。
  2. 侧栏设置按钮旁边会出现「在浏览器打开」。
  3. 桌面会出现「DSH 应急版」图标；关掉它的浏览器标签页后约 15 秒实例自动退出（有任务在跑时会等任务完成）。

提示：
  · 应急副本默认使用已验证的 @deepseek-ai/dsh@${RECOMMENDED_DSH_VERSION}；
    升级/回滚：node install.mjs --version <版本号> --force-cli
  · 卸载：node uninstall.mjs（--purge 只删除安装清单里的文件）
  · 常见问题与原理见 README.md
`)
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await main()
}
