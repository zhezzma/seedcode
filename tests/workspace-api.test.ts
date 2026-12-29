import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { createPinia, setActivePinia } from 'pinia'
import { useUiSettingsStore } from '../src/stores/setting.ts'
import * as api from '../src/composables/workspace-api.ts'

const originalFetch = globalThis.fetch
const originalLocalStorage = globalThis.localStorage

test.beforeEach(() => {
    const storage = new Map<string, string>()
    Object.defineProperty(globalThis, 'localStorage', {
        configurable: true,
        value: {
            getItem: (k: string) => storage.get(k) ?? null,
            setItem: (k: string, v: string) => { storage.set(k, v) },
            removeItem: (k: string) => { storage.delete(k) },
            clear: () => storage.clear(),
            key: () => null,
            length: 0,
        },
    })
    setActivePinia(createPinia())
    const settings = useUiSettingsStore()
    settings.apiBaseUrl = 'http://localhost:8088'
    settings.token = 'tk'
})

test.afterEach(() => {
    globalThis.fetch = originalFetch
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: originalLocalStorage })
})

test('fetchTree 拼对路径与查询参数', async () => {
    let captured: { url: string, init?: RequestInit } | null = null
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
        captured = { url, init }
        return new Response(JSON.stringify({ ok: true, payload: { root: '/ws', path: 'src', entries: [] } }), {
            status: 200, headers: { 'content-type': 'application/json' },
        })
    }) as any

    const r = await api.fetchTree('coder', 'src')
    assert.equal(r.path, 'src')
    assert.match(captured!.url, /\/api\/agents\/coder\/workspace\/tree\?path=src$/)
})

test('fetchTree 空 path 不带参数', async () => {
    let captured = ''
    globalThis.fetch = (async (url: string) => {
        captured = url
        return new Response(JSON.stringify({ ok: true, payload: { root: '/ws', path: '', entries: [] } }), { status: 200 })
    }) as any
    await api.fetchTree('coder', '')
    assert.match(captured, /\/workspace\/tree$/)
})

test('fetchDiff: untracked 模式仅传 file', async () => {
    let captured = ''
    globalThis.fetch = (async (url: string) => {
        captured = url
        return new Response(JSON.stringify({ ok: true, payload: { mode: 'untracked', file: 'a', binary: false, truncated: false, diff: '' } }), { status: 200 })
    }) as any
    await api.fetchDiff('coder', { repo: 'r', mode: 'untracked', file: 'a' })
    assert.match(captured, /mode=untracked/)
    assert.match(captured, /file=a/)
})

test('fetchDiff: commit 模式带 ref', async () => {
    let captured = ''
    globalThis.fetch = (async (url: string) => {
        captured = url
        return new Response(JSON.stringify({ ok: true, payload: { mode: 'commit', file: 'a', binary: false, truncated: false, diff: '' } }), { status: 200 })
    }) as any
    await api.fetchDiff('coder', { repo: 'r', mode: 'commit', ref: 'abc123', file: 'a' })
    assert.match(captured, /ref=abc123/)
})

test('fetchCommitFiles 拼对路径', async () => {
    let captured = ''
    globalThis.fetch = (async (url: string) => {
        captured = url
        return new Response(JSON.stringify({ ok: true, payload: { ref: 'sha', files: [] } }), { status: 200 })
    }) as any
    await api.fetchCommitFiles('coder', 'r', 'sha')
    assert.match(captured, /\/repo\/commit\/files\?repo=r&ref=sha/)
})

test('fetchFile 拼 agent-scoped path', async () => {
    let captured = ''
    globalThis.fetch = (async (url: string) => {
        captured = url
        return new Response(JSON.stringify({
            ok: true,
            payload: { path: 'src/a.ts', binary: false, truncated: false, content: 'hello' },
        }), { status: 200 })
    }) as any
    const r = await api.fetchFile('coder', 'src/a.ts')
    assert.equal(r.content, 'hello')
    assert.match(captured, /\/api\/agents\/coder\/workspace\/file\?path=src%2Fa\.ts$/)
})

test('saveFile 发 PUT 带 JSON body', async () => {
    let captured: { url: string, init?: RequestInit } | null = null
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
        captured = { url, init }
        return new Response(JSON.stringify({ ok: true, payload: { path: 'src/a.ts', bytes: 5 } }), { status: 200 })
    }) as any
    const r = await api.saveFile('coder', 'src/a.ts', 'hello')
    assert.equal(r.bytes, 5)
    assert.equal(captured!.init!.method, 'PUT')
    assert.match(String((captured!.init!.headers as any)['content-type']), /application\/json/)
    assert.equal(captured!.init!.body, JSON.stringify({ content: 'hello' }))
    assert.match(captured!.url, /\/api\/agents\/coder\/workspace\/file\?path=src%2Fa\.ts$/)
})

