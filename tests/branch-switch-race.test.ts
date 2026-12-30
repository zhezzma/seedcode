/**
 * 切分支竞态行为级回归（navigateBranch / refreshSettledMessages / attachToSessionIfNeeded）：
 *
 * 背景：navigateBranch 的 POST /navigate 与切分支前发出的 GET /messages、attach
 * message_state 之间没有导航代次守卫。旧请求晚回时会整体替换 chatMessages，
 * 覆盖 navigate 的权威结果；refreshSettledMessages 还会经 lateReceipts 把新分支
 * 的 custom 卡片拼到旧快照尾部。
 *
 * 修复口径：
 *   1) navigateBranch 发 POST 前 bumpSessionCacheEpoch(targetKey)（refresh 守卫）
 *      与 bumpSessionNavigationEpoch(targetKey)（attach 守卫）；
 *   2) attachToSessionIfNeeded 的 message_state 落地前比对 attach 创建时的导航代次；
 *   3) refreshSettledMessages 沿用既有 sessionCacheEpoch 守卫（bump 后自然丢弃）。
 *
 * 场景（每个场景独立 node 进程，避免模块级单例串扰）：
 *   refresh：done 触发的 /messages 在途 → navigate 先回 → 旧 /messages 晚回
 *   attach ：attach 快照在途 → navigate 先回 → 旧 message_state 晚回
 *   receipt：共享祖先上 A 执行 !! 登记回执 → 切 B（共享祖先 anchor 命中）→ 回执不得复活
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const testDir = dirname(fileURLToPath(import.meta.url))
const repoRoot = join(testDir, '..')
const srcPath = (p: string) => join(repoRoot, p).replace(/\\/g, '/')

const STUBS: Record<string, string> = {
    tauri: 'export const invoke = async () => ({}); export const listen = async () => () => {}; export default {};',
    i18n: 'export const i18n = { global: { t: (k: string) => k, te: () => true, locale: { value: "zh" } }, t: (k: string) => k }; export default i18n;',
    router: 'const router = { push: async () => {}, replace: async () => {}, afterEach: () => {} }; export default router;',
    'notify-client': 'export const connectBrowserWs = async () => {}; export const disconnectBrowserWs = () => {}; export const getWsUrl = () => ""; export const sendBrowserWs = async () => false;',
    'sse-client': `
const sse = ((globalThis).__sse = { handlers: {}, dones: {}, attachCalls: [] });
function makeConn(name, sessionId, onEvent, onError, onOpen) {
    let resolveDone;
    const done = new Promise((r) => { resolveDone = r; });
    sse.handlers[name] = { sessionId, onEvent, onError, onOpen };
    sse.dones[name] = resolveDone;
    return { abort: () => {}, done };
}
export function startChatSSE(sessionId, body, onEvent, onError) { return makeConn('chat', sessionId, onEvent, onError); }
export function attachSessionSSE(sessionId, onEvent, onError, options) {
    sse.attachCalls.push({ sessionId, afterEntryId: options?.afterEntryId });
    return makeConn('attach', sessionId, onEvent, onError);
}
export function startRetrySSE(sessionId, body, onEvent, onError, onOpen) { return makeConn('retry', sessionId, onEvent, onError, onOpen); }
export function startEditSSE(sessionId, body, onEvent, onError, onOpen) { return makeConn('edit', sessionId, onEvent, onError, onOpen); }
`,
}

function stubPluginForTest() {
    return {
        name: 'seedcode-branch-race-stubs',
        setup(b: any) {
            b.onResolve({ filter: /^(?:vue|pinia)$/ }, (a: any) => ({
                path: import.meta.resolve(a.path),
                external: true,
            }))
            b.onResolve({ filter: /^@tauri-apps\// }, (a: any) => ({ path: a.path, namespace: 'stub' }))
            b.onResolve({ filter: /\/i18n$/ }, (a: any) => ({ path: a.path, namespace: 'stub' }))
            b.onResolve({ filter: /\/router$/ }, (a: any) => ({ path: a.path, namespace: 'stub' }))
            b.onResolve({ filter: /notify-client$/ }, (a: any) => ({ path: a.path, namespace: 'stub' }))
            b.onResolve({ filter: /\/sse-client$/ }, (a: any) => ({ path: a.path, namespace: 'stub' }))
            b.onLoad({ filter: /.*/, namespace: 'stub' }, (args: any) => {
                const key = args.path.startsWith('@tauri-apps')
                    ? 'tauri'
                    : args.path.endsWith('/i18n') ? 'i18n'
                    : args.path.endsWith('/router') ? 'router'
                    : args.path.endsWith('notify-client') ? 'notify-client'
                    : args.path.endsWith('/sse-client') ? 'sse-client'
                    : 'tauri'
                return { contents: STUBS[key], loader: 'ts', resolveDir: testDir }
            })
        },
    }
}

