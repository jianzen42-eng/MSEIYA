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
import { existsSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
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

function main() {
  const argv = process.argv.slice(2)
  const option = (name) => {
    const index = argv.indexOf(name)
    return index >= 0 ? argv[index + 1] : undefined
  }
  const dshHome = process.env.DSH_HOME ? resolve(process.env.DSH_HOME) : join(homedir(), '.dsh')
  const dataDir = resolve(option('--data-dir') ?? readPointer(dshHome)
    ?? join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'DshRescue'))
  const shell = process.env.ComSpec ?? 'cmd.exe'
  const run = (line) => spawnSync(shell, ['/d', '/s', '/c', line], { stdio: 'inherit' })
  const purge = argv.includes('--purge')

  console.log(`[rescue] 应急版目录：${dataDir}`)

  if (purge) {
    if (!isSafeInstallPath(dataDir)) {
      console.error(`[rescue] 拒绝清理受保护的路径：${dataDir}`)
      process.exit(1)
    }
    if (!readManifest(dataDir)) {
      console.error(`[rescue] 没有找到有效的安装清单（${MANIFEST_NAME}），拒绝 --purge，避免误删其他文件。`)
      process.exit(1)
    }
  }

  // 1. 停掉可能正在跑的应急实例（不需要的话忽略失败）
  const rescueScript = join(dataDir, 'bin', 'rescue.mjs')
  if (existsSync(rescueScript)) run(`"${process.execPath}" "${rescueScript}" stop`)

  // 2. 删除计划任务
  run(`schtasks /Delete /TN "${TASK_NAME}" /F`)

  // 3. 删除桌面快捷方式
  const ps = `
$desktop = [Environment]::GetFolderPath('Desktop')
$lnk = Join-Path $desktop 'DSH 应急版.lnk'
if (Test-Path -LiteralPath $lnk) { Remove-Item -LiteralPath $lnk -Force; '已删除桌面快捷方式' }
`
  spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { stdio: 'inherit' })

  // 4. 可选：按安装清单删除
  if (purge) {
    try {
      const result = purgeFromManifest(dataDir)
      console.log(`[rescue] 已按清单删除：${result.removed.join(', ') || '（无）'}`)
      if (result.skipped.length > 0) console.log(`[rescue] 跳过未知条目：${result.skipped.join(', ')}`)
      const remaining = existsSync(dataDir) ? readdirSync(dataDir) : []
      if (remaining.length === 0) {
        try { rmSync(dataDir, { recursive: false }) } catch { /* 目录非空或仍被占用 */ }
      } else {
        console.log(`[rescue] 目录中还有未在清单内的文件，已保留目录：${remaining.join(', ')}`)
      }
    } catch (error) {
      console.error(`[rescue] ${error?.message ?? error}`)
      process.exit(1)
    }
  } else {
    console.log(`[rescue] 保留目录 ${dataDir}（加 --purge 可按安装清单删除）`)
  }

  // 5. 指向该安装的 pointer 文件
  const pointer = join(dshHome, POINTER_NAME)
  try {
    if (existsSync(pointer) && readFileSync(pointer, 'utf8').trim() === dataDir) rmSync(pointer, { force: true })
  } catch { /* 忽略 */ }

  console.log(`[rescue] 另外请在 DSH 的插件页停用/移除「应急版入口」；不需要时也可以删除 %USERPROFILE%\\.dsh\\profiles\\rescue 配置档。`)
}

export { MANIFEST_NAME, POINTER_NAME, TASK_NAME }

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main()
}
