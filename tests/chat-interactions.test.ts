/**
 * 通用交互引用回复 / 待处理导航的纯逻辑回归：
 * - 信任边界校验（meta.replyTo、content.interaction、/interactions 响应）；
 * - 可见交互卡收集、按扩展分组、与 pending 账本取交集；
 * - pending 账本追踪器：按扩展合批、在飞合并、作用域切换丢弃迟到响应、失败保留旧账本。
 *
 * 均为 node:test 直接导入（被测模块零 Vue 组件 / DOM / 网络依赖）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
    collectInteractionCards,
    findReplyTargetCard,
    groupCardsByExtension,
    interactionCardsSignature,
    intersectPendingInteractions,
    parseInteraction,
    parseReplyQuote,
    type InteractionCard,
} from '../src/utils/chat-interactions.ts'
import { createPendingInteractionsTracker, parsePendingIds } from '../src/composables/pending-interactions.ts'

// ── 引用回复：结构化 meta 校验 ────────────────────────────────────────────────

test('parseReplyQuote 只认 meta.replyTo 的结构化字段，额外载荷不进入展示结构', () => {
    assert.deepEqual(parseReplyQuote({ replyTo: { entryId: '12', quote: '选哪个方案？' } }), { entryId: '12', quote: '选哪个方案？' })
    // 模型侧仍会读到 content / data 等原始载荷：展示结构只保留 entryId + quote，不暴露原始 JSON
    assert.deepEqual(
        parseReplyQuote({ replyTo: { entryId: '12', quote: 'q', content: 'raw', data: { a: 1 } }, requestId: 'r' }),
        { entryId: '12', quote: 'q' },
    )
    // 引用文本为空仍可定位
    assert.deepEqual(parseReplyQuote({ replyTo: { entryId: '12', quote: '' } }), { entryId: '12', quote: '' })
})

test('parseReplyQuote 字段缺失 / 类型不符一律视为无引用', () => {
    const invalid: unknown[] = [
        undefined, null, 'replyTo', {}, { replyTo: null }, { replyTo: 'x' }, { replyTo: [] }, { replyTo: {} },
        { replyTo: { entryId: 12, quote: 'q' } }, { replyTo: { entryId: '', quote: 'q' } },
        { replyTo: { entryId: '12' } }, { replyTo: { entryId: '12', quote: 7 } },
    ]
    for (const meta of invalid) assert.equal(parseReplyQuote(meta), null, JSON.stringify(meta))
})

// ── 交互卡：content.interaction 校验 ─────────────────────────────────────────

test('parseInteraction 接受 answer / approval 两类，其余按无交互处理', () => {
    assert.deepEqual(parseInteraction({ id: 'q1', interaction: { id: 'q1', label: '选一个', kind: 'answer', callId: 'c1' } }),
        { id: 'q1', label: '选一个', kind: 'answer' })
    assert.deepEqual(parseInteraction({ interaction: { id: 'p1', label: 'rm -rf', kind: 'approval' } }),
        { id: 'p1', label: 'rm -rf', kind: 'approval' })
    const invalid: unknown[] = [
        undefined, null, 'text', [], {}, { interaction: null }, { interaction: 'x' },
        { interaction: { id: 'x', label: 'l', kind: 'confirm' } },
        { interaction: { id: '', label: 'l', kind: 'answer' } },
        { interaction: { id: 'x', label: 1, kind: 'answer' } },
        { interaction: { label: 'l', kind: 'answer' } },
    ]
    for (const content of invalid) assert.equal(parseInteraction(content), null, JSON.stringify(content))
})

const OWNERS: Record<string, string> = { 'question:panel': 'question', 'permission-gate:request': 'permission-gate' }
const resolveOwner = (customType: string) => OWNERS[customType]
const card = (customType: string, interaction: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
    type: 'custom_message', role: 'assistant', customType,
    content: { id: interaction.id, interaction }, entryId: `e-${String(interaction.id)}`, ...extra,
})

test('collectInteractionCards：只收当前分支内已注册视图 + 真实 entryId + 合法 interaction 的 custom_message，保持时间序', () => {
    const messages: any[] = [
        { role: 'user', content: 'hi', entryId: '1', meta: { replyTo: { entryId: '2', quote: 'x' } } },
        card('question:panel', { id: 'q1', label: '选一个', kind: 'answer' }),
        // 未注册 message-block 视图的 customType：无主，不收（也不为其发请求）
        card('other:panel', { id: 'o1', label: 'x', kind: 'answer' }),
        // 面向模型、不进聊天记录的卡片
        card('question:panel', { id: 'q2', label: '隐藏', kind: 'answer' }, { display: false }),
        // 旧卡片没有 interaction 描述
        { type: 'custom_message', role: 'assistant', customType: 'question:panel', content: { id: 'q0' }, entryId: 'e-q0' },
        // 缺 entryId 无法定位
        { type: 'custom_message', role: 'assistant', customType: 'question:panel', content: { interaction: { id: 'q3', label: 'x', kind: 'answer' } } },
        card('permission-gate:request', { id: 'p1', label: 'write a.txt', kind: 'approval' }),
        { role: 'assistant', content: [{ type: 'text', text: 'done' }], entryId: '9' },
    ]
    assert.deepEqual(
        collectInteractionCards(messages, resolveOwner).map(item => [item.extensionId, item.entryId, item.interaction.id, item.interaction.kind]),
        [['question', 'e-q1', 'q1', 'answer'], ['permission-gate', 'e-p1', 'p1', 'approval']],
    )
    // 扩展被禁用 / 视图注销后卡片随之失去归属
    assert.deepEqual(collectInteractionCards(messages, () => undefined), [])
})

test('groupCardsByExtension 与 intersectPendingInteractions：pending 账本按扩展取交集，保持消息时间序', () => {
    const cards = collectInteractionCards([
        card('permission-gate:request', { id: 'p1', label: '审批', kind: 'approval' }),
        card('question:panel', { id: 'q1', label: '问题一', kind: 'answer' }),
        card('question:panel', { id: 'q2', label: '问题二', kind: 'answer' }),
    ], resolveOwner)
    const groups = groupCardsByExtension(cards)
    assert.deepEqual([...groups.keys()].sort(), ['permission-gate', 'question'])
    assert.equal(groups.get('question')?.length, 2)

    // 只有两张仍挂起：另一分支 / 已回答的交互即使出现在账本里也不显示（不在可见历史）
    const pending = new Map<string, readonly string[]>([
        ['question', ['q2', 'q-other-branch']],
        ['permission-gate', ['p1']],
        ['disabled-ext', ['x']],
    ])
    assert.deepEqual(
        intersectPendingInteractions(cards, pending).map(item => item.interaction.id),
        ['p1', 'q2'],
    )
    assert.deepEqual(intersectPendingInteractions(cards, new Map()), [])
    // 空账本条目不会误命中
    assert.deepEqual(intersectPendingInteractions(cards, new Map([['question', []], ['permission-gate', []]])), [])
})

test('interactionCardsSignature 只随卡片增删 / 归属变化而变，流式不改卡片时签名稳定', () => {
    const first = collectInteractionCards([card('question:panel', { id: 'q1', label: 'l', kind: 'answer' })], resolveOwner)
    const signature = interactionCardsSignature(first)
    // 重新投影产生的新对象：签名不变（不触发重查）
    assert.equal(interactionCardsSignature(collectInteractionCards([card('question:panel', { id: 'q1', label: '改了标题', kind: 'answer' })], resolveOwner)), signature)
    assert.notEqual(interactionCardsSignature([...first, ...collectInteractionCards([card('question:panel', { id: 'q2', label: 'l', kind: 'answer' })], resolveOwner)]), signature)
    assert.notEqual(interactionCardsSignature(collectInteractionCards([card('question:panel', { id: 'q1', label: 'l', kind: 'answer' })], () => 'relocated')), signature)
})

test('findReplyTargetCard：引用目标必须是当前分支内仍由已注册视图渲染的 custom_message', () => {
    const target = { entryId: 'e-q1', quote: '选一个' }
    const messages: any[] = [
        card('question:panel', { id: 'q1', label: '选一个', kind: 'answer' }),
        { role: 'user', content: 'Alpha', entryId: 'u2' },
    ]
    const hasView = (customType: string) => customType === 'question:panel'
    assert.equal(findReplyTargetCard(target, messages, hasView)?.entryId, 'e-q1')
    // 目标不在当前分支
    assert.equal(findReplyTargetCard(target, [{ role: 'user', content: 'x', entryId: 'u2' }], hasView), undefined)
    // 目标指向普通消息而非 custom_message
    assert.equal(findReplyTargetCard({ entryId: 'u2', quote: 'x' }, messages, hasView), undefined)
    // 扩展视图已注销
    assert.equal(findReplyTargetCard(target, messages, () => false), undefined)
    // display=false（面向模型、不进聊天记录）的卡不可定位
    assert.equal(findReplyTargetCard(target, [{ ...card('question:panel', { id: 'q1', label: '选一个', kind: 'answer' }), display: false }], hasView), undefined)
    assert.equal(findReplyTargetCard(undefined, messages, hasView), undefined)
})

// ── pending 账本追踪器 ───────────────────────────────────────────────────────

interface FakeCall {
    extensionId: string
    sessionId: string
    signal: AbortSignal
    resolve: (payload: unknown) => void
    reject: (error: unknown) => void
}

/** 可控 fetch：每个请求挂起，测试显式应答 / 失败 */
function fakeFetch() {
    const calls: FakeCall[] = []
    const fetchPending = (extensionId: string, sessionId: string, signal: AbortSignal) => new Promise<unknown>((resolve, reject) => {
        calls.push({ extensionId, sessionId, signal, resolve, reject })
    })
    return { calls, fetchPending }
}