const harnessEntry = `
;(globalThis as any).localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} }
try { (globalThis as any).window = { matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }) } } catch {}
;(globalThis as any).document = { createElement: () => ({ style: {} }), addEventListener: () => {}, removeEventListener: () => {} }

import { createPinia, setActivePinia } from 'pinia'
setActivePinia(createPinia())

const SCENARIO = process.env.SEEDCODE_SCENARIO
const SESSION = 'S1'

// A：切分支前的旧分支；receipt 场景只留共享祖先 user（!! 回执的 anchor 即它）
const A: any[] = SCENARIO === 'receipt'
    ? [{ role: 'user', content: '!!ls', timestamp: 1, entryId: 'u1' }]
    : [
        { role: 'user', content: 'shared ancestor', timestamp: 1, entryId: 'u1' },
        { role: 'assistant', content: [{ type: 'text', text: 'A answer' }], timestamp: 2, entryId: 'a2' },
      ]
// B：navigate 的权威结果；refresh 场景带一张 custom 卡片，验证 lateReceipts 不把它拼回旧快照
const B: any[] = [
    { role: 'user', content: 'shared ancestor', timestamp: 1, entryId: 'u1' },
    { role: 'assistant', content: [{ type: 'text', text: 'B answer' }], timestamp: 3, entryId: 'b2' },
]
if (SCENARIO === 'refresh' || SCENARIO === 'refresh-followup') {
    B.push({ type: 'custom_message', role: 'assistant', customType: 'command-response', content: [{ type: 'text', text: 'cmd' }], entryId: 'b-custom', timestamp: 4 })
}

if (SCENARIO === 'remote-reset' || SCENARIO === 'remote-switch') {
    A.push({ type: 'custom_message', role: 'assistant', customType: 'fixture:panel', content: { interaction: { id: 'card', label: 'Question', kind: 'answer' } }, entryId: 'old-card', timestamp: 4 })
}
const server = {
    messages: A,
    branchId: 1,
    leafId: 'a2',
    navMessages: B,
    navBranchId: 2,
    navLeafId: 'b2',
    messagesCalls: 0,
    navigateCalls: 0,
    messagesGate: null as null | { promise: Promise<void>, resolve: () => void },
}

;(globalThis as any).fetch = async (url: string) => {
    const u = new URL(url)
    const body = (obj: any, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } })
    const sess = (id: string) => body({ ok: true, payload: { id, name: id, modelProvider: 'p0', model: 'm0', thinkingLevel: 'off', agentId: 'clear' } })
    if (u.pathname === '/api/sessions') return body({ ok: true, payload: { sessions: [{ id: SESSION, name: SESSION }] } })
    if (u.pathname === '/api/sessions/' + SESSION + '/info') return sess(SESSION)
    if (u.pathname === '/api/chat/' + SESSION + '/messages') {
        server.messagesCalls++
        // 首次（loadChatHistory）立即返回；其后（refresh）挂在 gate 上，由测试控制晚回
        if (server.messagesCalls > 1 && server.messagesGate) await server.messagesGate.promise
        return body({ ok: true, payload: { messages: JSON.parse(JSON.stringify(server.messages)), branchId: server.branchId, leafId: server.leafId, isStreaming: SCENARIO === 'streaming-branch' } })
    }
    if (u.pathname === '/api/chat/' + SESSION + '/entries') {
        return body({ ok: true, payload: { leafId: server.leafId, entries: [
            { id: 'u1', parentId: null, type: 'message' },
            { id: 'a2', parentId: 'u1', type: 'message' },
            { id: 'b2', parentId: 'u1', type: 'message' },
        ] } })
    }
    if (u.pathname === '/api/chat/' + SESSION + '/navigate') {
        server.navigateCalls++
        return body({ ok: true, payload: { messages: JSON.parse(JSON.stringify(server.navMessages)), navigated: true, branchId: server.navBranchId, extensionEvents: [] } })
    }
    return body({ ok: true, payload: {} })
}

const { useChatState } = await import('${'${STATE_SRC}'}')
const { useUiSettingsStore } = await import('${'${STORE_SRC}'}')
const { useSessionsState } = await import('${'${SESSIONS_SRC}'}')
;(useUiSettingsStore() as any).apiBaseUrl = 'http://mock-api'
await useSessionsState().loadSessions()

const chat = useChatState() as any
const sse = (globalThis as any).__sse
const emit = (conn: string, event: string, data: any) => sse.handlers[conn].onEvent({ event, data })
const flush = async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve()
    await new Promise((r) => setTimeout(r, 0))
    for (let i = 0; i < 5; i++) await Promise.resolve()
}
const entryIds = () => chat.getSessionData(SESSION).chatMessages.map((m: any) => m.entryId ?? m.id)

if (SCENARIO === 'refresh' || SCENARIO === 'refresh-followup') {
    await chat.setSessionKey(SESSION)
    await chat.sendMessage('trigger refresh')
    let releaseMessages: () => void = () => {}
    const messagesGate = new Promise<void>((r) => { releaseMessages = r })
    server.messagesGate = { promise: messagesGate, resolve: releaseMessages }
    emit('chat', 'done', {})
    await flush()
    const messagesCallsBeforeNavigate = server.messagesCalls
    const navigated = await chat.navigateBranch('b2')
    if (SCENARIO === 'refresh-followup') {
        // 旧 GET 保持在飞，新分支正常事件要求补拉。先释放旧 GET，补拉必须使用新代次。
        emit('chat', 'done', {})
        await flush()
        server.messages = [...B, {role:'assistant', content:'latest', entryId:'fresh'}]
        server.branchId = 2
    }
    releaseMessages()
    await flush()
    console.log('REFRESH ' + JSON.stringify({ navigated, messagesCallsBeforeNavigate, messagesCalls: server.messagesCalls, entryIds: entryIds() }))
} else if (SCENARIO === 'remote-reset' || SCENARIO === 'remote-switch' || SCENARIO === 'late-receipt') {
    await chat.setSessionKey(SESSION)
    await chat.sendMessage('trigger refresh')
    let releaseMessages: () => void = () => {}
    server.messagesGate = { promise: new Promise<void>((r) => { releaseMessages = r }), resolve: releaseMessages }
    // 其它设备已在服务器上 reset 或切分支；本机只收到正常历史刷新。
    if (SCENARIO === 'remote-reset') server.messages = []
    if (SCENARIO === 'remote-switch') {
        server.messages = B
        server.branchId = 2
    }
    emit('chat', 'done', {})
    await flush()
    if (SCENARIO === 'late-receipt') emit('chat', 'custom_message', { customType: 'fixture:panel', data: { interaction: { id: 'new', label: 'new', kind: 'answer' } }, entryId: 'new-card' })
    releaseMessages()
    await flush()
    console.log('REMOTE ' + JSON.stringify({ entryIds: entryIds(), branchId: chat.getSessionData(SESSION).settledBranchId }))
} else if (SCENARIO === 'streaming-branch') {
    await chat.setSessionKey(SESSION)
    const sd = chat.getSessionData(SESSION)
    console.log('STREAMING ' + JSON.stringify({ branchId: sd.settledBranchId, leafId: sd.settledLeafId ?? null }))
} else if (SCENARIO === 'attach') {
    await chat.setSessionKey(SESSION)
    const navigated = await chat.navigateBranch('b2')
    emit('attach', 'message_state', { messages: JSON.parse(JSON.stringify(A)), isStreaming: false })
    await flush()
    console.log('ATTACH ' + JSON.stringify({ navigated, entryIds: entryIds() }))
} else if (SCENARIO === 'receipt') {
    await chat.setSessionKey(SESSION)
    await chat.sendMessage('!!ls')
    emit('chat', 'custom_message', { customType: 'bash-receipt', data: [{ type: 'text', text: '$ !!ls\\nexit 0' }] })
    const receiptBefore = chat.getSessionData(SESSION).localReceipts.length
    const navigated = await chat.navigateBranch('b2')
    await flush()
    console.log('RECEIPT ' + JSON.stringify({ navigated, receiptBefore, entryIds: entryIds(), localReceipts: chat.getSessionData(SESSION).localReceipts.length }))
}
`

