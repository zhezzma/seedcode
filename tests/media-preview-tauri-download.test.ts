import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const testDir = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(testDir, '..')
const mediaPreviewSource = readFileSync(path.join(repoRoot, 'src/composables/useMediaPreview.ts'), 'utf8')
const fileDownloadSource = readFileSync(path.join(repoRoot, 'src/utils/fileDownload.ts'), 'utf8')
const environmentSource = readFileSync(path.join(repoRoot, 'src/utils/environment.ts'), 'utf8')
const enSource = readFileSync(path.join(repoRoot, 'src/i18n/en.ts'), 'utf8')
const zhSource = readFileSync(path.join(repoRoot, 'src/i18n/zh.ts'), 'utf8')

const {
  shouldUseWebDownloadFallbackForUserAgent,
  getImageExtension,
  ensureFileExtension
} = await import(pathToFileURL(path.join(repoRoot, 'src/utils/fileDownload.ts')).href)

test('blob saving logic lives in shared fileDownload util (Tauri + browser), reused by image download', () => {
  // 落盘逻辑已抽到 utils/fileDownload.ts，两者（图片 / 任意文件）共用 saveBlob；
  // 桌面与 Android 全部 Tauri 平台统一走 write_download_chunk 4MB 分块命令，彻底移除 plugin-fs。
  assert.doesNotMatch(fileDownloadSource, /from '@tauri-apps\/plugin-fs'/)
  assert.doesNotMatch(fileDownloadSource, /BaseDirectory/)
  assert.doesNotMatch(fileDownloadSource, /getTauriDownloadTarget/)
  assert.doesNotMatch(fileDownloadSource, /isAndroidTauri/)
  assert.match(fileDownloadSource, /write_download_chunk/)
  assert.match(fileDownloadSource, /finalize_download/)
  assert.match(fileDownloadSource, /abort_download/)
  assert.match(fileDownloadSource, /transferId/)
  assert.match(fileDownloadSource, /from '\.\/environment(?:\.ts)?'/)
  assert.match(environmentSource, /typeof window !== 'undefined'/)
  assert.match(environmentSource, /__TAURI_INTERNALS__/)
  assert.match(fileDownloadSource, /document\.createElement\('a'\)/)
  assert.match(fileDownloadSource, /shouldUseWebDownloadFallback/)
  assert.match(fileDownloadSource, /export async function saveBlob/)

  // useMediaPreview 不再自己重实现落盘，而是从 fileDownload 复用 saveBlob 与扩展名 helper
  assert.match(mediaPreviewSource, /from '\.\.\/utils\/fileDownload(?:\.ts)?'/)
  assert.match(mediaPreviewSource, /saveBlob\(blob, fileName\)/)
  assert.doesNotMatch(mediaPreviewSource, /mediaDownload/)
  assert.doesNotMatch(mediaPreviewSource, /getTauriDownloadTarget/)
  assert.doesNotMatch(mediaPreviewSource, /document\.createElement\('a'\)/)
  assert.doesNotMatch(fileDownloadSource, /isTauriApp\(\)[\s\S]{0,300}window\.open/)
})

test('tauri download path no longer opens a new tab for mobile webview workarounds', () => {
  assert.doesNotMatch(fileDownloadSource, /window\.open\(url, '_blank'\)/)
})