test('saveFile HTTP 错误抛出 WorkspaceApiError 并携带 errorCode', async () => {
    globalThis.fetch = (async () => {
        return new Response(JSON.stringify({ ok: false, error: 'File not found', errorCode: 'not_found' }), { status: 404 })
    }) as any
    await assert.rejects(
        () => api.saveFile('coder', 'nope', 'x'),
        (err: any) => err instanceof api.WorkspaceApiError && err.code === 404 && err.errorCode === 'not_found' && /File not found/.test(err.message),
    )
})

test('readResponse 严格校验信封：非对象 / 裸 JSON / ok!==true 一律抛 500，payload 缺省放行为 undefined', async () => {
    for (const badBody of [
        { root: '/ws', path: '', entries: [] },
        { foo: 1 },
        { ok: 'yes', payload: { root: '/ws', path: '', entries: [] } },
        null,
        [1, 2],
    ]) {
        globalThis.fetch = (async () =>
            new Response(JSON.stringify(badBody), { status: 200, headers: { 'content-type': 'application/json' } })) as any
        await assert.rejects(
            () => api.fetchTree('coder', ''),
            (err: any) => err instanceof api.WorkspaceApiError && err.code === 500,
            JSON.stringify(badBody),
        )
    }

    globalThis.fetch = (async () =>
        new Response(JSON.stringify({ ok: false, error: 'bad repo', code: 400, errorCode: 'not_a_git_repo' }), { status: 200 })) as any
    await assert.rejects(
        () => api.fetchStatus('coder', 'r1'),
        (err: any) => err instanceof api.WorkspaceApiError && err.code === 400 && err.errorCode === 'not_a_git_repo' && err.message === 'bad repo',
    )
})

test('readResponse 放行合法空载荷 { ok: true }：返回 undefined 不抛错（方案 B）', async () => {
    // 无返回值端点只回 { ok: true }：严格信封下 payload 允许缺省，不得报 Invalid API response envelope
    globalThis.fetch = (async () =>
        new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } })) as any

    const viaGet = await api.fetchTree('coder', '')
    assert.equal(viaGet, undefined)

    // 各 HTTP method 共用 readResponse：delete / put / post 同样放行
    assert.equal(await api.deleteFile('coder', 'a.txt'), undefined)
    assert.equal(await api.saveFile('coder', 'a.txt', 'x'), undefined)
    assert.equal(await api.renameEntry('coder', 'a.txt', 'b.txt'), undefined)

    // payload 显式为 null 仍原样返回（与缺省 → undefined 区分，行为不变）
    globalThis.fetch = (async () =>
        new Response(JSON.stringify({ ok: true, payload: null }), { status: 200 })) as any
    assert.equal(await api.fetchTree('coder', ''), null)
})

test('fetchAgentTree 拼 agent-tree 路径', async () => {
    let captured = ''
    globalThis.fetch = (async (url: string) => {
        captured = url
        return new Response(JSON.stringify({ ok: true, payload: { root: '/agent', path: '', entries: [] } }), { status: 200 })
    }) as any
    await api.fetchAgentTree('coder', '')
    assert.match(captured, /\/api\/agents\/coder\/workspace\/agent-tree$/)
})

test('fetchAgentFile 拼 agent-file 路径', async () => {
    let captured = ''
    globalThis.fetch = (async (url: string) => {
        captured = url
        return new Response(JSON.stringify({
            ok: true,
            payload: { path: 'AGENTS.md', binary: false, truncated: false, content: '# x' },
        }), { status: 200 })
    }) as any
    const r = await api.fetchAgentFile('coder', 'AGENTS.md')
    assert.equal(r.content, '# x')
    assert.match(captured, /\/agent-file\?path=AGENTS\.md$/)
})

test('saveAgentFile 发 PUT 到 agent-file', async () => {
    let captured: { url: string, init?: RequestInit } | null = null
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
        captured = { url, init }
        return new Response(JSON.stringify({ ok: true, payload: { path: 'AGENTS.md', bytes: 3 } }), { status: 200 })
    }) as any
    const r = await api.saveAgentFile('coder', 'AGENTS.md', '# x')
    assert.equal(r.bytes, 3)
    assert.equal(captured!.init!.method, 'PUT')
    assert.match(captured!.url, /\/agent-file\?path=AGENTS\.md$/)
})

