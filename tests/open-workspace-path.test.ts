import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createPinia, setActivePinia } from 'pinia'
import { useUiSettingsStore } from '../src/stores/setting.ts'
import { useWorkspaceViewer } from '../src/composables/useWorkspaceViewer.ts'
import { useConfirm } from '../src/composables/useConfirm.ts'
import {
    clearWorkspacePathCaches,
    normalizeWorkspaceInputPath,
    openWorkspacePathWithDiff,
} from '../src/composables/open-workspace-path.ts'

const originalFetch = globalThis.fetch
const originalLocalStorage = globalThis.localStorage

function jsonResponse(payload: unknown): Response {
    return new Response(JSON.stringify({ ok: true, payload }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
    })
}

function deferred<T>() {
    let resolveFn!: (v: T) => void
    let rejectFn!: (err: unknown) => void
    const promise = new Promise<T>((res, rej) => {
        resolveFn = res
        rejectFn = rej
    })
    return { promise, resolve: resolveFn, reject: rejectFn }
}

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

    clearWorkspacePathCaches()
    useConfirm().cancel()
    useWorkspaceViewer().close()
})

test.afterEach(() => {
    globalThis.fetch = originalFetch
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: originalLocalStorage })
    clearWorkspacePathCaches()
    useConfirm().cancel()
    useWorkspaceViewer().close()
})

// ─── D9(c): 入口路径规范化与 !agentId 处理 ─────────────────────────────

test('D9(c): normalizeWorkspaceInputPath 剥离前导 ./ / .\\ 并保留绝对路径、/assets 与 dotfile', () => {
    assert.equal(normalizeWorkspaceInputPath('./src/a.ts'), 'src/a.ts')
    assert.equal(normalizeWorkspaceInputPath('.\\src\\a.ts'), 'src/a.ts')
    assert.equal(normalizeWorkspaceInputPath('  ././src/a.ts  '), 'src/a.ts')
    assert.equal(normalizeWorkspaceInputPath('.env'), '.env')
    assert.equal(normalizeWorkspaceInputPath('../outside.ts'), '../outside.ts')
    assert.equal(normalizeWorkspaceInputPath('/assets/s1/img.png'), '/assets/s1/img.png')
    assert.equal(normalizeWorkspaceInputPath('D:\\ws\\src\\a.ts'), 'D:/ws/src/a.ts')
    assert.equal(normalizeWorkspaceInputPath('/home/u/ws/a.ts'), '/home/u/ws/a.ts')
    assert.equal(normalizeWorkspaceInputPath('   '), '')
    assert.equal(normalizeWorkspaceInputPath('./'), '')
})

test('D9(c): 传入 ./src/a.ts 规范化后可正确命中仓库并打开 diff', async () => {
    globalThis.fetch = (async (url: string) => {
        if (url.includes('/workspace/tree')) return jsonResponse({ root: '/ws', path: '', entries: [] })
        if (url.includes('/workspace/repos')) return jsonResponse({ repos: [{ path: '.' }] })
        if (url.includes('/workspace/repo/status')) {
            return jsonResponse({
                branch: 'main', upstream: null, head: 'abc', ahead: 0, behind: 0,
                staged: [],
                unstaged: [{ path: 'src/a.ts', status: 'M' }],
                untracked: [],
            })
        }
        throw new Error(`unexpected url: ${url}`)
    }) as typeof fetch

    const viewer = useWorkspaceViewer()
    await openWorkspacePathWithDiff('./src/a.ts', () => 'agent-1', viewer)
    assert.deepEqual(viewer.current.value, {
        type: 'diff',
        repo: '.',
        mode: 'unstaged',
        file: 'src/a.ts',
        ref: undefined,
    })
})

test('D9(c): !agentId 时相对路径不误喂 openAbsolute，绝对路径与 /assets 正常走 openAbsolute', async () => {
    let fetchCalls = 0
    globalThis.fetch = (async () => {
        fetchCalls++
        throw new Error('should not fetch without agentId')
    }) as typeof fetch

    const viewer = useWorkspaceViewer()

    await openWorkspacePathWithDiff('./src/a.ts', () => '', viewer)
    assert.equal(viewer.current.value, null, '无 agentId 时相对路径不得调用 openAbsolute')
    assert.equal(fetchCalls, 0)

    await openWorkspacePathWithDiff('/tmp/readme.md', () => '', viewer)
    assert.deepEqual(viewer.current.value, { type: 'absolute', path: '/tmp/readme.md' })

    await openWorkspacePathWithDiff('/assets/s1/pic.png', () => '', viewer)
    assert.deepEqual(viewer.current.value, { type: 'absolute', path: '/assets/s1/pic.png' })
    assert.equal(fetchCalls, 0)
})

