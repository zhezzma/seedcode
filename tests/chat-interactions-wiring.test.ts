/**
 * 引用回复 / 待处理导航的接线回归（esbuild 打包真实模块 + 桩替换网络与全局状态）：
 * - useChatMessages：meta.replyTo → 用户气泡 replyTo；并入气泡的扩展卡保留真实 entryId；
 *   正文长得像引用协议但没有 meta 的普通消息绝不被当成引用；
 * - usePendingInteractions：触发源只认「作用域 / 卡片变化 / 历史整体替换 / busy→idle /
 *   排队变化 / 回到前台」，逐字流式与本地增量不产生请求；切会话丢弃迟到响应。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { build } from 'esbuild'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const testDir = dirname(fileURLToPath(import.meta.url))
const repoRoot = join(testDir, '..')

const STUBS: Record<string, string> = {
    i18n: 'export const i18n = { global: { t: (k: string) => k, te: () => true, locale: { value: "zh" } }, t: (k: string) => k }; export default i18n;',
    'setting-store': 'export const useUiSettingsStore = () => ({ assistantMsgMerge: true, activeGatewayId: "gw", apiBaseUrl: "http://seed.test", token: "t" })',
    'api-client': `
export const requests: Array<{ path: string; signal: AbortSignal | undefined; resolve: (value: unknown) => void; reject: (error: unknown) => void }> = []
export function apiGet(path: string, _silent?: unknown, signal?: AbortSignal): Promise<unknown> {
    return new Promise((resolve, reject) => { requests.push({ path, signal, resolve, reject }) })
}
/** 应答并移除所有未应答请求 */
export function respondAll(payload: unknown): number {
    return requests.splice(0).filter(request => (request.resolve(payload), true)).length
}
`,
    'use-chat-state': `
import { reactive } from 'vue'
export const chatState = reactive({
    sessionKey: 's1', chatMessages: [], pendingQueue: [], settledRevision: 1, settledBranchId: 1,
    chatSending: false, chatRunId: null, chatStream: [] as unknown[],
})
export function useChatState() { return chatState as any }
`,
    'extension-runtime': "import { ref } from 'vue'\nexport const gatewayEpoch = ref(0)",
}

function stubPlugin() {
    return {
        name: 'chat-interactions-wiring-stubs',
        setup(b: any) {
            const filters: Array<[RegExp, string]> = [
                [/\/i18n$/, 'i18n'],
                [/stores\/setting$/, 'setting-store'],
                [/\/api-client$/, 'api-client'],
                [/\/useChatState$/, 'use-chat-state'],
                [/\/extension-runtime$/, 'extension-runtime'],
            ]
            for (const [filter, name] of filters) {
                b.onResolve({ filter }, () => ({ path: name, namespace: 'stub' }))
            }
            b.onLoad({ filter: /.*/, namespace: 'stub' }, (args: any) => ({
                contents: STUBS[args.path],
                loader: 'ts',
                resolveDir: testDir,
            }))
        },
    }
}

let buildSeq = 0
async function runHarness(entry: string, globals: () => void = () => {}): Promise<any> {
    globals()
    const dir = join(repoRoot, 'node_modules', '.tmp-chat-interactions-test')
    await mkdir(dir, { recursive: true })
    // 每次构建唯一文件名：同 URL 的 ESM import 命中模块缓存会串台上一用例的 bundle
    const seq = ++buildSeq
    const infile = join(dir, `harness-${seq}.ts`)
    const outfile = join(dir, `harness-${seq}.mjs`)
    await writeFile(infile, entry, 'utf8')
    await build({
        entryPoints: [infile],
        bundle: true,
        format: 'esm',
        platform: 'node',
        outfile,
        plugins: [stubPlugin()],
        logLevel: 'silent',
        external: ['vue'],
    })
    const mod = await import(`file://${outfile.replace(/\\/g, '/')}`)
    try {
        return await mod.run()
    } finally {
        await rm(dir, { recursive: true, force: true })
    }
}

