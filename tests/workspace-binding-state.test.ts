// node:test 风格：真实 useWorkspaceBinding + 真实 api-client（ApiError / handleResponse）+ mock fetch 的
// 行为级回归。原先本文件为 vitest 专用（vi.doMock），但仓库未安装 vitest，`node --test` 基线下只跑占位用例；
// 现改为沿用仓库既有范式（见 tests/compaction-visibility.test.ts）：esbuild 把被测模块打成单文件 ESM
// （vue / pinia / vue-i18n 保持 external，@tauri-apps/* / router / notify-client 打桩）后动态 import。
import test, { before, afterEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { createPinia, setActivePinia } from 'pinia'

const repoRoot = path.resolve(import.meta.dirname, '..')
// 产物必须落在仓库内：external 的 vue / pinia 才能从 node_modules 解析；放 node_modules/.cache 不污染工作树
const outDir = path.join(repoRoot, 'node_modules/.cache/seedcode-tests/workspace-binding-state')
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

type BindingMod = typeof import('../src/composables/useWorkspaceBinding.ts')
type ApiMod = typeof import('../src/composables/api-client.ts')
type SettingMod = typeof import('../src/stores/setting.ts')

let useWorkspaceBinding: BindingMod['useWorkspaceBinding']
let toWorkspacePathError: BindingMod['toWorkspacePathError']
let ApiError: ApiMod['ApiError']
let useUiSettingsStore: SettingMod['useUiSettingsStore']
const originalFetch = globalThis.fetch

before(async () => {
    installBrowserGlobals()
    await mkdir(outDir, { recursive: true })
    const entry = path.join(outDir, 'entry.ts')
    const p = (rel: string) => path.join(repoRoot, rel).replace(/\\/g, '/')
    await writeFile(entry, [
        `export { useWorkspaceBinding, toWorkspacePathError } from '${p('src/composables/useWorkspaceBinding.ts')}'`,
        `export { ApiError } from '${p('src/composables/api-client.ts')}'`,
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
    const mod: BindingMod & ApiMod & SettingMod = await import(pathToFileURL(bundleFile).href)
    useWorkspaceBinding = mod.useWorkspaceBinding
    toWorkspacePathError = mod.toWorkspacePathError
    ApiError = mod.ApiError
    useUiSettingsStore = mod.useUiSettingsStore
})

after(async () => {
    globalThis.fetch = originalFetch
    await rm(outDir, { recursive: true, force: true })
})

afterEach(() => {
    globalThis.fetch = originalFetch
})

const okPayload = (over: any = {}) => ({
    resolved: { path: "/srv/proj", basename: "proj", isGit: true },
    seedcode: { hasSkills: false, hasExtensions: false, hasPrompts: false, hasTools: false },
    boundAgents: [],
    warnings: [],
    ...over,
})

/** 轮询等待条件成立（debounce 走 setTimeout，需跨宏任务） */
async function waitFor(cond: () => boolean, what = 'condition', timeoutMs = 2000): Promise<void> {
    const start = Date.now()
    while (!cond()) {
        if (Date.now() - start > timeoutMs) assert.fail(`timeout waiting for ${what}`)
        await new Promise((r) => setTimeout(r, 2))
    }
}

/** fetch 桩：按调用次序给出响应（或抛出的异常） */
function mockFetchSequence(items: Array<Response | (() => Promise<never>)>) {
    const calls: Array<{ url: string; init?: RequestInit }> = []
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
        calls.push({ url, init })
        const next = items.shift()
        if (!next) throw new Error(`unexpected fetch #${calls.length}: ${url}`)
        if (typeof next === 'function') return next()
        return next
    }) as any
    return calls
}

const jsonResponse = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

function freshBinding() {
    setActivePinia(createPinia())
    const settings = useUiSettingsStore()
    settings.apiBaseUrl = 'http://mock-api'
    settings.token = 'tk'
    return useWorkspaceBinding({ debounceMs: 0 })
}

test('空路径不触发请求，状态为初始', async () => {
    const calls = mockFetchSequence([])
    const b = freshBinding()
    b.setPath("")
    await new Promise((r) => setTimeout(r, 10))
    assert.equal(calls.length, 0)
    assert.equal(b.checking.value, false)
    assert.equal(b.error.value, null)
    assert.equal(b.result.value, null)
})

test('合法路径：结果/基本信息就绪，basename 可用，请求 silent 且带编码路径', async () => {
    const calls = mockFetchSequence([
        jsonResponse(200, { ok: true, payload: okPayload({ boundAgents: [{ id: "coder", name: "Coder" }] }) }),
    ])
    const b = freshBinding()
    b.setPath("/srv/proj");
    await waitFor(() => !b.checking.value, 'checking to finish')
    assert.equal(b.basename.value, "proj")
    assert.deepEqual(b.boundAgents.value, [{ id: "coder", name: "Coder" }])
    assert.equal(b.error.value, null)
    assert.match(calls[0].url, /\/api\/workspace\/resolve\?path=%2Fsrv%2Fproj$/)
})

test('agentId 选项随请求透传', async () => {
    const calls = mockFetchSequence([jsonResponse(200, { ok: true, payload: okPayload() })])
    const b = useWorkspaceBinding({ debounceMs: 0, agentId: () => "coder" })
    b.setPath("/srv/proj");
    await waitFor(() => !b.checking.value, 'checking to finish')
    assert.match(calls[0].url, /&agentId=coder$/)
})

test('竞态：第二次校验发出前释放的迟到响应被 setPath 作废', async () => {
    // 两个调用均为受控 deferred：A 的响应在 B 的防抖定时器触发之前放行，时序完全确定
    const defer = () => {
        let resolve!: (v: Response) => void
        const promise = new Promise<Response>((r) => { resolve = r })
        return { promise, resolve }
    }
    const a = defer()
    const b2 = defer()
    const calls = mockFetchSequence([() => a.promise, () => b2.promise])
    const b = freshBinding()
    b.setPath("/srv/a")
    await waitFor(() => calls.length === 1, 'first request')
    // 模态复用：A 的响应仍在途时切到 B 路径（此刻 setPath 作废 A；无该作废时 seq 仍是 A 的）
    b.setPath("/srv/b")
    // 立即放行 A 的迟到响应——早于 B 的防抖定时器触发、即 validateB 尚未 ++seq
    a.resolve(jsonResponse(200, { ok: true, payload: okPayload({ resolved: { path: "/srv/a", basename: "a", isGit: true } }) }))
    for (let i = 0; i < 20; i++) await Promise.resolve() // 仅冲刷微任务，不跨宏任务（B 的定时器不动）
    // 窗口期内陈旧响应不得落地：B 尚未发出，result 只能是 null
    assert.equal(calls.length, 1)
    assert.equal(b.result.value, null)
    // 放行 B 的校验与响应，最终落定为 "b"
    await waitFor(() => calls.length === 2, 'second request')
    b2.resolve(jsonResponse(200, { ok: true, payload: okPayload({ resolved: { path: "/srv/b", basename: "b", isGit: true } }) }))
    await waitFor(() => b.basename.value === "b", 'basename b')
    assert.equal(b.error.value, null)
})

test('陈旧门控：非空重入同步清旧 result，窗口期内不门控按钮', async () => {
    mockFetchSequence([
        jsonResponse(200, { ok: true, payload: okPayload() }),
        jsonResponse(200, { ok: true, payload: okPayload({ resolved: { path: "/srv/other", basename: "other", isGit: true } }) }),
    ])
    const b = freshBinding()
    b.setPath("/srv/proj")
    await waitFor(() => b.basename.value === "proj", 'basename proj')
    b.setPath("/srv/other")
    assert.equal(b.result.value, null) // 同步断言：路径一变旧结果即清
    assert.equal(b.checking.value, true)
    await waitFor(() => b.basename.value === "other", 'basename other')
})

test('失败：从 ApiError.errorCode 精确映射枚举（not_exists / not_dir / invalid）', async () => {
    for (const code of ["not_exists", "not_dir", "invalid"] as const) {
        mockFetchSequence([jsonResponse(400, { ok: false, error: `workspaceDir 校验失败: /x`, errorCode: code })])
        const b = freshBinding()
        b.setPath("/x")
        await waitFor(() => !b.checking.value, 'checking to finish')
        assert.equal(b.error.value, code)
        assert.equal(b.result.value, null)
    }
})

test('失败：未知 errorCode（服务端可达）归 server，不再误报 network', async () => {
    mockFetchSequence([jsonResponse(400, { ok: false, error: "unknown", errorCode: "some_other_code" })])
    const b = freshBinding()
    b.setPath("/y")
    await waitFor(() => !b.checking.value, 'checking to finish')
    assert.equal(b.error.value, "server")
    assert.equal(b.result.value, null)
})

test('失败：服务端 500 / 未知路径错误文案（无 errorCode）归 server，且不嗅探消息中的 [code] 前缀', async () => {
    // 500 Internal error：服务端可达但处理失败
    mockFetchSequence([jsonResponse(500, { ok: false, error: "Internal error" })])
    const b1 = freshBinding()
    b1.setPath("/x")
    await waitFor(() => !b1.checking.value, 'checking to finish')
    assert.equal(b1.error.value, "server")

    // 400 + 旧式 [not_exists] 文案前缀但无 errorCode：不嗅探文案（路径错误只认 errorCode）
    mockFetchSequence([jsonResponse(400, { ok: false, error: "[not_exists] legacy message" })])
    const b2 = freshBinding()
    b2.setPath("/x")
    await waitFor(() => !b2.checking.value, 'checking to finish')
    assert.equal(b2.error.value, "server")

    // 2xx 非法信封（api-client 抛 500 Invalid API response envelope）
    mockFetchSequence([jsonResponse(200, { foo: 1 })])
    const b3 = freshBinding()
    b3.setPath("/x")
    await waitFor(() => !b3.checking.value, 'checking to finish')
    assert.equal(b3.error.value, "server")
})

test('失败：fetch 原生 reject（断网 / DNS / CORS / abort）→ network', async () => {
    mockFetchSequence([() => Promise.reject(new TypeError("Failed to fetch"))])
    const b = freshBinding()
    b.setPath("/srv/proj")
    await waitFor(() => !b.checking.value, 'checking to finish')
    assert.equal(b.error.value, "network")
    assert.equal(b.result.value, null)
})

test('失败：status 0（apiBaseUrl 未配置）与 502/503/504 网关断连 → network', async () => {
    for (const status of [502, 503, 504]) {
        // 反代错误页常为非 JSON 体：保留 HTTP 状态文案
        mockFetchSequence([new Response("Bad Gateway", { status })])
        const b = freshBinding()
        b.setPath("/srv/proj")
        await waitFor(() => !b.checking.value, `checking to finish (${status})`)
        assert.equal(b.error.value, "network", `HTTP ${status}`)
    }

    // 502 带未知 errorCode 仍属网关断连
    mockFetchSequence([jsonResponse(503, { ok: false, error: "Service Unavailable", errorCode: "upstream_down" })])
    const bGateway = freshBinding()
    bGateway.setPath("/srv/proj")
    await waitFor(() => !bGateway.checking.value, 'checking to finish (503 json)')
    assert.equal(bGateway.error.value, "network")

    // apiBaseUrl 未配置：api-client 在发请求前抛 ApiError(code 0)
    setActivePinia(createPinia())
    const b0 = useWorkspaceBinding({ debounceMs: 0 })
    b0.setPath("/srv/proj")
    await waitFor(() => !b0.checking.value, 'checking to finish (status 0)')
    assert.equal(b0.error.value, "network")
})

test('失败后重新输入合法路径：error 复位为 null，result 正常落地', async () => {
    mockFetchSequence([
        jsonResponse(500, { ok: false, error: "Internal error" }),
        jsonResponse(200, { ok: true, payload: okPayload() }),
    ])
    const b = freshBinding()
    b.setPath("/srv/a")
    await waitFor(() => b.error.value === "server", 'server error')
    b.setPath("/srv/b")
    await waitFor(() => !b.checking.value, 'checking to finish')
    assert.equal(b.error.value, null)
    assert.equal(b.basename.value, "proj")
})

test('ApiError 分类器：toWorkspacePathError 的边界（直接单测）', () => {
    const f = toWorkspacePathError
    assert.equal(f(new TypeError("Failed to fetch")), "network")
    assert.equal(f("not_exists"), "network", "非 ApiError 一律 network（不嗅探任意值）")
    assert.equal(f(new ApiError("API base URL not configured", 0)), "network")
    assert.equal(f(new ApiError("Bad Gateway", 502)), "network")
    assert.equal(f(new ApiError("Service Unavailable", 503, "upstream_down")), "network")
    assert.equal(f(new ApiError("Gateway Timeout", 504)), "network")
    assert.equal(f(new ApiError("Internal error", 500)), "server")
    assert.equal(f(new ApiError("unknown", 400, "some_other_code")), "server")
    assert.equal(f(new ApiError("x", 404)), "server")
    assert.equal(f(new ApiError("x", 400, "not_exists")), "not_exists")
    assert.equal(f(new ApiError("x", 400, "not_dir")), "not_dir")
    assert.equal(f(new ApiError("x", 400, "invalid")), "invalid")
    // 已知路径错误码优先于网关状态码（服务端已明确给出路径级结论）
    assert.equal(f(new ApiError("x", 503, "not_exists")), "not_exists")
})
