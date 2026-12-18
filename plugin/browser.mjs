import { spawn } from 'node:child_process'

/** Accept exactly one local DSH token at the advertised origin and mount. */
export function localEntry(candidate, base) {
  try {
    const url = new URL(candidate)
    const expected = new URL(base)
    if (!['http:', 'https:'].includes(url.protocol)
      || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
      || url.origin !== expected.origin || url.pathname !== expected.pathname
      || url.username || url.password || url.hash || !url.searchParams.get('token')
      || [...url.searchParams.keys()].length !== 1) return null
    return url.href
  } catch { return null }
}

/** Hand a validated local URL to Windows without interpolating it into a shell command. */
export async function openBrowser(url, launch = spawn) {
  if (!localEntry(url, url)) throw new Error('拒绝打开无效的本机登录地址')
  await new Promise((resolve, reject) => {
    const child = launch('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-Command',
      "$ErrorActionPreference='Stop'; $url=$env:DSH_RESCUE_ENTRY; Remove-Item Env:DSH_RESCUE_ENTRY; Start-Process -FilePath $url -ErrorAction Stop",
    ], {
      windowsHide: true, stdio: 'ignore', timeout: 15000,
      env: { ...process.env, DSH_RESCUE_ENTRY: url },
    })
    child.once('error', () => reject(new Error('无法启动系统浏览器')))
    child.once('close', code => code === 0 ? resolve() : reject(new Error('系统未接受打开请求')))
  })
}