const browserGlobals = () => {
    const listeners: Record<string, Function> = {}
    ;(globalThis as any).__listeners = listeners
    ;(globalThis as any).window ??= {
        addEventListener: (type: string, fn: Function) => { listeners[`window:${type}`] = fn },
        removeEventListener: (type: string) => { delete listeners[`window:${type}`] },
    }
    ;(globalThis as any).document ??= {
        visibilityState: 'visible',
        addEventListener: (type: string, fn: Function) => { listeners[`document:${type}`] = fn },
        removeEventListener: (type: string) => { delete listeners[`document:${type}`] },
    }
}

// ── useChatMessages：引用回复与扩展卡 entryId 投影 ───────────────────────────

test('历史 user 消息的 meta.replyTo 投影为可定位引用；并入气泡的扩展卡保留真实 entryId', async () => {
    const result = await runHarness(`
import { reactive } from 'vue'
import { useChatMessages } from '../../src/composables/useChatMessages'
import { manifestViews } from '../../src/extensions/extension-registry'

export async function run() {
    manifestViews.value = [{ extensionId: 'question', slot: 'message-block', match: { customTypes: ['question:panel'] } }] as any
    const state = reactive({
        sessionKey: 's1',
        chatMessages: [
            { role: 'user', content: [{ type: 'text', text: '选一个方案' }], timestamp: 1, entryId: '1' },
            { role: 'assistant', content: [{ type: 'text', text: '好的' }], timestamp: 2, entryId: '2' },
            { type: 'custom_message', role: 'assistant', customType: 'question:panel', timestamp: 3, entryId: '3',
                content: { id: 'q1', question: '选一个方案', interaction: { id: 'q1', label: '选一个方案', kind: 'answer' } } },
            { role: 'user', content: 'Alpha', timestamp: 4, entryId: '4',
                meta: { replyTo: { entryId: '3', quote: '选一个方案', content: 'raw', data: { a: 1 } } } },
            // 正文长得像引用协议：没有 meta 就不是引用（禁止把普通消息文本当协议）
            { role: 'user', content: '> 选一个方案\\nAlpha', timestamp: 5, entryId: '5' },
            // replyTo 类型不符：不展示，也不得把原始 meta 渲染出来
            { role: 'user', content: 'Beta', timestamp: 6, entryId: '6', meta: { replyTo: { entryId: 3, quote: { raw: true } } } },
            // assistant 消息即使带 meta 也不产生引用
            { role: 'assistant', content: [{ type: 'text', text: 'ok' }], timestamp: 7, entryId: '7',
                meta: { replyTo: { entryId: '3', quote: 'x' } } },
        ],
        chatStream: null,
    })
    const { processedMessages, settledMessages } = useChatMessages(state as any)
    const msgs = processedMessages.value
    const extBlock = (m: any) => m.blocks.find((b: any) => b.type === 'ext-block')
    const history = {
        count: msgs.length,
        roles: msgs.map((m: any) => m.role),
        extEntryId: extBlock(msgs[1])?.extEntryId,
        bubbleEntryId: msgs[1].entryId,
        lastEntryId: msgs[1].lastEntryId,
        reply4: msgs[2].replyTo ?? null,
        reply5: msgs[3].replyTo ?? null,
        reply6: msgs[4].replyTo ?? null,
        hasErrorBlock: msgs[4].blocks.some((b: any) => b.type === 'error' || b.type === 'unknown'),
        settledReply: settledMessages.value[2].replyTo ?? null,
    }
    // 流式叠加（每帧重建末条消息与 blocks）不丢块 entryId / 引用
    state.chatStream = [{ type: 'text', text: 'streaming' }]
    const streaming = processedMessages.value
    const live = {
        lastRole: streaming[streaming.length - 1].role,
        extEntryId: extBlock(streaming[1])?.extEntryId,
        reply: streaming[2].replyTo ?? null,
    }
    return { history, live }
}
`)
    assert.equal(result.history.count, 6)
    assert.deepEqual(result.history.roles, ['user', 'assistant', 'user', 'user', 'user', 'assistant'])
    // 面板并入 AI 气泡：气泡 entryId 仍是组首条，块自带卡片真实 entryId
    assert.equal(result.history.bubbleEntryId, '2')
    assert.equal(result.history.extEntryId, '3')
    assert.equal(result.history.lastEntryId, '3')
    // 引用只保留 entryId + quote：原始模型载荷（content / data）不进入展示结构
    assert.deepEqual(result.history.reply4, { entryId: '3', quote: '选一个方案' })
    assert.equal(result.history.settledReply?.entryId, '3')
    assert.equal(result.history.reply5, null, '正文文本不是协议')
    assert.equal(result.history.reply6, null, '类型不符的 replyTo 视为无引用')
    assert.equal(result.history.hasErrorBlock, false, '不得把原始 meta 当未知块 JSON 渲染')
    // 流式叠加路径
    assert.deepEqual(result.live, { lastRole: 'assistant', extEntryId: '3', reply: { entryId: '3', quote: '选一个方案' } })
})

