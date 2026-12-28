import test from 'node:test'
import assert from 'node:assert/strict'

import {
    createMessagingQueueState,
    buildMessagingDisplayText,
    applyMessagingSnapshot,
    addMessagingLocalItem,
    applyMessagingReceipt,
    failMessagingLocalItem,
    retryMessagingLocalItem,
    messagingDisplayItems,
    messagingMessagesPaths,
    dismissMessagingLocalItem,
} from '../src/utils/messaging-queue.ts'
import type {
    MessagingQueueItem,
    MessagingQueueState,
    MessagingSnapshot,
} from '../src/types/chat.ts'

const pending = (over: Partial<MessagingSnapshot['pending'][number]> = {}): MessagingSnapshot['pending'][number] => ({
    requestId: 'r1',
    text: 'hello',
    timestamp: 1,
    status: 'pending',
    ...over,
})

const delivered = (requestId: string, entryId: string): MessagingSnapshot['delivered'][number] => ({
    requestId,
    entryId,
    timestamp: 2,
})

const localItem = (over: Partial<MessagingQueueItem> = {}): MessagingQueueItem => ({
    requestId: 'r1',
    text: 'hello',
    timestamp: 1,
    status: 'pending',
    local: true,
    ...over,
})

const snapshot = (over: Partial<MessagingSnapshot> = {}): MessagingSnapshot => ({
    revision: 1,
    pending: [],
    delivered: [],
    cancelled: [],
    withdrawn: [],
    ...over,
})

// ==================== createMessagingQueueState ====================

test('createMessagingQueueState returns an empty revision-0 queue', () => {
    assert.deepEqual(createMessagingQueueState(), { revision: 0, items: [] })
})

// ==================== buildMessagingDisplayText ====================

test('buildMessagingDisplayText keeps plain text when there are no attachments', () => {
    assert.equal(buildMessagingDisplayText('hello'), 'hello')
    assert.equal(buildMessagingDisplayText('hello', []), 'hello')
})

test('buildMessagingDisplayText appends standard attachment marker lines for structured media', () => {
    const text = buildMessagingDisplayText('看报告', [{ url: '/assets/a/report.xlsx', name: 'report.xlsx', size: 1024 }])
    assert.ok(text.startsWith('看报告\n[附件已上传：report.xlsx（1 KB）｜本地路径：/assets/a/report.xlsx｜地址：/assets/a/report.xlsx｜'))
    // 纯附件（无正文）也渲染标记行，气泡复用 user 附件卡片
    const onlyAttachment = buildMessagingDisplayText('', [{ url: '/assets/a.png', name: 'a.png', size: 10 }])
    assert.ok(onlyAttachment.startsWith('[附件已上传：a.png（10 B）｜'))
})

// ==================== applyMessagingSnapshot: revision 门禁 ====================

test('applyMessagingSnapshot drops stale and equal revisions (out-of-order GET)', () => {
    const state: MessagingQueueState = { revision: 5, items: [localItem()] }
    assert.equal(applyMessagingSnapshot(state, snapshot({ revision: 4 })), state)
    assert.equal(applyMessagingSnapshot(state, snapshot({ revision: 5 })), state)
    const next = applyMessagingSnapshot(state, snapshot({ revision: 6 }))
    assert.equal(next.revision, 6)
    assert.notEqual(next, state)
})

test('applyMessagingSnapshot ignores null/undefined/non-integer revisions', () => {
    const state = createMessagingQueueState()
    assert.equal(applyMessagingSnapshot(state, null), state)
    assert.equal(applyMessagingSnapshot(state, undefined), state)
    // @ts-expect-error 防御性：运行时可能收到脏数据
    assert.equal(applyMessagingSnapshot(state, { revision: 1.5, pending: [], delivered: [] }), state)
})

// ==================== applyMessagingSnapshot: pending 重建 + 同 id 吃掉乐观 ====================