/** 让微任务链（请求发起 / 落定 / 补拉）全部跑完 */
const settle = async () => {
    for (let i = 0; i < 4; i++) await new Promise(resolve => setTimeout(resolve, 0))
}

const QUESTION_CARD: InteractionCard = { entryId: 'e-q1', extensionId: 'question', interaction: { id: 'q1', label: '选一个', kind: 'answer' } }
const GATE_CARD: InteractionCard = { entryId: 'e-p1', extensionId: 'permission-gate', interaction: { id: 'p1', label: 'write', kind: 'approval' } }
const target = (scope: string, groups: Array<[string, InteractionCard[]]>) => ({ scope, sessionId: 'sess', groups: new Map(groups) })

test('parsePendingIds：{ pending: string[] } 以外一律按空账本', () => {
    assert.deepEqual(parsePendingIds({ pending: ['a', 'b'] }), ['a', 'b'])
    assert.deepEqual(parsePendingIds({ pending: ['a', 1, '', null, 'b'] }), ['a', 'b'])
    for (const payload of [undefined, null, 'x', [], {}, { pending: 'a' }, { pending: null }]) {
        assert.deepEqual(parsePendingIds(payload), [], JSON.stringify(payload))
    }
})

test('追踪器按扩展合批：每个拥有可见卡片的扩展一次请求，无卡片不发请求', async () => {
    const { calls, fetchPending } = fakeFetch()
    const tracker = createPendingInteractionsTracker(fetchPending)

    tracker.load(target('s1', [['question', [QUESTION_CARD]], ['permission-gate', [GATE_CARD]]]))
    await settle()
    assert.deepEqual(calls.map(call => [call.extensionId, call.sessionId]), [['question', 'sess'], ['permission-gate', 'sess']])

    calls[0]!.resolve({ pending: ['q1', 'other'] })
    calls[1]!.resolve({ pending: [] })
    await settle()
    assert.deepEqual([...tracker.pending.value], [['question', ['q1', 'other']], ['permission-gate', []]])

    // 卡片全部离开当前分支：不发请求，账本随之回收
    tracker.load(target('s1', []))
    assert.equal(tracker.pending.value.size, 0)

    tracker.load(target('s1', [['question', [QUESTION_CARD]]]))
    await settle()
    assert.equal(calls.length, 3)
    calls[2]!.resolve({ pending: ['q1'] })
    await settle()
    assert.deepEqual([...tracker.pending.value], [['question', ['q1']]])
})

