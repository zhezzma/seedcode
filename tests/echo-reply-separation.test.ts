/**
 * 两种回显明确分离的行为级回归（useChatState message_start + pending queue）：
 *
 * 服务端契约：queue_state 条目仅交互回答携带 replyTo；回答落位时服务端发 user
 * message_start/message_end，content=短展示、entryId、meta.replyTo，无模型 JSON、
 * 无 replyData。普通消息与回答短展示相同时，两种回显必须各认各的 pending 项：
 * - 带 replyTo 的 echo 只按 replyTo.entryId 匹配（即使正文完全相同）；
 * - 普通 echo 不得消费带 replyTo 的回答项（文本相同也不行）；
 * - consumeInFlightSend 不吞带 replyTo 的 echo；
 * - message_start 先于/后于 queue_state 快照都要即时落位（无匹配才兜底追加），
 *   不再出现「气泡消失→done 才重现」。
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
        name: 'seedcode-echo-reply-separation-stubs',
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

const SESSION = 'S1'
const serverMessages: any[] = []
;(globalThis as any).fetch = async (url: string) => {
    const u = new URL(url)
    const body = (obj: any, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } })
    const sess = (id: string) => body({ ok: true, payload: { id, name: id, modelProvider: 'p0', model: 'm0', thinkingLevel: 'off', agentId: 'clear' } })
    if (u.pathname === '/api/sessions') return body({ ok: true, payload: { sessions: [{ id: SESSION, name: SESSION }] } })
    if (u.pathname === '/api/sessions/' + SESSION + '/info') return sess(SESSION)
    if (u.pathname === '/api/chat/' + SESSION + '/messages') return body({ ok: true, payload: { messages: serverMessages, isStreaming: false } })
    if (u.pathname === '/api/chat/' + SESSION + '/entries') return body({ ok: true, payload: { leafId: null, entries: [] } })
    return body({ ok: true, payload: {} })
}

const { useChatState } = await import('${'${STATE_SRC}'}')
const { useUiSettingsStore } = await import('${'${STORE_SRC}'}')
const { useSessionsState } = await import('${'${SESSIONS_SRC}'}')
const { applyQueueSnapshot } = await import('${'${PENDING_QUEUE_SRC}'}')
;(useUiSettingsStore() as any).apiBaseUrl = 'http://mock-api'
await useSessionsState().loadSessions()

const chat = useChatState() as any
const sse = (globalThis as any).__sse
const emit = (conn: string, event: string, data: any) => sse.handlers[conn].onEvent({ event, data })
const flush = async () => {
    for (let i = 0; i < 6; i++) await Promise.resolve()
    await new Promise((r) => setTimeout(r, 0))
}

await chat.setSessionKey(SESSION)
const sd = chat.getSessionData(SESSION)

const normalItem = () => ({ id: 'n1', mode: 'steer' as const, text: 'Alpha', timestamp: 1 })
const answerItem = (entryId: string, panelId: string) => ({
    id: 'a-' + panelId,
    mode: 'steer' as const,
    text: 'Alpha',
    queuePreview: 'Alpha',
    replyTo: { entryId, quote: 'Q' },
    timestamp: 2,
})
const answerEcho = (entryId: string, entryIdOfMessage: string) => ({
    message: { role: 'user', content: 'Alpha', entryId: entryIdOfMessage, meta: { replyTo: { entryId, quote: 'Q' } } },
})
const normalEcho = (entryIdOfMessage: string) => ({
    message: { role: 'user', content: 'Alpha', entryId: entryIdOfMessage },
})
const pendingIds = () => sd.pendingQueue.map((i: any) => i.id)
const bubbles = () => sd.chatMessages.map((m: any) => ({ content: m.content, replyTo: m.meta?.replyTo?.entryId ?? null }))
const log: Record<string, any> = {}

// 场景 1：message_start 先于 queue_state（回答 echo 即时消费回答项，快照不再复活）
sd.pendingQueue = [normalItem(), answerItem('card-1', 'p1')]
sd.chatMessages = []
emit('attach', 'message_start', answerEcho('card-1', 'e-a1'))
await flush()
applyQueueSnapshot(sd, 1, [normalItem()])
await flush()
log.s1 = { pending: pendingIds(), bubbles: bubbles() }

// 场景 2：queue_state 先于 message_start（回答项已被快照移除，echo 兜底追加）
sd.pendingQueue = [normalItem(), answerItem('card-1', 'p1')]
sd.chatMessages = []
applyQueueSnapshot(sd, 2, [normalItem()])
await flush()
emit('attach', 'message_start', answerEcho('card-1', 'e-a1'))
await flush()
log.s2 = { pending: pendingIds(), bubbles: bubbles() }

// 场景 3：in-flight 同文本第二 echo（回答 echo 不吞在途登记，普通 echo 仍被吞）
sd.pendingQueue = [answerItem('card-1', 'p1')]
sd.chatMessages = []
sd.inFlightSendTexts = ['Alpha']
emit('attach', 'message_start', answerEcho('card-1', 'e-a1'))
await flush()
const afterAnswer = { pending: pendingIds(), bubbles: bubbles(), inFlight: sd.inFlightSendTexts.slice() }
emit('attach', 'message_start', normalEcho('e-n1'))
await flush()
log.s3 = { afterAnswer, pending: pendingIds(), bubbles: bubbles(), inFlight: sd.inFlightSendTexts.slice() }

// 场景 4：同名回答（不同 panelId/entryId）各按 entryId 消费
sd.pendingQueue = [answerItem('card-1', 'p1'), answerItem('card-2', 'p2')]
sd.chatMessages = []
emit('attach', 'message_start', answerEcho('card-2', 'e-a2'))
await flush()
emit('attach', 'message_start', answerEcho('card-1', 'e-a1'))
await flush()
log.s4 = { pending: pendingIds(), bubbles: bubbles() }

// 场景 5：短展示相同的普通消息与回答互不误认领
sd.pendingQueue = [normalItem(), answerItem('card-1', 'p1')]
sd.chatMessages = []
emit('attach', 'message_start', normalEcho('e-n1'))
await flush()
emit('attach', 'message_start', answerEcho('card-1', 'e-a1'))
await flush()
log.s5 = { pending: pendingIds(), bubbles: bubbles() }


// 场景 6：编辑回复的旧签名 fallback 不能认领同内容的交互回答（无 entryId/requestId）。
sd.pendingQueue = [answerItem('card-1', 'p1')]
sd.chatMessages = [{ id: 'edit-opt', role: 'user', content: 'Alpha' }]
const { buildEditEchoSignature } = await import('\${EDIT_SRC}')
sd.inFlightEditEcho = { requestId: 'edit-request', signature: buildEditEchoSignature('Alpha'), optimisticId: 'edit-opt' }
const anonymousAnswer = { message: { role: 'user', content: 'Alpha', meta: { replyTo: { entryId: 'card-1', quote: 'Q' } } } }
emit('attach', 'message_start', anonymousAnswer)
emit('attach', 'message_end', anonymousAnswer)
await flush()
log.s6 = { pending: pendingIds(), bubbles: bubbles(), startSeen: !!sd.inFlightEditEcho.startSeen, endSeen: !!sd.inFlightEditEcho.endSeen }

console.log('ECHO ' + JSON.stringify(log))
`

const entry = harnessEntry
    .replace(/\$\{STATE_SRC\}/g, srcPath('src/composables/useChatState.ts'))
    .replace(/\$\{EDIT_SRC\}/g, srcPath('src/utils/edit-message.ts'))
    .replace(/\$\{STORE_SRC\}/g, srcPath('src/stores/setting.ts'))
    .replace(/\$\{SESSIONS_SRC\}/g, srcPath('src/composables/useSessionsState.ts'))
    .replace(/\$\{PENDING_QUEUE_SRC\}/g, srcPath('src/utils/pending-queue.ts'))

async function runHarness(): Promise<Record<string, string>> {
    const r = await build({
        stdin: {
            contents: entry,
            resolveDir: repoRoot,
            sourcefile: 'echo-reply-separation.mts',
            loader: 'ts',
        },
        bundle: true,
        format: 'esm',
        platform: 'node',
        plugins: [stubPluginForTest()],
        write: false,
    })
    const outfile = join(testDir, `.echo-reply-separation.${process.pid}.bundle.mjs`)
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

test('两种回显分离：message_start 先于/后于 queue_state、in-flight 同文本、同名回答、短展示相同', async () => {
    const lines = await runHarness()
    const log = JSON.parse(lines.ECHO)

    // 场景 1：回答 echo 先到 → 即时消费回答项；随后快照不得复活/重复
    assert.deepEqual(log.s1, {
        pending: ['n1'],
        bubbles: [{ content: 'Alpha', replyTo: 'card-1' }],
    }, `message_start 先于 queue_state: ${lines.ECHO}`)

    // 场景 2：快照先移除回答项 → echo 无匹配兜底追加，仍即时落位（不等 done）
    assert.deepEqual(log.s2, {
        pending: ['n1'],
        bubbles: [{ content: 'Alpha', replyTo: 'card-1' }],
    }, `queue_state 先于 message_start: ${lines.ECHO}`)

    // 场景 3：回答 echo 不吞在途登记（登记保留），普通 echo 仍被在途登记吞掉
    assert.deepEqual(log.s3.afterAnswer, {
        pending: [],
        bubbles: [{ content: 'Alpha', replyTo: 'card-1' }],
        inFlight: ['Alpha'],
    }, `回答 echo 不得被在途登记吞: ${lines.ECHO}`)
    assert.deepEqual(log.s3.pending, [])
    assert.deepEqual(log.s3.bubbles, [{ content: 'Alpha', replyTo: 'card-1' }], '普通 echo 被在途登记吞掉，不产生第二气泡')
    assert.deepEqual(log.s3.inFlight, [], '普通 echo 消费在途登记')

    // 场景 4：同名回答（不同 panelId/entryId）各认各的项
    assert.deepEqual(log.s4, {
        pending: [],
        bubbles: [{ content: 'Alpha', replyTo: 'card-2' }, { content: 'Alpha', replyTo: 'card-1' }],
    }, `同名回答: ${lines.ECHO}`)

    // 场景 5：短展示相同的普通消息与回答互不误认领
    assert.deepEqual(log.s5, {
        pending: [],
        bubbles: [{ content: 'Alpha', replyTo: null }, { content: 'Alpha', replyTo: 'card-1' }],
    }, `短展示相同: ${lines.ECHO}`)

    assert.deepEqual(log.s6, {
        pending: [],
        bubbles: [{ content: 'Alpha', replyTo: null }, { content: 'Alpha', replyTo: 'card-1' }],
        startSeen: false,
        endSeen: false,
    }, '交互回答不得命中编辑回显签名')
})
