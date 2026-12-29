/**
 * A11 回归测试：openSessionAttachment 在 /api/files/open 异常时（含 5xx / 断网）
 * 仅 toast 报错并 return，不得掉入 downloadSessionAttachment 触发二次请求；
 * 仅服务端返回 `{ binary: true }` 时走下载。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { writeFile, rm, mkdir } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const testDir = dirname(fileURLToPath(import.meta.url))
const repoRoot = join(testDir, '..')
const tmpDir = join(repoRoot, 'node_modules', '.tmp-open-session-attachment-test')

const STUB_TEMPLATE = `
export const calls: {
    openLightbox: any[]
    openFileViewer: any[]
    openAbsolute: any[]
    toastError: any[]
    toastSuccess: any[]
    downloadToFile: any[]
    fetchAbsoluteFile: any[]
} = {
    openLightbox: [],
    openFileViewer: [],
    openAbsolute: [],
    toastError: [],
    toastSuccess: [],
    downloadToFile: [],
    fetchAbsoluteFile: [],
}

export let fetchAbsoluteFileImpl: (path: string) => Promise<any> = async () => ({
    path: '',
    binary: false,
    truncated: false,
    content: '',
})

export function setFetchAbsoluteFileImpl(fn: (path: string) => Promise<any>) {
    fetchAbsoluteFileImpl = fn
}

/** mediaKindFromPath 可控实现：默认 'other'（非媒体，走文本/二进制分流），PDF 用例改为 'pdf'。 */
export let mediaKindImpl: (p: string) => string | null = (_p: string) => 'other'

export function setMediaKindImpl(fn: (p: string) => string | null) {
    mediaKindImpl = fn
}

export function resetCalls() {
    calls.openLightbox.length = 0
    calls.openFileViewer.length = 0
    calls.openAbsolute.length = 0
    calls.toastError.length = 0
    calls.toastSuccess.length = 0
    calls.downloadToFile.length = 0
    calls.fetchAbsoluteFile.length = 0
    mediaKindImpl = (_p: string) => 'other'
}
`

function stubPlugin() {
    return {
        name: 'open-session-attachment-stubs',
        setup(b: any) {
            b.onResolve({ filter: /^__test_state__$/ }, () => ({ path: '__test_state__', namespace: 'stub' }))
            b.onResolve({ filter: /\/i18n$/ }, () => ({ path: 'i18n', namespace: 'stub' }))
            b.onResolve({ filter: /stores\/setting$/ }, () => ({ path: 'setting', namespace: 'stub' }))
            b.onResolve({ filter: /\.\/useMediaPreview$/ }, () => ({ path: 'media-preview', namespace: 'stub' }))
            b.onResolve({ filter: /\.\/useWorkspaceViewer$/ }, () => ({ path: 'workspace-viewer', namespace: 'stub' }))
            b.onResolve({ filter: /\.\/useToast$/ }, () => ({ path: 'toast', namespace: 'stub' }))
            b.onResolve({ filter: /\.\/workspace-api$/ }, () => ({ path: 'workspace-api', namespace: 'stub' }))
            b.onLoad({ filter: /.*/, namespace: 'stub' }, (args: any) => {
                const map: Record<string, string> = {
                    __test_state__: STUB_TEMPLATE,
                    i18n: 'export const i18n = { global: { t: (k: string) => k } };',
                    setting: 'export const useUiSettingsStore = () => ({ apiBaseUrl: "http://localhost:8088" });',
                    'media-preview': `
import { calls } from '__test_state__'
export const useMediaPreview = () => ({
    openLightbox: (src: string) => calls.openLightbox.push(src),
    openFileViewer: (name: string, content: string) => calls.openFileViewer.push({ name, content }),
})
`,
                    'workspace-viewer': `
import { calls } from '__test_state__'
export const useWorkspaceViewer = () => ({
    openAbsolute: (url: string) => calls.openAbsolute.push(url),
})
`,
                    toast: `
import { calls } from '__test_state__'
export const useToast = () => ({
    error: (msg: string) => calls.toastError.push(msg),
    success: (msg: string) => calls.toastSuccess.push(msg),
})
`,
                    'workspace-api': `
import { calls, fetchAbsoluteFileImpl, mediaKindImpl } from '__test_state__'
export const mediaKindFromPath = (p: string) => mediaKindImpl(p)
export const isBinaryExt = (_p: string) => false
export const fetchAbsoluteFile = async (path: string) => {
    calls.fetchAbsoluteFile.push(path)
    return await fetchAbsoluteFileImpl(path)
}
export const downloadToFile = async (_a: string, absPath: string, name: string, scope: string) => {
    calls.downloadToFile.push({ absPath, name, scope })
    return '/tmp/' + name
}
`,
                }
                return { contents: map[args.path], loader: 'ts', resolveDir: testDir }
            })
        },
    }
}

async function loadModule() {
    await mkdir(tmpDir, { recursive: true })
    const infile = join(tmpDir, 'entry.ts')
    const outfile = join(tmpDir, 'entry.mjs')
    await writeFile(infile, `
