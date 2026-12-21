#!/usr/bin/env node
/**
 * Fix the "Silk 解码失败" error when exporting voice messages from the
 * installed WeFlow 26.5.25 macOS app.
 *
 * The export runs inside a worker_threads worker (dist-electron/exportWorker.js).
 * The old build passes `resourcesPath = .../Contents/Resources/resources` and
 * `appPath = .../Contents/Resources/resources` to the worker.  The voice decoder
 * then looks for silk.wasm / the silk-wasm module in the wrong place, so every
 * voice message fails with "Silk 解码失败".
 *
 * This script:
 *   1. backs up app.asar and Info.plist (once)
 *   2. extracts app.asar
 *   3. patches exportWorker.js runtime paths
 *   4. repacks app.asar while preserving the original unpacked directories
 *   5. updates ElectronAsarIntegrity in Info.plist
 *   6. re-signs the app bundle (ad-hoc)
 *
 * Usage:
 *   npm install
 *   node scripts/patch-voice-export.mjs
 *   node scripts/patch-voice-export.mjs /path/to/WeFlow.app
 */

import * as asar from '@electron/asar'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const appPath = path.resolve(process.argv[2] || '/Applications/WeFlow.app')
const resourcesDir = path.join(appPath, 'Contents/Resources')
const asarPath = path.join(resourcesDir, 'app.asar')
const plistPath = path.join(appPath, 'Contents/Info.plist')
const unpackedPath = path.join(resourcesDir, 'app.asar.unpacked')

const workerFile = 'dist-electron/exportWorker.js'

const REPLACEMENTS = [
  {
    label: 'resourcesPath',
    old: 'resourcesPath:$.resourcesPath,',
    new: 'resourcesPath:$.resourcesPath?require(`path`).dirname($.resourcesPath):void 0,'
  },
  {
    label: 'appPath',
    old: 'appPath:$.resourcesPath?require(`path`).dirname($.resourcesPath):__dirname',
    new: 'appPath:$.resourcesPath?require(`path`).join(require(`path`).dirname($.resourcesPath),`app.asar`):__dirname'
  },
  {
    label: 'isPackaged',
    old: 'isPackaged:$.isPackaged}',
    new: 'isPackaged:$.isPackaged??!0}'
  }
]

function fail(message) {
  console.error(`error: ${message}`)
  process.exit(1)
}

function isAppRunning() {
  try {
    execFileSync('pgrep', ['-f', `${appPath}/Contents/MacOS/WeFlow`], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

function backupOnce(sourcePath, backupDir, name) {
  if (!fs.existsSync(backupDir)) fs.mkdirSync(backupDir, { recursive: true })
  const dest = path.join(backupDir, name)
  if (!fs.existsSync(dest)) {
    fs.copyFileSync(sourcePath, dest)
    console.log(`backup: ${dest}`)
  } else {
    console.log(`backup exists: ${dest}`)
  }
}

function collectUnpackedPackages(header) {
  const packages = new Set()
  const walk = (node, prefix) => {
    if (!node || !node.files) return
    for (const [name, child] of Object.entries(node.files)) {
      const current = prefix ? `${prefix}/${name}` : name
      if (child.unpacked) {
        const parts = current.split('/')
        if (parts[0] === 'node_modules' && parts.length >= 2) {
          packages.add(`node_modules/${parts[1]}`)
        } else {
          packages.add(current)
        }
      }
      walk(child, current)
    }
  }
  walk(header, '')
  return [...packages].sort()
}

function patchWorker(workerPath) {
  if (!fs.existsSync(workerPath)) fail(`worker file not found: ${workerPath}`)
  let content = fs.readFileSync(workerPath, 'utf8')
  let changed = false

  for (const { label, old: oldText, new: newText } of REPLACEMENTS) {
    if (content.includes(newText)) {
      console.log(`already patched: ${label}`)
      continue
    }
    const count = content.split(oldText).length - 1
    if (count === 0) fail(`pattern not found in ${workerFile}: ${label}`)
    content = content.split(oldText).join(newText)
    changed = true
    console.log(`patched ${label} (${count} occurrence${count === 1 ? '' : 's'})`)
  }

  if (changed) fs.writeFileSync(workerPath, content)
}

async function main() {
  if (process.platform !== 'darwin') fail('this patch is for macOS only')
  if (!fs.existsSync(asarPath)) fail(`app.asar not found: ${asarPath}`)
  if (!fs.existsSync(plistPath)) fail(`Info.plist not found: ${plistPath}`)

  if (isAppRunning()) {
    fail('WeFlow is running. Quit it first, then run this script again.')
  }

  const backupDir = path.join(os.homedir(), 'Library/Application Support/weflow/backup/voice-fix')
  backupOnce(asarPath, backupDir, 'app.asar.before-voice-fix')
  backupOnce(plistPath, backupDir, 'Info.plist.before-voice-fix')

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'weflow-voice-fix-'))
  const extractDir = path.join(tempRoot, 'app')
  // Keep the repacked archive and its .unpacked directory outside the app
  // bundle: otherwise codesign would seal app.asar.new.unpacked and the
  // cleanup below would invalidate the signature.
  const newAsarPath = path.join(tempRoot, 'app.asar.new')

  try {
    console.log(`extracting: ${asarPath}`)
    asar.extractAll(asarPath, extractDir)

    patchWorker(path.join(extractDir, workerFile))

    const rawHeader = asar.getRawHeader(asarPath)
    const unpackPackages = collectUnpackedPackages(rawHeader.header)
    if (unpackPackages.length === 0) {
      fail('could not determine original unpacked directories from app.asar')
    }
    const unpackDir = unpackPackages.length === 1 ? unpackPackages[0] : `{${unpackPackages.join(',')}}`
    console.log(`repacking (unpackDir: ${unpackDir})`)

    await asar.createPackageWithOptions(extractDir, newAsarPath, { unpackDir })

    const newRawHeader = asar.getRawHeader(newAsarPath)
    const newHash = crypto.createHash('sha256').update(newRawHeader.headerString).digest('hex')

    console.log(`updating Info.plist integrity hash: ${newHash}`)
    execFileSync(
      '/usr/libexec/PlistBuddy',
      ['-c', `Set :ElectronAsarIntegrity:Resources/app.asar:hash ${newHash}`, plistPath],
      { stdio: 'inherit' }
    )

    fs.copyFileSync(newAsarPath, asarPath)
    const newUnpackedPath = `${newAsarPath}.unpacked`
    if (!fs.existsSync(newUnpackedPath)) fail(`repacked unpacked directory not found: ${newUnpackedPath}`)
    fs.rmSync(unpackedPath, { recursive: true, force: true })
    fs.cpSync(newUnpackedPath, unpackedPath, { recursive: true })

    console.log('re-signing app bundle')
    execFileSync('codesign', ['--force', '--deep', '--sign', '-', appPath], { stdio: 'inherit' })
    execFileSync('codesign', ['--verify', '--deep', '--strict', appPath], { stdio: 'inherit' })

    console.log('done')
  } finally {
    fs.rmSync(newAsarPath, { force: true })
    fs.rmSync(`${newAsarPath}.unpacked`, { recursive: true, force: true })
    fs.rmSync(tempRoot, { recursive: true, force: true })
  }
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
