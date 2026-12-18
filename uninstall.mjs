#!/usr/bin/env node
/**
 * DSH Rescue uninstaller (Windows).
 *
 *   node uninstall.mjs            stop the rescue instance, remove the shortcut and the scheduled task
 *   node uninstall.mjs --purge    also delete the files listed in the install manifest
 *
 * --purge never recursively deletes the whole data directory: it only removes the entries
 * recorded by install.mjs (.dsh-rescue-install.json) and then removes the directory if empty.
 * The `rescue` profile under ~/.dsh/profiles/rescue and the desktop plugin row are left alone.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, rmSync, rmdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isSafeInstallPath } from './install.mjs'

const MANIFEST_NAME = '.dsh-rescue-install.json'
const POINTER_NAME = 'rescue-home'
const TASK_NAME = 'DshRescueReaper'
const ALLOWED_ENTRIES = new Set(['bin', 'cli', 'plugin', 'guard-plugin', 'logs', 'state.json', 'reaper.json'])

export function readManifest(dataDir) {
  const path = join(dataDir, MANIFEST_NAME)
  try {
    const value = JSON.parse(readFileSync(path, 'utf8'))
    if (!value || value.name !== 'dsh-rescue' || !Array.isArray(value.entries)) return null
    return value
  } catch { return null }
}

/** Delete only entries named by the install manifest; returns { removed, skipped }. */
export function purgeFromManifest(dataDir) {
  const dir = resolve(dataDir)
  if (!isSafeInstallPath(dir)) throw new Error(`拒绝清理受保护的路径：${dir}`)
  const manifest = readManifest(dir)
  if (!manifest) throw new Error(`没有找到有效的安装清单 ${MANIFEST_NAME}，拒绝 --purge（避免误删其他文件）`)
  const removed = []
  const skipped = []
  for (const entry of manifest.entries) {
    if (typeof entry !== 'string' || entry === '' || isAbsolute(entry)) { skipped.push(String(entry)); continue }
    if (!ALLOWED_ENTRIES.has(entry)) { skipped.push(entry); continue }
    const target = resolve(dir, entry)
    const rel = relative(dir, target)
    if (rel.startsWith('..') || isAbsolute(rel) || rel === '') { skipped.push(entry); continue }
    if (existsSync(target)) {
      rmSync(target, { recursive: true, force: true })
      removed.push(entry)
    }
  }
  rmSync(join(dir, MANIFEST_NAME), { force: true })
  return { removed, skipped }
}

function readPointer(dshHome) {
  try {
    const pointed = readFileSync(join(dshHome, POINTER_NAME), 'utf8').trim()
    return pointed || undefined
  } catch { return undefined }
}

// Discover by name, but never remove a different installation's task/shortcut.
// Missing items are an idempotent success. Lookup failures are fatal.
const removeTask = String.raw`
$ErrorActionPreference = 'Stop'
$name = $env:RESCUE_TASK
$task = Get-ScheduledTask -TaskPath '\' -ErrorAction Stop | Where-Object { $_.TaskName -eq $name }
if ($task) {
  if ($task.Actions.Count -ne 1 -or $task.Actions[0].Arguments.Trim('"') -ne $env:RESCUE_VBS) {
    throw 'Scheduled task belongs to a different installation'
  }
  Unregister-ScheduledTask -InputObject $task -Confirm:$false -ErrorAction Stop
  if (Get-ScheduledTask -TaskPath '\' | Where-Object { $_.TaskName -eq $name }) { throw 'Task still exists' }
}
`
const removeShortcut = `
$ErrorActionPreference = 'Stop'
$lnk = Join-Path ([Environment]::GetFolderPath('Desktop')) 'DSH 应急版.lnk'
if (Test-Path -LiteralPath $lnk) {
  $shell = New-Object -ComObject WScript.Shell
  if ($shell.CreateShortcut($lnk).TargetPath -ne $env:RESCUE_CMD) { throw 'Unrecognized shortcut target' }
  Remove-Item -LiteralPath $lnk -Force -ErrorAction Stop
  if (Test-Path -LiteralPath $lnk) { throw 'Shortcut still exists' }
}
`

