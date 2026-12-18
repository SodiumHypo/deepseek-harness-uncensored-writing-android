#!/usr/bin/env node
/** Verifies product.json, armor core, android/BASELINE.json, whitelist and patch list agree. */
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const errors = []
const log = m => process.stdout.write(`[verify-baseline] ${m}\n`)
const readJson = rel => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'))

const product = readJson('product.json')
const baseline = readJson('android/BASELINE.json')
const armor = readJson('packages/context/uncensored-armor/armor-core.lock.json')
const whitelist = readJson('android/whitelist/packages.json')

// DSHU product vs baseline
if (product.version !== baseline.dshu.productVersion) errors.push(`product.version ${product.version} != BASELINE ${baseline.dshu.productVersion}`)
if (product.upstreamVersion !== baseline.dshu.upstreamVersion) errors.push('upstreamVersion mismatch')
if (product.upstreamCommit !== baseline.dshu.upstreamCommit) errors.push('upstreamCommit mismatch')
if (product.purge.tag !== baseline.purge.tag || product.purge.commit !== baseline.purge.commit) errors.push('purge tag/commit mismatch between product.json and BASELINE')
if (product.purge.artifact.sha256 !== baseline.purge.artifactSha256) errors.push('purge artifact sha256 mismatch')
if (armor.tag !== product.purge.tag || armor.commit !== product.purge.commit) errors.push('armor-core.lock.json drift against product.json purge pin')
if (baseline.dshu.tag !== 'v2026.12.16.2') log(`note: baseline tag ${baseline.dshu.tag}`)

// Armor core check
const armorRun = spawnSync(process.execPath, ['scripts/sync-armor-core.mjs', '--check'], { cwd: ROOT, encoding: 'utf8' })
if (armorRun.status !== 0) {
  errors.push('sync-armor-core --check failed: ' + (armorRun.stderr || armorRun.stdout).trim())
} else {
  const line = armorRun.stdout.trim().split(/\r?\n/).pop()
  log(line)
  if (!line.includes('armor core matches')) errors.push('unexpected armor check output: ' + line)
}

// Whitelist sanity
const roots = new Set(whitelist.roots)
const banned = new Set(whitelist.banned)
const overlap = [...roots].filter(n => banned.has(n))
if (overlap.length) errors.push('whitelist roots overlap banned: ' + overlap.join(', '))
if (roots.size !== whitelist.roots.length) errors.push('duplicate entries in whitelist.roots')
for (const n of whitelist.runtimePackages) if (banned.has(n)) errors.push('runtime package is banned: ' + n)

// Patch list sanity
const patchDir = path.join(ROOT, 'android', 'patches')
const patches = fs.existsSync(patchDir) ? fs.readdirSync(patchDir).filter(n => n.endsWith('.patch')).sort() : []
const expectedPrefix = patches.map((_, i) => String(i + 1).padStart(4, '0') + '-')
patches.forEach((p, i) => { if (!p.startsWith(expectedPrefix[i])) errors.push(`patch numbering gap at ${p}`) })
for (const p of baseline.patches) {
  if (!fs.existsSync(path.join(ROOT, p))) errors.push('BASELINE patch missing: ' + p)
}
if (baseline.patches.length !== patches.length) errors.push(`BASELINE lists ${baseline.patches.length} patches, directory has ${patches.length}`)

// Required files
for (const rel of ['android/whitelist/packages.json', 'android/engine/assemble-engine.mjs', 'android/engine/verify-engine.mjs', 'android/scripts/apply-patches.mjs', 'android/native/build.sh', 'android/native/patches/node', 'packages/mobile/bundle-mobile/main.mjs', 'packages/mobile/bundle-mobile/cordis.patch.yml', 'packages/mobile/bundle-mobile/android-env.cjs']) {
  if (!fs.existsSync(path.join(ROOT, rel))) errors.push('missing file: ' + rel)
}
if (baseline.profile !== whitelist.profile) errors.push('profile mismatch between BASELINE and whitelist')

if (errors.length) {
  console.error('[verify-baseline] FAILED:\n  ' + errors.join('\n  '))
  process.exit(1)
}
log('OK')