test('applyMessagingSnapshot rebuilds server pending items and eats the same-requestId optimistic item', () => {
    const state: MessagingQueueState = { revision: 0, items: [localItem({ requestId: 'r1' })] }
    const next = applyMessagingSnapshot(state, snapshot({
        pending: [pending({ requestId: 'r1', text: 'server text' })],
    }))
    assert.equal(next.items.length, 1)
    assert.equal(next.items[0].requestId, 'r1')
    assert.equal(next.items[0].text, 'server text')
    assert.equal(next.items[0].local, false)
})

test('applyMessagingSnapshot maps server images to URL image blocks and keeps structured attachments', () => {
    const next = applyMessagingSnapshot(createMessagingQueueState(), snapshot({
        pending: [pending({
            text: '看图',
            images: [{ url: '/assets/a.png', mimeType: 'image/png' }],
            attachments: [{ url: '/assets/b.pdf', name: 'b.pdf', size: 20 }],
        })],
    }))
    assert.deepEqual(next.items[0].images, [{ url: '/assets/a.png', mimeType: 'image/png', type: 'image' }])
    assert.deepEqual(next.items[0].attachments, [{ url: '/assets/b.pdf', name: 'b.pdf', size: 20 }])
    assert.ok(next.items[0].text.includes('[附件已上传：b.pdf'))
})

// ==================== applyMessagingSnapshot: 本地在途/失败保留 ====================

test('applyMessagingSnapshot keeps unresolved local pending/failed items that the server has not received', () => {
    const state: MessagingQueueState = {
        revision: 0,
        items: [
            localItem({ requestId: 'posting' }),
            localItem({ requestId: 'failed', status: 'failed', error: 'boom' }),
        ],
    }
    const next = applyMessagingSnapshot(state, snapshot({ revision: 1 }))
    assert.deepEqual(next.items.map(item => item.requestId), ['posting', 'failed'])
    assert.equal(next.items[1].status, 'failed')
})

test('applyMessagingSnapshot drops a local unsent item once the server no longer reports it', () => {
    // unsent 是服务端 pending 的一种状态；服务端已无该条目（cancel/reset 移除）时本地不得残留
    const state: MessagingQueueState = { revision: 0, items: [localItem({ status: 'unsent' })] }
    const next = applyMessagingSnapshot(state, snapshot({ revision: 1 }))
    assert.deepEqual(next.items, [])
})

// ==================== 精确 requestId→entryId 对账（用户指定的两个回归） ====================

test('本地仅 requestId 尚无 entryId，首次 GET 已 delivered 且历史有 entryId，该乐观项必须消失', () => {
    // 刷新可能先于 POST 响应到达：本地乐观项还没有 entryId，只有 requestId。
    // 快照 delivered 给出精确 requestId→entryId，且当次历史已可见该 entryId → 乐观项必须被消掉，
    // 否则真实气泡上屏后乐观气泡永久重复。
    const state: MessagingQueueState = { revision: 0, items: [localItem({ requestId: 'r1' })] }
    const visible = new Set(['e1'])
    const next = applyMessagingSnapshot(
        state,
        snapshot({ revision: 1, delivered: [delivered('r1', 'e1')] }),
        visible,
    )
    assert.deepEqual(next.items, [])
    assert.equal(next.revision, 1)
})

test('delivered 条目按 entryId 在当次历史可见时同样消掉（本地已有 entryId 的宽限态）', () => {
    const state: MessagingQueueState = {
        revision: 0,
        items: [localItem({ status: 'delivered', entryId: 'e1' })],
    }
    const next = applyMessagingSnapshot(state, snapshot({ revision: 1 }), new Set(['e1']))
    assert.deepEqual(next.items, [])
})

test('delivered receipt outside the selected branch removes the optimistic bubble', () => {
    const state: MessagingQueueState = { revision: 0, items: [localItem({ requestId: 'r1' })] }
    const next = applyMessagingSnapshot(
        state,
        snapshot({ revision: 1, delivered: [delivered('r1', 'e1')] }),
        new Set(['other']),
    )
    assert.deepEqual(next.items, [])
})