// ─── D9(b): 工作区内文件（!repo 或 !mode）走 openFile(wsRel) ───────────

test('D9(b): 工作区内文件无所属 git 仓（!repo）时调用 openFile(wsRel) 而非 openAbsolute', async () => {
    globalThis.fetch = (async (url: string) => {
        if (url.includes('/workspace/tree')) return jsonResponse({ root: '/ws', path: '', entries: [] })
        if (url.includes('/workspace/repos')) return jsonResponse({ repos: [] })
        throw new Error(`unexpected url: ${url}`)
    }) as typeof fetch

    const viewer = useWorkspaceViewer()
    // 即使传入的是工作区内的绝对路径，也应归一为 workspace 相对路径并走 openFile
    await openWorkspacePathWithDiff('/ws/docs/notes.md', () => 'agent-1', viewer)
    assert.deepEqual(viewer.current.value, { type: 'file', path: 'docs/notes.md' })
})

test('D9(b): 工作区内干净文件（!mode）时调用 openFile(wsRel) 以保持 workspace scope 触发保存后 git 刷新', async () => {
    globalThis.fetch = (async (url: string) => {
        if (url.includes('/workspace/tree')) return jsonResponse({ root: '/ws', path: '', entries: [] })
        if (url.includes('/workspace/repos')) return jsonResponse({ repos: [{ path: '.' }] })
        if (url.includes('/workspace/repo/status')) {
            return jsonResponse({
                branch: 'main', upstream: null, head: 'abc', ahead: 0, behind: 0,
                staged: [], unstaged: [], untracked: [],
            })
        }
        throw new Error(`unexpected url: ${url}`)
    }) as typeof fetch

    const viewer = useWorkspaceViewer()
    await openWorkspacePathWithDiff('./src/clean.ts', () => 'agent-1', viewer)
    assert.deepEqual(viewer.current.value, { type: 'file', path: 'src/clean.ts' })
})

test('D9(b): 工作区外绝对路径与 ../ 越界路径仍走 openAbsolute', async () => {
    globalThis.fetch = (async (url: string) => {
        if (url.includes('/workspace/tree')) return jsonResponse({ root: '/ws', path: '', entries: [] })
        if (url.includes('/workspace/repos')) return jsonResponse({ repos: [{ path: '.' }] })
        throw new Error(`unexpected url: ${url}`)
    }) as typeof fetch

    const viewer = useWorkspaceViewer()
    await openWorkspacePathWithDiff('/etc/hosts', () => 'agent-1', viewer)
    assert.deepEqual(viewer.current.value, { type: 'absolute', path: '/etc/hosts' })

    await openWorkspacePathWithDiff('../outside.txt', () => 'agent-1', viewer)
    assert.deepEqual(viewer.current.value, { type: 'absolute', path: '/ws/../outside.txt' })
})

// ─── D9(a): 并发点击 seq 守卫（后发起者胜） ───────────────────────────