test('独立成泡的扩展卡与双面 InputEntry 卡同样带真实 entryId', async () => {
    const result = await runHarness(`
import { reactive } from 'vue'
import { useChatMessages } from '../../src/composables/useChatMessages'
import { manifestViews } from '../../src/extensions/extension-registry'

export async function run() {
    manifestViews.value = [{ extensionId: 'gate', slot: 'message-block', match: { customTypes: ['gate:request', 'gate:input'] } }] as any
    const state = reactive({
        sessionKey: 's1',
        chatMessages: [
            { role: 'user', content: 'hi', timestamp: 1, entryId: '1' },
            { type: 'custom_message', role: 'assistant', customType: 'gate:request', timestamp: 2, entryId: '2', content: { placement: 'standalone' } },
            { role: 'user', customType: 'gate:input', content: 'plain text for the model', details: { hidden: true }, timestamp: 3, entryId: '3' },
        ],
        chatStream: null,
    })
    const msgs = useChatMessages(state as any).processedMessages.value
    return msgs.map((m: any) => ({ role: m.role, entryId: m.entryId, ext: m.blocks.filter((b: any) => b.type === 'ext-block').map((b: any) => [b.extCustomType, b.extEntryId]) }))
}
`)
    assert.deepEqual(result, [
        { role: 'user', entryId: '1', ext: [] },
        { role: 'assistant', entryId: '2', ext: [['gate:request', '2']] },
        { role: 'assistant', entryId: '3', ext: [['gate:input', '3']] },
    ])
})

// ── usePendingInteractions：触发源与过期请求 ────────────────────────────────