test('服务端已确认 pending 后 late failure 不应降级', () => {
    // 快照已确认（local:false）后，迟到的网络失败/旧 POST 回执不得把服务端 pending 降级为 failed。
    const confirmed: MessagingQueueState = {
        revision: 1,
        items: [{ requestId: 'r1', text: 'hello', timestamp: 1, status: 'pending', local: false }],
    }
    assert.equal(failMessagingLocalItem(confirmed, 'r1', 'late network error'), confirmed)
    assert.equal(applyMessagingReceipt(confirmed, { requestId: 'r1', status: 'unsent' }), confirmed)
    assert.equal(retryMessagingLocalItem(confirmed, 'r1'), confirmed)
    assert.equal(confirmed.items[0].status, 'pending')
})

// ==================== addMessagingLocalItem ====================

test('addMessagingLocalItem registers a local optimistic item and is idempotent by requestId', () => {
    const state = createMessagingQueueState()
    const added = addMessagingLocalItem(state, localItem({ requestId: 'r1' }))
    assert.equal(added.items.length, 1)
    assert.equal(added.items[0].local, true)
    // 同 requestId 不重复登记（重试走 retryMessagingLocalItem，不重新 add）
    assert.equal(addMessagingLocalItem(added, localItem({ requestId: 'r1' })), added)
})

// ==================== applyMessagingReceipt ====================

test('applyMessagingReceipt updates a local item status/entryId and clears the error', () => {
    const state: MessagingQueueState = { revision: 0, items: [localItem({ status: 'failed', error: 'boom' })] }
    const next = applyMessagingReceipt(state, { requestId: 'r1', status: 'delivered', entryId: 'e1' })
    assert.equal(next.items[0].status, 'delivered')
    assert.equal(next.items[0].entryId, 'e1')
    assert.equal(next.items[0].error, undefined)
})

test('applyMessagingReceipt ignores a receipt whose optimistic item is already gone', () => {
    // 旧 POST 回执不可覆盖后到权威状态：项已被快照消掉时忽略，不复活。
    const state = createMessagingQueueState()
    assert.equal(applyMessagingReceipt(state, { requestId: 'r1', status: 'delivered', entryId: 'e1' }), state)
})

// ==================== fail / retry ====================

test('failMessagingLocalItem marks a local item failed and keeps it retryable', () => {
    const state: MessagingQueueState = { revision: 0, items: [localItem()] }
    const next = failMessagingLocalItem(state, 'r1', 'network down')
    assert.equal(next.items[0].status, 'failed')
    assert.equal(next.items[0].error, 'network down')
    const retried = retryMessagingLocalItem(next, 'r1')
    assert.equal(retried.items[0].status, 'pending')
    assert.equal(retried.items[0].error, undefined)
})

test('failMessagingLocalItem ignores an unknown requestId', () => {
    const state = createMessagingQueueState()
    assert.equal(failMessagingLocalItem(state, 'missing', 'x'), state)
})

// ==================== messagingDisplayItems ====================

test('messagingDisplayItems filters committed items whose entryId is visible in history', () => {
    const state: MessagingQueueState = {
        revision: 1,
        items: [
            { requestId: 'r1', text: 'a', timestamp: 1, status: 'delivered', entryId: 'e1', local: false },
            { requestId: 'r2', text: 'b', timestamp: 2, status: 'pending', local: true },
            { requestId: 'r3', text: 'c', timestamp: 3, status: 'delivered', entryId: 'e3', local: false },
        ],
    }
    const items = messagingDisplayItems(state, new Set(['e1']))
    assert.deepEqual(items.map(item => item.requestId), ['r2', 'r3'])
})

test('messagingDisplayItems returns an empty array for a missing queue', () => {
    assert.deepEqual(messagingDisplayItems(null, new Set()), [])
    assert.deepEqual(messagingDisplayItems(undefined, new Set()), [])
})