test('fetchFileVersions: untracked 仅传 file', async () => {
    let captured = ''
    globalThis.fetch = (async (url: string) => {
        captured = url
        return new Response(JSON.stringify({
            ok: true,
            payload: { mode: 'untracked', file: 'a', binary: false, truncated: false, before: null, after: 'x' },
        }), { status: 200 })
    }) as any
    const r = await api.fetchFileVersions('coder', { repo: 'r', mode: 'untracked', file: 'a' })
    assert.equal(r.before, null)
    assert.equal(r.after, 'x')
    assert.match(captured, /\/repo\/file-versions\?/)
    assert.match(captured, /mode=untracked/)
    assert.match(captured, /file=a/)
})

test('fetchFileVersions: commit 模式带 ref', async () => {
    let captured = ''
    globalThis.fetch = (async (url: string) => {
        captured = url
        return new Response(JSON.stringify({
            ok: true,
            payload: { mode: 'commit', file: 'a', binary: false, truncated: false, before: '1', after: '2' },
        }), { status: 200 })
    }) as any
    await api.fetchFileVersions('coder', { repo: 'r', mode: 'commit', ref: 'abc123', file: 'a' })
    assert.match(captured, /ref=abc123/)
})

test('stageFiles: 不传 files 时不带 body', async () => {
    let captured: { url: string, init?: RequestInit } | null = null
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
        captured = { url, init }
        return new Response(JSON.stringify({ ok: true, payload: { ok: true } }), { status: 200 })
    }) as any
    await api.stageFiles('coder', 'r')
    assert.match(captured!.url, /\/repo\/stage\?repo=r/)
    assert.equal(captured!.init!.method, 'POST')
    assert.equal(captured!.init!.body, undefined)
})

test('stageFiles: 传 files 时 POST {files}', async () => {
    let captured: { url: string, init?: RequestInit } | null = null
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
        captured = { url, init }
        return new Response(JSON.stringify({ ok: true, payload: { ok: true } }), { status: 200 })
    }) as any
    await api.stageFiles('coder', 'r', ['a.ts', 'b.ts'])
    assert.equal(captured!.init!.body, JSON.stringify({ files: ['a.ts', 'b.ts'] }))
})

test('unstageFiles / discardFiles: 同 stageFiles 形态', async () => {
    let urls: string[] = []
    globalThis.fetch = (async (url: string) => {
        urls.push(url)
        return new Response(JSON.stringify({ ok: true, payload: { ok: true } }), { status: 200 })
    }) as any
    await api.unstageFiles('coder', 'r')
    await api.discardFiles('coder', 'r', ['x'])
    assert.match(urls[0], /\/repo\/unstage\?repo=r/)
    assert.match(urls[1], /\/repo\/discard\?repo=r/)
})

test('commitChanges: POST 带 message body, 返回 head', async () => {
    let captured: { url: string, init?: RequestInit } | null = null
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
        captured = { url, init }
        return new Response(JSON.stringify({ ok: true, payload: { ok: true, head: 'abc1234', output: '[main abc1234] msg' } }), { status: 200 })
    }) as any
    const r = await api.commitChanges('coder', 'r', 'fix: x')
    assert.equal(r.head, 'abc1234')
    assert.equal(captured!.init!.method, 'POST')
    assert.equal(captured!.init!.body, JSON.stringify({ message: 'fix: x' }))
    assert.match(captured!.url, /\/repo\/commit\?repo=r/)
})

test('fetchRawFile: 默认 / workspace scope 走 /raw', async () => {
    let captured = ''
    globalThis.fetch = (async (url: string) => {
        captured = url
        return new Response(new Blob(['x'], { type: 'image/png' }), { status: 200 })
    }) as any
    const blob = await api.fetchRawFile('coder', 'a.png')
    assert.ok(blob instanceof Blob)
    assert.match(captured, /\/api\/agents\/coder\/workspace\/raw\?path=a\.png$/)
})

test('fetchRawFile: agent scope 走 /agent-raw', async () => {
    let captured = ''
    globalThis.fetch = (async (url: string) => {
        captured = url
        return new Response(new Blob(['x'], { type: 'image/png' }), { status: 200 })
    }) as any
    await api.fetchRawFile('coder', 'a.png', 'agent')
    assert.match(captured, /\/api\/agents\/coder\/workspace\/agent-raw\?path=a\.png$/)
})

test('fetchRawFile: absolute scope 走 /api/files/raw 且带 auth', async () => {
    let captured: { url: string, init?: RequestInit } | null = null
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
        captured = { url, init }
        return new Response(new Blob(['x'], { type: 'image/png' }), { status: 200 })
    }) as any
    await api.fetchRawFile('coder', '/tmp/pics/a.png', 'absolute')
    assert.match(captured!.url, /\/api\/files\/raw\?path=%2Ftmp%2Fpics%2Fa\.png$/)
    assert.equal((captured!.init!.headers as Record<string, string>)['Authorization'], 'Bearer tk')
})

