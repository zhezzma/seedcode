import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

// ==================== attach 空闲 done 的全量刷新去重（/messages + /entries） ====================
//
// 根因：
//   1. 切换到未缓存的空闲会话时，loadChatHistory 刚拉完全量数据（/messages +
//      finally 里的 /entries），紧随其后的 attach 对空闲会话立即回
//      message_state -> done，done 分支把同一批请求原样重拉一遍。
//   2. 切回已缓存的空闲会话（>1.5s，历史非新鲜）时，/attach 已下发服务端权威
//      message_state（含全量 messages 或增量 deltaMessages），done 若仍触发
//      refreshSettledMessages，每次切会话都会多打一轮 /messages -> /entries 瀑布。
//
// 修复：精确区分 done 场景——
//   1. attach 空闲 done + 历史刚全量加载过（historyFresh）：/messages + /entries 刚落地，整体跳过
//   2. attach 空闲 done + 已收到权威 message_state（messages 或 deltaMessages）：消息已对齐，
//      跳过 /messages，仅在收到消息变更或缺失 sessionTree 时按需补拉 /entries
//   3. 真实流 done（attach 期间见过流活动，或非 attach 的 chat/retry/edit 流）
//      → 必须完整刷新（refreshSettledMessages：/messages + /entries）
//   4. 空闲 done 但既非历史新鲜也未收到权威 message_state（降级/旧服务端）
//      → 仍回退 refreshSettledMessages 兜底追平
//
// 注：useChatState.ts 为模块级单例且依赖 Vue/router，无法在 node 环境 import，
// 沿用 session-switch-aborts-sse.test.ts 的源码结构断言模式。

const repoRoot = path.resolve(__dirname, '..')
const chatStateSource = readFileSync(path.join(repoRoot, 'src/composables/useChatState.ts'), 'utf8')

/** 截取 `const <name> = ...` 到下一个顶层 `\nconst ` 的文本 */
function extractConst(source: string, name: string): string {
    const start = source.indexOf(`const ${name} = `)
    assert.ok(start >= 0, `const ${name} not found`)
    const end = source.indexOf('\nconst ', start + 1)
    return source.slice(start, end === -1 ? undefined : end)
}

/** 截取 `function <name>` 到下一个顶层 `\nfunction ` 的文本 */
function extractFunction(source: string, name: string): string {
    const start = source.indexOf(`function ${name}`)
    assert.ok(start >= 0, `function ${name} not found`)
    const end = source.indexOf('\nfunction ', start + 1)
    return source.slice(start, end === -1 ? undefined : end)
}