test('失去可见卡片的扩展：账本条目立即回收且不再请求，仍有卡片的扩展照常重查', async () => {
    const { calls, fetchPending } = fakeFetch()
    const tracker = createPendingInteractionsTracker(fetchPending)
    tracker.load(target('s1', [['question', [QUESTION_CARD]], ['permission-gate', [GATE_CARD]]]))
    await settle()
    calls[0]!.resolve({ pending: ['q1'] })
    calls[1]!.resolve({ pending: ['p1'] })
    await settle()
    assert.deepEqual([...tracker.pending.value.keys()], ['question', 'permission-gate'])

    tracker.load(target('s1', [['question', [QUESTION_CARD]]]))
    assert.deepEqual([...tracker.pending.value.keys()], ['question'], '审批卡离开当前分支的瞬间即从待处理列表消失')
    await settle()
    assert.equal(calls.length, 3)
    assert.equal(calls[2]!.extensionId, 'question')
    tracker.dispose()
})

test('同作用域在飞期间的多次触发合并为「落定后补拉一轮」，不并发叠加', async () => {
    const { calls, fetchPending } = fakeFetch()
    const tracker = createPendingInteractionsTracker(fetchPending)
    const same = target('s1', [['question', [QUESTION_CARD]]])

    tracker.load(same)
    await settle()
    tracker.load(same)
    tracker.load(same)
    await settle()
    assert.equal(calls.length, 1, '在飞期间的触发不另起请求')

    calls[0]!.resolve({ pending: [] })
    await settle()
    assert.equal(calls.length, 2, '落定后只补拉一轮')
    calls[1]!.resolve({ pending: ['q1'] })
    await settle()
    assert.equal(calls.length, 2)
    assert.deepEqual(tracker.pending.value.get('question'), ['q1'], '补拉结果（而非在飞期间的旧响应）落账')
})