// ==================== 相同文本不同 requestId 必须共存（绝不按文本匹配） ====================

test('identical text with different requestIds coexists (no text matching)', () => {
    const state: MessagingQueueState = {
        revision: 0,
        items: [
            localItem({ requestId: 'r1', text: 'same' }),
            localItem({ requestId: 'r2', text: 'same' }),
        ],
    }
    const next = applyMessagingSnapshot(state, snapshot({ revision: 1 }))
    assert.deepEqual(next.items.map(item => item.requestId), ['r1', 'r2'])
    const display = messagingDisplayItems(next, new Set())
    assert.equal(display.length, 2)
})

// ==================== 端到端状态机行为（纯函数组合，模拟真实时序） ====================
// 以下用例不断言源码形状，而是按真实时序组合纯函数，验证 requestId 对账状态机。

test('流程：乐观 pending → 快照 pending 同 id 吃掉乐观 → delivered 回执 → 快照 delivered 消掉', () => {
    let state = createMessagingQueueState()
    // 1. 本地乐观气泡（POST 发起前）
    state = addMessagingLocalItem(state, { requestId: 'r1', text: 'hi', timestamp: 1, status: 'pending', local: true })
    assert.equal(state.items.length, 1)
    // 2. GET 快照 pending（服务端已接收）：同 id 吃掉乐观，内容权威
    state = applyMessagingSnapshot(state, snapshot({ revision: 1, pending: [pending({ requestId: 'r1', text: 'hi' })] }), new Set())
    assert.equal(state.items.length, 1)
    assert.equal(state.items[0].local, false)
    // 3. POST delivered 回执迟到：local:false 后不可覆盖服务端 pending
    state = applyMessagingReceipt(state, { requestId: 'r1', status: 'delivered', entryId: 'e1' })
    assert.equal(state.items[0].status, 'pending')
    // 4. GET delivered + 历史可见：乐观/宽限项消掉，真实气泡上屏
    state = applyMessagingSnapshot(state, snapshot({ revision: 2, delivered: [delivered('r1', 'e1')] }), new Set(['e1']))
    assert.deepEqual(state.items, [])
})

test('流程：WS 提前（快照先于 POST 响应）→ 本地 pending 保留 → 回执 delivered → 快照消掉', () => {
    let state = createMessagingQueueState()
    state = addMessagingLocalItem(state, { requestId: 'r1', text: 'hi', timestamp: 1, status: 'pending', local: true })
    // WS refreshMessages 触发的 GET 快照先于 POST 响应：服务端还没有该条目
    state = applyMessagingSnapshot(state, snapshot({ revision: 1 }), new Set())
    assert.equal(state.items.length, 1)
    assert.equal(state.items[0].status, 'pending')
    // POST 响应到达：标记 delivered
    state = applyMessagingReceipt(state, { requestId: 'r1', status: 'delivered', entryId: 'e1' })
    assert.equal(state.items[0].status, 'delivered')
    // 下一次 GET（服务端接收/投递后 refreshMessages）消掉
    state = applyMessagingSnapshot(state, snapshot({ revision: 2, delivered: [delivered('r1', 'e1')] }), new Set(['e1']))
    assert.deepEqual(state.items, [])
})

test('流程：乱序快照（新 rev 先到，旧 rev 后到被丢弃，不复活不回退）', () => {
    let state = createMessagingQueueState()
    state = addMessagingLocalItem(state, { requestId: 'r1', text: 'hi', timestamp: 1, status: 'pending', local: true })
    state = applyMessagingSnapshot(state, snapshot({ revision: 5, pending: [pending({ requestId: 'r1' })] }), new Set())
    assert.equal(state.revision, 5)
    const next = applyMessagingSnapshot(state, snapshot({ revision: 3 }), new Set())
    assert.equal(next, state)
    assert.equal(next.items[0].local, false)
})