test('handleSSEEvent 接受 skipSettledRefresh 选项，done 分支据此跳过重拉但保留 resetStreamState', () => {
    const fn = extractConst(chatStateSource, 'handleSSEEvent')

    // 签名带可选 options
    assert.match(fn, /options\?: \{ skipSettledRefresh\?: boolean; reportedStreamError\?: boolean \}/, 'handleSSEEvent 应接受 skipSettledRefresh 选项')

    // done 分支内：resetStreamState 无条件在前，跳过判断在后（流状态清理不能省）
    const doneIdx = fn.indexOf("case 'done':")
    assert.ok(doneIdx >= 0, "case 'done' not found")
    const resetIdx = fn.indexOf('resetStreamState(sessionData)', doneIdx)
    const guardIdx = fn.indexOf('options?.skipSettledRefresh', doneIdx)
    assert.ok(resetIdx >= 0, 'done 分支应保留 resetStreamState')
    assert.ok(guardIdx >= 0, 'done 分支应有 skipSettledRefresh 守卫')
    assert.ok(resetIdx < guardIdx, 'resetStreamState 必须在跳过判断之前（无条件执行）')

    // 守卫之后的完整刷新链路仍在（真实流 done 依赖它）——重构后收口进
    // refreshSettledMessages（done 与 WS 报告通知共用收敛），done 分支调用它
    const afterGuard = fn.slice(guardIdx)
    assert.match(afterGuard, /refreshSettledMessages\(targetKey\)/, 'done 分支应调 refreshSettledMessages（/messages 重拉收口）')

    const refresh = extractConst(chatStateSource, 'refreshSettledMessages')
    assert.match(refresh, /fetchMessagingMessages\(targetKey,/, '刷新链路应保留 /messages 重拉（含 isStreaming：busy 时兜底 attach）')
    assert.match(chatStateSource, /type MessagingMessagesResponse = \{ messages: ChatMessage\[\]; isStreaming\?: boolean;/)
    assert.match(refresh, /fetchSessionTree\(targetKey\)/, '刷新链路应保留 /entries 刷新')
    // 状态无客户端拉取通道（端点已删）：刷新链路不得残留 fetchSessionUsage——
    // 状态由 status 扩展推送线（每条消息后）+ 观察者线（run_end/compaction_end）实时到达
    assert.doesNotMatch(refresh, /fetchSessionUsage/, '刷新链路不得残留 usage 轮询（端点已删）')

    // 跳过分支纯 break：/messages + /entries 由 loadChatHistory 的 try/finally 刚刚
    // 落地，状态由快照线/推送线负责，无事可做
    const skipBranch = fn.slice(guardIdx, fn.indexOf('// 静默刷新消息', guardIdx))
    assert.doesNotMatch(skipBranch, /fetchSessionUsage|apiGet/, '跳过分支不得发任何请求')
    assert.match(skipBranch, /break/, '跳过分支必须在此截断，不得落到 /messages + /entries 重拉')
})

test('attachToSessionIfNeeded 应跟踪 streaming / 权威 message_state 并按需刷新树', () => {
    const fn = extractFunction(chatStateSource, 'attachToSessionIfNeeded')

    // 闭包内跟踪是否见过 streaming（isStreaming / compacting 都算）与是否收到权威 message_state
    assert.match(fn, /attachSawStreaming = false/, '进入 attach 前应初始化 attachSawStreaming')
    assert.match(fn, /attachHasAuthoritativeMessages = false/, '进入 attach 前应初始化 attachHasAuthoritativeMessages')
    assert.match(fn, /attachMessagesChanged = false/, '进入 attach 前应初始化 attachMessagesChanged')
    assert.match(fn, /attachSawStreaming = true/, 'message_state 报告 streaming/compacting 时应置位')
    const sawInitIdx = fn.indexOf('attachSawStreaming = false')
    const sseIdx = fn.indexOf('attachSessionSSE(')
    assert.ok(sawInitIdx >= 0 && sseIdx >= 0 && sawInitIdx < sseIdx, 'attachSawStreaming 必须在创建 SSE 连接前初始化')

    // 权威 message_state 判定：必须显式携带 messages 或 deltaMessages 数组（缺失则不置位，走降级重拉）
    assert.match(fn, /Array\.isArray\(msgState\.messages\)/)
    assert.match(fn, /Array\.isArray\(msgState\.deltaMessages\)/)

    // 加固：message_state 之外的任何事件（真实流 delta/error 等）也算见过流——
    // 防「快照说空闲但随后来了流事件、其 done 被误跳过」的运行间隙竞态
    assert.match(
        fn,
        /if \(event\.event !== 'done'\) \{\s*attachSawStreaming = true\s*\}/,
        'message_state/done 之外的任何事件都应置位 attachSawStreaming',
    )

    // 跳过条件：done 事件 && 全程未见 streaming && (历史刚加载过 || 收到权威 message_state)。
    // 真实流 done 与未收到权威 message_state 的降级路径都不跳过
    assert.match(
        fn,
        /const historyFresh = isHistoryLoadFresh\(targetKey\)/,
        '应通过 isHistoryLoadFresh 判定历史新鲜度',
    )
    assert.match(
        fn,
        /event\.event === 'done' && !attachSawStreaming\s*&&\s*!missingRewriteIdentity\s*&&\s*\(historyFresh \|\| attachHasAuthoritativeMessages\)/,
        '跳过条件应为 done && 未见过 streaming && (历史加载新鲜 || 已收权威 message_state)'
    )
    assert.match(fn, /skipSettledRefresh/, '应把 skipSettledRefresh 传给 handleSSEEvent')

    // 缓存切回跳过 /messages 时，仅在支持 branching 且有变更或未标记无树但缺失 sessionTree 时按需补拉 /entries
    assert.match(
        fn,
        /if \(skipSettledRefresh && !historyFresh\)[\s\S]*?supportsBranching[\s\S]*?attachMessagesChanged \|\| \(sd\.sessionTree === null && !sd\.sessionTreeUnavailable\)[\s\S]*?fetchSessionTree\(targetKey\)/,
        '非新鲜空闲切回跳过 /messages 时，应在支持 branching 且有变更或未标记无树时按需拉取 /entries',
    )
})

test('loadChatHistory 成功拉到消息后应记录 historyLoadedAt（跳过判定的依据）', () => {
    const fn = extractConst(chatStateSource, 'loadChatHistory')
    const assignIdx = fn.indexOf('sd.chatMessages = result?.messages || []')
    const recordIdx = fn.indexOf('historyLoadedAt.set(sessionId, performance.now())')
    assert.ok(assignIdx >= 0, 'loadChatHistory 应写入 chatMessages')
    assert.ok(recordIdx >= 0, 'loadChatHistory 应记录 historyLoadedAt（单调时钟）')
    assert.ok(assignIdx < recordIdx, 'historyLoadedAt 必须在消息写入成功之后记录（失败不得置新鲜）')
})

test('isHistoryLoadFresh 基于时间窗口判断历史新鲜度', () => {
    const fn = extractFunction(chatStateSource, 'isHistoryLoadFresh')
    assert.match(fn, /historyLoadedAt\.get\(targetKey\)/)
    assert.match(fn, /HISTORY_LOAD_FRESH_MS/, '应存在显式的新鲜窗口常量')
    assert.match(
        fn,
        /performance\.now\(\) - loadedAt/,
        '应使用单调时钟：Date.now() 会被 NTP 回拨/休眠恢复拉长窗口（危险方向：非新鲜被误判新鲜，跳过本该追平的刷新）',
    )
})

// ==================== 回归守卫（既有行为，防“顺手简化”破坏） ====================

test('回归：loadChatHistory 的 finally 仍拉 /entries（流式 attach 的 done 遥遥无期，首屏靠它；usage 走扩展快照线）', () => {
    const load = extractConst(chatStateSource, 'loadChatHistory')
    assert.match(load, /fetchSessionTree\(targetKey\)/)
    // /usage 端点已删：finally 不得残留状态拉取（首屏现态由 attach 快照线
    // ext.status_state 同帧恢复）
    assert.doesNotMatch(load, /fetchSessionUsage/)
})

test('回归：非 attach 的 SSE 流（sendMessage/retry/edit 共享骨架）不得传 skipSettledRefresh——真实流 done 必须全量刷新', () => {
    for (const name of ['sendMessage', 'retryMessage', 'editMessage']) {
        const fn = extractConst(chatStateSource, name)
        assert.ok(!fn.includes('skipSettledRefresh'), `${name} 的 done 必须触发全量刷新，不得跳过`)
    }
    // retry/edit 的 handleSSEEvent 调用点已收口进共享骨架 beginBranchRewriteSSE，
    // 阴性守卫必须跟着收口：未来给骨架加第四参（options）会静默绕过本不变量。
    // 骨架切片止于 \nconst retryMessage，保证断言落在骨架本体而非其后的函数
    const skeletonStart = chatStateSource.indexOf('function beginBranchRewriteSSE')
    assert.ok(skeletonStart >= 0, 'beginBranchRewriteSSE 骨架应存在')
    const skeletonEnd = chatStateSource.indexOf('\nconst retryMessage', skeletonStart)
    assert.ok(skeletonEnd > skeletonStart, '骨架切片终点应有效（indexOf 不得返回 -1）')
    const skeleton = chatStateSource.slice(skeletonStart, skeletonEnd)
    assert.ok(!skeleton.includes('skipSettledRefresh'), '骨架（retry/edit 共用）的 done 必须触发全量刷新，不得跳过')
    // 精确匹配无第四参的调用形态：多传任何实参都会导致本正则失配而报警
    assert.match(skeleton, /handleSSEEvent\(event\.event, event\.data, targetKey, \{ reportedStreamError \}\)/, "branch rewrite retains error deduplication without skipping refresh")
})

// ==================== WS 报告通知旁路（idle 期后台报告的对话列表到达线） ====================
//
// 根因：后台子代理报告由服务端自发 submit 回主会话（SSE 流外的写入）。主会话
// idle（客户端 SSE 已断）时对话列表无人拉新——面板状态有 subagent_state 慢线，
// 消息面靠服务端报告 submit 后广播 ext.subagent_report（两仓契约）触发 settled
// 刷新（拉 /messages 让报告气泡落位；消化 run 进行中则附着流实时观看，goal
// 续跑同收敛机制）。

test('WS ext_event refreshMessages 旁路触发 settled 刷新（门禁：会话已打开 + 无活跃 SSE）', () => {
    const onIdx = chatStateSource.indexOf('onServerMessage((msg: any) => {')
    assert.ok(onIdx >= 0, 'onServerMessage 注册应存在')
    const extIdx = chatStateSource.indexOf("msg.event === 'ext_event'", onIdx)
    assert.ok(extIdx >= 0, 'ext_event 分支应存在')
    const extBranch = chatStateSource.slice(extIdx, chatStateSource.indexOf('emitExtensionEvent(event, data, sessionId)', extIdx))

    // 旁路：按通用 refreshMessages === "when-idle" | "always" 触发 settled 刷新（零扩展名硬编码）
    assert.match(extBranch, /refreshMessages === 'when-idle'/, '应按通用 refreshMessages 协议触发 idle 刷新')
    assert.match(extBranch, /refreshSettledMessages\(sessionId\)/, '报告通知应触发 settled 刷新')
    assert.match(extBranch, /sseConnections\.has\(sessionId\)/, '应有活跃 SSE 门禁')
    assert.match(extBranch, /state\.sessionsMap\.has\(sessionId\)/, '应有会话数据门禁')

    const forwardIdx = chatStateSource.indexOf('emitExtensionEvent(event, data, sessionId)', extIdx)
    assert.ok(forwardIdx > extIdx, 'ext_event 应照常转发扩展事件总线')
})

// ==================== 行为级回归：A3 空闲切回跳过 /messages + A2/A4 浅响应与不可变替换 ====================

const srcPath = (p: string) => path.join(repoRoot, p).replace(/\\/g, '/')

const BEHAVIOR_STUBS: Record<string, string> = {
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
    return { abort: () => { resolveDone(); }, done };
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

function stubPluginForBehavior() {
    return {
        name: 'seedcode-a2-a3-stubs',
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
                return { contents: BEHAVIOR_STUBS[key], loader: 'ts', resolveDir: __dirname }
            })
        },
    }
}

