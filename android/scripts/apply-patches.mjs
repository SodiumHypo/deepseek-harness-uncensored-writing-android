#!/usr/bin/env node
/**
 * Applies android/patches/NNNN-*.patch with `patch -p1 --fuzz=0`.
 *
 *   node android/scripts/apply-patches.mjs --check
 *     dry-runs every patch against a scratch copy of the unpatched workspace-built files.
 *   node android/scripts/apply-patches.mjs --dir <staging-dir>
 *     applies the patches to an assembled engine tree (assemble-engine.mjs does this itself;
 *     this mode is for manual re-patching of a staging tree).
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const PATCH_DIR = path.join(ROOT, 'android', 'patches')
const args = process.argv.slice(2)
const check = args.includes('--check')
const dirIdx = args.indexOf('--dir')
const targetDir = dirIdx >= 0 ? path.resolve(args[dirIdx + 1]) : undefined

const SOURCE_MAP = {
  '@deepseek-ai/dsh-attachment-local': 'packages/attachment/attachment-local',
  '@deepseek-ai/dsh-session-persistence-jsonl': 'packages/session/session-persistence-jsonl',
  '@deepseek-ai/dsh-fs-local': 'packages/fs/fs-local',
  '@deepseek-ai/dsh-spill-local': 'packages/spill/spill-local',
  '@deepseek-ai/dsh-util-ripgrep': 'packages/util/ripgrep',
  '@deepseek-ai/dsh-llm-deepseek': 'packages/llm/llm-deepseek',
  '@deepseek-ai/node-addon-system': 'native/system/packages/entry',
}

function findPatch() {
  const candidates = [process.env.DSH_PATCH, process.env.PATCH, 'patch']
  if (process.platform === 'win32') {
    const git = spawnSync('git', ['--exec-path'], { encoding: 'utf8' })
    if (git.status === 0) {
      const execPath = git.stdout.trim()
      if (execPath !== '') {
        for (const levels of [['..', '..', '..'], ['..', '..', '..', '..']]) {
          candidates.push(path.resolve(execPath, ...levels, 'usr', 'bin', 'patch.exe'))
        }
      }
    }
    candidates.push('C:/Program Files/Git/usr/bin/patch.exe')
  }
  for (const c of candidates.filter(Boolean)) {
    const r = spawnSync(c, ['--version'], { encoding: 'utf8' })
    if (r.status === 0) return c
  }
  throw new Error('patch binary not found (set DSH_PATCH or install Git for Windows / patch)')
}
function resolveWorkspaceFile(nmPath) {
  const parts = nmPath.split('/')
  let pkg, rest
  if (parts[0].startsWith('@')) { pkg = parts[0] + '/' + parts[1]; rest = parts.slice(2) }
  else { pkg = parts[0]; rest = parts.slice(1) }
  if (SOURCE_MAP[pkg]) return path.join(ROOT, SOURCE_MAP[pkg], ...rest)
  if (pkg === 'sharp') {
    const pnpm = path.join(ROOT, 'node_modules', '.pnpm')
    const dir = fs.readdirSync(pnpm).find(n => n.startsWith('sharp@'))
    return path.join(pnpm, dir, 'node_modules', 'sharp', ...rest)
  }
  if (pkg === 'node-addon-require-builtin') {
    const pnpm = path.join(ROOT, 'node_modules', '.pnpm')
    const dir = fs.readdirSync(pnpm).find(n => n.startsWith('node-addon-require-builtin@'))
    return path.join(pnpm, dir, 'node_modules', 'node-addon-require-builtin', ...rest)
  }
  throw new Error('no source mapping for ' + nmPath)
}

const patches = fs.existsSync(PATCH_DIR) ? fs.readdirSync(PATCH_DIR).filter(n => /^\d{4}-.*\.patch$/.test(n)).sort() : []
if (patches.length === 0) { console.error('no patches found'); process.exit(1) }
const PATCH = findPatch()

if (check) {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'dshuport-patches-'))
  try {
    const seen = new Set()
    for (const p of patches) {
      const text = fs.readFileSync(path.join(PATCH_DIR, p), 'utf8')
      for (const m of text.matchAll(/^\+\+\+ b\/(.+)$/gm)) {
        const fullRel = m[1].trim()
        if (seen.has(fullRel)) continue
        seen.add(fullRel)
        let rel = fullRel
        if (rel.startsWith('node_modules/')) rel = rel.slice('node_modules/'.length)
        const src = resolveWorkspaceFile(rel)
        if (!fs.existsSync(src)) throw new Error(`${p}: source file missing: ${src}`)
        const dest = path.join(scratch, ...fullRel.split('/'))
        fs.mkdirSync(path.dirname(dest), { recursive: true })
        fs.copyFileSync(src, dest)
      }
      const dry = spawnSync(PATCH, ['-p1', '--forward', '--batch', '--fuzz=0', '--no-backup-if-mismatch', '--dry-run', '-i', path.join(PATCH_DIR, p)], { cwd: scratch, encoding: 'utf8' })
      if (dry.status !== 0) throw new Error(`${p} dry-run failed:\n${dry.stdout}\n${dry.stderr}`)
      const apply = spawnSync(PATCH, ['-p1', '--forward', '--batch', '--fuzz=0', '--no-backup-if-mismatch', '-i', path.join(PATCH_DIR, p)], { cwd: scratch, encoding: 'utf8' })
      if (apply.status !== 0) throw new Error(`${p} apply failed:\n${apply.stdout}\n${apply.stderr}`)
      process.stdout.write(`[apply-patches] ${p} OK (zero fuzz)\n`)
    }
    process.stdout.write(`[apply-patches] ${patches.length} patches apply cleanly with --fuzz=0\n`)
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
} else if (targetDir) {
  for (const p of patches) {
    const dry = spawnSync(PATCH, ['-p1', '--forward', '--batch', '--fuzz=0', '--no-backup-if-mismatch', '--dry-run', '-i', path.join(PATCH_DIR, p)], { cwd: targetDir, encoding: 'utf8' })
    if (dry.status !== 0) { console.error(`${p} dry-run failed:\n${dry.stdout}\n${dry.stderr}`); process.exit(1) }
    const apply = spawnSync(PATCH, ['-p1', '--forward', '--batch', '--fuzz=0', '--no-backup-if-mismatch', '-i', path.join(PATCH_DIR, p)], { cwd: targetDir, encoding: 'utf8' })
    if (apply.status !== 0) { console.error(`${p} failed:\n${apply.stdout}\n${apply.stderr}`); process.exit(1) }
    process.stdout.write(`[apply-patches] applied ${p}\n`)
  }
} else {
  console.error('usage: apply-patches.mjs --check | --dir <staging-dir>')
  process.exit(2)
}
