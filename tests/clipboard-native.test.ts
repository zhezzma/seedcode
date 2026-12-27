import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const testDir = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(testDir, '..')
const clipboardSource = readFileSync(path.join(repoRoot, 'src/utils/clipboard.ts'), 'utf8')
const environmentSource = readFileSync(path.join(repoRoot, 'src/utils/environment.ts'), 'utf8')
const mediaPreviewSource = readFileSync(path.join(repoRoot, 'src/composables/useMediaPreview.ts'), 'utf8')
const libRsSource = readFileSync(path.join(repoRoot, 'src-tauri/src/lib.rs'), 'utf8')

test('text copy prefers the native clipboard so Windows clipboard history records it', () => {
  // Tauri 环境检测复用 environment.ts + 原生命令调用
  assert.match(clipboardSource, /import\s*\{\s*isTauri\s*\}\s*from\s*['"]\.\/environment(?:\.ts)?['"]/)
  assert.match(environmentSource, /__TAURI_INTERNALS__/)
  assert.match(clipboardSource, /invoke\('write_clipboard_text'/)
  // 非 Tauri 环境 / 原生写入失败时回退 WebView API
  assert.match(clipboardSource, /navigator\.clipboard\.writeText/)
})

test('image copy has a native branch with WebView fallback', () => {
  assert.match(mediaPreviewSource, /invoke\('write_clipboard_image'/)
  assert.match(mediaPreviewSource, /navigator\.clipboard\.write\(/)
})

test('rust side registers the clipboard commands', () => {
  assert.match(libRsSource, /fn write_clipboard_text/)
  assert.match(libRsSource, /fn write_clipboard_image/)
  assert.match(libRsSource, /fn write_clipboard_html/)
  assert.match(libRsSource, /write_clipboard_text,/)
  assert.match(libRsSource, /write_clipboard_image,/)
  assert.match(libRsSource, /write_clipboard_html,/)
})

test('selection copy is intercepted to native clipboard on desktop', () => {
  const mainTsSource = readFileSync(path.join(repoRoot, 'src/main.ts'), 'utf8')
  // 富文本原生命令 + 拦截器
  assert.match(clipboardSource, /invoke\('write_clipboard_html'/)
  assert.match(clipboardSource, /export const installNativeCopyInterceptor/)
  assert.match(clipboardSource, /addEventListener\('copy'/)
  assert.match(clipboardSource, /event\.preventDefault\(\)/)
  // 拦截器不改变移动端/非 Tauri 环境行为
  assert.match(clipboardSource, /MOBILE_USER_AGENT\.test\(navigator\.userAgent\)/)
  assert.match(mainTsSource, /installNativeCopyInterceptor\(\)/)
})

test('Android and desktop native text clipboard and standard web use their actual adapter, with synthetic contents only', async () => {
  const { readClipboard, writeClipboard } = await import('../src/utils/clipboard.ts')
  const navigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const nativeCalls: [string, unknown][] = [], webWrites: string[] = []
  const browserClipboard = { readText: async () => 'web-fixture', writeText: async (s: string) => { webWrites.push(s) } }
  try {
    Object.defineProperty(globalThis, 'window', { configurable: true, value: {
      __TAURI_INTERNALS__: { invoke: async (cmd: string, args: unknown) => {
        nativeCalls.push([cmd, args])
        return cmd === 'read_clipboard_text' ? 'native-fixture' : undefined
      } }
    } })
    for (const userAgent of ['Android WebView', 'Windows desktop']) {
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { userAgent, clipboard: browserClipboard } })
      await writeClipboard('fixture-copy')
      assert.equal(await readClipboard(), 'native-fixture')
    }
    assert.deepEqual(nativeCalls, [
      ['write_clipboard_text', { text: 'fixture-copy' }], ['read_clipboard_text', {}],
      ['write_clipboard_text', { text: 'fixture-copy' }], ['read_clipboard_text', {}]
    ])
    assert.deepEqual(webWrites, [])
    Reflect.deleteProperty(globalThis, 'window')
    await writeClipboard('web-copy')
    assert.equal(await readClipboard(), 'web-fixture')
    assert.deepEqual(webWrites, ['web-copy'])
  } finally {
    if (windowDescriptor) Object.defineProperty(globalThis, 'window', windowDescriptor)
    else Reflect.deleteProperty(globalThis, 'window')
    if (navigatorDescriptor) Object.defineProperty(globalThis, 'navigator', navigatorDescriptor)
    else Reflect.deleteProperty(globalThis, 'navigator')
  }
})

test('host clipboard read checks a real current view click, never reads on a synthetic/background request, and discards stale results', async () => {
  const runtime = readFileSync(path.join(repoRoot, 'src/composables/extensions/extension-runtime.ts'), 'utf8')
  const source = runtime.match(/readClipboard: async event => \{([\s\S]*?)\r?\n            \},\r?\n            renderMarkdown:/)?.[1]
  assert.ok(source)
  const view = readFileSync(path.join(repoRoot, 'src/components/extensions/ExtensionViewHost.vue'), 'utf8')
  assert.match(view, /allowClipboardRead: event => ready\.value && seq === mountSeq\s*&& event\.currentTarget instanceof HTMLButtonElement && targetEl\.contains\(event\.currentTarget\)/)
  // Execute the exact callback body with synthetic dependencies; no DOM/user clipboard.
  const create = new Function('document', 'navigator', 'Event', 'opts', 'isContextCurrent', 'canPresentUi', 'useUiSettingsStore', 'readClipboard', 'return async event => {' + source + '}')
  let active = true, reads = 0, complete: (value: string) => void = () => {}
  const document = { hidden: false, hasFocus: () => true }, navigator = { userActivation: { isActive: true } }
  const opts = { instanceDisposers: new Set(), allowClipboardRead: () => true }
  const settings = { activeGatewayId: 'a', apiBaseUrl: 'fixture', token: 'fixture' }
  const entry = create(document, navigator, { NONE: 0 }, opts, () => active, () => active, () => settings, () => {
    reads++
    return new Promise<string>(resolve => { complete = resolve })
  })
  const click = { isTrusted: true, type: 'click', eventPhase: 2 }
  await assert.rejects(entry({ ...click, isTrusted: false }))
  await assert.rejects(entry({ ...click, eventPhase: 0 }))
  navigator.userActivation.isActive = false
  await assert.rejects(entry(click))
  navigator.userActivation.isActive = true
  document.hidden = true
  await assert.rejects(entry(click))
  document.hidden = false
  active = false
  await assert.rejects(entry(click))
  active = true
  assert.equal(reads, 0)
  const accepted = entry(click)
  complete('synthetic-only')
  assert.equal(await accepted, 'synthetic-only')
  const stale = entry(click)
  settings.activeGatewayId = 'b'
  complete('stale-fixture')
  await assert.rejects(stale)
  const closed = entry(click)
  active = false
  complete('stale-fixture')
  await assert.rejects(closed)
  assert.equal(reads, 3)
})
