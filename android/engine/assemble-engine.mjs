#!/usr/bin/env node
/**
 * DSHUport engine assembler.
 *
 * Builds the Android engine tree from the workspace's built artifacts according to
 * android/whitelist/packages.json, applies android/patches/NNNN-*.patch with zero
 * fuzz, verifies the staged tree, and writes a deterministic engine.zip plus
 * engine.sha256 / engine-version.txt / size-report.txt.
 *
 * Usage: node android/engine/assemble-engine.mjs [--out <dir>] [--work <dir>]
 */
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import crypto from 'node:crypto'
import { builtinModules, createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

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
const WHITELIST = JSON.parse(fs.readFileSync(path.join(ROOT, 'android', 'whitelist', 'packages.json'), 'utf8'))
const BUNDLE_DIR = path.join(ROOT, 'packages', 'mobile', 'bundle-mobile')
const BUILTINS = new Set([...builtinModules, ...builtinModules.map(m => m.replace(/^node:/, ''))])

log('stage ' + STAGE)
for (const key of ['roots', 'runtimePackages', 'thirdPartyExtras', 'excludePackages']) {
  if (!Array.isArray(WHITELIST[key])) throw new Error(`whitelist.${key} must be an array`)
}
const EXCLUDE = new Set(WHITELIST.excludePackages)
const BANNED = new Set(WHITELIST.banned)

// ── workspace package index ─────────────────────────────────────────────────
const workspaceMap = new Map()
function indexWorkspace() {
  const roots = [
    ['packages', 2], ['apps', 1], ['vendor', 1], ['native/system/packages', 1],
  ]
  for (const [base, depth] of roots) {
    const dir = path.join(ROOT, base)
    if (!fs.existsSync(dir)) continue
    walkForPackages(dir, depth)
  }
  function walkForPackages(dir, depth) {
    let entries
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      if (!e.isDirectory()) continue
      const full = path.join(dir, e.name)
      const pj = path.join(full, 'package.json')
      if (fs.existsSync(pj)) {
        try {
          const manifest = JSON.parse(fs.readFileSync(pj, 'utf8'))
          if (manifest.name && !workspaceMap.has(manifest.name)) workspaceMap.set(manifest.name, full)
        } catch { /* ignore malformed */ }
      }
      if (depth > 0) walkForPackages(full, depth - 1)
    }
  }
}
indexWorkspace()

function tryResolveFrom(name, fromDir) {
  // Generic node_modules walk first: works for packages without a main export or ./package.json export.
  {
    let dir = fromDir
    for (;;) {
      const candidate = path.join(dir, 'node_modules', ...name.split('/'), 'package.json')
      if (fs.existsSync(candidate)) {
        try { return fs.realpathSync(path.dirname(candidate)) } catch { /* keep walking */ }
      }
      const parent = path.dirname(dir)
      if (parent === dir) break
      dir = parent
    }
  }
  try {
    const req = createRequire(path.join(fromDir, 'package.json'))
    try {
      const pj = req.resolve(name + '/package.json')
      return fs.realpathSync(path.dirname(pj))
    } catch { /* package may not export package.json */ }
    const main = req.resolve(name)
    let dir = path.dirname(fs.realpathSync(main))
    while (true) {
      const pj = path.join(dir, 'package.json')
      if (fs.existsSync(pj)) {
        try {
          if (JSON.parse(fs.readFileSync(pj, 'utf8')).name === name) return dir
        } catch { /* keep walking */ }
      }
      const parent = path.dirname(dir)
      if (parent === dir) break
      dir = parent
    }
  } catch { /* fall through */ }
  return undefined
}

function packageNameOf(specifier) {
  if (specifier.startsWith('@')) {
    const parts = specifier.split('/')
    return parts.length >= 2 ? parts[0] + '/' + parts[1] : specifier
  }
  return specifier.split('/')[0]
}