test('fetchRawFile: absolute + /assets/ 前缀走公开静态端点，不带 auth', async () => {
    // image-gen 等工具结果里返回的是 /assets URL（服务端公开静态端点）而非文件系统路径，
    // /api/files/raw 只认真实绝对路径（existsSync 查盘），直接拼公开端点访问。
    let captured: { url: string, init?: RequestInit } | null = null
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
        captured = { url, init }
        return new Response(new Blob(['x'], { type: 'image/png' }), { status: 200 })
    }) as any
    await api.fetchRawFile(
        'coder',
        '/assets/images/session/01a04b48-13ca-79bd-9be7-1375e7b2d4bd/image-x.png',
        'absolute',
    )
    assert.match(
        captured!.url,
        /^http:\/\/localhost:8088\/assets\/images\/session\/01a04b48-13ca-79bd-9be7-1375e7b2d4bd\/image-x\.png$/,
    )
    const headers = captured!.init?.headers as Record<string, string> | undefined
    // headers 严格 undefined：/assets 分支不发任何自定义头（auth 哈希为 {} 也不算过）。
    assert.equal(headers, undefined)
    assert.ok(!headers?.['Authorization'])
})

test('downloadToFile: workspace / agent / absolute scope 拼对端点与鉴权头', async () => {
    const captured: Array<{ url: string; headers: Record<string, string> | undefined }> = []
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
        captured.push({ url, headers: init?.headers as Record<string, string> | undefined })
        // 返回非 2xx 在 saveUrlToSystemFile 入口即退出（不触碰浏览器 DOM/setTimeout），
        // 同时验证 downloadToFile → rawRequestTarget 的 URL 与鉴权头构造。
        return new Response(JSON.stringify({ ok: false, error: 'probe' }), { status: 404 })
    }) as any

    await assert.rejects(() => api.downloadToFile('coder', 'a.zip', 'a.zip'), /probe/)
    await assert.rejects(() => api.downloadToFile('coder', 'a.zip', 'a.zip', 'agent'), /probe/)
    await assert.rejects(() => api.downloadToFile('coder', '/tmp/pics/a.zip', 'a.zip', 'absolute'), /probe/)

    assert.match(captured[0].url, /\/api\/agents\/coder\/workspace\/download\?path=a\.zip$/)
    assert.equal(captured[0].headers?.['Authorization'], 'Bearer tk')
    assert.match(captured[1].url, /\/api\/agents\/coder\/workspace\/agent-download\?path=a\.zip$/)
    assert.equal(captured[1].headers?.['Authorization'], 'Bearer tk')
    assert.match(captured[2].url, /\/api\/files\/download\?path=%2Ftmp%2Fpics%2Fa\.zip$/)
    assert.equal(captured[2].headers?.['Authorization'], 'Bearer tk')
})

test('downloadToFile: absolute + /assets/ 前缀直连公开静态端点，不带 auth', async () => {
    // 与 fetchRawFile 同构：/assets URL 不是文件系统路径，/api/files/download 只认
    // 真实绝对路径，直接拼公开端点访问（无需 auth）。
    let captured: { url: string; init?: RequestInit } | null = null
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
        captured = { url, init }
        return new Response(JSON.stringify({ ok: false, error: 'probe' }), { status: 404 })
    }) as any
    await assert.rejects(
        () => api.downloadToFile(
            'coder',
            '/assets/images/session/01a04b48-13ca-79bd-9be7-1375e7b2d4bd/image-x.png',
            'image-x.png',
            'absolute',
        ),
        /probe/,
    )
    assert.match(
        captured!.url,
        /^http:\/\/localhost:8088\/assets\/images\/session\/01a04b48-13ca-79bd-9be7-1375e7b2d4bd\/image-x\.png$/,
    )
    const headers = captured!.init?.headers as Record<string, string> | undefined
    assert.equal(headers, undefined)
    assert.ok(!headers?.['Authorization'])
})

test('downloadToFile: 非 2xx 解析 {error} 抛出错误；fetchRawFile 非 2xx 抛 WorkspaceApiError', async () => {
    globalThis.fetch = (async () => {
        return new Response(JSON.stringify({ ok: false, error: 'File does not exist' }), { status: 404 })
    }) as any
    await assert.rejects(
        () => api.downloadToFile('coder', '/tmp/nope.bin', 'nope.bin', 'absolute'),
        (err: any) => /File does not exist/.test(err.message),
    )
    await assert.rejects(
        () => api.fetchRawFile('coder', '/tmp/nope.png', 'absolute'),
        (err: any) => err.name === 'WorkspaceApiError' && err.code === 404 && /File does not exist/.test(err.message),
    )
})