test('D9(a): 并发点击乱序返回时由 openSeq 拦截旧请求，不得覆写后点击的文件', async () => {
    const statusARequested = deferred<void>()
    const slowStatusA = deferred<Response>()
    const fastStatusB = deferred<Response>()

    globalThis.fetch = (async (url: string) => {
        if (url.includes('/workspace/tree')) return jsonResponse({ root: '/ws', path: '', entries: [] })
        if (url.includes('/workspace/repos')) {
            return jsonResponse({ repos: [{ path: 'repoA' }, { path: 'repoB' }] })
        }
        if (url.includes('repo=repoA')) {
            statusARequested.resolve()
            return slowStatusA.promise
        }
        if (url.includes('repo=repoB')) return fastStatusB.promise
        throw new Error(`unexpected url: ${url}`)
    }) as typeof fetch

    const viewer = useWorkspaceViewer()
    const pA = openWorkspacePathWithDiff('repoA/slow.ts', () => 'agent-1', viewer)
    // 等 A 真正进入第 2 次 await (fetchStatus) 窗口后再点击 B
    await statusARequested.promise
    const pB = openWorkspacePathWithDiff('repoB/fast.ts', () => 'agent-1', viewer)

    // B 先返回并打开
    fastStatusB.resolve(jsonResponse({
        branch: 'main', upstream: null, head: 'b', ahead: 0, behind: 0,
        staged: [], unstaged: [{ path: 'fast.ts', status: 'M' }], untracked: [],
    }))
    await pB
    assert.deepEqual(viewer.current.value, {
        type: 'diff', repo: 'repoB', mode: 'unstaged', file: 'fast.ts', ref: undefined,
    })

    // A 晚到（哪怕成功返回）不得覆写 B
    slowStatusA.resolve(jsonResponse({
        branch: 'main', upstream: null, head: 'a', ahead: 0, behind: 0,
        staged: [], unstaged: [{ path: 'slow.ts', status: 'M' }], untracked: [],
    }))
    await pA
    assert.deepEqual(viewer.current.value, {
        type: 'diff', repo: 'repoB', mode: 'unstaged', file: 'fast.ts', ref: undefined,
    })
})

test('D9(a): 旧请求失败进 catch 回退分支时同样受 openSeq 拦截，不得覆写已打开的新目标', async () => {
    const statusRequested = deferred<void>()
    const slowStatusA = deferred<Response>()

    globalThis.fetch = (async (url: string) => {
        if (url.includes('/workspace/tree')) return jsonResponse({ root: '/ws', path: '', entries: [] })
        if (url.includes('/workspace/repos')) return jsonResponse({ repos: [{ path: '.' }] })
        if (url.includes('/workspace/repo/status')) {
            statusRequested.resolve()
            return slowStatusA.promise
        }
        throw new Error(`unexpected url: ${url}`)
    }) as typeof fetch

    const viewer = useWorkspaceViewer()
    const pA = openWorkspacePathWithDiff('src/slow.ts', () => 'agent-1', viewer)
    // 等 A 真正进入 await fetchStatus 窗口后再发新点击
    await statusRequested.promise
    // 随后打开 /assets 图片，递增 openSeq
    await openWorkspacePathWithDiff('/assets/s1/done.png', () => 'agent-1', viewer)
    assert.deepEqual(viewer.current.value, { type: 'absolute', path: '/assets/s1/done.png' })

    // 旧请求 reject 进入 catch，也不得覆盖 /assets 图片
    slowStatusA.reject(new Error('network boom'))
    await pA
    assert.deepEqual(viewer.current.value, { type: 'absolute', path: '/assets/s1/done.png' })
})

// ─── D9(d): 切换打开前的 viewer.dirty 确认保护 ────────────────────────

test('D9(d): viewer.dirty 非空时先走 useConfirm，取消不发请求且保持原文件，确认后才切换', async () => {
    let fetchCalls = 0
    globalThis.fetch = (async (url: string) => {
        fetchCalls++
        if (url.includes('/workspace/tree')) return jsonResponse({ root: '/ws', path: '', entries: [] })
        if (url.includes('/workspace/repos')) return jsonResponse({ repos: [] })
        throw new Error(`unexpected url: ${url}`)
    }) as typeof fetch

    const viewer = useWorkspaceViewer()
    const confirmState = useConfirm()
    viewer.openFile('src/editing.ts')
    viewer.setDirty('src/editing.ts')

    // 1. 取消：不发起网络请求、不切换 viewer.current
    const pCancel = openWorkspacePathWithDiff('src/other.ts', () => 'agent-1', viewer)
    assert.equal(confirmState.show, true, 'dirty 时必须弹出项目统一 useConfirm 确认框')
    confirmState.cancel()
    assert.equal(await pCancel, false)
    assert.equal(fetchCalls, 0)
    assert.deepEqual(viewer.current.value, { type: 'file', path: 'src/editing.ts' })

    // 2. 确认：放行并切换到新文件
    const pOk = openWorkspacePathWithDiff('src/other.ts', () => 'agent-1', viewer)
    assert.equal(confirmState.show, true)
    confirmState.ok()
    assert.equal(await pOk, true)
    assert.deepEqual(viewer.current.value, { type: 'file', path: 'src/other.ts' })
})