// ── copy filters ────────────────────────────────────────────────────────────
const f = WHITELIST.fileFilters
const EXCLUDE_DIRS = new Set(f.excludeDirNames)
const EXCLUDE_SUFFIXES = f.excludeFileSuffixes
const NATIVE_SUFFIXES = f.excludeNativeSuffixes
const ROOT_DOC = /^(README|CHANGELOG|CONTRIBUTING|HISTORY|AUTHORS|CONTRIBUTORS|SECURITY|CODE_OF_CONDUCT)(\..*)?$/i

function shouldCopyPackageFile(pkgName, relPosix, isDir) {
  const base = path.posix.basename(relPosix)
  if (isDir) {
    if (EXCLUDE_DIRS.has(base)) return false
    // Workspace packages are compiled into lib/; their TypeScript src/ is never runtime.
    if (base === 'src' && workspaceMap.has(pkgName)) return false
    if (pkgName === '@deepseek-ai/dsh-web-frontend' && relPosix === 'dist') return true
    return true
  }
  if (relPosix === 'package.json') return true
  if (EXCLUDE_SUFFIXES.some(s => base.endsWith(s))) return false
  if (NATIVE_SUFFIXES.some(s => base.endsWith(s))) return false
  if (!relPosix.includes('/') && ROOT_DOC.test(base)) return false
  if (base === 'package-lock.json' || base === 'pnpm-lock.yaml' || base === '.npmrc' || base === 'tsconfig.json') return false
  return true
}

function copyFiltered(pkgName, srcDir, destDir) {
  // Packages allowed only through specific runtime files (e.g. a shared pure-JS subpath of an
  // otherwise out-of-scope package).
  const fileAllowList = pkgName === '@deepseek-ai/dsh-device-hub'
    ? new Set(['package.json', 'lib/identity.js'])
    : null
  let count = 0
  let bytes = 0
  const special = pkgName === '@deepseek-ai/dsh-web-frontend'
    ? new Set(['package.json', 'dist', 'LICENSE'])
    : null
  const baseBundle = pkgName === '@deepseek-ai/dsh-base'
    ? new Set(['package.json', 'cordis.patch.yml'])
    : null
  const only = special || baseBundle
  function walk(rel) {
    const src = rel ? path.join(srcDir, rel) : srcDir
    const entries = fs.readdirSync(src, { withFileTypes: true })
    for (const e of entries) {
      const relPosix = (rel ? rel + '/' : '') + e.name
      if (rel === '' && e.name.startsWith('.')) continue // dot configs (.yarn, .github, ...)
      if (only && !only.has(rel === '' ? e.name : rel.split('/')[0])) continue
      if (e.isFile() && (/^(?:eslint|prettier|vitest|jest|rollup|vite|tsup|tsdown|webpack|babel|ava|mocha)\.config\./.test(e.name) || /\.(?:test|spec)\.[cm]?js$/.test(e.name))) continue
      // never follow or copy nested node_modules or symlinks
      if (e.isSymbolicLink()) continue
      if (e.name === 'node_modules') continue
      if (fileAllowList && !fileAllowList.has(relPosix)) { if (e.isFile()) continue; }
      if (e.isDirectory()) {
        if (!shouldCopyPackageFile(pkgName, relPosix, true)) continue
        walk(relPosix)
      } else if (e.isFile()) {
        if (!shouldCopyPackageFile(pkgName, relPosix, false)) continue
        const target = path.join(destDir, ...relPosix.split('/'))
        fs.mkdirSync(path.dirname(target), { recursive: true })
        fs.copyFileSync(path.join(srcDir, ...relPosix.split('/')), target)
        count++
        bytes += fs.statSync(target).size
      }
    }
  }
  fs.mkdirSync(destDir, { recursive: true })
  walk('')
  return { count, bytes }
}

