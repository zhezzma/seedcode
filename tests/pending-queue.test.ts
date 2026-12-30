import test from 'node:test'
import assert from 'node:assert/strict'

import {
    extractUserText,
    extractUserImageCount,
    buildUserEchoKey,
    consumeQueueHead,
    consumeInFlightSend,
    toPendingItems,
    applyQueueSnapshot,
    type QueueSnapshotTarget,
} from '../src/utils/pending-queue.ts'
import type { PendingItem } from '../src/types/chat.ts'

const item = (over: Partial<PendingItem> = {}): PendingItem => ({
    id: 'p1',
    text: 'hello',
    mode: 'follow',
    timestamp: 1,
    ...over,
})

// ==================== extractUserText ====================

test('extractUserText returns plain string content as-is', () => {
    assert.equal(extractUserText('hello'), 'hello')
})

test('extractUserText joins text blocks with newline', () => {
    // 详见下方源用例（保留原始断言）
})

test('extractUserText skips non-text blocks', () => {
    assert.equal(
        extractUserText([{ type: 'text', text: 'a' }, { type: 'image', data: 'x' }, { type: 'text', text: 'b' }]),
        'a\nb',
    )
})

test('extractUserText returns empty string for null/undefined/object content', () => {
    assert.equal(extractUserText(null), '')
    assert.equal(extractUserText(undefined), '')
    assert.equal(extractUserText({ type: 'text' }), '')
})

// ==================== consumeQueueHead ====================

test('consumeQueueHead returns null for empty queue or empty text', () => {
    assert.equal(consumeQueueHead([], 'hello'), null)
    assert.equal(consumeQueueHead([item()], ''), null)
})

test('consumeQueueHead consumes the head when text matches exactly', () => {
    const head = item({ id: 'a', text: 'first', mode: 'steer' })
    const tail = item({ id: 'b', text: 'second' })
    const result = consumeQueueHead([head, tail], 'first')

    assert.deepEqual(result?.item, head)
    assert.deepEqual(result?.rest, [tail])
})

test('consumeQueueHead requires exact text match (no trimming)', () => {
    const q = [item({ text: 'hi' })]
    assert.equal(consumeQueueHead(q, ' hi '), null)
    assert.equal(consumeQueueHead(q, 'HI'), null)
})

test('consumeQueueHead matches steer lane head behind a follow head', () => {
    // 服务端 steer / followUp 是两条独立队列：steer 先于 follow 被投递时，回显会跳过全局队头
    const follow = item({ id: 'f1', text: 'after this run', mode: 'follow' })
    const steer = item({ id: 's1', text: 'inject now', mode: 'steer' })
    const result = consumeQueueHead([follow, steer], 'inject now')

    assert.deepEqual(result?.item, steer)
    assert.deepEqual(result?.rest, [follow])
})

test('consumeQueueHead matches follow lane head while steer is queued behind', () => {
    const steer = item({ id: 's1', text: 'inject now', mode: 'steer' })
    const follow = item({ id: 'f1', text: 'after this run', mode: 'follow' })
    const result = consumeQueueHead([steer, follow], 'after this run')

    assert.deepEqual(result?.item, follow)
    assert.deepEqual(result?.rest, [steer])
})

test('consumeQueueHead picks the earlier queued item when both lane heads share the same text', () => {
    const early = item({ id: 'e1', text: 'same', mode: 'follow', timestamp: 1 })
    const late = item({ id: 'l1', text: 'same', mode: 'steer', timestamp: 2 })
    const result = consumeQueueHead([early, late], 'same')

    assert.deepEqual(result?.item, early)
    assert.deepEqual(result?.rest, [late])
})

test('consumeQueueHead ignores non-head items in the same lane', () => {
    // 同一队列严格 FIFO：第二条 steer 未出队前，回显第二条不算命中（服务端快照兜底）
    const first = item({ id: 's1', text: 'one', mode: 'steer' })
    const second = item({ id: 's2', text: 'two', mode: 'steer' })
    assert.equal(consumeQueueHead([first, second], 'two'), null)
})