test('fetchRawFile: maxBytes 预检——content-length 超限抛 413 不拉 body，未超/缺头放行', async () => {
    // 服务端流式响应都带 content-length；预检避免大文件整段 blob() 进 WebView 内存
    globalThis.fetch = (async () =>
        new Response(new Blob(['x'], { type: 'video/mp4' }), {
            status: 200,
            headers: { 'content-length': String(65 * 1024 * 1024) },
        })) as any
    await assert.rejects(
        () => api.fetchRawFile('coder', 'big.mp4', 'workspace', undefined, { maxBytes: 64 * 1024 * 1024 }),
        /文件过大/,
    )

    // 未超限正常返回 blob
    globalThis.fetch = (async () =>
        new Response(new Blob(['x'], { type: 'video/mp4' }), {
            status: 200,
            headers: { 'content-length': '1' },
        })) as any
    const ok = await api.fetchRawFile('coder', 's.mp4', 'workspace', undefined, { maxBytes: 64 * 1024 * 1024 })
    assert.ok(ok instanceof Blob)

    // content-length 缺失且未超限：流式读取并组装 Blob
    globalThis.fetch = (async () =>
        new Response(new Blob(['x'], { type: 'video/mp4' }), { status: 200 })) as any
    const fallback = await api.fetchRawFile('coder', 's.mp4', 'workspace', undefined, { maxBytes: 64 * 1024 * 1024 })
    assert.ok(fallback instanceof Blob)
    assert.equal(fallback.size, 1)

    // content-length 缺失但流式实际字节超限：中途 cancel reader 并抛 413 防 OOM
    let cancelled = false
    let emitted = 0
    globalThis.fetch = (async () => {
        const stream = new ReadableStream<Uint8Array>({
            pull(controller) {
                emitted++
                controller.enqueue(new Uint8Array(6))
                if (emitted >= 5) controller.close()
            },
            cancel() { cancelled = true },
        })
        return new Response(stream, { status: 200, headers: { 'content-type': 'video/mp4' } })
    }) as any
    await assert.rejects(
        () => api.fetchRawFile('coder', 'stream-big.mp4', 'workspace', undefined, { maxBytes: 10 }),
        (err: any) => err.name === 'WorkspaceApiError' && err.code === 413 && /文件过大/.test(err.message),
    )
    assert.equal(cancelled, true, '流式超限时必须 cancel reader 立即止损')
    assert.ok(emitted < 5, '流式超限后不得继续拉取后续分块')

    // 空串 / 非法 Content-Length（如 '' / 'abc' / '-5'）不得绕过 maxBytes 流式限流，且能安全跳过空分块
    for (const invalidHeader of ['', '   ', 'abc', '-5', '12.5']) {
        let invalidCancelled = false
        globalThis.fetch = (async () => {
            let step = 0
            const stream = new ReadableStream<Uint8Array>({
                pull(controller) {
                    step++
                    if (step === 1) {
                        controller.enqueue(new Uint8Array(0))
                        return
                    }
                    controller.enqueue(new Uint8Array(6))
                    if (step >= 5) controller.close()
                },
                cancel() { invalidCancelled = true },
            })
            return new Response(stream, {
                status: 200,
                headers: { 'content-type': 'video/mp4', 'content-length': invalidHeader },
            })
        }) as any
        await assert.rejects(
            () => api.fetchRawFile('coder', 'bad-cl.mp4', 'workspace', undefined, { maxBytes: 10 }),
            (err: any) => err.name === 'WorkspaceApiError' && err.code === 413 && /文件过大/.test(err.message),
            `invalid content-length "${invalidHeader}" must still enforce maxBytes`,
        )
        assert.equal(invalidCancelled, true, `invalid content-length "${invalidHeader}" must cancel stream reader`)
    }
})