// ── import scanner ──────────────────────────────────────────────────────────
const IMPORT_PATTERNS = [
  /\b(?:import|export)\s+[A-Za-z0-9_$*{},\n \t]{1,500}?\bfrom\s*['"](?<spec>[^'"\n]+)['"]/g,
  /\bimport\s*['"](?<spec>[^'"\n]+)['"]/g,
  /\bimport\s*\(\s*['"](?<spec>[^'"\n]+)['"]\s*\)/g,
  /\brequire\s*\(\s*['"](?<spec>[^'"\n]+)['"]\s*\)/g,
  /\brequire\.resolve\s*\(\s*['"](?<spec>[^'"\n]+)['"]\s*\)/g,
  /\bimport\.meta\.resolve\s*\(\s*['"](?<spec>[^'"\n]+)['"]\s*\)/g,
]

function listScanFiles(destDir, pkgName) {
  const out = []
  function walk(dir) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name)
      if (e.isDirectory()) { walk(full); continue }
      if (!e.isFile()) continue
      const rel = path.relative(destDir, full).replace(/\\/g, '/')
      if (!rel.endsWith('.js') && !rel.endsWith('.cjs') && !rel.endsWith('.mjs')) continue
      if (pkgName === '@deepseek-ai/dsh-web-frontend' && rel.startsWith('dist/')) continue // static browser frontend
      if (/(^|\/)client(\.[^/]*)?\.js$/.test(rel)) continue // browser client bundles
      if (rel.startsWith('lib/assets/')) continue
      if (rel.startsWith('lib/types/client/')) continue // browser-only client sources
      if (pkgName === '@deepseek-ai/dsh' && /^lib\/plugin-[^/]+\.js$/.test(rel)) continue // plugin command chunk is unused on mobile
      if (pkgName === '@deepseek-ai/dsh' && rel.startsWith('lib/types/')) continue // unbundled CLI source files are not runtime entries
      out.push(full)
    }
  }
  walk(destDir)
  return out
}

function scanImports(pkgDir, destDir, pkgName) {
  const names = new Set()
  for (const file of listScanFiles(destDir, pkgName)) {
    const text = fs.readFileSync(file, 'utf8')
    if (text.includes('__ModuleLoader__')) continue
    for (const re of IMPORT_PATTERNS) {
      re.lastIndex = 0
      let m
      while ((m = re.exec(text)) !== null) {
        const lineStart = text.lastIndexOf('\n', m.index) + 1
        const linePrefix = text.slice(lineStart, m.index).trimStart()
        if (linePrefix.startsWith('*') || linePrefix.startsWith('//') || linePrefix.startsWith('/*')) continue
        const spec = m.groups?.spec ?? m[1]
        if (!spec || spec.startsWith('.') || spec.startsWith('/') || spec.startsWith('#')) continue
        if (!/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*(?:\/[A-Za-z0-9._/-]+)?$/.test(spec)) continue
        if (spec.startsWith('node:') || BUILTINS.has(spec)) continue
        const name = packageNameOf(spec)
        if (BUILTINS.has(name)) continue
        names.add(name)
      }
    }
  }
  return names
}

// ── package placement / copy closure ────────────────────────────────────────
const TOP_NM = path.join(STAGE, 'node_modules')
const topLevel = new Map() // name -> { real, dest }
const nested = new Map() // nmDir + '\0' + name -> { real, dest }
const copiedDests = new Set()
const packageRecords = [] // { name, real, dest, kind }
const unresolved = []

function resolveDependency(name, parentRealDir, scanDir) {
  if (EXCLUDE.has(name)) return null
  const ws = workspaceMap.get(name)
  if (ws) return fs.realpathSync(ws)
  // Prefer resolution from the real workspace package (pnpm's virtual store links), then from the copied tree dir.
  const fromReal = tryResolveFrom(name, parentRealDir)
  if (fromReal) return fromReal
  const fromScan = tryResolveFrom(name, scanDir)
  if (fromScan) return fromScan
  return undefined
}