test('待处理导航按需刷新：逐字流式与本地增量零请求，历史替换 / busy→idle / 排队 / 卡片 / 前台才刷新', async () => {
    const log = await runHarness(`
import { effectScope, nextTick } from 'vue'
import { usePendingInteractions } from '../../src/composables/usePendingInteractions'
import { chatState } from '../../src/composables/useChatState'
import { requests, respondAll } from '../../src/composables/api-client'
import { manifestViews } from '../../src/extensions/extension-registry'

export async function run() {
    const listeners = (globalThis as any).__listeners
    manifestViews.value = [
        { extensionId: 'question', slot: 'message-block', match: { customTypes: ['question:panel'] } },
        { extensionId: 'permission-gate', slot: 'message-block', match: { customTypes: ['permission-gate:request'] } },
    ] as any
    const card = (customType: string, interaction: object, entryId: string) => ({ type: 'custom_message', role: 'assistant', customType, content: { interaction }, entryId })
    const base = () => [
        { role: 'user', content: 'hi', entryId: '1' },
        { role: 'assistant', content: [], entryId: '2' },
        card('question:panel', { id: 'q1', label: '问题一', kind: 'answer' }, '3'),
    ]
    chatState.sessionKey = 'agent:conv'
    chatState.chatMessages = base()
    const flush = async () => { await nextTick(); for (let i = 0; i < 4; i++) await new Promise(resolve => setTimeout(resolve, 0)) }
    const log: string[] = []
    const ids = (items: any[]) => items.map(item => item.interaction.id).join(',')
    // 按扩展分别应答（模拟各扩展独立的 pending 账本）
    const answer = (ledger: Record<string, string[]>) => {
        for (const request of requests.splice(0)) {
            const extensionId = new URL(request.path, 'http://seed.test').pathname.split('/')[3]
            request.resolve({ pending: ledger[extensionId] ?? [] })
        }
    }

    const scope = effectScope()
    const { items } = scope.run(() => usePendingInteractions())!
    await flush()
    log.push('init:' + requests.map(r => r.path).join('|'))
    respondAll({ pending: ['q1', 'q-not-visible'] })
    await flush()
    log.push('items:' + items.value.map(item => item.extensionId + '/' + item.entryId + '/' + item.interaction.kind).join(','))

    // 逐字流式：200 次 chatStream 增量
    for (let i = 0; i < 200; i++) chatState.chatStream.push({ type: 'text', text: 'a' })
    await flush()
    log.push('stream:' + requests.length)
    // 本地增量：回显 / 固化追加、工具结果就地替换
    chatState.chatMessages = [...chatState.chatMessages, { role: 'user', content: 'echo' }]
    chatState.chatMessages = chatState.chatMessages.map((m: any, i: number) => (i === 1 ? { ...m, content: [{ type: 'text', text: 'x' }] } : m))
    await flush()
    log.push('incremental:' + requests.length)
    // busy → idle（run 收尾，含被停止 / 排队回答未投递）
    chatState.chatSending = true
    await flush()
    log.push('busy:' + requests.length)
    chatState.chatSending = false
    await flush()
    log.push('idle:' + requests.map(r => r.path).join('|'))
    respondAll({ pending: ['q1'] })
    await flush()
    // 消息历史整体替换 / 清空（done 补拉、abort、切分支、/reset，以及扩展通用 refreshMessages 广播促成的补拉）
    chatState.settledRevision++
    await flush()
    log.push('settled:' + requests.length)
    respondAll({ pending: ['q1'] })
    await flush()
    // 排队队列变化：撤回 / 清空尚未投递的回答
    chatState.pendingQueue = [{ id: 'queued', text: 'Alpha', mode: 'steer', timestamp: 1 }] as any
    await flush()
    log.push('queue:' + requests.length)
    respondAll({ pending: ['q1'] })
    await flush()
    // 新卡片实时到达：新增所属扩展一并查询
    chatState.chatMessages = [...chatState.chatMessages, card('permission-gate:request', { id: 'p1', label: '写文件', kind: 'approval' }, '9')]
    await flush()
    log.push('new-card:' + requests.map(r => r.path).join('|'))
    answer({ question: ['q1'], 'permission-gate': ['p1'] })
    await flush()
    log.push('items2:' + ids(items.value))
    // 扩展视图注销（禁用）：卡片立即失去归属（条目消失），归属变化触发重查且只查仍有卡片的扩展
    manifestViews.value = (manifestViews.value as any[]).filter((v: any) => v.extensionId !== 'permission-gate')
    await flush()
    log.push('unregistered:' + ids(items.value) + ':' + requests.map(r => r.path).join('|'))
    respondAll({ pending: ['q1'] })
    await flush()
    // 回到前台
    listeners['document:visibilitychange']()
    await flush()
    log.push('visible:' + requests.length)
    // 切会话：在途请求被中止，迟到响应不得落到新会话的账本
    chatState.chatMessages = [...base(), card('question:panel', { id: 'q9', label: '另一会话', kind: 'answer' }, '30')]
    chatState.sessionKey = 's2'
    chatState.settledRevision = 0
    await flush()
    const stale = requests[0], fresh = requests[1]
    log.push('switch:' + stale.signal.aborted + ':' + fresh.path)
    stale.resolve({ pending: ['q9'] })
    await flush()
    log.push('stale-ignored:' + ids(items.value))
    fresh.resolve({ pending: ['q9'] })
    await flush()
    log.push('fresh:' + ids(items.value))
    // 作用域销毁：解绑前台监听、中止在途请求
    const before = requests.length
    scope.stop()
    log.push('disposed:' + Object.keys(listeners).join(',') + ':' + requests.slice(before).every(r => r.signal?.aborted))
    return log
}
`, browserGlobals)
    assert.deepEqual(log, [
        // 请求路径按扩展 + 会话编码；未注册视图 / 无卡片不发请求
        'init:/api/extensions/question/sessions/agent%3Aconv/interactions',
        'items:question/3/answer',
        'stream:0',
        'incremental:0',
        'busy:0',
        'idle:/api/extensions/question/sessions/agent%3Aconv/interactions',
        'settled:1',
        'queue:1',
        'new-card:/api/extensions/question/sessions/agent%3Aconv/interactions|/api/extensions/permission-gate/sessions/agent%3Aconv/interactions',
        'items2:q1,p1',
        'unregistered:q1:/api/extensions/question/sessions/agent%3Aconv/interactions',
        'visible:1',
        'switch:true:/api/extensions/question/sessions/s2/interactions',
        'stale-ignored:',
        'fresh:q9',
        'disposed::true',
    ])
})