test('D9(d): 异步解析期间编辑器变 dirty 时触发二次确认（取消保持原文件，确认后切换）', async () => {
    const statusRequested = deferred<void>()
    const slowStatus = deferred<Response>()

    globalThis.fetch = (async (url: string) => {
        if (url.includes('/workspace/tree')) return jsonResponse({ root: '/ws', path: '', entries: [] })
        if (url.includes('/workspace/repos')) return jsonResponse({ repos: [{ path: '.' }] })
        if (url.includes('/workspace/repo/status')) {
            statusRequested.resolve()
            return slowStatus.promise
        }
        throw new Error(`unexpected url: ${url}`)
    }) as typeof fetch

    const viewer = useWorkspaceViewer()
    const confirmState = useConfirm()
    viewer.openFile('src/editing.ts')

    // 1. 入口 clean 启动，异步等待 fetchStatus 期间变 dirty，取消二次确认后保留原文件
    const pCancel = openWorkspacePathWithDiff('src/target.ts', () => 'agent-1', viewer)
    await statusRequested.promise
    viewer.setDirty('src/editing.ts')
    slowStatus.resolve(jsonResponse({
        branch: 'main', upstream: null, head: 'h1', ahead: 0, behind: 0,
        staged: [], unstaged: [{ path: 'src/target.ts', status: 'M' }], untracked: [],
    }))
    // Response.json() 在 Node undici 下跨宏任务完成，轮询等待二次确认弹窗打开
    for (let i = 0; i < 20 && !confirmState.show; i++) {
        await new Promise((r) => setTimeout(r, 5))
    }
    assert.equal(confirmState.show, true, '异步解析期间变 dirty 必须补做二次确认')
    confirmState.cancel()
    await pCancel
    assert.deepEqual(viewer.current.value, { type: 'file', path: 'src/editing.ts' })

    // 2. 再次从 clean 启动、异步期间变 dirty，用户点击确认则顺利切换
    const statusRequested2 = deferred<void>()
    const slowStatus2 = deferred<Response>()
    globalThis.fetch = (async (url: string) => {
        if (url.includes('/workspace/repo/status')) {
            statusRequested2.resolve()
            return slowStatus2.promise
        }
        throw new Error(`unexpected url: ${url}`)
    }) as typeof fetch
    viewer.setDirty(null)
    const pOk = openWorkspacePathWithDiff('src/target.ts', () => 'agent-1', viewer)
    await statusRequested2.promise
    viewer.setDirty('src/editing.ts')
    slowStatus2.resolve(jsonResponse({
        branch: 'main', upstream: null, head: 'h1', ahead: 0, behind: 0,
        staged: [], unstaged: [{ path: 'src/target.ts', status: 'M' }], untracked: [],
    }))
    for (let i = 0; i < 20 && !confirmState.show; i++) {
        await new Promise((r) => setTimeout(r, 5))
    }
    assert.equal(confirmState.show, true, '异步解析期间变 dirty 应弹出二次确认')
    confirmState.ok()
    await pOk
    assert.deepEqual(viewer.current.value, {
        type: 'diff', repo: '.', mode: 'unstaged', file: 'src/target.ts', ref: undefined,
    })
})

test('D9(d): 取消新弹窗不推进 openSeq，不会误杀已确认的在途打开请求', async () => {
    const statusARequested = deferred<void>()
    const slowStatusA = deferred<Response>()

    globalThis.fetch = (async (url: string) => {
        if (url.includes('/workspace/tree')) return jsonResponse({ root: '/ws', path: '', entries: [] })
        if (url.includes('/workspace/repos')) return jsonResponse({ repos: [{ path: '.' }] })
        if (url.includes('/workspace/repo/status')) {
            statusARequested.resolve()
            return slowStatusA.promise
        }
        throw new Error(`unexpected url: ${url}`)
    }) as typeof fetch

    const viewer = useWorkspaceViewer()
    const confirmState = useConfirm()
    viewer.openFile('src/editing.ts')
    viewer.setDirty('src/editing.ts')

    // 请求 A：dirty 状态确认通过，进入在途异步解析（viewer 尚未切换仍处于 dirty）
    const pA = openWorkspacePathWithDiff('src/confirmed-a.ts', () => 'agent-1', viewer)
    assert.equal(confirmState.show, true)
    confirmState.ok()
    await statusARequested.promise

    // 在 A 尚在途时用户误点 B 并在 B 的确认弹窗点取消：不得递增 openSeq 误杀 A
    const pB = openWorkspacePathWithDiff('src/cancelled-b.ts', () => 'agent-1', viewer)
    assert.equal(confirmState.show, true)
    confirmState.cancel()
    await pB

    // A 解析完成应正常打开，且因入口已确认过 dirty 不应再次弹窗
    slowStatusA.resolve(jsonResponse({
        branch: 'main', upstream: null, head: 'h1', ahead: 0, behind: 0,
        staged: [], unstaged: [{ path: 'src/confirmed-a.ts', status: 'M' }], untracked: [],
    }))
    await pA
    assert.equal(confirmState.show, false, '入口已确认 dirty 的请求 A 不应重复弹窗')
    assert.deepEqual(viewer.current.value, {
        type: 'diff', repo: '.', mode: 'unstaged', file: 'src/confirmed-a.ts', ref: undefined,
    })
})