function resolveExtra(spec) {
  const at = spec.lastIndexOf('@')
  const hasVersion = at > 0
  const name = hasVersion ? spec.slice(0, at) : spec
  const anchors = [BUNDLE_DIR, path.join(ROOT, 'packages', 'attachment', 'attachment-local'), ROOT]
  let real
  for (const anchor of anchors) { real = tryResolveFrom(name, anchor); if (real) break }
  if (!real) throw new Error(`thirdPartyExtras: cannot resolve ${spec} from ${anchors.join(', ')}`)
  return { name, real }
}

function destFor(real, name, parentDestNodeModules) {
  const top = topLevel.get(name)
  if (top) {
    if (top.real === real) return top.dest
    const key = parentDestNodeModules + '\0' + name
    const n = nested.get(key)
    if (n) {
      if (n.real !== real) throw new Error(`nested dependency version conflict for ${name}: ${n.real} vs ${real}`)
      return n.dest
    }
    const dest = path.join(parentDestNodeModules, name)
    nested.set(key, { real, dest })
    return dest
  }
  const dest = path.join(TOP_NM, name)
  topLevel.set(name, { real, dest })
  return dest
}

const queue = []
function enqueue(real, name, dest, kind) {
  if (copiedDests.has(dest)) return
  copiedDests.add(dest)
  queue.push({ real, name, dest, kind })
}

function placeRoot(real, name, kind) {
  if (TOP_NM && topLevel.has(name) && topLevel.get(name).real !== real) {
    throw new Error(`root package conflict for ${name}: ${topLevel.get(name).real} vs ${real}`)
  }
  const dest = destFor(real, name, TOP_NM)
  enqueue(real, name, dest, kind)
}

function processQueue() {
  while (queue.length > 0) {
    const item = queue.shift()
    const { real, name, dest, kind } = item
    const info = copyFiltered(name, real, dest)
    packageRecords.push({ name, real, dest, kind, ...info })
    if (kind === 'bundle') continue
    // Scan imports from the copied tree (works for both workspace and third-party packages).
    const names = scanImports(real, dest, name)
    for (const depName of names) {
      if (depName === name) continue
      if (EXCLUDE.has(depName)) continue
      if (BANNED.has(depName)) {
        throw new Error(`${name} imports banned package ${depName}`)
      }
      const depReal = resolveDependency(depName, real, dest)
      if (depReal === undefined) {
        unresolved.push({ from: name, depName })
        continue
      }
      if (depReal === null) continue
      const depDest = destFor(depReal, depName, path.join(dest, 'node_modules'))
      enqueue(depReal, depName, depDest, 'runtime')
    }
  }
}

// ── build ───────────────────────────────────────────────────────────────────
if (!fs.existsSync(path.join(ROOT, 'apps', 'cli', 'lib', 'bin.js'))) {
  throw new Error('workspace artifacts missing: run `pnpm run build:artifacts` and `pnpm run build:web` first')
}
if (!fs.existsSync(path.join(ROOT, 'apps', 'web', 'dist', 'index.html'))) {
  throw new Error('apps/web/dist missing: run `pnpm run build:web` first')
}
fs.rmSync(STAGE, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 })
fs.mkdirSync(TOP_NM, { recursive: true })

const kinds = {
  '@dshuport/mobile-bundle': 'bundle',
  '@deepseek-ai/dsh-base': 'bundle',
  '@deepseek-ai/dsh-web-frontend': 'frontend',
}
for (const name of [...WHITELIST.roots, ...WHITELIST.runtimePackages]) {
  const ws = workspaceMap.get(name)
  const real = ws ? fs.realpathSync(ws) : tryResolveFrom(name, BUNDLE_DIR)
  if (!real) throw new Error(`whitelist package not resolvable in workspace: ${name}`)
  placeRoot(real, name, kinds[name] ?? 'runtime')
}
for (const spec of WHITELIST.thirdPartyExtras) {
  const { name, real } = resolveExtra(spec)
  placeRoot(real, name, 'runtime')
}
processQueue()