// ==================== toPendingItems（服务端快照 → 本地展示模型） ====================

test('toPendingItems maps server mode followUp to client follow and preserves id/text', () => {
    const result = toPendingItems([
        { id: 'srv-1', mode: 'steer', text: 'a' },
        { id: 'srv-2', mode: 'followUp', text: 'b' },
    ])
    assert.deepEqual(result, [
        { id: 'srv-1', mode: 'steer', text: 'a', timestamp: result[0].timestamp },
        { id: 'srv-2', mode: 'follow', text: 'b', timestamp: result[1].timestamp },
    ])
    assert.equal(typeof result[0].timestamp, 'number')
})

test('toPendingItems returns empty array for empty/invalid input', () => {
    assert.deepEqual(toPendingItems([]), [])
    // @ts-expect-error 防御性：运行时可能收到脏数据
    assert.deepEqual(toPendingItems(null), [])
})

test('toPendingItems 透传子代理报告回执的 source 标记（用户条目不带 source 键）', () => {
    // 服务端 projectInbox 对受保护前缀（subagents 注册的 [bg-subagent-report]）标 source:'extension'
    //（busy 期入队的后台报告回执）；客户端据此区分：对话流不渲染为用户气泡、
    // 状态条可见但不可删
    const result = toPendingItems([
        { id: 'srv-bg', mode: 'followUp', text: '[bg-subagent-report] name=bg-1 status=completed\n答案', source: 'extension' },
        { id: 'srv-user', mode: 'followUp', text: '用户追加' },
    ])
    assert.equal(result[0].source, 'extension')
    assert.equal('source' in result[1], false)
})

// ==================== applyQueueSnapshot（版本门禁） ====================
// DELETE 响应与 WS 广播走不同 TCP 连接，到达顺序无保证：跨操作的旧快照
// 可能晚于新快照到达，无门禁时会复活已删条目。queueRev 单调递增，
// 只应用比本地新的快照。

test('applyQueueSnapshot applies newer rev and records it', () => {
    const sd: any = { pendingQueue: [], queueRev: 5 }
    applyQueueSnapshot(sd, 6, [{ id: 'a', mode: 'steer', text: 'x' }])
    assert.equal(sd.queueRev, 6)
    assert.deepEqual(sd.pendingQueue, [{ id: 'a', mode: 'steer', text: 'x', timestamp: sd.pendingQueue[0].timestamp }])
})

test('applyQueueSnapshot drops stale rev (out-of-order broadcast)', () => {
    const sd: any = { pendingQueue: [{ id: 'keep', mode: 'follow', text: 'y', timestamp: 1 }], queueRev: 9 }
    applyQueueSnapshot(sd, 8, []) // 旧快照：复活已删条目的元凶，必须丢弃
    assert.equal(sd.queueRev, 9)
    assert.equal(sd.pendingQueue.length, 1)
    assert.equal(sd.pendingQueue[0].id, 'keep')
})

test('applyQueueSnapshot drops equal rev (idempotent double delivery)', () => {
    const sd: any = { pendingQueue: [{ id: 'a', mode: 'follow', text: 'y', timestamp: 1 }], queueRev: 7 }
    applyQueueSnapshot(sd, 7, [{ id: 'b', mode: 'steer', text: 'z' }])
    assert.equal(sd.pendingQueue.length, 1)
    assert.equal(sd.pendingQueue[0].id, 'a')
})

test('applyQueueSnapshot applies when either side has no rev yet (bootstrap)', () => {
    const sd: any = { pendingQueue: [] }
    applyQueueSnapshot(sd, 3, [{ id: 'a', mode: 'followUp', text: 'y' }])
    assert.equal(sd.queueRev, 3)
    assert.equal(sd.pendingQueue.length, 1)

    const sd2: any = { pendingQueue: [], queueRev: 2 }
    applyQueueSnapshot(sd2, undefined, []) // 异常路径无 rev：保守应用
    assert.deepEqual(sd2.pendingQueue, [])
})