export { openSessionAttachment } from '../../src/composables/open-session-attachment'
export { calls, resetCalls, setFetchAbsoluteFileImpl, setMediaKindImpl } from '__test_state__'
`, 'utf8')
    await build({
        entryPoints: [infile],
        bundle: true,
        format: 'esm',
        platform: 'node',
        outfile,
        plugins: [stubPlugin()],
        logLevel: 'silent',
    })
    return await import(`file://${outfile.replace(/\\/g, '/')}`)
}

let modPromise: Promise<any> | null = null
const getMod = () => (modPromise ??= loadModule())

test.after(async () => {
    await rm(tmpDir, { recursive: true, force: true })
})

const sampleAtt = {
    name: 'notes.txt',
    sizeText: '1 KB',
    absPath: '/data/agents/a/sessions/s1/attachments/notes.txt',
    url: '/assets/agents/a/sessions/s1/attachments/notes.txt',
}

test('A11: /api/files/open 返回 binary=false 时打开文本预览且不触发下载', async () => {
    const mod = await getMod()
    mod.resetCalls()
    mod.setFetchAbsoluteFileImpl(async () => ({
        path: sampleAtt.absPath,
        binary: false,
        truncated: false,
        content: 'hello world',
    }))

    await mod.openSessionAttachment(sampleAtt)
    assert.deepEqual(mod.calls.openFileViewer, [{ name: 'notes.txt', content: 'hello world' }])
    assert.equal(mod.calls.downloadToFile.length, 0)
    assert.equal(mod.calls.toastError.length, 0)
})

test('A11: /api/files/open 返回 binary=true 时回退认证下载', async () => {
    const mod = await getMod()
    mod.resetCalls()
    mod.setFetchAbsoluteFileImpl(async () => ({
        path: sampleAtt.absPath,
        binary: true,
        truncated: false,
        content: '',
    }))

    await mod.openSessionAttachment(sampleAtt)
    assert.equal(mod.calls.openFileViewer.length, 0)
    assert.equal(mod.calls.downloadToFile.length, 1)
    assert.equal(mod.calls.downloadToFile[0].absPath, sampleAtt.absPath)
    assert.equal(mod.calls.toastError.length, 0)
})

test('A11: /api/files/open 抛 500 服务端错误时仅 toast 报错，不二次触发下载', async () => {
    const mod = await getMod()
    mod.resetCalls()
    mod.setFetchAbsoluteFileImpl(async () => {
        const err: any = new Error('Internal Server Error')
        err.code = 500
        throw err
    })

    await mod.openSessionAttachment(sampleAtt)
    assert.deepEqual(mod.calls.toastError, ['Internal Server Error'])
    assert.equal(mod.calls.downloadToFile.length, 0, '5xx 不得掉入 downloadSessionAttachment 造成二次请求')
    assert.equal(mod.calls.openFileViewer.length, 0)
})

test('A11: /api/files/open 断网抛无 code 异常时仅 toast 报错，不二次触发下载', async () => {
    const mod = await getMod()
    mod.resetCalls()
    mod.setFetchAbsoluteFileImpl(async () => {
        throw new TypeError('Failed to fetch')
    })

    await mod.openSessionAttachment(sampleAtt)
    assert.deepEqual(mod.calls.toastError, ['Failed to fetch'])
    assert.equal(mod.calls.downloadToFile.length, 0, '断网异常不得掉入 downloadSessionAttachment 造成二次请求')
    assert.equal(mod.calls.openFileViewer.length, 0)
})

test('A11: /api/files/open 抛 404 时仍仅 toast 报错，不二次触发下载', async () => {
    const mod = await getMod()
    mod.resetCalls()
    mod.setFetchAbsoluteFileImpl(async () => {
        const err: any = new Error('File does not exist')
        err.code = 404
        throw err
    })

    await mod.openSessionAttachment(sampleAtt)
    assert.deepEqual(mod.calls.toastError, ['File does not exist'])
    assert.equal(mod.calls.downloadToFile.length, 0)
})

test('PDF 附件：按真实磁盘路径 openAbsolute（/assets 对 PDF 恒 415，不能直连 url），不唤探 /open、不下载', async () => {
    const mod = await getMod()
    mod.resetCalls()
    mod.setMediaKindImpl((p: string) => (p.toLowerCase().endsWith('.pdf') ? 'pdf' : 'other'))
    const pdfAtt = {
        name: 'manual.pdf',
        sizeText: '5 MB',
        absPath: 'D:\\data\\agents\\a\\sessions\\s1\\ref\\manual.pdf',
        url: '/assets/agents/a/sessions/s1/ref/manual.pdf',
    }

    await mod.openSessionAttachment(pdfAtt)
    assert.deepEqual(mod.calls.openAbsolute, [pdfAtt.absPath], '必须传 absPath 走认证 raw 端点，而非 /assets url')
    assert.equal(mod.calls.fetchAbsoluteFile.length, 0, 'PDF 可预览，不走 /api/files/open 文本唤探')
    assert.equal(mod.calls.downloadToFile.length, 0, 'PDF 可预览，不直接下载')
    assert.equal(mod.calls.toastError.length, 0)
})