export function uninstall({ dataDir, dshHome, purge = false, run = spawnSync }) {
  dataDir = resolve(dataDir)
  if (!isSafeInstallPath(dataDir) || !isSafeInstallPath(realpathSync(dataDir)) || lstatSync(dataDir).isSymbolicLink()) {
    throw new Error('拒绝清理受保护的路径或目录链接')
  }
  const manifest = readManifest(dataDir)
  if (purge && !manifest) throw new Error('缺少有效安装清单，拒绝清理')
  if (!manifest && !existsSync(join(dataDir, 'bin', 'rescue.mjs'))) throw new Error('未找到应急版安装')
  const watcher = join(dataDir, 'watch.pid')
  if (existsSync(watcher)) {
    const pid = Number(readFileSync(watcher, 'utf8').trim())
    if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('无法确认 watch 状态')
    try { process.kill(pid, 0); throw new Error('请先退出正在运行的 watch 守护进程') }
    catch (error) { if (error.code !== 'ESRCH') throw error }
  }
  const env = {
    ...process.env, DSH_RESCUE_HOME: dataDir, DSH_HOME: dshHome, RESCUE_TASK: TASK_NAME,
    RESCUE_VBS: join(dataDir, 'bin', 'reap.vbs'), RESCUE_CMD: join(dataDir, 'bin', '打开应急版.cmd'),
  }
  function check(label, file, args) {
    const result = run(file, args, { env, stdio: 'inherit', windowsHide: true, timeout: 180000 })
    if (result?.error || result?.status !== 0 || result?.signal) {
      throw new Error(label + '失败，未执行文件清理。请处理上述错误后重试')
    }
  }
  // Use this distribution's verifier even when removing a previous release.
  const controller = fileURLToPath(new URL('./runtime/rescue.mjs', import.meta.url))
  check('停止应急实例', process.execPath, [controller, 'stop'])
  const ps = ['-NoProfile', '-NonInteractive', '-Command']
  check('移除计划任务', 'powershell.exe', [...ps, removeTask])
  check('移除快捷方式', 'powershell.exe', [...ps, removeShortcut])
  if (existsSync(join(dataDir, 'start.lock')) || existsSync(join(dataDir, 'state.json'))) {
    throw new Error('发现启动锁或未清除的进程状态，拒绝清理')
  }
  const pointer = join(dshHome, POINTER_NAME)
  const ownsPointer = readPointer(dshHome) === dataDir
  let result
  if (purge) {
    result = purgeFromManifest(dataDir)
    if (!readdirSync(dataDir).length) rmdirSync(dataDir)
  }
  if (ownsPointer) rmSync(pointer, { force: true })
  return result
}

function main() {
  const args = process.argv.slice(2)
  const index = args.indexOf('--data-dir')
  if (index >= 0 && (!args[index + 1] || args[index + 1].startsWith('--'))) throw new Error('请指定 --data-dir 路径')
  const dshHome = process.env.DSH_HOME ? resolve(process.env.DSH_HOME) : join(homedir(), '.dsh')
  const dataDir = resolve(index >= 0 ? args[index + 1] : (readPointer(dshHome)
    ?? join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'DshRescue')))
  console.log(`[rescue] 应急版目录：${dataDir}`)
  const result = uninstall({ dataDir, dshHome, purge: args.includes('--purge') })
  if (result) {
    console.log(`[rescue] 已按清单删除 ${result.removed.join(', ')}`)
    if (result.skipped.length) console.log(`[rescue] 跳过未知条目 ${result.skipped.join(', ')}`)
  } else console.log('[rescue] 已保留安装目录')
  console.log('[rescue] 请在 DSH 的插件页停用「应急版入口」。rescue 配置档已保留。')
}

export { MANIFEST_NAME, POINTER_NAME, TASK_NAME }

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try { main() } catch (error) {
    console.error('[rescue] 卸载未完成，' + error.message)
    process.exitCode = 1
  }
}