test('待处理导航对扩展 ID 无特判：任意扩展（ext-a）注册 message-block 视图后，其卡片即被查询并进入列表', async () => {
    const result = await runHarness(`
import { effectScope, nextTick } from 'vue'
import { usePendingInteractions } from '../../src/composables/usePendingInteractions'
import { chatState } from '../../src/composables/useChatState'
import { requests } from '../../src/composables/api-client'
import { manifestViews } from '../../src/extensions/extension-registry'

export async function run() {
    manifestViews.value = [{ extensionId: 'ext-a', slot: 'message-block', match: { customTypes: ['ext-a:panel'] } }] as any
    chatState.sessionKey = 's1'
    chatState.chatMessages = [
        { role: 'user', content: 'hi', entryId: '1' },
        { type: 'custom_message', role: 'assistant', customType: 'ext-a:panel', entryId: '2', content: { interaction: { id: 'x1', label: '任意扩展的卡', kind: 'answer' } } },
    ]
    const flush = async () => { await nextTick(); for (let i = 0; i < 4; i++) await new Promise(resolve => setTimeout(resolve, 0)) }
    const scope = effectScope()
    const { items } = scope.run(() => usePendingInteractions())!
    await flush()
    const paths = requests.map(r => r.path)
    for (const request of requests.splice(0)) request.resolve({ pending: ['x1'] })
    await flush()
    const listed = items.value.map(item => item.extensionId + '/' + item.entryId + '/' + item.interaction.id)
    scope.stop()
    return { paths, listed }
}
`, browserGlobals)
    assert.deepEqual(result, {
        paths: ['/api/extensions/ext-a/sessions/s1/interactions'],
        listed: ['ext-a/2/x1'],
    })
})

test('待处理导航在同一 tick 销毁作用域时不发送已排队的初次请求', async () => {
    const paths = await runHarness(`
import { effectScope } from 'vue'
import { usePendingInteractions } from '../../src/composables/usePendingInteractions'
import { chatState } from '../../src/composables/useChatState'
import { requests } from '../../src/composables/api-client'
import { manifestViews } from '../../src/extensions/extension-registry'

export async function run() {
    manifestViews.value = [{ extensionId: 'ext-a', slot: 'message-block', match: { customTypes: ['ext-a:panel'] } }] as any
    chatState.chatMessages = [
        { type: 'custom_message', role: 'assistant', customType: 'ext-a:panel', entryId: '2', content: { interaction: { id: 'x1', label: '待回答', kind: 'answer' } } },
    ]
    const scope = effectScope()
    scope.run(usePendingInteractions)
    scope.stop()
    // 等到排队的 refresh 和 tracker 内发请求的微任务都已出队。
    await new Promise(resolve => setTimeout(resolve, 0))
    return requests.map(request => request.path)
}
`, browserGlobals)
    assert.deepEqual(paths, [])
})

// ── 实时回显与历史整体替换的源码钉子 ────────────────────────────────────────

const read = (rel: string) => readFileSync(join(repoRoot, rel), 'utf8').replace(/\r\n/g, '\n')