const behaviorHarnessEntry = `
;(globalThis as any).localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} }
try { (globalThis as any).window = { matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }) } } catch {}
;(globalThis as any).document = { createElement: () => ({ style: {} }), addEventListener: () => {}, removeEventListener: () => {} }

let fakeNow = 1000
const origPerf = globalThis.performance
Object.defineProperty(globalThis, 'performance', {
    configurable: true,
    value: { ...origPerf, now: () => fakeNow },
})

import { isProxy } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
setActivePinia(createPinia())

const apiCounts = { messages: 0, entries: 0, s3Entries: 0, s4Entries: 0, s5Entries: 0 }
let s6Tip = 's6-1'
let reconcileGate: Promise<void> | undefined
const serverMessages: Record<string, any[]> = {
    S1: [
        { role: 'user', content: 'hello', timestamp: 1, entryId: 'e1' },
        { role: 'assistant', content: [{ type: 'text', text: 'world' }, { type: 'toolCall', id: 'tc1', name: 'bash', arguments: { cmd: 'ls' } }], timestamp: 2, entryId: 'e2' },
    ],
    S2: [
        { role: 'user', content: 's2', timestamp: 3, entryId: 's2-1' },
    ],
    S3: [
        { role: 'user', content: 's3-no-branching', timestamp: 4, entryId: 's3-1' },
    ],
    S4: [
        { role: 'user', content: 's4-deeplink-403', timestamp: 5, entryId: 's4-1' },
    ],
    S5: [
        { role: 'user', content: 's5-empty-tree', timestamp: 6, entryId: 's5-1' },
    ],
    S6: [{ role: 'user', content: 'rewrite only', timestamp: 7, entryId: 's6-1' }],
}

;(globalThis as any).fetch = async (url: string) => {
    const u = new URL(url)
    const body = (obj: any, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } })
    const sess = (id: string, extra: Record<string, any> = {}) => body({ ok: true, payload: { id, name: id, modelProvider: 'p0', model: 'm0', thinkingLevel: 'off', agentId: 'clear', ...extra } })
    if (u.pathname === '/api/sessions') {
        return body({
            ok: true,
            payload: {
                sessions: [
                    { id: 'S1', name: 'S1' },
                    { id: 'S2', name: 'S2' },
                    { id: 'S3', name: 'S3', capabilities: { branching: false } },
                    { id: 'S5', name: 'S5' },
                    { id: 'S6', name: 'S6', capabilities: { branching: false, messageRewrite: true } },
                ],
            },
        })
    }
    if (u.pathname === '/api/sessions/S1/info') return sess('S1')
    if (u.pathname === '/api/sessions/S2/info') return sess('S2')
    if (u.pathname === '/api/sessions/S3/info') return sess('S3', { capabilities: { branching: false } })
    if (u.pathname === '/api/sessions/S4/info') return sess('S4')
    if (u.pathname === '/api/sessions/S5/info') return sess('S5')
    if (u.pathname === '/api/sessions/S6/info') return sess('S6', { capabilities: { branching: false, messageRewrite: true } })
    if (u.pathname === '/api/chat/S6/messages') return body({ ok: true, payload: { messages: serverMessages.S6, branchId: 6, leafId: s6Tip, isStreaming: false } })
    if (u.pathname === '/api/chat/S6/entries') return body({ ok: true, payload: { branchId: 6, leafId: s6Tip, entries: [] } })
    if (u.pathname === '/api/chat/S1/messages') {
        apiCounts.messages++
        if (reconcileGate) await reconcileGate
        return body({ ok: true, payload: { messages: JSON.parse(JSON.stringify(serverMessages.S1)), isStreaming: false } })
    }
    if (u.pathname === '/api/chat/S1/entries') {
        apiCounts.entries++
        return body({ ok: true, payload: { leafId: 'e2', entries: [{ id: 'e1', parentId: null, type: 'message' }, { id: 'e2', parentId: 'e1', type: 'message' }] } })
    }
    if (u.pathname === '/api/chat/S2/messages') {
        return body({ ok: true, payload: { messages: JSON.parse(JSON.stringify(serverMessages.S2)), isStreaming: false } })
    }
    if (u.pathname === '/api/chat/S2/entries') {
        return body({ ok: true, payload: { leafId: 's2-1', entries: [{ id: 's2-1', parentId: null, type: 'message' }] } })
    }
    if (u.pathname === '/api/chat/S3/messages') {
        return body({ ok: true, payload: { messages: JSON.parse(JSON.stringify(serverMessages.S3)), isStreaming: false } })
    }
    if (u.pathname === '/api/chat/S3/entries') {
        apiCounts.s3Entries++
        return body({ ok: false, error: 'Branching disabled' }, 403)
    }
    if (u.pathname === '/api/chat/S4/messages') {
        return body({ ok: true, payload: { messages: JSON.parse(JSON.stringify(serverMessages.S4)), isStreaming: false } })
    }
    if (u.pathname === '/api/chat/S4/entries') {
        apiCounts.s4Entries++
        return body({ ok: false, error: 'Forbidden' }, 403)
    }
    if (u.pathname === '/api/chat/S5/messages') {
        return body({ ok: true, payload: { messages: JSON.parse(JSON.stringify(serverMessages.S5)), isStreaming: false } })
    }
    if (u.pathname === '/api/chat/S5/entries') {
        apiCounts.s5Entries++
        return body({ ok: true, payload: { leafId: null } })
    }
    return body({ ok: true, payload: {} })
}

const flushMicrotasks = async () => {
    for (let i = 0; i < 6; i++) await Promise.resolve()
}

const { useChatState } = await import('${'${STATE_SRC}'}')
const { useChatMessages } = await import('${'${MSGS_SRC}'}')
const { useUiSettingsStore } = await import('${'${STORE_SRC}'}')
const { useSessionsState, getSessionCapabilities, isSessionCommandAllowed } = await import('${'${SESSIONS_SRC}'}')
;(useUiSettingsStore() as any).apiBaseUrl = 'http://mock-api'
await useSessionsState().loadSessions()

const chat = useChatState() as any
const msgs = useChatMessages(chat as any)
const sse = (globalThis as any).__sse
const emit = (conn: string, event: string, data: any) => sse.handlers[conn].onEvent({ event, data })

// 1. 首次进入 S1：loadChatHistory 拉 1 次 /messages + 1 次 /entries，空闲 attach done 跳过
await chat.setSessionKey('S1')
emit('attach', 'message_state', { deltaMessages: [], isStreaming: false, pendingQueue: [] })
emit('attach', 'done', {})
sse.dones.attach()
await flushMicrotasks()
console.log('INITIAL messages=' + apiCounts.messages + ' entries=' + apiCounts.entries)

// A2 校验：chatMessages / sessionTree / pendingQueue 均为原始非 Proxy 数组，chatStream / liveToolPatches 保持深层响应式
const sd1 = chat.getSessionData('S1')
console.log('A2_PROXIES msgsProxy=' + isProxy(sd1.chatMessages) + ' msg0Proxy=' + isProxy(sd1.chatMessages[0]) + ' treeProxy=' + isProxy(sd1.sessionTree) + ' queueProxy=' + isProxy(sd1.pendingQueue) + ' patchProxy=' + isProxy(sd1.liveToolPatches))

// 2. 模拟切走 >1.5s 再切回空闲缓存会话 S1：deltaMessages: [] -> 跳过 /messages 与 /entries
await chat.setSessionKey('S2')
emit('attach', 'message_state', { deltaMessages: [], isStreaming: false })
emit('attach', 'done', {})
sse.dones.attach()
await flushMicrotasks()

fakeNow += 5000 // 超过 1500ms 新鲜窗口
apiCounts.messages = 0
apiCounts.entries = 0
await chat.setSessionKey('S1')
emit('attach', 'message_state', { deltaMessages: [], isStreaming: false, pendingQueue: [] })
emit('attach', 'done', {})
sse.dones.attach()
await flushMicrotasks()
console.log('CACHED_EMPTY_DELTA messages=' + apiCounts.messages + ' entries=' + apiCounts.entries)

// 3. 缓存切回 + 非空 deltaMessages -> 跳过 /messages，按需补拉 /entries，新消息立即落位
await chat.setSessionKey('S2')
await chat.setSessionKey('S1')
apiCounts.messages = 0
apiCounts.entries = 0
emit('attach', 'message_state', { deltaMessages: [{ role: 'user', content: 'from-other-tab', timestamp: 4, entryId: 'e3' }], isStreaming: false })
emit('attach', 'done', {})
sse.dones.attach()
await flushMicrotasks()
console.log('CACHED_WITH_DELTA messages=' + apiCounts.messages + ' entries=' + apiCounts.entries + ' count=' + chat.chatMessages.length)

// 4. 缓存切回 + 全量 messages 快照（跨分支/重置）-> 跳过 /messages，按需补拉 /entries
await chat.setSessionKey('S2')
await chat.setSessionKey('S1')
apiCounts.messages = 0
apiCounts.entries = 0
emit('attach', 'message_state', { messages: JSON.parse(JSON.stringify(serverMessages.S1)), isStreaming: false })
emit('attach', 'done', {})
sse.dones.attach()
await flushMicrotasks()
console.log('CACHED_FULL_SNAPSHOT messages=' + apiCounts.messages + ' entries=' + apiCounts.entries + ' count=' + chat.chatMessages.length)

// 5. 缓存切回 + 缺失 sessionTree 且 deltaMessages: [] -> 跳过 /messages，自愈补拉 /entries
sd1.sessionTree = null
await chat.setSessionKey('S2')
await chat.setSessionKey('S1')
apiCounts.messages = 0
apiCounts.entries = 0
emit('attach', 'message_state', { deltaMessages: [], isStreaming: false })
emit('attach', 'done', {})
sse.dones.attach()
await flushMicrotasks()
console.log('CACHED_NULL_TREE messages=' + apiCounts.messages + ' entries=' + apiCounts.entries)

// 6. 降级路径：message_state 未携带 messages / deltaMessages -> 仍回退 refreshSettledMessages（/messages + /entries）
await chat.setSessionKey('S2')
await chat.setSessionKey('S1')
apiCounts.messages = 0
apiCounts.entries = 0
emit('attach', 'message_state', { isStreaming: false })
emit('attach', 'done', {})
sse.dones.attach()
await flushMicrotasks()
console.log('DEGRADED_NO_AUTH messages=' + apiCounts.messages + ' entries=' + apiCounts.entries)

// 7. 真实流 done（isStreaming: true -> tool_execution_end 命中历史块 -> done）-> A2 历史工具终态响应式更新 + 必须全量刷新 /messages + /entries
await chat.setSessionKey('S2')
await chat.setSessionKey('S1')
apiCounts.messages = 0
apiCounts.entries = 0
emit('attach', 'message_state', { deltaMessages: [], isStreaming: true })
const origHistoryMsg = sd1.chatMessages[1]
emit('attach', 'tool_execution_end', { toolCallId: 'tc1', toolName: 'bash', result: { content: 'ok-out' }, isError: false })
const tcBlockAfterEnd = msgs.processedMessages.value.flatMap((m: any) => m.blocks).find((b: any) => b.toolCallId === 'tc1')
const origBlockUnmutated = origHistoryMsg.content[1].toolState === undefined
emit('attach', 'done', {})
sse.dones.attach()
await flushMicrotasks()
console.log('STREAMING_DONE messages=' + apiCounts.messages + ' entries=' + apiCounts.entries + ' tcState=' + tcBlockAfterEnd?.toolState + ' origUnmutated=' + origBlockUnmutated)

// 8. A4 editMessage：仅不可变替换命中单条消息，HTTP 失败（流未建立）回滚恢复原文本且不污染原对象
const beforeEditArr = sd1.chatMessages
const beforeEditMsg0 = beforeEditArr[0]
const editSubmission = {
    sessionId: 'S1',
    request: { entryId: 'e1', newText: 'edited-hello', media: { images: [], attachments: [] },
        expectedBranchId: 1, expectedTipId: 'e2', requestId: 'e4-edit' },
    optimisticContent: 'edited-hello',
}
const rejectedEdit = chat.editMessage(editSubmission)
const beforeAdmissionText = msgs.processedMessages.value[0]?.blocks?.[0]?.text
sse.handlers.edit.onError(Object.assign(new Error('HTTP 409'), { code: 409 }))
sse.dones.edit()
const rejected = await rejectedEdit
await flushMicrotasks()
const sameArrOnReject = sd1.chatMessages === beforeEditArr
const rejectedText = msgs.processedMessages.value[0]?.blocks?.[0]?.text

const acceptedEdit = chat.editMessage(editSubmission)
sse.handlers.edit.onOpen()
const beforeReceipt = msgs.processedMessages.value[0]?.blocks?.[0]?.text
emit('edit', 'edit_accepted', { requestId: 'e4-edit', entryId: 'e3', branchId: 2, duplicate: false })
const accepted = await acceptedEdit
const optimisticText = msgs.processedMessages.value[0]?.blocks?.[0]?.text
const origUnchangedDuringEdit = beforeEditMsg0.content === 'hello'
emit('edit', 'done', {})
sse.dones.edit()
await flushMicrotasks()
console.log('A4_EDIT pre=' + beforeAdmissionText + ' rejected=' + rejected + ' rejectedText=' + rejectedText
    + ' sameArr=' + sameArrOnReject + ' beforeReceipt=' + beforeReceipt + ' accepted=' + accepted
    + ' optimistic=' + optimisticText + ' origUnchanged=' + origUnchangedDuringEdit)

// A real lost-response path holds an authoritative snapshot read while another
// input is attempted. No new SSE, branch navigation or rewrite may start.
for (let i = 0; i < 30 && !sd1.chatMessages.some(m => m.entryId === 'e1'); i++) {
    await new Promise(r => setTimeout(r, 1))
}
let releaseReconcile
reconcileGate = new Promise<void>(resolve => { releaseReconcile = resolve })
const unknownEdit = chat.editMessage({ ...editSubmission, request: { ...editSubmission.request, requestId: 'lost-edit' } })
sse.handlers.edit.onError(new Error('connection lost before receipt'))
sse.dones.edit()
const unknownAccepted = await unknownEdit
await flushMicrotasks()
const locked = chat.editReconciling && chat.chatSending
const previousChatHandler = sse.handlers.chat
await chat.sendMessage('must-not-send-during-reconcile')
const editBlocked = !(await chat.editMessage(editSubmission))
const navigateBlocked = !(await chat.navigateBranch('e2'))
const sendBlocked = sse.handlers.chat === previousChatHandler
reconcileGate = undefined
releaseReconcile()
for (let i = 0; i < 100 && chat.editReconciling; i++) await new Promise(r => setTimeout(r, 1))
console.log('A4_UNKNOWN accepted=' + unknownAccepted + ' locked=' + locked + ' editBlocked=' + editBlocked
    + ' navigateBlocked=' + navigateBlocked + ' sendBlocked=' + sendBlocked + ' released=' + !chat.editReconciling
    + ' restored=' + (sd1.chatMessages[0]?.content === 'hello'))

// 9. 不支持 branching（S3）切回不触发 /entries；403 深链会话（S4）与显式无树会话（S5）切回不重复触发 /entries
await chat.setSessionKey('S3')
emit('attach', 'message_state', { deltaMessages: [], isStreaming: false })
emit('attach', 'done', {})
sse.dones.attach()
await flushMicrotasks()
await chat.setSessionKey('S2')
fakeNow += 5000
await chat.setSessionKey('S3')
emit('attach', 'message_state', { deltaMessages: [], isStreaming: false })
emit('attach', 'done', {})
sse.dones.attach()
await flushMicrotasks()
console.log('NO_BRANCHING_S3 entries=' + apiCounts.s3Entries)

await chat.setSessionKey('S4')
emit('attach', 'message_state', { deltaMessages: [], isStreaming: false })
emit('attach', 'done', {})
sse.dones.attach()
await flushMicrotasks()
const s4AfterInit = apiCounts.s4Entries
await chat.setSessionKey('S2')
fakeNow += 5000
await chat.setSessionKey('S4')
emit('attach', 'message_state', { deltaMessages: [], isStreaming: false })
emit('attach', 'done', {})
sse.dones.attach()
await flushMicrotasks()
console.log('FORBIDDEN_TREE_S4 init=' + s4AfterInit + ' total=' + apiCounts.s4Entries)

await chat.setSessionKey('S5')
emit('attach', 'message_state', { deltaMessages: [], isStreaming: false })
emit('attach', 'done', {})
sse.dones.attach()
await flushMicrotasks()
const s5AfterInit = apiCounts.s5Entries
await chat.setSessionKey('S2')
fakeNow += 5000
await chat.setSessionKey('S5')
emit('attach', 'message_state', { deltaMessages: [], isStreaming: false })
emit('attach', 'done', {})
sse.dones.attach()
await flushMicrotasks()
console.log('EMPTY_TREE_S5 init=' + s5AfterInit + ' total=' + apiCounts.s5Entries)

await chat.setSessionKey('S6')
emit('attach', 'message_state', { deltaMessages: [], branchId: 6, isStreaming: false })
emit('attach', 'done', {})
sse.dones.attach()
await flushMicrotasks()
const rewriteIdentity = await chat.captureEditIdentity('s6-1', 'S6')
s6Tip = 's6-2'
serverMessages.S6.push({ role: 'assistant', content: 'other device reply', timestamp: 8, entryId: 's6-2' })
const staleIdentity = await chat.captureEditIdentity('s6-1', 'S6')
await flushMicrotasks()
const refreshedIdentity = await chat.captureEditIdentity('s6-1', 'S6')
const missingIdentity = await chat.captureEditIdentity('not-visible', 'S6')
s6Tip = 's6-3'
const s6Delta = { role: 'assistant', content: 'attach delta', timestamp: 9, entryId: 's6-3' }
serverMessages.S6.push(s6Delta)
emit('attach', 'message_state', { deltaMessages: [s6Delta], isStreaming: false })
emit('attach', 'done', {})
sse.dones.attach()
await flushMicrotasks()
const attachedIdentity = await chat.captureEditIdentity('s6-1', 'S6')
const rewriteCaps = getSessionCapabilities(useSessionsState().findSessionLocal('S6'))
const noRewriteCaps = getSessionCapabilities(useSessionsState().findSessionLocal('S3'))
console.log('REWRITE_ONLY ' + JSON.stringify({ rewriteIdentity, staleIdentity, refreshedIdentity, missingIdentity, attachedIdentity, tree: chat.sessionTree, rewrite: rewriteCaps.messageRewrite, noRewrite: noRewriteCaps.messageRewrite, organization: isSessionCommandAllowed(rewriteCaps, { source: 'builtin', requiredCapability: 'branching' }), reset: isSessionCommandAllowed(rewriteCaps, { source: 'builtin' }), normal: isSessionCommandAllowed(getSessionCapabilities(null), { source: 'builtin', requiredCapability: 'branching' }) }))

// Exercise native receipts through the real send callback and a mocked transport.
await chat.setSessionKey('S1')
emit('attach', 'message_state', { deltaMessages: [], isStreaming: false })
emit('attach', 'done', {})
sse.dones.attach()
await flushMicrotasks()
const { useToast } = await import('${'${TOAST_SRC}'}')
const toast = useToast()
async function nativeDone(status: string, reason?: string, previousError = false, sessionId = 'S1') {
    toast.clear()
    apiCounts.messages = 0
    await chat.sendMessage('mock submit')
    if (previousError) emit('chat', 'error', { error: 'provider said no' })
    emit('chat', 'done', { sessionId, submission: { id: 1, conversationId: 2, status, reason } })
    sse.dones.chat()
    await new Promise(resolve => setTimeout(resolve, 0))
    const result = { errors: toast.toasts.value.filter((t: any) => t.type === 'error').map((t: any) => t.message), messages: apiCounts.messages, count: sd1.chatMessages.length }
    toast.clear()
    return result
}
const replies = [
    await nativeDone('unanswered', 'model_error'),
    await nativeDone('unanswered', 'aborted'),
    await nativeDone('unanswered', 'model_error', true),
    await nativeDone('unanswered', 'model_error', false, 'different'),
    await nativeDone('done'),
]
console.log('NATIVE_RECEIPTS ' + JSON.stringify(replies))
`

