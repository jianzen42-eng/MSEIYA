#!/usr/bin/env node
/**
 * DSH Rescue uninstaller (Windows).
 *
 *   node uninstall.mjs            stop the rescue instance, remove the shortcut and the scheduled task
 *   node uninstall.mjs --purge    also delete the rescue directory (<data-dir>)
 *
 * The `rescue` profile under ~/.dsh/profiles/rescue and the desktop plugin row are left alone;
 * remove them from DSH's Plugins page / by deleting the profile directory if you no longer want them.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

const argv = process.argv.slice(2)
const option = (name) => {
  const index = argv.indexOf(name)
  return index >= 0 ? argv[index + 1] : undefined
}
const dataDir = resolve(option('--data-dir')
  ?? join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'DshRescue'))
const shell = process.env.ComSpec ?? 'cmd.exe'
const run = (line) => spawnSync(shell, ['/d', '/s', '/c', line], { stdio: 'inherit' })

console.log(`[rescue] 应急版目录：${dataDir}`)

// 1. 停掉可能正在跑的应急实例（不需要的话忽略失败）
const rescueScript = join(dataDir, 'bin', 'rescue.mjs')
if (existsSync(rescueScript)) run(`"${process.execPath}" "${rescueScript}" stop`)

// 2. 删除计划任务
run('schtasks /Delete /TN "DshRescueReaper" /F')

// 3. 删除桌面快捷方式
const ps = `
$desktop = [Environment]::GetFolderPath('Desktop')
$lnk = Join-Path $desktop 'DSH 应急版.lnk'
if (Test-Path -LiteralPath $lnk) { Remove-Item -LiteralPath $lnk -Force; '已删除桌面快捷方式' }
`
spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { stdio: 'inherit' })

// 4. 可选：删除整个目录
if (argv.includes('--purge')) {
  if (existsSync(dataDir)) {
    rmSync(dataDir, { recursive: true, force: true })
    console.log(`[rescue] 已删除目录：${dataDir}`)
  }
} else {
  console.log(`[rescue] 保留目录 ${dataDir}（加 --purge 可一并删除）`)
}

console.log(`[rescue] 另外请在 DSH 的插件页停用/移除「应急版入口」；不需要时也可以删除 %USERPROFILE%\\.dsh\\profiles\\rescue 配置档。`)