if (unresolved.length > 0) {
  const lines = unresolved.map(u => `${u.from} -> ${u.depName}`)
  throw new Error('unresolved runtime imports:\n  ' + [...new Set(lines)].join('\n  '))
}

// root package.json for the engine tree
fs.writeFileSync(path.join(STAGE, 'package.json'), JSON.stringify({
  name: 'dshuport-engine',
  private: true,
  version: '0.1.0',
  type: 'module',
}, null, 2) + '\n')

log(`packages: ${packageRecords.length}, files: ${packageRecords.reduce((a, r) => a + r.count, 0)}`)

// ── apply patches (zero fuzz) ───────────────────────────────────────────────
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
const PATCH = findPatch()
const patchDir = path.join(ROOT, 'android', 'patches')
const patches = fs.existsSync(patchDir)
  ? fs.readdirSync(patchDir).filter(n => /^\d{4}-.*\.patch$/.test(n)).sort()
  : []
for (const p of patches) {
  const file = path.join(patchDir, p)
  const dry = spawnSync(PATCH, ['-p1', '--forward', '--batch', '--fuzz=0', '--no-backup-if-mismatch', '--dry-run', '-i', file], { cwd: STAGE, encoding: 'utf8' })
  if (dry.status !== 0) {
    throw new Error(`patch ${p} dry-run failed:\n${dry.stdout}\n${dry.stderr}`)
  }
  const apply = spawnSync(PATCH, ['-p1', '--forward', '--batch', '--fuzz=0', '--no-backup-if-mismatch', '-i', file], { cwd: STAGE, encoding: 'utf8' })
  if (apply.status !== 0) {
    throw new Error(`patch ${p} failed:\n${apply.stdout}\n${apply.stderr}`)
  }
  log(`patched ${p}`)
}

// ── verify staging ──────────────────────────────────────────────────────────
function verifyStaging() {
  const errors = []
  let files = 0
  let total = 0
  const pkgDirs = new Set()
  function walk(dir, rel) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name)
      const r = rel ? rel + '/' + e.name : e.name
      if (e.isSymbolicLink()) { errors.push('symlink: ' + r); continue }
      if (e.isDirectory()) {
        walk(full, r)
      } else if (e.isFile()) {
        files++
        total += fs.statSync(full).size
        if (NATIVE_SUFFIXES.some(s => e.name.endsWith(s)) && !e.name.endsWith('.node.js') && !e.name.endsWith('.node.wasm')) {
          errors.push('native file in engine: ' + r)
        }
      }
    }
  }
  walk(STAGE, '')
  for (const name of [...WHITELIST.roots, ...WHITELIST.runtimePackages]) {
    const dir = path.join(TOP_NM, name)
    if (!fs.existsSync(path.join(dir, 'package.json'))) errors.push('missing package: ' + name)
    pkgDirs.add(name)
  }
  for (const rec of packageRecords) {
    if (BANNED.has(rec.name)) errors.push('banned package present: ' + rec.name)
  }
  if (errors.length > 0) throw new Error('staging verification failed:\n  ' + errors.slice(0, 40).join('\n  '))
  return { files, total }
}
const stats = verifyStaging()