async function runBehaviorHarness(): Promise<Record<string, string>> {
    const entry = behaviorHarnessEntry
        .replace(/\$\{STATE_SRC\}/g, srcPath('src/composables/useChatState.ts'))
        .replace(/\$\{MSGS_SRC\}/g, srcPath('src/composables/useChatMessages.ts'))
        .replace(/\$\{STORE_SRC\}/g, srcPath('src/stores/setting.ts'))
        .replace(/\$\{SESSIONS_SRC\}/g, srcPath('src/composables/useSessionsState.ts'))
        .replace(/\$\{TOAST_SRC\}/g, srcPath('src/composables/useToast.ts'))

    const r = await build({
        stdin: {
            contents: entry,
            resolveDir: repoRoot,
            sourcefile: 'attach-idle-behavior.mts',
            loader: 'ts',
        },
        bundle: true,
        format: 'esm',
        platform: 'node',
        plugins: [stubPluginForBehavior()],
        write: false,
    })

    const outfile = path.join(os.tmpdir(), `seedcode-attach-idle-done-refresh-${process.pid}-${Date.now()}.mjs`)
    const { writeFile, rm } = await import('node:fs/promises')
    await writeFile(outfile, r.outputFiles[0].text)
    try {
        const { execFileSync } = await import('node:child_process')
        const out = execFileSync(process.execPath, [outfile], { encoding: 'utf8', cwd: repoRoot })
        return Object.fromEntries(
            out.split('\n').filter((l) => /^[A-Z0-9_]+ /.test(l)).map((l) => [l.slice(0, l.indexOf(' ')), l.slice(l.indexOf(' ') + 1)]),
        )
    } finally {
        await rm(outfile, { force: true })
    }
}