test('fetchRawFile: 有合法且未超限的 content-length 时同样累计实际字节——实收超 64MiB 上限即 cancel + 413（解压 / 转码后长度头不可信）', async () => {
    // 长度头声明 10 字节（未超 maxBytes=20），但流式实际吐出 6×50=300 字节：必须在第 4 块（24>20）就止损
    // （ReadableStream 默认会预拉一块，阈值留足余量）
    let cancelled = false
    let emitted = 0
    globalThis.fetch = (async () => {
        const stream = new ReadableStream<Uint8Array>({
            pull(controller) {
                emitted++
                controller.enqueue(new Uint8Array(6))
                if (emitted >= 50) controller.close()
            },
            cancel() { cancelled = true },
        })
        return new Response(stream, { status: 200, headers: { 'content-type': 'application/pdf', 'content-length': '10' } })
    }) as any
    await assert.rejects(
        () => api.fetchRawFile('coder', 'lied.pdf', 'workspace', undefined, { maxBytes: 20 }),
        (err: any) => err.name === 'WorkspaceApiError' && err.code === 413 && /文件过大/.test(err.message),
        'a plausible content-length must not bypass the actual byte count',
    )
    assert.equal(cancelled, true, 'stream reader must be cancelled as soon as actual bytes exceed maxBytes')
    assert.ok(emitted < 10, `no further chunks may be pulled after the limit (pulled ${emitted})`)

    // 长度头与实际一致且未超限：正常组装 Blob，类型保留
    globalThis.fetch = (async () =>
        new Response(new Blob([new Uint8Array(12)], { type: 'application/pdf' }), { status: 200, headers: { 'content-length': '12' } })) as any
    const blob = await api.fetchRawFile('coder', 'honest.pdf', 'workspace', undefined, { maxBytes: 20 })
    assert.ok(blob instanceof Blob)
    assert.equal(blob.size, 12)
    assert.equal(blob.type, 'application/pdf')
})

test('uploadFile: POST multipart 到 /upload，parentPath 进 query，含 file 字段', async () => {
    let captured: { url: string, init?: RequestInit } | null = null
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
        captured = { url, init }
        return new Response(JSON.stringify({ ok: true, payload: { path: 'a.png', bytes: 3 } }), { status: 200 })
    }) as any
    const file = new File(['png'], 'a.png', { type: 'image/png' })
    const r = await api.uploadFile('coder', 'sub', file)
    assert.equal(r.bytes, 3)
    assert.equal(captured!.init!.method, 'POST')
    assert.match(captured!.url, /\/api\/agents\/coder\/workspace\/upload\?path=sub$/)
    const form = captured!.init!.body as FormData
    assert.ok(form instanceof FormData, 'body must be FormData')
    assert.ok(form.has('file'), 'FormData must contain file field')
})

test('fetchStatus 拼 repo 参数，refresh 可选透传', async () => {
    let captured: { url: string } | null = null
    globalThis.fetch = (async (url: string) => {
        captured = { url: String(url) }
        return new Response(JSON.stringify({
            ok: true,
            payload: { branch: null, upstream: null, head: null, ahead: 0, behind: 0, staged: [], unstaged: [], untracked: [] },
        }), { status: 200 })
    }) as any

    await api.fetchStatus('coder', 'r1')
    assert.match(captured!.url, /\/workspace\/repo\/status\?repo=r1$/)

    await api.fetchStatus('coder', 'r1', { refresh: true })
    assert.match(captured!.url, /\/workspace\/repo\/status\?repo=r1&refresh=1$/, 'refresh=1 才能让服务端 fetch upstream 刷 behind')
})

test('mediaKindFromPath: 图片扩展名 → image', () => {
    for (const p of ['a.png', 'a.jpg', 'a.jpeg', 'a.gif', 'a.webp', 'a.bmp', 'a.ico']) {
        assert.equal(api.mediaKindFromPath(p), 'image', p)
    }
    // 大小写不敏感
    assert.equal(api.mediaKindFromPath('A.PNG'), 'image')
    assert.equal(api.mediaKindFromPath('A.MOV'), 'video')
})

test('mediaKindFromPath: 音频扩展名 → audio', () => {
    for (const p of ['a.mp3', 'a.wav', 'a.ogg', 'a.oga', 'a.opus', 'a.m4a', 'a.aac', 'a.flac', 'a.weba']) {
        assert.equal(api.mediaKindFromPath(p), 'audio', p)
    }
})

test('mediaKindFromPath: 视频扩展名 → video', () => {
    for (const p of ['a.mp4', 'a.m4v', 'a.webm', 'a.ogv', 'a.mov', 'a.mkv', 'a.3gp', 'a.3g2']) {
        assert.equal(api.mediaKindFromPath(p), 'video', p)
    }
})

test('mediaKindFromPath: PDF 扩展名 → pdf（大小写不敏感、剥 query/hash；其它文档格式不在名单）', () => {
    assert.equal(api.mediaKindFromPath('manual.pdf'), 'pdf')
    assert.equal(api.mediaKindFromPath('MANUAL.PDF'), 'pdf')
    assert.equal(api.mediaKindFromPath('/assets/x/ref/doc.pdf?v=2'), 'pdf')
    assert.equal(api.mediaKindFromPath('C:\\data\\ref\\doc.pdf'), 'pdf')
    // 其它 office / 电子书格式仍不可预览；伪装末段不命中
    for (const p of ['a.docx', 'a.epub', 'a.pdf.txt', 'evil.html?.pdf']) {
        assert.equal(api.mediaKindFromPath(p), null, p)
    }
})