test('挂起请求自动超时释放并执行最后一次待补拉，无需额外事件或周期轮询', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const { calls, fetchPending } = fakeFetch()
    const tracker = createPendingInteractionsTracker(fetchPending)
    const same = target('s1', [['question', [QUESTION_CARD]]])
    const microtasks = async () => { for (let i = 0; i < 12; i++) await Promise.resolve() }

    tracker.load(same)
    await microtasks()
    t.mock.timers.tick(14_000)
    tracker.load(same)
    await microtasks()
    assert.equal(calls.length, 1)
    assert.equal(calls[0]!.signal.aborted, false)

    // 本轮没有任何额外 load，超时也应中止原请求并补拉。
    t.mock.timers.tick(1_000)
    await microtasks()
    assert.equal(calls[0]!.signal.aborted, true)
    assert.equal(calls.length, 2)
    calls[0]!.resolve({ pending: ['stale'] })
    calls[1]!.resolve({ pending: ['q1'] })
    await microtasks()
    assert.deepEqual(tracker.pending.value.get('question'), ['q1'])

    // 一次普通挂起没有后续触发时，只释放槽，不自动无限重试。
    tracker.load(same)
    await microtasks()
    t.mock.timers.tick(60_000)
    await microtasks()
    assert.equal(calls.length, 3)
    assert.equal(calls[2]!.signal.aborted, true)
    tracker.dispose()
})