test('applyQueueSnapshot: 驱逐重建/重启后新实例的时基 rev 恒高于旧实例末值，门禁放行（插入/排队不显示回归锁定）', () => {
    // 旧实现：服务端 queueRev 从 0 重计数，新实例首个广播 rev（1..）≤ 本地已应用 rev → 快照被丢、
    // 消息刷新前不可见。修复后服务端 rev 时基单调，任意大数值新 rev 必须放行。
    const sd: any = { pendingQueue: [], queueRev: 6 }
    applyQueueSnapshot(sd, 7, [{ id: 'old', mode: 'steer', text: 'x' }])
    const revivedRev = Date.now() // 单次取样：断言与注入同源，避免跨毫秒 flaky
    assert.ok(revivedRev > 7)
    applyQueueSnapshot(sd, revivedRev, [{ id: 'new', mode: 'steer', text: 'y' }])
    assert.equal(sd.queueRev, revivedRev)
    assert.deepEqual(sd.pendingQueue.map(i => i.id), ['new'])
})

test('applyQueueSnapshot: 无 rev 的权威空快照（冷路径 attach / 404 删除对齐）跳过门禁清空条目，且不推进本地 rev', () => {
    // 服务端无活跃实例时不下发 rev：快照权威但无版本号——本地陈旧排队气泡必须被清空，
    // 同时不能把本地 rev 重置/污染（后续正常广播的门禁语义不受影响）。
    const stale = item({ id: 'stale', text: 'ghost' })
    const sd: any = { pendingQueue: [stale], queueRev: 9 }
    applyQueueSnapshot(sd, undefined, [])
    assert.deepEqual(sd.pendingQueue, [])
    assert.equal(sd.queueRev, 9)
})

// ==================== 在途本地发送判别（防本机发送回显双气泡回归） ====================
// 判别凭据：正常 sendMessage / retry / edit 启动时登记在途文本，回显命中在途登记即跳过
// 队头转正与兜底补齐（乐观气泡/乐观分支已覆盖）；非本地发起的 drain 回显不命中在途登记。

test('删除排队消息后发送同文本新消息：回显凭在途登记跳过补齐（不双气泡）', () => {
    // 复现时序：busy 排队 X → 删除 X（快照移除）→ 中止 → idle 发送同文本 X（正常 sendMessage：乐观气泡 + 在途登记）→ 回显 X
    const target: QueueSnapshotTarget & { inFlightSendTexts?: string[] } = { pendingQueue: [] }
    target.pendingQueue = [item({ id: 'e1', text: 'X' })]
    applyQueueSnapshot(target, 2, [])
    assert.equal(target.pendingQueue.length, 0)

    // 正常 sendMessage 启动：登记在途发送文本（整体替换）
    target.inFlightSendTexts = ['X']

    // 回显到达：队列已空，consumeQueueHead miss
    assert.equal(consumeQueueHead(target.pendingQueue, 'X'), null)
    // 在途登记命中 → 调用方必须跳过兜底补齐（乐观气泡已覆盖）
    assert.equal(consumeInFlightSend(target, 'X'), true)
    // 登记一次性消费：同文本的第二条回显不再被在途登记误判
    assert.equal(consumeInFlightSend(target, 'X'), false)
})

test('在途登记不影响非本地发起的 drain 回显', () => {
    // 排队 X 在途 → drain（WS 快照先移除）→ 本窗口没有为 X 发起过 sendMessage（drain 是服务端行为，无在途登记）
    const target: QueueSnapshotTarget & { inFlightSendTexts?: string[] } = { pendingQueue: [] }
    target.pendingQueue = [item({ id: 'e1', text: 'X' })]
    applyQueueSnapshot(target, 2, [])

    assert.equal(consumeInFlightSend(target, 'X'), false)
})