test('web download fallback detection handles Android WebView, normal Android Chrome, and iOS Safari', () => {
  const androidWebViewUa = 'Mozilla/5.0 (Linux; Android 14; Pixel 8 Build/UP1A.231005.007; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/122.0.6261.86 Mobile Safari/537.36'
  const androidChromeUa = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.6261.86 Mobile Safari/537.36'
  const iosSafariUa = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1'
  const androidVersionSafariUa = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Mobile Safari/537.36'

  assert.equal(shouldUseWebDownloadFallbackForUserAgent(androidWebViewUa), true)
  assert.equal(shouldUseWebDownloadFallbackForUserAgent(androidChromeUa), false)
  assert.equal(shouldUseWebDownloadFallbackForUserAgent(iosSafariUa), true)
  assert.equal(shouldUseWebDownloadFallbackForUserAgent(androidVersionSafariUa), false)
  assert.doesNotMatch(fileDownloadSource, /Version\//)
})

test('image extension helpers normalize MIME types and preserve existing file extensions', () => {
  assert.equal(getImageExtension('image/jpeg'), 'jpg')
  assert.equal(getImageExtension('image/webp'), 'webp')
  assert.equal(getImageExtension('image/svg+xml'), 'svg')
  assert.equal(getImageExtension('application/pdf'), 'bin')

  assert.equal(ensureFileExtension('photo.png', 'jpg'), 'photo.png')
  assert.equal(ensureFileExtension('photo', 'jpg'), 'photo.jpg')
})

test('download success toasts mention saving the image with path', () => {
  assert.match(enSource, /downloadImageSuccess:\s*'Image saved: \{path\}'/)
  assert.match(zhSource, /downloadImageSuccess:\s*'图片已保存: \{path\}'/)
})

test('resolveDirectHttpFileName: preserves extensionless explicitName fallback, sanitizes separators, and whitelists extensions', async () => {
  const { resolveDirectHttpFileName } = await import('../src/composables/useMediaPreview.ts')

  // 无扩展名 explicitName（如 'my-photo'）不得跳过它改用 URL 末段覆盖 → 返回 null 回退 blob 按 MIME 补全扩展名
  assert.equal(resolveDirectHttpFileName('https://example.com/a/b.png', 'image', 'my-photo'), null)
  assert.equal(resolveDirectHttpFileName('https://example.com/a/b.png', 'image', ''), null)

  // explicitName 含路径分隔符时清洗为下划线
  assert.equal(resolveDirectHttpFileName('https://example.com/a/b.png', 'image', 'dir/sub\\pic.png'), 'dir_sub_pic.png')

  // 仅白名单扩展名才走直下：downloadImage 只放行已知图片扩展名，downloadMedia 放行已知媒体扩展名
  assert.equal(resolveDirectHttpFileName('https://example.com/assets/pic.png', 'image'), 'pic.png')
  assert.equal(resolveDirectHttpFileName('https://example.com/assets/sound.mp3', 'image'), null)
  assert.equal(resolveDirectHttpFileName('https://example.com/assets/sound.mp3', 'media'), 'sound.mp3')
  assert.equal(resolveDirectHttpFileName('https://example.com/assets/video.mp4', 'media'), 'video.mp4')

  // 伪扩展名（.php / .v2 / .123）不得走直下破坏落盘文件
  assert.equal(resolveDirectHttpFileName('https://example.com/download.php', 'image'), null)
  assert.equal(resolveDirectHttpFileName('https://example.com/download.php', 'media'), null)
  assert.equal(resolveDirectHttpFileName('https://example.com/image.v2', 'image'), null)
  assert.equal(resolveDirectHttpFileName('https://example.com/file.123', 'media'), null)
  assert.equal(resolveDirectHttpFileName('https://example.com/a/b.png', 'image', 'bad.php'), null)

    // 无主名隐藏文件（如 '.png'）不得命中白名单走流式直下
    assert.equal(resolveDirectHttpFileName('https://example.com/.png', 'image'), null)
    assert.equal(resolveDirectHttpFileName('https://example.com/a/b.png', 'image', '.png'), null)
    assert.equal(resolveDirectHttpFileName('https://example.com/.mp3', 'media'), null)
    assert.equal(resolveDirectHttpFileName('https://example.com/assets/ .png', 'image'), null)

    // URL 末段解码后的路径分隔符清洗
    assert.equal(resolveDirectHttpFileName('https://example.com/a%2F..%2Fpic.webp', 'image'), 'a_.._pic.webp')
    assert.equal(resolveDirectHttpFileName('blob:http://localhost/abc.png', 'image'), null)
})

test('useMediaPreview: falls back to fetch + saveBlob when saveUrlToSystemFile throws Streaming response body is unavailable', () => {
  assert.match(mediaPreviewSource, /Streaming response body is unavailable/)
  assert.match(mediaPreviewSource, /isStreamingBodyUnavailableError\(error\)/)
  assert.match(mediaPreviewSource, /if \(!isStreamingBodyUnavailableError\(error\)\) throw error/)
})