test('作用域切换（切会话 / 换网关）：中止在途请求、清空旧账本、迟到响应丢弃', async () => {
    const { calls, fetchPending } = fakeFetch()
    const tracker = createPendingInteractionsTracker(fetchPending)

    tracker.load(target('s1', [['question', [QUESTION_CARD]]]))
    await settle()
    const stale = calls[0]!

    tracker.load(target('s2', [['question', [QUESTION_CARD]]]))
    assert.equal(stale.signal.aborted, true, '旧作用域的在途请求被中止')
    assert.equal(tracker.pending.value.size, 0, '别的会话的账本不得串显')

    // 旧请求无视中止、迟到成功：不得落账
    stale.resolve({ pending: ['q1'] })
    await settle()
    assert.equal(calls.length, 2)
    assert.equal(tracker.pending.value.size, 0, '迟到响应被丢弃')

    calls[1]!.resolve({ pending: [] })
    await settle()
    assert.deepEqual([...tracker.pending.value], [['question', []]])
})

test('请求失败静默：保留同作用域内的上次账本；非法载荷按空账本', async () => {
    const { calls, fetchPending } = fakeFetch()
    const tracker = createPendingInteractionsTracker(fetchPending)
    const same = target('s1', [['question', [QUESTION_CARD]]])

    tracker.load(same)
    await settle()
    calls[0]!.resolve({ pending: ['q1'] })
    await settle()
    assert.deepEqual(tracker.pending.value.get('question'), ['q1'])

    tracker.load(same)
    await settle()
    calls[1]!.reject(new Error('network'))
    await settle()
    assert.deepEqual(tracker.pending.value.get('question'), ['q1'], '瞬时失败不抹掉仍可能挂起的交互')

    tracker.load(same)
    await settle()
    calls[2]!.resolve({ pending: 'not-an-array' })
    await settle()
    assert.deepEqual(tracker.pending.value.get('question'), [], '非法载荷按空账本')

    // 注入的 fetch 同步抛错：只算该扩展一次失败，不卡死在飞态
    const throwing = createPendingInteractionsTracker(() => { throw new Error('sync') })
    throwing.load(same)
    await settle()
    throwing.load(same)
    await settle()
})

test('dispose：中止在途请求，迟到响应不落账本', async () => {
    const { calls, fetchPending } = fakeFetch()
    const tracker = createPendingInteractionsTracker(fetchPending)
    tracker.load(target('s1', [['question', [QUESTION_CARD]]]))
    await settle()
    tracker.dispose()
    assert.equal(calls[0]!.signal.aborted, true)
    assert.equal(tracker.pending.value.size, 0)
    calls[0]!.resolve({ pending: ['q1'] })
    await settle()
    assert.equal(tracker.pending.value.size, 0)
})

test('各扩展独立落账与补拉：B 挂起不拖住 A 后续刷新', async () => {
    const { calls, fetchPending } = fakeFetch()
    const tracker = createPendingInteractionsTracker(fetchPending)
    const same = target('s1', [['question', [QUESTION_CARD]], ['permission-gate', [GATE_CARD]]])

    tracker.load(same)
    await settle()
    assert.equal(calls.length, 2)
    calls[0]!.resolve({ pending: ['q1'] })
    await settle()
    assert.deepEqual(tracker.pending.value.get('question'), ['q1'])

    // B 仍挂起，A 可立即重查，不等待 B 落定。
    tracker.load(same)
    await settle()
    assert.equal(calls.length, 3)
    assert.equal(calls[2]!.extensionId, 'question')
    calls[2]!.resolve({ pending: [] })
    await settle()
    assert.deepEqual(tracker.pending.value.get('question'), [])

    // B 落定后仅补拉自己的请求，A 不再重复。
    calls[1]!.resolve({ pending: ['p1'] })
    await settle()
    assert.equal(calls.length, 4)
    assert.equal(calls[3]!.extensionId, 'permission-gate')
    calls[3]!.resolve({ pending: [] })
    await settle()
    assert.deepEqual(tracker.pending.value.get('permission-gate'), [])
    tracker.dispose()
})