test('行为级：A3 空闲缓存会话切回跳过冗余 /messages（按需 /entries + 降级/真实流兜底）与 A2/A4 浅响应不可变替换', async () => {
    const lines = await runBehaviorHarness()

    assert.equal(lines.INITIAL, 'messages=1 entries=1', `首次进入应仅拉 1 次 /messages + /entries: ${lines.INITIAL}`)
    assert.equal(
        lines.A2_PROXIES,
        'msgsProxy=false msg0Proxy=false treeProxy=false queueProxy=false patchProxy=true',
        `A2 历史数组应非深层 Proxy，liveToolPatches 保持深层响应式: ${lines.A2_PROXIES}`,
    )
    assert.equal(lines.CACHED_EMPTY_DELTA, 'messages=0 entries=0', `空闲缓存切回且无变更应零重拉: ${lines.CACHED_EMPTY_DELTA}`)
    assert.equal(lines.CACHED_WITH_DELTA, 'messages=0 entries=1 count=3', `有增量消息应跳过 /messages 并补拉 /entries: ${lines.CACHED_WITH_DELTA}`)
    assert.equal(lines.CACHED_FULL_SNAPSHOT, 'messages=0 entries=1 count=2', `全量快照替换应跳过 /messages 并补拉 /entries: ${lines.CACHED_FULL_SNAPSHOT}`)
    assert.equal(lines.CACHED_NULL_TREE, 'messages=0 entries=1', `缺失 sessionTree 应自愈补拉 /entries 且不重拉 /messages: ${lines.CACHED_NULL_TREE}`)
    assert.equal(lines.DEGRADED_NO_AUTH, 'messages=1 entries=1', `未收权威 message_state 应回退全量刷新: ${lines.DEGRADED_NO_AUTH}`)
    assert.equal(
        lines.STREAMING_DONE,
        'messages=1 entries=1 tcState=success origUnmutated=true',
        `真实流 done 必须全量刷新，且历史 tool_execution_end 不可变更新触发响应: ${lines.STREAMING_DONE}`,
    )
    assert.equal(
        lines.A4_EDIT,
        'pre=hello rejected=false rejectedText=hello sameArr=true beforeReceipt=hello accepted=true optimistic=edited-hello origUnchanged=true',
        `A4 editMessage 应不可变替换单条消息并支持 O(1) 引用快照无损回滚: ${lines.A4_EDIT}`,
    )
    assert.equal(lines.A4_UNKNOWN, 'accepted=false locked=true editBlocked=true navigateBlocked=true sendBlocked=true released=true restored=true')
    assert.deepEqual(JSON.parse(lines.REWRITE_ONLY), { rewriteIdentity: { expectedBranchId: 6, expectedTipId: 's6-1' }, staleIdentity: null, refreshedIdentity: { expectedBranchId: 6, expectedTipId: 's6-2' }, missingIdentity: null, attachedIdentity: { expectedBranchId: 6, expectedTipId: 's6-3' }, tree: null, rewrite: true, noRewrite: false, organization: false, reset: true, normal: true })
    assert.equal(lines.NO_BRANCHING_S3, 'entries=0', `不支持 branching 的会话切回不得请求 /entries: ${lines.NO_BRANCHING_S3}`)
    assert.equal(lines.FORBIDDEN_TREE_S4, 'init=1 total=1', `深链 403 会话切回不得反复触发 /entries 403: ${lines.FORBIDDEN_TREE_S4}`)
    assert.deepEqual(JSON.parse(lines.NATIVE_RECEIPTS), [
        { errors: ['chat.submissionUnansweredReason'], messages: 1, count: 2 },
        { errors: [], messages: 1, count: 2 },
        { errors: ['provider said no'], messages: 1, count: 2 },
        { errors: [], messages: 1, count: 2 },
        { errors: [], messages: 1, count: 2 },
    ])
    assert.equal(lines.EMPTY_TREE_S5, 'init=1 total=1', `已显式拉取无树的会话切回不得反复触发 /entries: ${lines.EMPTY_TREE_S5}`)
})