test('实时 user 回显透传 meta（引用回复不等到 done 补拉才出现）', () => {
    const source = read('src/composables/useChatState.ts')
    const start = source.indexOf("if (echoMsg?.role === 'user')")
    const end = source.indexOf("if (echoMsg?.role === 'assistant')", start)
    assert.ok(start > -1 && end > start, 'message_start 的 user 回显分支应存在')
    const branch = source.slice(start, end)
    // 队列转正与兜底追加两条路径都带 meta
    assert.equal((branch.match(/\.\.\.\(userEchoMeta\(echoMsg\)\)/g) ?? []).length, 2)
    assert.match(source, /function userEchoMeta\(echoMsg: \{ meta\?: unknown \}\)/)
})

test('每个历史全量出口都递增 settledRevision（done 补拉 / abort / load / 切分支 / 编辑回滚 / reset / attach 全量）', () => {
    const source = read('src/composables/useChatState.ts')
    assert.equal((source.match(/markHistorySettled\((?:sd|sessionData)\)/g) ?? []).length, 7, 'useChatState 的七个全量出口')
    assert.match(read('src/utils/chat-attach.ts'), /remountLocalReceipts\(sessionData\)\n\s*sessionData\.settledRevision \+= 1/)
    // 本地增量出口不递增
    for (const incremental of [
        "sessionData.chatMessages = [...sessionData.chatMessages, msg]",
        'sd.chatMessages = nextMsgs',
        'sessionData.chatMessages = [...sessionData.chatMessages, panelMsg]',
    ]) {
        const at = source.indexOf(incremental)
        assert.ok(at > -1, '增量出口应存在：' + incremental)
        assert.doesNotMatch(source.slice(at, at + 200), /markHistorySettled/, '本地增量不得计入历史整体替换：' + incremental)
    }
    // 待处理导航订阅的是代数本身，且不订阅任何具体扩展事件名
    const wiring = read('src/composables/usePendingInteractions.ts')
    assert.match(wiring, /watch\(\(\) => chatState\.settledRevision, refresh\)/)
    assert.match(wiring, /watch\(\(\) => chatState\.chatSending \|\| Boolean\(chatState\.chatRunId\)/)
    assert.doesNotMatch(wiring, /onExtensionEvent|ext\.[a-z]+_state/)
})

test('同一会话切实际分支：共享卡片账本立即清空，迟到响应和失败重查均不串显', async () => {
    const result = await runHarness(`
import { effectScope, nextTick } from 'vue'
import { usePendingInteractions } from '../../src/composables/usePendingInteractions'
import { chatState } from '../../src/composables/useChatState'
import { requests, respondAll } from '../../src/composables/api-client'
import { manifestViews } from '../../src/extensions/extension-registry'

export async function run() {
    manifestViews.value = [{ extensionId: 'ext-a', slot: 'message-block', match: { customTypes: ['ext-a:panel'] } }] as any
    chatState.chatMessages = [{ type: 'custom_message', customType: 'ext-a:panel', entryId: 'shared', content: { interaction: { id: 'shared', label: 'Question', kind: 'answer' } }}] as any
    const scope = effectScope()
    const { items } = scope.run(() => usePendingInteractions())!
    const flush = async () => { await nextTick(); for (let i = 0; i < 3; i++) await new Promise(r => setTimeout(r, 0)) }
    await flush()
    respondAll({ pending: ['shared'] })
    await flush()
    const initial = items.value.length
    chatState.settledRevision++
    await flush()
    const old = requests.shift()!
    chatState.settledBranchId = 2
    const immediately = items.value.length
    await flush()
    const next = requests.shift()!
    old.resolve({ pending: ['shared'] })
    next.reject(new Error('network'))
    await flush()
    const after = items.value.length
    scope.stop()
    return { initial, immediately, oldAborted: old.signal?.aborted, after, requestCount: requests.length }
}
`, browserGlobals)
    assert.deepEqual(result, { initial: 1, immediately: 0, oldAborted: true, after: 0, requestCount: 0 })
})