test('mediaKindFromPath: 非媒体 / 伪装扩展名 → null', () => {
    // SVG 仍在名单外（防同源脚本）；avi 等容器不在白名单
    for (const p of ['a.txt', 'a.md', 'a.html', 'a.svg', 'a.avi', 'a.png.txt', 'noext', 'a.']) {
        assert.equal(api.mediaKindFromPath(p), null, p)
    }
})

test('isBinaryExt: 媒体三类 + 常见二进制格式全命中（openDiff 分流的判定源）', () => {
    // 可预览媒体四类（mediaKindFromPath 同步清单，大小写不敏感）：PDF 已从 BINARY_EXTS
    // 移到媒体清单，但仍是二进制（openDiff 工作区模式照旧改开预览，不进 git 二进制占位 diff）
    for (const p of ['a.png', 'b.JPG', 'c.mp3', 'd.webm', 'e.ico', 'f.flac', 'manual.pdf', 'SPEC.PDF']) {
        assert.equal(api.isBinaryExt(p), true, p)
    }
    // 压缩包/安装包、文档、字体、可执行、数据库、keystore、3D 资源、ML 权重
    for (const p of [
        'x.zip', 'dist.tar.gz', 'app.apk', 'report.docx', 'font.woff2',
        'bin.exe', 'lib.so', 'cache.sqlite', 'data.parquet', 'release.keystore',
        'cert.p12', 'model.glb', 'icon.tiff', 'weights.safetensors', 'train.ckpt',
    ]) {
        assert.equal(api.isBinaryExt(p), true, p)
    }
    // pdf 不再列入 BINARY_EXTS（由媒体清单判定，与 png/mp4 同等待遇）
    assert.equal(api.BINARY_EXTS.has('pdf'), false)
})

test('isBinaryExt: 文本格式（刻意排除项）与无扩展名不误判', () => {
    // svg/gltf 是文本格式；pem/crt 常为文本；无扩展名（Makefile）与 dotfile 按文本对待；
    // obj（Wavefront）/out（作业日志）有常见文本语义，刻意不在清单（误伤文本会丢 diff）
    for (const p of ['a.ts', 'v.vue', 'icon.svg', 'scene.gltf', 'cert.pem', 'server.crt',
        'data.json', 'README.md', 'Makefile', '.gitignore', 'plain.txt', 'mesh.obj', 'slurm-123.out']) {
        assert.equal(api.isBinaryExt(p), false, p)
    }
})

test('isBinaryExt: 先剥 query/hash 再取扩展名（同 mediaKindFromPath 策略）', () => {
    assert.equal(api.isBinaryExt('shot.png?v=2&t=3'), true)
    assert.equal(api.isBinaryExt('evil.html?.png'), false)
})

test('fetchRawFile: 透传 AbortSignal 给 fetch（切文件/卸载时中止下载防泄露）', async () => {
    // 调用方（WorkspaceFileView）在切文件/卸载时 abort，阻止媒体下载完成后
    // 创建无人 revoke 的 objectURL。三个 scope 分支都要把 signal 交给 fetch。
    const signals: (AbortSignal | undefined)[] = []
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
        signals.push(init?.signal)
        return new Response(new Blob(['x'], { type: 'image/png' }), { status: 200 })
    }) as any
    const ctrl = new AbortController()
    await api.fetchRawFile('coder', 'a.png', 'workspace', ctrl.signal)
    await api.fetchRawFile('coder', 'a.png', 'agent', ctrl.signal)
    await api.fetchRawFile('coder', '/tmp/a.png', 'absolute', ctrl.signal)
    await api.fetchRawFile('coder', '/assets/x.png', 'absolute', ctrl.signal)
    assert.equal(signals.length, 4)
    for (const s of signals) assert.equal(s, ctrl.signal, '每个分支都必须透传同一个 signal')
})

test('fetchAbsoluteTree 打到 /api/files/tree 并编码绝对路径', async () => {
    let captured: { url: string, init?: RequestInit } | null = null
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
        captured = { url, init }
        return new Response(JSON.stringify({ ok: true, payload: { root: '/ro ot', path: '/ro ot', entries: [] } }), {
            status: 200, headers: { 'content-type': 'application/json' },
        })
    }) as any

    const r = await api.fetchAbsoluteTree('/ro ot')
    assert.equal(r.path, '/ro ot')
    // 空格必须走 encodeURIComponent；端点是 files 路由族（无 agent 前缀）
    assert.match(captured!.url, /\/api\/files\/tree\?path=%2Fro%20ot$/)
})

