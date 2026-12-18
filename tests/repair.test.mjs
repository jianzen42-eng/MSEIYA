import test from 'node:test'
import assert from 'node:assert/strict'
import {
  cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, rmSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { installRuntime } from '../install.mjs'
import { REPO, runRescue } from './helpers.mjs'

const read = p => readFileSync(p, 'utf8')
const marker = JSON.stringify({ schema: 1, name: 'dsh-rescue', entries: ['plugin'] })
const helper = read(join(REPO, 'plugin', 'browser.mjs')).replaceAll('\r\n', '\n')
const idle = async () => null
const config = label => JSON.stringify({ label, dsh: { profile: { bundles: ['@local/dsh-rescue-guard'] } } })

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-rescue-repair-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }))
  const dataDir = join(root, 'test install')
  const binDir = join(dataDir, 'bin')
  const desktopPlugin = join(dataDir, 'plugin')
  mkdirSync(desktopPlugin, { recursive: true })
  return {
    repo: REPO, root, dataDir, binDir, desktopPlugin, guardPlugin: join(dataDir, 'guard-plugin'),
    launchCmd: join(binDir, '打开应急版.cmd'), reapVbs: join(binDir, 'reap.vbs'),
    manifest: join(dataDir, '.dsh-rescue-install.json'), browser: join(desktopPlugin, 'browser.mjs'),
    controller: join(binDir, 'rescue.mjs'), desktop: join(desktopPlugin, 'index.js'),
  }
}

async function installed(t) {
  const ctx = fixture(t)
  installRuntime(ctx)
  const home = join(ctx.root, 'home')
  const dir = join(home, 'profiles', 'rescue')
  mkdirSync(dir, { recursive: true })
  for (const [key, value] of Object.entries({ DSH_HOME: home, DSH_RESCUE_HOME: ctx.dataDir })) {
    const prev = process.env[key]
    process.env[key] = value
    t.after(() => { if (prev === undefined) delete process.env[key]; else process.env[key] = prev })
  }
  const core = await import(pathToFileURL(ctx.controller).href)
  return { ...ctx, core, home, profile: join(dir, 'package.json'), backups: join(ctx.dataDir, 'profile-backups') }
}

test('both installed entries work without a separate browser file', async t => {
  const ctx = await installed(t)
  assert.equal(existsSync(ctx.browser), false)
  assert.equal(typeof ctx.core.redactText, 'function')
  const desktop = await import(pathToFileURL(ctx.desktop).href)
  const base = 'http://127.0.0.1:55800/'
  const host = { webApp: { getAdvertisedUrl: () => base }, connection: { authenticatedUrl: () => base + '?token=demo' } }
  const launches = []
  const response = { setHeader() {}, end(value) { assert.equal(value, undefined) } }
  await desktop.openRoute(host, async url => launches.push(url)).handler(
    { socket: { remoteAddress: '127.0.0.1' }, method: 'POST', url: '/rescue/open?launch=1' },
    response, { principal: { kind: 'owner' } })
  assert.equal(response.statusCode, 204)
  assert.deepEqual(launches, [base + '?token=demo'])
  host.connection.authenticatedUrl = () => 'http://example.invalid/?token=demo'
  assert.equal(desktop.signedEntry(host), null)
})

test('upgrading an owned rc.1 helper handles LF, CRLF and repeated installs without touching other files', t => {
  const ctx = fixture(t)
  writeFileSync(ctx.manifest, marker)
  const extra = join(ctx.desktopPlugin, 'node_modules')
  mkdirSync(extra)
  writeFileSync(join(extra, 'user.txt'), 'keep')
  for (const text of [helper, helper.replaceAll('\n', '\r\n')]) {
    writeFileSync(ctx.browser, text)
    installRuntime(ctx)
    assert.equal(existsSync(ctx.browser), false)
    assert.equal(read(join(extra, 'user.txt')), 'keep')
  }
  const entries = [read(ctx.controller), read(ctx.desktop)]
  installRuntime(ctx)
  assert.deepEqual([read(ctx.controller), read(ctx.desktop)], entries)
})