test('流程：失败 → 重试（同 requestId 与 requestBody）→ 成功', () => {
    let state = createMessagingQueueState()
    const body = { requestId: 'r1', prompt: 'hi' }
    state = addMessagingLocalItem(state, { requestId: 'r1', text: 'hi', timestamp: 1, status: 'pending', local: true, requestBody: body })
    state = failMessagingLocalItem(state, 'r1', 'network down')
    assert.equal(state.items[0].status, 'failed')
    assert.equal(state.items[0].error, 'network down')
    // 重试复用同一 requestId 与请求体（服务端同 id 同内容幂等）
    state = retryMessagingLocalItem(state, 'r1')
    assert.equal(state.items[0].status, 'pending')
    assert.equal(state.items[0].error, undefined)
    assert.deepEqual(state.items[0].requestBody, body)
    state = applyMessagingReceipt(state, { requestId: 'r1', status: 'delivered', entryId: 'e1' })
    assert.equal(state.items[0].status, 'delivered')
})

test('流程：相同文本不同 requestId 并存，各自独立对账（绝不按文本匹配）', () => {
    let state = createMessagingQueueState()
    state = addMessagingLocalItem(state, { requestId: 'r1', text: 'same', timestamp: 1, status: 'pending', local: true })
    state = addMessagingLocalItem(state, { requestId: 'r2', text: 'same', timestamp: 2, status: 'pending', local: true })
    // r1 delivered 且历史上屏，r2 仍 pending
    state = applyMessagingSnapshot(state, snapshot({ revision: 1, delivered: [delivered('r1', 'e1')] }), new Set(['e1']))
    assert.deepEqual(state.items.map(i => i.requestId), ['r2'])
    // r2 也 delivered：两条都消掉
    state = applyMessagingSnapshot(state, snapshot({ revision: 2, delivered: [delivered('r1', 'e1'), delivered('r2', 'e2')] }), new Set(['e1', 'e2']))
    assert.deepEqual(state.items, [])
})

test('流程：unsent 明示（停止后批次保留为 unsent，已交付历史不变）', () => {
    let state = createMessagingQueueState()
    state = addMessagingLocalItem(state, { requestId: 'r1', text: 'hi', timestamp: 1, status: 'pending', local: true })
    // 停止：服务端把当前待提交批次标记 unsent 并留在 pending
    state = applyMessagingSnapshot(state, snapshot({ revision: 1, pending: [pending({ requestId: 'r1', status: 'unsent' })] }), new Set())
    assert.equal(state.items.length, 1)
    assert.equal(state.items[0].status, 'unsent')
    assert.equal(state.items[0].local, false)
    // 已交付历史（e0）不受影响，unsent 条目仍展示
    const display = messagingDisplayItems(state, new Set(['e0']))
    assert.equal(display.length, 1)
    assert.equal(display[0].status, 'unsent')
})

test('explicit delivered receipt is terminal even before the entry is visible', () => {
    let state = createMessagingQueueState()
    state = addMessagingLocalItem(state, { requestId: 'r1', text: 'hi', timestamp: 1, status: 'pending', local: true })
    // 快照 delivered 但历史尚未可见：保留宽限气泡
    state = applyMessagingSnapshot(state, snapshot({ revision: 1, delivered: [delivered('r1', 'e1')] }), new Set(['other']))
    assert.deepEqual(state.items, [])
    // 下一次 GET 历史已可见：消掉
    state = applyMessagingSnapshot(state, snapshot({ revision: 2, delivered: [delivered('r1', 'e1')] }), new Set(['e1']))
    assert.deepEqual(state.items, [])
})

test('equal-revision queried cancellation reconciles the local bubble and strips media', () => {
    const local = localItem({ text: 'caption', requestBody: {requestId:'r1',prompt:'caption',images:[{type:'image',url:'/asset.png',mimeType:'image/png'}]}, images:[{type:'image',url:'/asset.png',mimeType:'image/png'}] })
    const state:MessagingQueueState={revision:4,items:[local]}
    const next=applyMessagingSnapshot(state,snapshot({revision:4,cancelled:['r1']}))
    assert.equal(next.items[0].status,'cancelled')
    assert.equal(next.items[0].text,'caption')
    assert.equal(next.items[0].requestBody,undefined)
    assert.equal(next.items[0].images,undefined)
    assert.equal(failMessagingLocalItem(next,'r1','late'),next)
    assert.deepEqual(dismissMessagingLocalItem(next,'r1').items,[])
})

