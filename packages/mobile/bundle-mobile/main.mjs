#!/usr/bin/env node
/**
 * @dshuport/mobile-bundle entry point.
 *
 * Boots DSHU's official CLI with the `mobile` profile (base + mobile-bundle) and
 * the official Web surface on loopback. The profile directory is created on
 * first run so the engine needs no separate init step; the launcher passes the
 * flags the Web startup plugin understands.
 *
 * Adapted in structure from DSH-Android (Apache-2.0, github.com/jackwener/DSH-Android,
 * js/packages/bundle-android/main.mjs); rewritten for DSHU 0.3.0-rc.2's Web profile.
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const BUNDLES = ['@deepseek-ai/dsh-base', '@dshuport/mobile-bundle']
const PROFILE_PATCH_TEMPLATE = `# Your patch layer for this dsh profile, applied after every bundle layer:
# a top-level YAML array of loader patch entries (id-targeted config
# overrides, disables, and insert lists; \`!!js\` expressions allowed).
[]
`
const PROFILE_PNPM_WORKSPACE = `packages:
  - .

nodeLinker: hoisted
autoInstallPeers: false
`

function resolveHome() {
  const pick = value => (value !== undefined && value.trim() !== '' ? value.trim() : undefined)
  const raw = pick(process.env.DSH_UNCENSORED_HOME) ?? pick(process.env.DSH_HOME) ?? join(homedir(), '.dsh-uncensored')
  return raw.startsWith('~') ? join(homedir(), raw.slice(1)) : raw
}

function ensureProfile(home) {
  const dir = join(home, 'profiles', 'mobile')
  mkdirSync(dir, { recursive: true })
  const manifestPath = join(dir, 'package.json')
  if (!existsSync(manifestPath)) {
    const manifest = {
      name: 'dsh-profile-mobile',
      private: true,
      dependencies: {},
      dsh: { profile: { bundles: [...BUNDLES] } },
    }
    writeFileSync(manifestPath, JSON.stringify(manifest, undefined, 2) + '\n')
  }
  const patchPath = join(dir, 'cordis.patch.yml')
  if (!existsSync(patchPath)) writeFileSync(patchPath, PROFILE_PATCH_TEMPLATE)
  const workspacePath = join(dir, 'pnpm-workspace.yaml')
  if (!existsSync(workspacePath)) writeFileSync(workspacePath, PROFILE_PNPM_WORKSPACE)
  return dir
}

const extraArgs = process.argv.slice(2)
const home = resolveHome()
process.env.DSH_HOME = home
process.env.DSH_UNCENSORED_HOME = home
const profileDir = ensureProfile(home)

// An optional app-owned overlay patch (written by the Android host or a test)
// is applied after the profile's own layer, before the Web flags.
const overlayPatch = process.env.DSH_MOBILE_PATCH
const patchArgs = overlayPatch !== undefined && overlayPatch !== '' && existsSync(overlayPatch)
  ? ['--patch', overlayPatch]
  : []
const launcherOnly = extraArgs.some(arg => arg === '--dump-config' || arg === '--dump-default-config'
  || arg === '--dump-config-schema' || arg === '--help' || arg === '-h')

const self = fileURLToPath(import.meta.url)
process.argv = launcherOnly
  ? [process.execPath, self, '--profile', 'mobile', ...patchArgs, ...extraArgs]
  : [process.execPath, self, '--profile', 'mobile', ...patchArgs, '--no-open', '--host', '127.0.0.1', '--port', '0', ...extraArgs]

if (process.env.DSH_MOBILE_VERBOSE === '1') {
  process.stderr.write(`mobile-bundle: home=${home} profile=${profileDir} argv=${JSON.stringify(process.argv.slice(2))}\n`)
}

const { runCli } = await import('@deepseek-ai/dsh/lib/bin.js')
await runCli({})