const entry = harnessEntry
    .replace(/\$\{STATE_SRC\}/g, srcPath('src/composables/useChatState.ts'))
    .replace(/\$\{STORE_SRC\}/g, srcPath('src/stores/setting.ts'))
    .replace(/\$\{SESSIONS_SRC\}/g, srcPath('src/composables/useSessionsState.ts'))

let harnessSeq = 0

async function runHarness(scenario: string): Promise<Record<string, string>> {
    const r = await build({
        stdin: {
            contents: entry,
            resolveDir: repoRoot,
            sourcefile: `branch-switch-race-${scenario}.mts`,
            loader: 'ts',
        },
        bundle: true,
        format: 'esm',
        platform: 'node',
        plugins: [stubPluginForTest()],
        write: false,
    })
    const outfile = join(testDir, `.branch-switch-race.${process.pid}.${harnessSeq++}.bundle.mjs`)
    const { writeFile, rm } = await import('node:fs/promises')
    await writeFile(outfile, r.outputFiles[0].text)
    try {
        const { execFileSync } = await import('node:child_process')
        const out = execFileSync(process.execPath, [outfile], {
            encoding: 'utf8',
            cwd: repoRoot,
            env: { ...process.env, SEEDCODE_SCENARIO: scenario },
        })
        return Object.fromEntries(
            out.split('\n').filter((l) => /^[A-Z0-9_]+ /.test(l)).map((l) => [l.slice(0, l.indexOf(' ')), l.slice(l.indexOf(' ') + 1)]),
        )
    } finally {
        await rm(outfile, { force: true })
    }
}

