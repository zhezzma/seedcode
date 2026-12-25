// node:test 风格。真实 api-client（handleResponse / apiGet…）+ mock fetch 的行为级回归。
// api-client.ts 用无扩展名导入（'../stores/setting' 等），node --experimental-strip-types 无法直接解析，
// 故沿用仓库既有范式（见 tests/compaction-visibility.test.ts）：esbuild 把被测模块打成单文件 ESM
// （vue / pinia / vue-i18n 保持 external，@tauri-apps/* / router / notify-client 打桩）后动态 import。
import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { createPinia, setActivePinia } from 'pinia'

const repoRoot = path.resolve(import.meta.dirname, '..')
// 产物必须落在仓库内：external 的 vue / pinia 才能从 node_modules 解析；放 node_modules/.cache 不污染工作树
const outDir = path.join(repoRoot, 'node_modules/.cache/seedcode-tests/api-client-envelope')
const bundleFile = path.join(outDir, 'bundle.mjs')

const STUBS: Record<string, string> = {
    tauri: 'export const invoke = async () => ({}); export const listen = async () => () => {}; export default {};',
    router: 'const router = { push: async () => {}, replace: async () => {}, afterEach: () => {} }; export default router;',
    'notify-client': 'export const connectBrowserWs = async () => {}; export const disconnectBrowserWs = () => {}; export const getWsUrl = () => ""; export const sendBrowserWs = async () => false;',
}

function stubPlugin() {
    return {
        name: 'seedcode-test-stubs',
        setup(b: any) {
            b.onResolve({ filter: /^@tauri-apps\// }, (a: any) => ({ path: a.path, namespace: 'stub' }))
            b.onResolve({ filter: /\/router$/ }, (a: any) => ({ path: a.path, namespace: 'stub' }))
            b.onResolve({ filter: /notify-client$/ }, (a: any) => ({ path: a.path, namespace: 'stub' }))
            b.onLoad({ filter: /.*/, namespace: 'stub' }, (args: any) => ({
                contents: args.path.startsWith('@tauri-apps') ? STUBS.tauri
                    : args.path.endsWith('/router') ? STUBS.router : STUBS['notify-client'],
                loader: 'ts',
                resolveDir: repoRoot,
            }))
        },
    }
}

// 浏览器全局桩：store / toast / i18n 模块初始化期会探测这些对象
function installBrowserGlobals() {
    ;(globalThis as any).localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} }
    try {
        ;(globalThis as any).window = {
            matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
            addEventListener: () => {}, removeEventListener: () => {},
        }
    } catch { /* 已存在则沿用 */ }
    ;(globalThis as any).document = {
        createElement: () => ({ style: {} }),
        addEventListener: () => {}, removeEventListener: () => {},
    }
}

type Api = typeof import('../src/composables/api-client.ts')
type ToastMod = typeof import('../src/composables/useToast.ts')
type SettingMod = typeof import('../src/stores/setting.ts')

let api: Api
let useToast: ToastMod['useToast']
let useUiSettingsStore: SettingMod['useUiSettingsStore']
const originalFetch = globalThis.fetch

before(async () => {
    installBrowserGlobals()
    await mkdir(outDir, { recursive: true })
    const entry = path.join(outDir, 'entry.ts')
    const p = (rel: string) => path.join(repoRoot, rel).replace(/\\/g, '/')
    await writeFile(entry, [
        `export * from '${p('src/composables/api-client.ts')}'`,
        `export { useToast } from '${p('src/composables/useToast.ts')}'`,
        `export { useUiSettingsStore } from '${p('src/stores/setting.ts')}'`,
        '',
    ].join('\n'), 'utf8')
    await build({
        entryPoints: [entry],
        bundle: true,
        format: 'esm',
        platform: 'node',
        external: ['vue', 'pinia', 'vue-i18n'],
        outfile: bundleFile,
        plugins: [stubPlugin()],
        logLevel: 'silent',
    })
    const mod: Api & ToastMod & SettingMod = await import(pathToFileURL(bundleFile).href)
    api = mod
    useToast = mod.useToast
    useUiSettingsStore = mod.useUiSettingsStore
    setActivePinia(createPinia())
    useUiSettingsStore().apiBaseUrl = 'http://mock-api'
    useUiSettingsStore().token = 'tk'
})

after(async () => {
    globalThis.fetch = originalFetch
    await rm(outDir, { recursive: true, force: true })
})

const jsonResponse = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

const mockFetch = (status: number, body: unknown) => {
    globalThis.fetch = (async () => jsonResponse(status, body)) as any
}

const isApiError = (err: unknown, code: number, message: string, errorCode?: string) =>
    err instanceof api.ApiError && err.code === code && err.message === message && err.errorCode === errorCode

test('apiGet：{ ok: true }（payload 缺省）是合法空载荷，返回 undefined 不抛错', async () => {
    mockFetch(200, { ok: true })
    assert.equal(await api.apiGet('/api/ping', true), undefined)
})

test('apiPost / apiPut / apiPatch / apiDelete 共用 handleResponse：{ ok: true } 同样放行为 undefined', async () => {
    mockFetch(200, { ok: true })
    assert.equal(await api.apiPost('/api/x', { a: 1 }, true), undefined)
    assert.equal(await api.apiPut('/api/x', { a: 1 }, true), undefined)
    assert.equal(await api.apiPatch('/api/x', { a: 1 }, true), undefined)
    assert.equal(await api.apiDelete('/api/x', true), undefined)
})

