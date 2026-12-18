import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  RECOMMENDED_DSH_VERSION, compareVersions, isSafeInstallPath, looksLikeRescueDir, parseVersion, satisfiesNode,
} from '../install.mjs'
import { readManifest, purgeFromManifest, uninstall } from '../uninstall.mjs'

test('recommended dsh version is pinned (not latest)', () => {
  assert.equal(RECOMMENDED_DSH_VERSION, '0.2.2-rc.3')
})

test('semver comparison handles prerelease order', () => {
  assert.ok(compareVersions('0.2.2-rc.3', '0.2.2-rc.5') < 0)
  assert.ok(compareVersions('0.2.2-rc.5', '0.2.2') < 0)
  assert.equal(compareVersions('24.21.0', '24.21.0'), 0)
  assert.deepEqual(parseVersion('v0.2.2-rc.3'), { major: 0, minor: 2, patch: 2, prerelease: ['rc', '3'] })
})

test('engines.node check follows the installed dsh version requirement', () => {
  assert.equal(satisfiesNode('24.21.0', '>=24.9.0'), true)
  assert.equal(satisfiesNode('24.8.0', '>=24.9.0'), false)
  assert.equal(satisfiesNode('24.21.0', '^24.22.3 || >=26.13.1'), false)
  assert.equal(satisfiesNode('24.22.3', '^24.22.3 || >=26.13.1'), true)
  assert.equal(satisfiesNode('26.13.1', '^24.22.3 || >=26.13.1'), true)
})

test('install path validation rejects drive roots and home', () => {
  if (process.platform === 'win32') assert.equal(isSafeInstallPath('C:\\'), false)
  assert.equal(isSafeInstallPath(homedir()), false)
  assert.equal(isSafeInstallPath(join(tmpdir(), 'dsh-rescue-test-dir')), true)
})

test('looksLikeRescueDir recognizes marker and legacy layout', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-rescue-look-'))
  try {
    assert.equal(looksLikeRescueDir(dir), false)
    mkdirSync(join(dir, 'bin'), { recursive: true })
    writeFileSync(join(dir, 'bin', 'rescue.mjs'), '//')
    assert.equal(looksLikeRescueDir(dir), true)
    rmSync(join(dir, 'bin'), { recursive: true })
    writeFileSync(join(dir, '.dsh-rescue-install.json'), '{}')
    assert.equal(looksLikeRescueDir(dir), true)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('purgeFromManifest deletes only manifest entries and keeps unrelated files', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'dsh-rescue-purge-'))
  try {
    mkdirSync(join(dataDir, 'bin'))
    mkdirSync(join(dataDir, 'cli'))
    mkdirSync(join(dataDir, 'logs'))
    writeFileSync(join(dataDir, 'bin', 'rescue.mjs'), 'x')
    writeFileSync(join(dataDir, 'cli', 'x'), 'x')
    writeFileSync(join(dataDir, 'logs', 'a.log'), 'x')
    writeFileSync(join(dataDir, 'user-extra.txt'), 'keep me')
    writeFileSync(join(dataDir, 'outside-escape.txt'), 'keep me too')
    writeFileSync(join(dataDir, '.dsh-rescue-install.json'), JSON.stringify({
      schema: 1, name: 'dsh-rescue', entries: ['bin', 'cli', 'logs', '../outside-escape.txt', 'unknown-file'],
    }))
    assert.ok(readManifest(dataDir))
    const result = purgeFromManifest(dataDir)
    assert.deepEqual(result.removed.sort(), ['bin', 'cli', 'logs'])
    assert.deepEqual(result.skipped.sort(), ['../outside-escape.txt', 'unknown-file'])
    assert.equal(existsSync(join(dataDir, 'user-extra.txt')), true)
    assert.equal(existsSync(join(dataDir, 'outside-escape.txt')), true)
    assert.equal(existsSync(join(dataDir, '.dsh-rescue-install.json')), false)
    assert.deepEqual(readdirSync(dataDir).sort(), ['outside-escape.txt', 'user-extra.txt'])
  } finally { rmSync(dataDir, { recursive: true, force: true }) }
})

test('purgeFromManifest refuses when the install manifest is missing', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'dsh-rescue-nomanifest-'))
  try {
    writeFileSync(join(dataDir, 'important.txt'), 'x')
    assert.throws(() => purgeFromManifest(dataDir), /安装清单/)
    assert.equal(existsSync(join(dataDir, 'important.txt')), true)
  } finally { rmSync(dataDir, { recursive: true, force: true }) }
})

for (const failedStep of [1, 2, 3]) {
  test('uninstaller fails closed before purge at step ' + failedStep, () => {
    const dir = mkdtempSync(join(tmpdir(), 'rescue-uninstall-'))
    try {
      const dshHome = join(dir, 'home')
      mkdirSync(dshHome)
      mkdirSync(join(dir, 'bin'))
      writeFileSync(join(dir, 'bin', 'rescue.mjs'), 'preserve')
      writeFileSync(join(dshHome, 'rescue-home'), dir)
      writeFileSync(join(dir, '.dsh-rescue-install.json'), JSON.stringify({ schema: 1, name: 'dsh-rescue', entries: ['bin'] }))
      let calls = 0
      const run = (_exe, _args, options) => {
        assert.equal(options.env.DSH_RESCUE_HOME, dir)
        return ++calls === failedStep ? { status: 1 } : { status: 0 }
      }
      assert.throws(() => uninstall({ dataDir: dir, dshHome, purge: true, run }), /未执行文件清理/)
      assert.equal(calls, failedStep)
      for (const file of ['bin/rescue.mjs', 'home/rescue-home', '.dsh-rescue-install.json']) {
        assert.ok(existsSync(join(dir, file)))
      }
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
}

test('successfully verified uninstall removes only recorded files and its own pointer', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rescue-uninstall-'))
  try {
    const dshHome = join(dir, 'home')
    mkdirSync(dshHome)
    mkdirSync(join(dir, 'bin'))
    writeFileSync(join(dshHome, 'rescue-home'), dir)
    writeFileSync(join(dir, 'notes.txt'), 'keep')
    writeFileSync(join(dir, '.dsh-rescue-install.json'), JSON.stringify({ schema: 1, name: 'dsh-rescue', entries: ['bin'] }))
    const result = uninstall({ dataDir: dir, dshHome, purge: true, run: () => ({ status: 0 }) })
    assert.deepEqual(result.removed, ['bin'])
    assert.equal(existsSync(join(dshHome, 'rescue-home')), false)
    assert.equal(existsSync(join(dir, 'notes.txt')), true)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