// ── deterministic zip ───────────────────────────────────────────────────────
const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1)
    t[n] = c >>> 0
  }
  return t
})()
function crc32(buf) {
  let c = 0xFFFFFFFF
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8)
  return (c ^ 0xFFFFFFFF) >>> 0
}
function zipBuffer() {
  const entries = []
  function walk(dir, rel) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name)
      const r = rel ? rel + '/' + e.name : e.name
      if (e.isSymbolicLink()) throw new Error('symlink encountered during zip: ' + r)
      if (e.isDirectory()) walk(full, r)
      else if (e.isFile()) entries.push({ full, name: r })
    }
  }
  walk(STAGE, '')
  entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
  if (entries.length > 65535) throw new Error('too many zip entries for non-ZIP64 writer: ' + entries.length)
  const chunks = []
  const central = []
  let offset = 0
  const DOS_TIME = 0
  const DOS_DATE = 0x5021 // 2020-01-01
  for (const { full, name } of entries) {
    const data = fs.readFileSync(full)
    const nameBuf = Buffer.from(name, 'utf8')
    const crc = crc32(data)
    let method = 8
    let payload = zlib.deflateRawSync(data, { level: 9 })
    if (payload.length >= data.length) { method = 0; payload = data }
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6)
    local.writeUInt16LE(method, 8)
    local.writeUInt16LE(DOS_TIME, 10)
    local.writeUInt16LE(DOS_DATE, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(payload.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    local.writeUInt16LE(0, 28)
    chunks.push(local, nameBuf, payload)
    const cen = Buffer.alloc(46)
    cen.writeUInt32LE(0x02014b50, 0)
    cen.writeUInt16LE((3 << 8) | 20, 4) // made by Unix
    cen.writeUInt16LE(20, 6)
    cen.writeUInt16LE(0x0800, 8)
    cen.writeUInt16LE(method, 10)
    cen.writeUInt16LE(DOS_TIME, 12)
    cen.writeUInt16LE(DOS_DATE, 14)
    cen.writeUInt32LE(crc, 16)
    cen.writeUInt32LE(payload.length, 20)
    cen.writeUInt32LE(data.length, 24)
    cen.writeUInt16LE(nameBuf.length, 28)
    cen.writeUInt16LE(0, 30)
    cen.writeUInt16LE(0, 32)
    cen.writeUInt16LE(0, 34)
    cen.writeUInt16LE(0, 36)
    cen.writeUInt32LE((0o100644 << 16) >>> 0, 38)
    cen.writeUInt32LE(offset, 42)
    central.push(cen, nameBuf)
    offset += local.length + nameBuf.length + payload.length
  }
  const centralBuf = Buffer.concat(central)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(centralBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20)
  return { buffer: Buffer.concat([...chunks, centralBuf, eocd]), count: entries.length }
}

fs.mkdirSync(OUT_DIR, { recursive: true })
const zip = zipBuffer()
const zipPath = path.join(OUT_DIR, 'engine.zip')
fs.writeFileSync(zipPath, zip.buffer)
const sha = crypto.createHash('sha256').update(zip.buffer).digest('hex')
fs.writeFileSync(path.join(OUT_DIR, 'engine.sha256'), `${sha}  engine.zip\n`)
const version = `0.3.0-rc.2-mobile-${sha.slice(0, 10)}`
fs.writeFileSync(path.join(OUT_DIR, 'engine-version.txt'), version + '\n')
const topDirs = new Map()
for (const rec of packageRecords) {
  const key = rec.name.startsWith('@') ? rec.name.split('/')[0] + '/' + rec.name.split('/')[1] : rec.name
  const cur = topDirs.get(key) ?? { files: 0, bytes: 0 }
  cur.files += rec.count; cur.bytes += rec.bytes
  topDirs.set(key, cur)
}
const report = [
  `version: ${version}`,
  `sha256: ${sha}`,
  `zip bytes: ${zip.buffer.length}`,
  `staging files: ${stats.files}`,
  `staging bytes: ${stats.total}`,
  `packages: ${packageRecords.length}`,
  `patches: ${patches.length}`,
  '-- top packages by size --',
  ...[...topDirs.entries()].sort((a, b) => b[1].bytes - a[1].bytes).slice(0, 25)
    .map(([k, v]) => `${v.bytes}\t${v.files}\t${k}`),
].join('\n') + '\n'
fs.writeFileSync(path.join(OUT_DIR, 'size-report.txt'), report)
log(`engine.zip ${zip.buffer.length} bytes, ${zip.count} files, sha256 ${sha}`)
log(`version ${version}`)

function log(msg) { process.stdout.write(`[assemble-engine] ${msg}\n`) }
