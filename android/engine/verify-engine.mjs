#!/usr/bin/env node
/**
 * Verifies the assembled DSHUport engine tree and engine.zip.
 *
 * Checks: no symlinks, no banned packages or native remnants, required entries,
 * deterministic zip shape, and the composed `mobile` profile dump:
 *   - no bundle is skipped, no enabled top-level row references a missing package,
 *   - no forbidden row is enabled,
 *   - the writing preset plugin/tool list matches the expected set and mounts
 *     no code-execution tool.
 *
 * Usage: node android/engine/verify-engine.mjs [--work <dir>] [--out <dir>]
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..', '..')
const args = process.argv.slice(2)
function opt(name, fallback) {
  const i = args.indexOf(name)
  return i >= 0 && args[i + 1] ? path.resolve(args[i + 1]) : fallback
}
const OUT_DIR = opt('--out', path.join(ROOT, 'android', 'engine', 'out'))
const WORK_DIR = opt('--work', path.join(ROOT, 'android', 'engine', 'work'))
const STAGE = path.join(WORK_DIR, 'stage')
const NM = path.join(STAGE, 'node_modules')
const WL = JSON.parse(fs.readFileSync(path.join(ROOT, 'android', 'whitelist', 'packages.json'), 'utf8'))
const BANNED = new Set(WL.banned)
const REQUIRED_ENTRY = 'node_modules/@dshuport/mobile-bundle/main.mjs'
const REQUIRED_PRELOAD = 'node_modules/@dshuport/mobile-bundle/android-env.cjs'
const FORBIDDEN_ROWS = [
  'tool-bash', 'tool-pwsh', 'tool-jobs', 'tool-executor-ptc', 'ptc-runtime', 'workflow-ptc',
  'tool-workflow', 'tool-subagent', 'tool-subagent-fork', 'tool-subagent-control', 'tool-agent-team',
  'subagent', 'agent-team', 'plan-mode', 'goal', 'command-goal', 'tool-goal', 'skill-office',
  'terminal-controller', 'job-controller', 'mcp-manager', 'mcp-resources', 'rea', 'schedule',
  'plugin-manager', 'ui-plugin-manager', 'security-proxy', 'ui-security-proxy', 'target-protection-settings',
  'ui-sidebar-terminal', 'ui-sidebar-browser', 'device-hub', 'device-management',
  'device-runtime', 'ui-device-info', 'remote-connection', 'computer-use', 'browser-use',
  'ui-settings-plugins', 'ui-settings-plugin-inventory',
]
const EXPECTED_PRESET_PLUGINS = [
  'persona', 'agent-instructions', 'time-context', 'memory-agent', 'tool-fs', 'tool-fs-search',
  'skill-filesystem', 'skill-playbooks', 'tool-skill', 'compaction', 'tool-ask-user', 'tool-todo',
  'tool-web', 'present',
]
const EXPENSIVE_TOOL_IDS = new Set(['tool-bash', 'tool-pwsh', 'tool-jobs', 'tool-executor-ptc', 'tool-workflow', 'tool-subagent', 'tool-subagent-fork', 'tool-agent-team'])

const errors = []
function err(msg) { errors.push(msg) }
function log(msg) { process.stdout.write(`[verify-engine] ${msg}\n`) }

if (!fs.existsSync(STAGE)) {
  console.error('[verify-engine] stage missing: run assemble-engine.mjs first')
  process.exit(1)
}

// ── tree checks ─────────────────────────────────────────────────────────────
let files = 0
function scanTree(dir, rel) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name)
    const r = rel ? rel + '/' + e.name : e.name
    if (e.isSymbolicLink()) { err('symlink in engine tree: ' + r); continue }
    if (e.isDirectory()) {
      scanTree(full, r)
      continue
    }
    files++
    if (WL.fileFilters.excludeNativeSuffixes.some(s => e.name.endsWith(s)) && !e.name.endsWith('.node.js') && !e.name.endsWith('.node.wasm')) {
      err('native binary file in engine tree: ' + r)
    }
  }
}
scanTree(STAGE, '')
for (const rel of [REQUIRED_ENTRY, REQUIRED_PRELOAD, 'node_modules/@deepseek-ai/dsh/lib/bin.js', 'node_modules/@deepseek-ai/dsh-web-frontend/dist/index.html']) {
  if (!fs.existsSync(path.join(STAGE, rel))) err('missing required file: ' + rel)
}
for (const pkg of [...WL.roots, ...WL.runtimePackages]) {
  if (!fs.existsSync(path.join(NM, pkg, 'package.json'))) err('whitelist package missing from engine: ' + pkg)
}
// every package directory in node_modules must not be banned and must have a manifest
function checkNodeModules(nmDir, relPrefix) {
  if (!fs.existsSync(nmDir)) return
  for (const e of fs.readdirSync(nmDir, { withFileTypes: true })) {
    if (!e.isDirectory() && !e.isSymbolicLink()) continue
    if (e.isSymbolicLink()) { err('symlink package: ' + relPrefix + e.name); continue }
    if (e.name.startsWith('@')) {
      for (const sub of fs.readdirSync(path.join(nmDir, e.name), { withFileTypes: true })) {
        const name = e.name + '/' + sub.name
        if (BANNED.has(name)) err('banned package present: ' + name)
        if (!fs.existsSync(path.join(nmDir, name, 'package.json'))) err('package without manifest: ' + name)
      }
    } else {
      if (BANNED.has(e.name)) err('banned package present: ' + e.name)
      if (!fs.existsSync(path.join(nmDir, e.name, 'package.json'))) err('package without manifest: ' + e.name)
      checkNodeModules(path.join(nmDir, e.name, 'node_modules'), relPrefix + e.name + '/node_modules/')
    }
  }
}
checkNodeModules(NM, 'node_modules/')

// ── zip checks ──────────────────────────────────────────────────────────────
const zipPath = path.join(OUT_DIR, 'engine.zip')
let zipCount = -1
if (!fs.existsSync(zipPath)) {
  err('engine.zip missing')
} else {
  const buf = fs.readFileSync(zipPath)
  const sha = crypto.createHash('sha256').update(buf).digest('hex')
  const shaFile = fs.readFileSync(path.join(OUT_DIR, 'engine.sha256'), 'utf8').trim()
  if (!shaFile.startsWith(sha)) err('engine.sha256 does not match engine.zip')
  const versionFile = fs.readFileSync(path.join(OUT_DIR, 'engine-version.txt'), 'utf8').trim()
  if (!versionFile.endsWith(sha.slice(0, 10))) err('engine-version.txt does not embed sha prefix')
  // EOCD
  let eocd = -1
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break }
  }
  if (eocd < 0) err('zip EOCD not found')
  else {
    zipCount = buf.readUInt16LE(eocd + 10)
    const cdOffset = buf.readUInt32LE(eocd + 16)
    let p = cdOffset
    let seen = 0
    while (p < eocd && buf.readUInt32LE(p) === 0x02014b50) {
      const madeBy = buf.readUInt16LE(p + 4) >> 8
      const extAttr = buf.readUInt32LE(p + 38)
      const mode = (extAttr >>> 16) & 0o170000
      const nameLen = buf.readUInt16LE(p + 28)
      const extraLen = buf.readUInt16LE(p + 30)
      const commentLen = buf.readUInt16LE(p + 32)
      const name = buf.subarray(p + 46, p + 46 + nameLen).toString('utf8')
      if (mode === 0o120000) err('symlink zip entry: ' + name)
      if (name.startsWith('/') || name.includes('..') || name.includes('\\')) err('unsafe zip entry: ' + name)
      if (name === REQUIRED_ENTRY || name === REQUIRED_PRELOAD) log('zip contains ' + name)
      const m = name.match(/^node_modules\/((?:@[^/]+\/)?[^/]+)\/package\.json$/)
      if (m && BANNED.has(m[1])) err('banned package zipped: ' + m[1])
      seen++
      p += 46 + nameLen + extraLen + commentLen
    }
    if (seen !== zipCount) err(`zip central directory count mismatch: ${seen} vs ${zipCount}`)
    log(`zip entries: ${zipCount}, sha256 ${sha}`)
  }
}

// ── dump-config assertions against the assembled tree ───────────────────────
const tmpHome = path.join(WORK_DIR, 'verify-home')
fs.rmSync(tmpHome, { recursive: true, force: true })
fs.mkdirSync(tmpHome, { recursive: true })
const entry = path.join(STAGE, REQUIRED_ENTRY)
const dump = spawnSync(process.execPath, ['--expose-internals', entry, '--dump-config'], {
  cwd: STAGE,
  env: { ...process.env, DSH_HOME: tmpHome, DSH_UNCENSORED_HOME: tmpHome },
  encoding: 'utf8',
  maxBuffer: 32 * 1024 * 1024,
  timeout: 120000,
})
if (dump.status !== 0) err('dump-config failed: ' + (dump.stderr || dump.error))
if (dump.stderr && dump.stderr.trim() !== '') err('dump-config wrote stderr: ' + dump.stderr.slice(0, 400))
const lines = (dump.stdout || '').split(/\r?\n/)
const blocks = []
let cur = null
for (const line of lines) {
  const m = line.match(/^- id: (\S+)/)
  if (m) {
    if (cur) blocks.push(cur)
    cur = { id: m[1], name: '', disabled: false, lines: [line] }
    continue
  }
  if (!cur) continue
  cur.lines.push(line)
  const nm = line.match(/^  name: '([^']+)'/)
  if (nm && !cur.name) cur.name = nm[1]
  if (/^  disabled: true$/.test(line)) cur.disabled = true
}
if (cur) blocks.push(cur)
log(`composed entries: ${blocks.length}`)
for (const b of blocks) {
  if (b.disabled) continue
  if (FORBIDDEN_ROWS.includes(b.id)) err(`forbidden row enabled: ${b.id}`)
  if (b.name) {
    const pkg = b.name.startsWith('@') ? b.name.split('/').slice(0, 2).join('/') : b.name.split('/')[0]
    if (!fs.existsSync(path.join(NM, pkg, 'package.json'))) err(`enabled row ${b.id} references missing package ${pkg}`)
    if (BANNED.has(pkg)) err(`enabled row ${b.id} references banned package ${pkg}`)
  }
}
const preset = blocks.find(b => b.id === 'preset-writing')
if (!preset || preset.disabled) {
  err('preset-writing row missing or disabled')
} else {
  if (!preset.lines[0].includes('@deepseek-ai/dsh-agent-preset') && !preset.lines.join('\n').includes("name: '@deepseek-ai/dsh-agent-preset'")) {
    err('preset-writing does not use @deepseek-ai/dsh-agent-preset')
  }
  const pluginIds = []
  let curNested = null
  const nested = []
  for (const line of preset.lines) {
    const idm = line.match(/^( {6,})- id: (\S+)/)
    if (idm) {
      const indent = idm[1].length
      curNested = { id: idm[2], name: '', disabled: false, indent }
      nested.push(curNested)
      if (indent === 6) pluginIds.push(idm[2])
      continue
    }
    if (!curNested) continue
    const nm = line.match(/^(\s+)name: '([^']+)'/)
    if (nm && nm[1].length === curNested.indent + 2 && !curNested.name) curNested.name = nm[2]
    if (/^\s+disabled: true$/.test(line) && curNested.name !== undefined) {
      const ds = line.match(/^(\s+)disabled: true$/)
      if (ds && ds[1].length === curNested.indent + 2) curNested.disabled = true
    }
  }
  if (JSON.stringify(pluginIds) !== JSON.stringify(EXPECTED_PRESET_PLUGINS)) {
    err('writing preset plugins mismatch:\n  got:      ' + JSON.stringify(pluginIds) + '\n  expected: ' + JSON.stringify(EXPECTED_PRESET_PLUGINS))
  }
  for (const n of nested) {
    if (n.disabled) continue
    if (EXPENSIVE_TOOL_IDS.has(n.id)) err('writing preset mounts forbidden tool: ' + n.id)
    if (n.name) {
      const pkg = n.name.startsWith('@') ? n.name.split('/').slice(0, 2).join('/') : n.name.split('/')[0]
      if (!fs.existsSync(path.join(NM, pkg, 'package.json'))) err(`writing preset plugin ${n.id} references missing package ${pkg}`)
      if (BANNED.has(pkg)) err(`writing preset plugin ${n.id} references banned package ${pkg}`)
    }
  }
  const nestedIds = nested.map(n => n.id)
  for (const need of ['compaction-basic', 'command-compact', 'tool-result-pruner']) {
    if (!nestedIds.includes(need)) err('writing preset compaction group missing ' + need)
  }
  const pruner = nested.find(n => n.id === 'tool-result-pruner')
  if (!pruner || !pruner.disabled) err('writing preset tool-result-pruner must stay disabled')
  log(`writing preset plugins: ${pluginIds.join(', ')}`)
}

// DeepSeek account login (phone/account) must stay available alongside API-key settings.
const REQUIRED_ACCOUNT_ROWS = ['deepseek-account', 'llm-deepseek-account', 'ui-settings-account', 'ui-account-notifications', 'balance', 'spend-limit', 'llm-deepseek', 'deepseek-auth', 'credentials']
for (const id of REQUIRED_ACCOUNT_ROWS) {
  const row = blocks.find(b => b.id === id)
  if (!row) err(`required account/API-key row missing: ${id}`)
  else if (row.disabled) err(`required account/API-key row disabled: ${id}`)
}

if (errors.length > 0) {
  console.error('[verify-engine] FAILED:\n  ' + [...new Set(errors)].slice(0, 50).join('\n  '))
  process.exit(1)
}
log(`OK (${files} staged files, ${zipCount} zip entries)`)