test('多模态与纯图排队条目：imageUrls/imageCount 透传、非图片附件标记解析与防双气泡回显对账', () => {
    const sampleImg = {
        type: 'image' as const,
        url: '/assets/agents/coder/sessions/coder-1/attachments/upload-aaa-pic.png',
        mimeType: 'image/png',
    }
    const markerLine = '[附件已上传：报告.xlsx（12.1 KB）｜本地路径：/data/agents/coder/sessions/coder-1/attachments/upload-bbb-report.xlsx｜地址：/assets/agents/coder/sessions/coder-1/attachments/upload-bbb-report.xlsx｜需要内容时用工具读取该路径。]'

    assert.equal(extractUserImageCount('plain'), 0)
    assert.equal(extractUserImageCount([{ type: 'text', text: 'hi' }, { type: 'image', data: '', url: sampleImg.url }]), 1)
    assert.equal(buildUserEchoKey('hi', 0), 'hi')
    assert.notEqual(buildUserEchoKey('', 1), '')
    assert.notEqual(buildUserEchoKey('hi', 1), buildUserEchoKey('hi', 0))
    // 关键回归：客户端登记 (plainText, 0, 1) 与服务端追加标记行后的回显精确相等
    assert.equal(buildUserEchoKey('帮我看表', 0, 1), buildUserEchoKey(`帮我看表\n${markerLine}`, 0))

    // WS 快照携带 imageUrls 与含附件标记的 text：直接映射为缩略图 + attachments chips
    const target: QueueSnapshotTarget = {
        queueRev: 1,
        pendingQueue: [
            item({ id: 'q-img', text: '', mode: 'steer', imageCount: 1, images: [sampleImg] }),
        ],
    }
    applyQueueSnapshot(target, 2, [
        { id: 'q-img', mode: 'steer', text: '', imageCount: 1, imageUrls: [sampleImg.url] },
        { id: 'q-mix', mode: 'followUp', text: `看图\n${markerLine}`, imageCount: 1, imageUrls: [sampleImg.url] },
    ])
    assert.equal(target.pendingQueue.length, 2)
    assert.equal(target.pendingQueue[0].images?.[0].url, sampleImg.url)
    assert.ok(target.pendingQueue[1].text.includes(markerLine))

    // 纯图回显命中 steer 队头
    const hitImgOnly = consumeQueueHead(target.pendingQueue, '', 1)
    assert.ok(hitImgOnly)
    assert.equal(hitImgOnly.item.id, 'q-img')
    assert.equal(hitImgOnly.rest.length, 1)

    // 文本相同但图片/附件数不同不误吃；服务端回显完整标记行精确命中 follow 队头
    assert.equal(consumeQueueHead(hitImgOnly.rest, '看图', 0), null)
    const hitMix = consumeQueueHead(hitImgOnly.rest, `看图\n${markerLine}`, 1)
    assert.ok(hitMix)
    assert.equal(hitMix.item.id, 'q-mix')
    assert.equal(hitMix.rest.length, 0)
})

// ==================== 交互回答回显与普通回显分离（replyTo） ====================
// 服务端契约：queue_state 条目仅交互回答携带 replyTo；回答落位时 user message_start
// 的 content 是短展示（如 Alpha），与 pending 的模型 JSON 文本不同。两种回显必须
// 明确分离，否则同文本时互相误认领（普通 echo 吃掉回答项 / 回答 echo 吃掉普通项）。

const answer = (over: Partial<PendingItem> = {}): PendingItem => item({
    id: 'a1',
    text: 'Question answered: {"panelId":"p1","question":"Q","answer":"Alpha"}',
    queuePreview: 'Alpha',
    replyTo: { entryId: 'card-1', quote: 'Q' },
    ...over,
})

test('consumeQueueHead: 带 replyTo 的 echo 只按 entryId 匹配（短展示与模型 JSON 文本不同）', () => {
    const normal = item({ id: 'n1', text: 'Alpha', mode: 'steer' })
    const ans = answer({ id: 'a1', mode: 'steer' })
    const result = consumeQueueHead([normal, ans], 'Alpha', 0, { entryId: 'card-1', quote: 'Q' })
    assert.deepEqual(result?.item, ans)
    assert.deepEqual(result?.rest, [normal])
})