// ─── D9(e): useWorkspaceRefresh 清理缓存 + clearWorkspacePathCaches 生效 ─

test('D9(e): clearWorkspacePathCaches 清除 reposCache 使新初始化的仓库可被发现，且 useWorkspaceRefresh 已接线', async () => {
    let hasRepo = false
    globalThis.fetch = (async (url: string) => {
        if (url.includes('/workspace/tree')) return jsonResponse({ root: '/ws', path: '', entries: [] })
        if (url.includes('/workspace/repos')) {
            return jsonResponse({ repos: hasRepo ? [{ path: '.' }] : [] })
        }
        if (url.includes('/workspace/repo/status')) {
            return jsonResponse({
                branch: 'main', upstream: null, head: 'h1', ahead: 0, behind: 0,
                staged: [], unstaged: [{ path: 'src/a.ts', status: 'M' }], untracked: [],
            })
        }
        throw new Error(`unexpected url: ${url}`)
    }) as typeof fetch

    const viewer = useWorkspaceViewer()
    // 第一次：尚无 git 仓 → openFile
    await openWorkspacePathWithDiff('src/a.ts', () => 'agent-1', viewer)
    assert.deepEqual(viewer.current.value, { type: 'file', path: 'src/a.ts' })

    // 工作区新建 git 仓后清缓存 → 下次点击可发现仓库并打开 diff
    hasRepo = true
    clearWorkspacePathCaches()
    await openWorkspacePathWithDiff('src/a.ts', () => 'agent-1', viewer)
    assert.deepEqual(viewer.current.value, {
        type: 'diff', repo: '.', mode: 'unstaged', file: 'src/a.ts', ref: undefined,
    })

    // 确认 useWorkspaceRefresh.refreshAll 在刷新时调用 clearWorkspacePathCaches()
    const refreshSrc = readFileSync(resolve('src/composables/useWorkspaceRefresh.ts'), 'utf-8')
    assert.match(refreshSrc, /import\s*\{[^}]*clearWorkspacePathCaches[^}]*\}\s*from\s*'\.\/open-workspace-path'/)
    assert.match(refreshSrc, /async function refreshAll[\s\S]*?clearWorkspacePathCaches\(\)/)
})

// A discarded old target's confirmation is never permission to discard a new editor.
test('openWorkspacePathWithDiff cancels when a different viewer opens while resolving', async () => {
    const started = deferred<void>()
    const tree = deferred<Response>()
    globalThis.fetch = (async (url: string) => {
        if (url.includes('/workspace/tree')) { started.resolve(); return tree.promise }
        if (url.includes('/workspace/repos')) return jsonResponse({ repos: [] })
        throw new Error(`unexpected url: ${url}`)
    }) as typeof fetch
    const viewer = useWorkspaceViewer()
    const confirmation = useConfirm()
    viewer.openFile('old.md')
    viewer.setDirty('old.md')
    const pending = openWorkspacePathWithDiff('slow.md', () => 'agent-1', viewer)
    confirmation.ok()
    await started.promise
    viewer.openFile('new.md')
    viewer.setDirty('new.md')
    tree.resolve(jsonResponse({ root: '/ws', path: '', entries: [] }))
    assert.equal(await pending, false)
    assert.deepEqual(viewer.current.value, { type: 'file', path: 'new.md' })
    assert.equal(viewer.dirty.value?.path, 'new.md')
})