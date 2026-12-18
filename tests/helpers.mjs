import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, copyFileSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..')
export const RESCUE_SRC = join(REPO, 'runtime', 'rescue.mjs')
export const FAKE_DSH_SRC = join(REPO, 'tests', 'fixtures', 'fake-dsh.mjs')

/** Create an isolated data dir with runtime/rescue.mjs + fake dsh CLI. */
export function makeTempRoot(prefix = 'dsh-rescue-test-') {
  const root = mkdtempSync(join(tmpdir(), prefix))
  const binDir = join(root, 'bin')
  mkdirSync(binDir, { recursive: true })
  copyFileSync(RESCUE_SRC, join(binDir, 'rescue.mjs'))
  mkdirSync(join(root, 'plugin'))
  copyFileSync(join(REPO, 'plugin', 'browser.mjs'), join(root, 'plugin', 'browser.mjs'))
  mkdirSync(join(root, 'guard-plugin'))
  for (const file of ['package.json', 'index.js']) {
    copyFileSync(join(REPO, 'guard-plugin', file), join(root, 'guard-plugin', file))
  }
  const libDir = join(root, 'cli', 'node_modules', '@deepseek-ai', 'dsh', 'lib')
  mkdirSync(libDir, { recursive: true })
  copyFileSync(FAKE_DSH_SRC, join(libDir, 'bin.js'))
  writeFileSync(join(root, 'cli', 'node_modules', '@deepseek-ai', 'dsh', 'package.json'),
    `${JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.0.0-test', engines: { node: '>=24.9.0' } }, null, 2)}\n`)
  const dshHome = join(root, 'home')
  mkdirSync(dshHome, { recursive: true })
  return { root, dshHome }
}

export function rescueEnv(root, dshHome, extra = {}) {
  return {
    ...process.env,
    DSH_RESCUE_HOME: root,
    DSH_HOME: dshHome,
    DSH_RESCUE_PORT_BASE: '56100',
    DSH_RESCUE_START_TIMEOUT_MS: '20000',
    ...extra,
  }
}

export function runRescue(root, dshHome, args, extraEnv = {}) {
  return spawnSync(process.execPath, [join(root, 'bin', 'rescue.mjs'), ...args], {
    encoding: 'utf8',
    env: rescueEnv(root, dshHome, extraEnv),
    timeout: 40000,
  })
}

export function startRescueAsync(root, dshHome, args, extraEnv = {}) {
  const child = spawn(process.execPath, [join(root, 'bin', 'rescue.mjs'), ...args], {
    env: rescueEnv(root, dshHome, extraEnv),
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (d) => { stdout += d })
  child.stderr.on('data', (d) => { stderr += d })
  const done = new Promise((resolveDone) => {
    child.on('close', (code) => resolveDone({ code, stdout, stderr }))
  })
  return { child, done }
}

export function cleanup(root) {
  try { rmSync(root, { recursive: true, force: true }) } catch { /* Windows 文件占用时忽略 */ }
}

export function wait(ms) {
  return new Promise((resolveWait) => setTimeout(resolveWait, ms))
}

export function findPortPid(port) {
  const result = spawnSync('netstat', ['-ano'], { encoding: 'utf8', windowsHide: true })
  if (typeof result.stdout !== 'string') return null
  for (const line of result.stdout.split('\n')) {
    if (!line.includes('LISTENING')) continue
    const cols = line.trim().split(/\s+/)
    if (cols.length >= 5 && cols[1].endsWith(`:${port}`)) return Number(cols[cols.length - 1])
  }
  return null
}

export function stateFile(root) {
  return join(root, 'state.json')
}

export function readStateFile(root) {
  const path = stateFile(root)
  if (!existsSync(path)) return null
  try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return null }
}