test('api-client 契约：ApiError 携带 errorCode；严格 ok===true 信封且 payload 允许缺省，不回退裸 body', () => {
    const src = readFileSync(path.resolve(import.meta.dirname, '../src/composables/api-client.ts'), 'utf8')
    assert.match(src, /readonly errorCode\?: string/)
    assert.match(src, /body\?\.errorCode/)
    // 放行条件只看 ok === true：不得再以 'payload' in body / payload !== undefined 把 { ok: true } 判为非法信封
    assert.match(src, /if \(body && typeof body === 'object' && body\.ok === true\) \{\s*return body\.payload as T\s*\}/)
    assert.doesNotMatch(src, /'payload' in body/, 'absent payload ({ ok: true }) must resolve to undefined, not be rejected')
    assert.doesNotMatch(src, /\n\s*return body\s*\n/, 'api-client must not fall back to returning bare JSON body')
    // 行为级回归（真实 apiGet + mock fetch，esbuild 打桩）见 tests/api-client-envelope.test.ts
})

test('useWorkspaceBinding 契约：ApiError 按 errorCode / 网关状态码分类为 server 与 network，无 forbidden_data_dir 与 [code] 文案嗅探', () => {
    const src = readFileSync(path.resolve(import.meta.dirname, '../src/composables/useWorkspaceBinding.ts'), 'utf8')
    const bindingUtilSrc = readFileSync(path.resolve(import.meta.dirname, '../src/utils/workspace-binding.ts'), 'utf8')
    assert.match(src, /import \{ ApiError, apiGet \} from "\.\/api-client"/)
    assert.match(bindingUtilSrc, /export type WorkspacePathError = "not_exists" \| "not_dir" \| "invalid" \| "server" \| "network"/)
    assert.match(src, /error\.value = toWorkspacePathError\(e\)/)
    assert.match(src, /if \(!\(e instanceof ApiError\)\) return "network"/)
    assert.match(src, /GATEWAY_STATUS_CODES = new Set\(\[0, 502, 503, 504\]\)/)
    assert.match(src, /if \(GATEWAY_STATUS_CODES\.has\(e\.code\)\) return "network"/) 
    assert.match(src, /return "server"/)
    assert.doesNotMatch(src, /forbidden_data_dir/)
    assert.doesNotMatch(src, /msg\.includes\(/)
    // 行为级回归（真实 useWorkspaceBinding + api-client，esbuild 打桩）见 tests/workspace-binding-state.test.ts
})

test('viewer saves send expected absolute source path, while other callers need no expected path', async () => {
    const bodies: unknown[] = []
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body)))
        return new Response(JSON.stringify({ ok: true, payload: { path: 'a.ts', bytes: 1 } }), { status: 200 })
    }) as any
    await api.saveFile('coder', 'nested/a.ts', 'x', 'D:\\old\\nested\\a.ts')
    await api.saveAgentFile('coder', 'a.ts', 'x', 'D:\\agent\\a.ts')
    await api.saveFile('coder', 'a.ts', 'x')
    assert.deepEqual(bodies, [
        { content: 'x', expectedSourcePath: 'D:\\old\\nested\\a.ts' },
        { content: 'x', expectedSourcePath: 'D:\\agent\\a.ts' },
        { content: 'x' },
    ])
})

test('related directory scope is preserved on all workspace file request types', async () => {
    const requests: URL[] = []
    globalThis.fetch = (async (url: string) => {
        requests.push(new URL(url))
        return new Response(JSON.stringify({ok:true,payload:{path:'a.txt',entries:[]}}), {status:200})
    }) as any
    await api.fetchTree('coder','','root-a')
    await api.fetchFile('coder','a.txt','root-a')
    await api.saveFile('coder','a.txt','edited','D:/root/a.txt','root-a')
    await api.createFile('coder','a.txt','new','root-a')
    await api.createDir('coder','sub','root-a')
    await api.deleteFile('coder','a.txt','root-a')
    await api.deleteDir('coder','sub','root-a')
    await api.renameEntry('coder','a.txt','b.txt','root-a')
    await api.uploadFile('coder','',new File(['file'],'a.txt'),'root-a')
    await api.fetchRawFile('coder','a.txt','workspace',undefined,{directoryId:'root-a'})
    assert.equal(requests.length,10)
    assert.ok(requests.every(url=>url.pathname.startsWith('/api/agents/coder/workspace/') && url.searchParams.get('directoryId')==='root-a'))
    await api.fetchTree('coder','')
    assert.equal(requests.at(-1)!.searchParams.has('directoryId'),false)
})