test('unknown ownership, modified content, a hard link or a directory prevent helper cleanup', t => {
  const ctx = fixture(t)
  writeFileSync(ctx.browser, helper)
  for (const meta of [null, '{', '{}', JSON.stringify({ schema: 1, name: 'dsh-rescue', entries: [] })]) {
    if (meta !== null) writeFileSync(ctx.manifest, meta)
    installRuntime(ctx)
    assert.equal(read(ctx.browser), helper)
  }
  writeFileSync(ctx.manifest, marker)
  writeFileSync(ctx.browser, helper + '// custom')
  installRuntime(ctx)
  assert.equal(read(ctx.browser), helper + '// custom')
  writeFileSync(ctx.browser, helper)
  linkSync(ctx.browser, join(ctx.root, 'other.mjs'))
  installRuntime(ctx)
  assert.equal(read(ctx.browser), helper)
  rmSync(ctx.browser)
  mkdirSync(ctx.browser)
  writeFileSync(join(ctx.browser, 'user'), 'keep')
  installRuntime(ctx)
  assert.equal(read(join(ctx.browser, 'user')), 'keep')
})

test('invalid browser source leaves the old entries and helper in place', t => {
  const ctx = fixture(t)
  const repo = join(ctx.root, 'damaged')
  for (const part of ['plugin', 'runtime']) cpSync(join(REPO, part), join(repo, part), { recursive: true })
  mkdirSync(ctx.binDir)
  writeFileSync(ctx.manifest, marker)
  writeFileSync(ctx.browser, helper)
  writeFileSync(ctx.desktop, 'old desktop')
  writeFileSync(ctx.controller, 'old controller')
  writeFileSync(join(repo, 'plugin', 'browser.mjs'), helper + '\nfunction broken(\n')
  assert.throws(() => installRuntime({ ...ctx, repo }), /语法检查失败/)
  assert.equal(read(ctx.controller), 'old controller')
  assert.equal(read(ctx.desktop), 'old desktop')
  assert.equal(read(ctx.browser), helper)
})

async function snapshots(t, previous = config('乙') + '\r\n') {
  const ctx = await installed(t)
  const first = config('甲') + '\n'
  writeFileSync(ctx.profile, first)
  const id = ctx.core.backupProfile()
  writeFileSync(ctx.profile, previous)
  const undo = await ctx.core.restoreProfile(id, idle)
  assert.equal(read(ctx.profile), first)
  return { ...ctx, id, undo, first, previous }
}

test('verify-backup, restore and redo accept the original automatic snapshot format byte for byte', async t => {
  const { core, dataDir, home, profile, first, previous, undo } = await snapshots(t)
  assert.match(undo, /^before-restore-/)
  assert.equal(runRescue(dataDir, home, ['verify-backup', undo]).status, 0)
  assert.equal(core.readSnapshot(undo), previous)
  const redo = await core.restoreProfile(undo, idle)
  assert.equal(read(profile), previous)
  await core.restoreProfile(redo, idle)
  assert.equal(read(profile), first)
})

test('active jobs, paths, invalid names, swapped types and damaged checksums cannot overwrite the profile', async t => {
  const { core, id, undo, profile, backups, first } = await snapshots(t)
  await assert.rejects(core.restoreProfile(undo, async () => true), /停止应急版/)
  for (const bad of ['../' + id, '..\\' + undo, 'other.json', id + '.bak', undefined, 'before-restore-' + '-'.repeat(36) + '.json']) {
    assert.throws(() => core.readSnapshot(bad), /文件名无效/)
  }
  for (const name of [id, undo]) {
    const file = join(backups, name)
    const data = JSON.parse(read(file))
    for (const change of [{ kind: name === id ? 'before-restore' : 'profile' }, { text: config('altered') }, { schema: 2 }]) {
      writeFileSync(file, JSON.stringify({ ...data, ...change }))
      await assert.rejects(core.restoreProfile(name, idle), /校验失败/)
    }
  }
  assert.equal(read(profile), first)
  assert.equal(readdirSync(backups).length, 2)
})

for (const damaged of ['{"value":"truncated"', '{"dsh":{"profile":{"bundles":[]}}}']) {
  const error = damaged.endsWith('}') ? /缺少 Guard/ : /有效的 JSON/
  test('automatic copy kept for inspection, restoration blocked for ' + (damaged.endsWith('}') ? 'missing Guard' : 'invalid JSON'), async t => {
    const { core, undo, backups, profile, first } = await snapshots(t, damaged)
    assert.equal(JSON.parse(read(join(backups, undo))).text, damaged)
    assert.throws(() => core.readSnapshot(undo), error)
    await assert.rejects(core.restoreProfile(undo, idle), error)
    assert.equal(read(profile), first)
    assert.equal(readdirSync(backups).length, 2)
  })
}