test('unsent snapshot retains exact resend body; new retry suppresses old bubble until terminal cancellation', () => {
    const item=pending({status:'unsent',text:'original text',images:[{url:'/asset.png',mimeType:'image/png'}]})
    const initial=applyMessagingSnapshot(createMessagingQueueState(),snapshot({pending:[item]}))
    const body=initial.items[0].requestBody!
    assert.equal(body.prompt,'original text')
    assert.equal(body.images?.[0].url,'/asset.png')
    const next=addMessagingLocalItem(initial,{...initial.items[0],requestId:'r2',status:'pending',requestBody:{...body,requestId:'r2',retryOf:'r1'}})
    assert.deepEqual(messagingDisplayItems(next,new Set()).map(i=>i.requestId),['r2'])
    const accepted=applyMessagingSnapshot(next,snapshot({revision:2,cancelled:['r1'],pending:[pending({requestId:'r2'})]}))
    assert.deepEqual(accepted.items.map(i=>i.requestId),['r2'])
})

test('receipt query batches all unresolved requests in groups of 128 without retaining cancelled IDs', () => {
    const state:MessagingQueueState={revision:1,items:Array.from({length:260},(_,i)=>localItem({requestId:`r${i}`,status:i===259?'cancelled':'pending'}))}
    const paths=messagingMessagesPaths('test agent/1',state)
    assert.equal(paths.length,3)
    const ids=paths.map(path=>new URL(path,'https://example.com').searchParams.getAll('messagingRequestIds'))
    assert.deepEqual(ids.map(batch=>batch.length),[128,128,3])
    assert.equal(new Set(ids.flat()).size,259)
})

test('explicitly withdrawn receipt hides only that bubble until authoritative snapshot and rejects old pending reads', () => {
    let state = applyMessagingSnapshot(createMessagingQueueState(), snapshot({revision:2,pending:[pending({requestId:'r1'}),pending({requestId:'r2'})]}))
    state = applyMessagingReceipt(state,{requestId:'r1',status:'cancelled',withdrawn:true})
    assert.deepEqual(messagingDisplayItems(state,new Set()).map(item=>item.requestId),['r2'])
    assert.ok(messagingMessagesPaths('s',state)[0].includes('messagingRequestIds=r1'))
    state = applyMessagingSnapshot(state,snapshot({revision:3,pending:[pending({requestId:'r1'}),pending({requestId:'r2'})]}))
    assert.deepEqual(messagingDisplayItems(state,new Set()).map(item=>item.requestId),['r2'])
    state = applyMessagingReceipt(state,{requestId:'r1',status:'pending'})
    state = applyMessagingSnapshot(state,snapshot({revision:4,pending:[pending({requestId:'r2'})],withdrawn:['r1']}))
    assert.deepEqual(state.items.map(item=>item.requestId),['r2'])
    assert.equal(applyMessagingSnapshot(state,snapshot({revision:3,pending:[pending({requestId:'r1'})]})),state)
})

test('remote withdrawal removes an existing pending or unsent without cancelled retry; scope cancellations stay visible', () => {
    let state = applyMessagingSnapshot(createMessagingQueueState(),snapshot({revision:2,pending:[pending({requestId:'r1'}),pending({requestId:'r2',status:'unsent'}),pending({requestId:'r3'})]}))
    state = applyMessagingSnapshot(state,snapshot({revision:3,withdrawn:['r1','r2'],cancelled:['r3']}))
    assert.deepEqual(state.items.map(item=>[item.requestId,item.status]),[['r3','cancelled']])
})