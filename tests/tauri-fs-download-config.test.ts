import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const testDir = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(testDir, '..')

const packageJson = readFileSync(path.join(repoRoot, 'package.json'), 'utf8')
const cargoToml = readFileSync(path.join(repoRoot, 'src-tauri/Cargo.toml'), 'utf8')
const libRs = readFileSync(path.join(repoRoot, 'src-tauri/src/lib.rs'), 'utf8')
const capability = readFileSync(path.join(repoRoot, 'src-tauri/capabilities/default.json'), 'utf8')
const manifest = readFileSync(path.join(repoRoot, 'src-tauri/gen/android/app/src/main/AndroidManifest.xml'), 'utf8')

test('tauri download stack uses custom write_download_chunk without tauri-plugin-fs and keeps android storage permissions', () => {
  assert.doesNotMatch(packageJson, /"@tauri-apps\/plugin-fs"\s*:/)
  assert.doesNotMatch(cargoToml, /tauri-plugin-fs/)
  assert.doesNotMatch(libRs, /tauri_plugin_fs/)
  assert.match(libRs, /fn write_download_chunk/)
  assert.match(manifest, /android\.permission\.READ_EXTERNAL_STORAGE/)
  assert.match(manifest, /android\.permission\.WRITE_EXTERNAL_STORAGE/)
})

test('tauri capabilities remove all fs plugin permissions', () => {
  assert.doesNotMatch(capability, /"fs:allow-write-file"/)
  assert.doesNotMatch(capability, /\$DOWNLOAD\/\*/)
  assert.doesNotMatch(capability, /\$HOME\/\*\*/)
  assert.doesNotMatch(capability, /"fs:default"/)
})