test('apiGet：{ ok: true } 非 silent 路径也不弹错误 toast（合法响应不得被当信封错误提示）', async () => {
    mockFetch(200, { ok: true })
    const toast = useToast()
    const before = toast.toasts.value.length
    assert.equal(await api.apiGet('/api/ping'), undefined)
    assert.equal(toast.toasts.value.slice(before).filter((t) => t.type === 'error').length, 0)
})

test('apiGet：带 payload 的正常信封仍解包返回 payload 本体（含 payload: null）', async () => {
    mockFetch(200, { ok: true, payload: { a: 1 } })
    assert.deepEqual(await api.apiGet('/api/ping', true), { a: 1 })
    mockFetch(200, { ok: true, payload: null })
    assert.equal(await api.apiGet('/api/ping', true), null)
    mockFetch(200, { ok: true, payload: [1, 2] })
    assert.deepEqual(await api.apiGet('/api/ping', true), [1, 2])
})

test('apiGet：严格信封不放宽——非对象 / 裸对象 / ok!==true 一律抛 ApiError(500)', async () => {
    for (const badBody of [{ foo: 1 }, 'ok', 42, null]) {
        mockFetch(200, badBody)
        await assert.rejects(
            () => api.apiGet('/api/ping', true),
            (err) => isApiError(err, 500, 'Invalid API response envelope'),
            `body=${JSON.stringify(badBody)}`,
        )
    }
    // ok 非 true（字符串 / 1）同样非法
    for (const badBody of [{ ok: 'true', payload: { a: 1 } }, { ok: 1, payload: { a: 1 } }, {}]) {
        mockFetch(200, badBody)
        await assert.rejects(
            () => api.apiGet('/api/ping', true),
            (err) => isApiError(err, 500, 'Invalid API response envelope'),
            `body=${JSON.stringify(badBody)}`,
        )
    }
})

test('apiGet：2xx 携带 { ok: false, error } 仍抛 ApiError（透传 error / code / errorCode）', async () => {
    mockFetch(200, { ok: false, error: 'boom', code: 418, errorCode: 'teapot' })
    await assert.rejects(() => api.apiGet('/api/ping', true), (err) => isApiError(err, 418, 'boom', 'teapot'))

    // 无 code 时回落 500；error 非字符串（空串/非字符串）回落 Invalid API response envelope
    mockFetch(200, { ok: false, error: 'plain failure' })
    await assert.rejects(() => api.apiGet('/api/ping', true), (err) => isApiError(err, 500, 'plain failure'))
    mockFetch(200, { ok: false })
    await assert.rejects(() => api.apiGet('/api/ping', true), (err) => isApiError(err, 500, 'Invalid API response envelope'))
})

test('apiGet：非 2xx 仍抛 ApiError 并携带 HTTP 状态 / error / errorCode（不受放行影响）', async () => {
    mockFetch(500, { ok: false, error: 'Internal error' })
    await assert.rejects(() => api.apiGet('/api/ping', true), (err) => isApiError(err, 500, 'Internal error'))
    mockFetch(400, { ok: false, error: 'bad', errorCode: 'not_exists' })
    await assert.rejects(() => api.apiGet('/api/ping', true), (err) => isApiError(err, 400, 'bad', 'not_exists'))
})


test('dynamic error silence follows route visibility when an HTTP or envelope failure completes', async () => {
    const toast = useToast()
    try {
        const clients = [
            (silent: () => boolean) => api.apiGet('/api/x', silent),
            (silent: () => boolean) => api.apiPost('/api/x', {}, silent),
            (silent: () => boolean) => api.apiPut('/api/x', {}, silent),
            (silent: () => boolean) => api.apiPatch('/api/x', {}, silent),
            (silent: () => boolean) => api.apiDelete('/api/x', silent),
        ]
        for (const request of clients) {
            let hidden = false
            let resolveFetch!: (value: Response) => void
            globalThis.fetch = () => new Promise<Response>(resolve => { resolveFetch = resolve })
            toast.clear()
            const pending = request(() => hidden)
            hidden = true
            resolveFetch(jsonResponse(500, { ok: false, error: 'hidden route failure' }))
            await assert.rejects(pending, err => isApiError(err, 500, 'hidden route failure'))
            assert.equal(toast.toasts.value.length, 0)

            const visibleAgain = request(() => hidden)
            hidden = false
            resolveFetch(jsonResponse(200, { ok: false, error: 'visible route failure' }))
            await assert.rejects(visibleAgain, err => isApiError(err, 500, 'visible route failure'))
            assert.equal(toast.toasts.value.length, 1)
            assert.equal(toast.toasts.value[0]?.message, 'visible route failure')
        }
    } finally {
        toast.clear()
    }
})

test('dynamic silence also suppresses delayed network rejection after leaving a route', async () => {
    const toast = useToast()
    let hidden = false
    let rejectFetch!: (error: Error) => void
    try {
        toast.clear()
        globalThis.fetch = () => new Promise<Response>((_resolve, reject) => { rejectFetch = reject })
        const pending = api.apiGet('/api/x', () => hidden)
        hidden = true
        rejectFetch(new Error('failed network request'))
        await assert.rejects(pending, /failed network request/)
        assert.equal(toast.toasts.value.length, 0)
    } finally {
        toast.clear()
    }
})