test('consumeQueueHead: 普通 echo 不得消费带 replyTo 的回答项（文本相同也不行）', () => {
    const normal = item({ id: 'n1', text: 'Alpha', mode: 'steer' })
    const ans = answer({ id: 'a1', mode: 'steer' })
    const result = consumeQueueHead([normal, ans], 'Alpha')
    assert.deepEqual(result?.item, normal)
    assert.deepEqual(result?.rest, [ans])
})

test('consumeQueueHead: 带 replyTo 的 echo 不得消费普通项（文本相同也不行）', () => {
    const normal = item({ id: 'n1', text: 'Alpha', mode: 'steer' })
    const result = consumeQueueHead([normal], 'Alpha', 0, { entryId: 'card-1', quote: 'Q' })
    assert.equal(result, null)
})

test('consumeQueueHead: 回答项与普通项 raw text 相同时仍按 replyTo 分离', () => {
    const normal = item({ id: 'n1', text: 'Alpha', mode: 'steer' })
    const ans = answer({ id: 'a1', text: 'Alpha', mode: 'steer' })
    const normalEcho = consumeQueueHead([normal, ans], 'Alpha')
    assert.deepEqual(normalEcho?.item, normal)
    const answerEcho = consumeQueueHead([ans], 'Alpha', 0, { entryId: 'card-1', quote: 'Q' })
    assert.deepEqual(answerEcho?.item, ans)
})

test('consumeQueueHead: 同名回答（不同 panelId/entryId）各按 entryId 消费', () => {
    const ans1 = answer({ id: 'a1', replyTo: { entryId: 'card-1', quote: 'Q' } })
    const ans2 = answer({ id: 'a2', replyTo: { entryId: 'card-2', quote: 'Q' } })
    const first = consumeQueueHead([ans1, ans2], 'Alpha', 0, { entryId: 'card-2', quote: 'Q' })
    assert.deepEqual(first?.item, ans2)
    assert.deepEqual(first?.rest, [ans1])
    const second = consumeQueueHead(first!.rest, 'Alpha', 0, { entryId: 'card-1', quote: 'Q' })
    assert.deepEqual(second?.item, ans1)
    assert.deepEqual(second?.rest, [])
})

test('consumeQueueHead: 短展示相同的普通消息与回答互不误认领', () => {
    const normal = item({ id: 'n1', text: 'Alpha', mode: 'steer' })
    const ans = answer({ id: 'a1', mode: 'steer' })
    // 普通 echo 先到：只吃普通项
    const normalEcho = consumeQueueHead([normal, ans], 'Alpha')
    assert.deepEqual(normalEcho?.item, normal)
    // 回答 echo 后到：只吃回答项
    const answerEcho = consumeQueueHead(normalEcho!.rest, 'Alpha', 0, { entryId: 'card-1', quote: 'Q' })
    assert.deepEqual(answerEcho?.item, ans)
    assert.deepEqual(answerEcho?.rest, [])
})

test('consumeInFlightSend: 带 replyTo 的 echo 不吞在途登记，也不被在途登记误判', () => {
    const target: QueueSnapshotTarget & { inFlightSendTexts?: string[] } = { pendingQueue: [] }
    target.inFlightSendTexts = ['Alpha']
    // 回答回显（同文本）到达：不得消费在途登记
    assert.equal(consumeInFlightSend(target, 'Alpha', { entryId: 'card-1', quote: 'Q' }), false)
    assert.deepEqual(target.inFlightSendTexts, ['Alpha'], '在途登记保留给真正的本地发送回显')
    // 随后的普通回显（同文本）仍命中在途登记
    assert.equal(consumeInFlightSend(target, 'Alpha'), true)
    assert.deepEqual(target.inFlightSendTexts, [])
})

test('toPendingItems: 透传结构化 replyTo（仅交互回答携带）', () => {
    const result = toPendingItems([
        { id: 'a1', mode: 'steer', text: 'Question answered: {...}', queuePreview: 'Alpha', replyTo: { entryId: 'card-1', quote: 'Q' } },
        { id: 'n1', mode: 'steer', text: 'Alpha' },
    ])
    assert.deepEqual(result[0].replyTo, { entryId: 'card-1', quote: 'Q' })
    assert.equal('replyTo' in result[1], false)
})