test('切分支时 refresh /messages 在途、旧响应晚回：chatMessages 保持 navigate 结果，lateReceipts 不拼回旧分支卡片', async () => {
    const lines = await runHarness('refresh')
    const parsed = JSON.parse(lines.REFRESH)
    assert.equal(parsed.navigated, true, 'navigate 必须成功')
    assert.equal(parsed.messagesCallsBeforeNavigate, 2, 'navigate 前 refresh 的 /messages 必须已在途')
    assert.equal(parsed.messagesCalls, 2, 'refresh 只应发一次 /messages')
    assert.deepEqual(parsed.entryIds, ['u1', 'b2', 'b-custom'], `旧 /messages 晚回不得覆盖 navigate 结果: ${lines.REFRESH}`)
})

test('切分支时 attach message_state 在途、旧快照晚回：chatMessages 保持 navigate 结果', async () => {
    const lines = await runHarness('attach')
    const parsed = JSON.parse(lines.ATTACH)
    assert.equal(parsed.navigated, true, 'navigate 必须成功')
    assert.deepEqual(parsed.entryIds, ['u1', 'b2'], `旧 attach 快照晚回不得覆盖 navigate 结果: ${lines.ATTACH}`)
})

test('共享祖先场景 A 执行 !! 后切 B：回执不得按共享 anchor 复活', async () => {
    const lines = await runHarness('receipt')
    const parsed = JSON.parse(lines.RECEIPT)
    assert.equal(parsed.navigated, true, 'navigate 必须成功')
    assert.equal(parsed.receiptBefore, 1, 'A 分支执行 !! 后应登记 1 条本地回执')
    assert.deepEqual(parsed.entryIds, ['u1', 'b2'], `切到 B 后共享祖先 anchor 不得把 A 的回执拼回: ${lines.RECEIPT}`)
    assert.equal(parsed.localReceipts, 1, '回执账本保留（仅重挂时丢弃），不销毁登记')
})

test('远程 reset 权威空快照不得把已删除的旧卡片拼回', async () => {
    const parsed = JSON.parse((await runHarness('remote-reset')).REMOTE)
    assert.deepEqual(parsed.entryIds, [])
})
test('远程分支切换权威快照不得拼回上一分支卡片', async () => {
    const parsed = JSON.parse((await runHarness('remote-switch')).REMOTE)
    assert.deepEqual(parsed.entryIds, ['u1', 'b2'])
    assert.equal(parsed.branchId, 2)
})
test('同一分支连续历史仍保留 GET 在途才到达的扩展卡', async () => {
    const parsed = JSON.parse((await runHarness('late-receipt')).REMOTE)
    assert.deepEqual(parsed.entryIds, ['u1', 'a2', 'new-card'])
})

test('旧代次 GET 在飞时新分支触发刷新，旧 GET 结束仍须按新代次补拉一次', async () => {
    const parsed = JSON.parse((await runHarness('refresh-followup')).REFRESH)
    assert.equal(parsed.navigated, true)
    assert.equal(parsed.messagesCalls, 3)
    assert.deepEqual(parsed.entryIds, ['u1','b2','b-custom','fresh'])
})

test('运行中快照仍具有实际分支身份，只有可改写 tip 必须等空闲', async () => {
    const parsed = JSON.parse((await runHarness('streaming-branch')).STREAMING)
    assert.deepEqual(parsed, { branchId: 1, leafId: null })
})
