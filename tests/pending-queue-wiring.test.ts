import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

const repoRoot = path.resolve(__dirname, '..')
// 源码锚点按 LF 书写；Windows autocrlf 检出为 CRLF，读取时统一归一化
const read = (rel: string) => readFileSync(path.join(repoRoot, rel), 'utf8').replace(/\r\n/g, '\n')

const chatStateSource = read('src/composables/useChatState.ts')
const chatMessagesSource = read('src/composables/useChatMessages.ts')
const chatTypesSource = read('src/types/chat.ts')
const homeViewSource = read('src/views/HomeView.vue')
const sessionsStateSource = read('src/composables/useSessionsState.ts')
const chatAttachSource = read('src/utils/chat-attach.ts')
const pendingQueueSource = read('src/utils/pending-queue.ts')

/** 截取 `const <name> = ...` 到下一个顶层 `\nconst ` 的文本（function 声明不截断切片） */
function extractFn(source: string, name: string): string {
    const start = source.indexOf(`const ${name} = `)
    assert.ok(start >= 0, `function ${name} not found`)
    const end = source.indexOf('\nconst ', start + 1)
    return source.slice(start, end === -1 ? undefined : end)
}

test('useChatState: message_start user 回显命中队头时立即出队转正（无落盘）', () => {
    const handler = extractFn(chatStateSource, 'handleSSEEvent')
    assert.match(handler, /case 'message_start': \{/)
    assert.match(handler, /extractUserText\(echoMsg\.content\)/)
    assert.match(handler, /extractUserImageCount\(echoMsg\.content\)/)
    assert.match(handler, /consumeQueueHead\(sessionData\.pendingQueue, echoText, echoImageCount, echoReplyTo\)/)
    assert.match(handler, /sessionData\.pendingQueue = consumed\.rest/)
    // 服务端权威：本地不再持久化队列
    assert.ok(!handler.includes('persistPendingQueue'), 'queue persistence must be gone')
    // 转正：回显内容 append 为正式 user 气泡
    assert.match(handler, /content: echoMsg\.content/)
    // 在途发送判别先于队头转正：sendMessage / retry / edit 登记的指纹命中时整个跳过
    //（乐观气泡/乐观分支已覆盖；否则 retry/edit 的历史消息与排队条目同内容时，
    // 队头误吃本回显并重复 append；删除排队消息后同文本发送则兜底误补双气泡）。
    // 先验存在再比顺序：否则行文本漂移时 indexOf 返回 -1、-1 < 任意位置恒真（vacuous-pass）
    const inFlightPos = handler.indexOf('const inFlightEcho = exactEditEcho || (canConsume ? consumeInFlightSend(sessionData, echoKey, echoReplyTo) : false)')
    const queueHeadPos = handler.indexOf('consumeQueueHead(sessionData.pendingQueue, echoText, echoImageCount, echoReplyTo)')
    assert.ok(inFlightPos >= 0, 'in-flight judgment missing')
    assert.ok(queueHeadPos > inFlightPos, 'in-flight judgment must precede queue-head promotion')
    // 转正与兜底两分支都必须过 inFlightEcho 门禁（canConsume = echoKey || replyTo，
    // 覆盖纯文本、图文、纯图与交互回答短展示）
    assert.match(handler, /canConsume && !inFlightEcho[\s\S]*?\? consumeQueueHead\(sessionData\.pendingQueue, echoText, echoImageCount, echoReplyTo\)/)
    assert.match(handler, /else if \(canConsume && !inFlightEcho\)/)
})

test('useChatState: retry/edit 经 beginBranchRewriteSSE 登记回显守卫文本', () => {
    const skeletonStart = chatStateSource.indexOf('function beginBranchRewriteSSE')
    assert.ok(skeletonStart >= 0, 'beginBranchRewriteSSE 骨架应存在')
    const skeletonEnd = chatStateSource.indexOf('\nconst retryMessage', skeletonStart)
    assert.ok(skeletonEnd > skeletonStart, '骨架切片终点应有效（indexOf 不得返回 -1）')
    const skeleton = chatStateSource.slice(skeletonStart, skeletonEnd)
    // 登记：retry = 目标 user 消息原文，edit = 新文本；必须在 startSSE 之前（回显随流首事件到达）
    assert.match(skeleton, /inFlightEchoText\?: string \| null/)
    assert.match(skeleton, /sessionData\.inFlightSendTexts = \[opts\.inFlightEchoText\]/)
    assert.ok(
        skeleton.indexOf('sessionData.inFlightSendTexts = [opts.inFlightEchoText]') < skeleton.indexOf('opts.startSSE('),
        'registration must happen before startSSE',
    )
    // retry：守卫文本 = 目标 user 消息原文（assistant 条目上溯最近 user 消息）
    const retryFn = extractFn(chatStateSource, 'retryMessage')
    assert.match(retryFn, /inFlightEchoText/)
    // edit：守卫文本 = 新文本（保留原图与原非图片附件数量指纹）
    const editFn = extractFn(chatStateSource, 'editMessage')
    assert.match(editFn, /inFlightEditEcho = \{ requestId: request\.requestId, signature: buildEditEchoSignature\(optimisticContent\)/)
    assert.match(skeleton, /event\.event === 'edit_accepted'/)
    assert.match(skeleton, /event\.data\?\.requestId !== opts\.editRequestId/)
})

test('useChatState: sendMessage 登记在途发送文本，run 生命周期兑底清零', () => {
    // 正常 sendMessage 启动即登记：本 run 的 user 回显凭乐观气泡覆盖，
    // 不得在乐观气泡之外补双气泡
    const sendFn = extractFn(chatStateSource, 'sendMessage')
    assert.match(sendFn, /sessionData\.inFlightSendTexts = \[buildUserEchoKey\(text, imageBlocks\.length, attachmentRefs\.length\)\]/)
    // run 生命周期兑底清零（done/error/abort 后残留会压制后续同文本 drain 的合法补齐）。
    // resetStreamState 是 function 声明，extractFn 只识别 const 声明，手动截取
    const resetStart = chatStateSource.indexOf('function resetStreamState')
    assert.ok(resetStart >= 0, 'resetStreamState not found')
    const resetFn = chatStateSource.slice(resetStart, chatStateSource.indexOf('\nfunction ', resetStart + 1))
    assert.match(resetFn, /sd\.inFlightSendTexts = \[\]/)
})

test('useChatState: steerMessage/followMessage 捕获服务端 entryId + queueRev 后才入队', () => {
    for (const [name, mode] of [['steerMessage', 'steer'], ['followMessage', 'follow']] as const) {
        const fn = extractFn(chatStateSource, name)
        // 旧实现的根因：POST 前就写 chatMessages → 失败留假气泡
        assert.ok(!fn.includes('chatMessages'), `${name} must not touch chatMessages`)
        assert.match(fn, /: Promise<boolean>/, `${name} must return boolean`)
        // id/queueRev 来自服务端响应（账本签发）；未入队（id 缺失或 managedExternally）不加排队气泡，
        // 且立即执行（!result?.id）时补调 attachToSessionIfNeeded 兜底接上新 run（已有活跃 SSE 时幂等短路）
        assert.match(fn, /apiPost<\{[\s\S]*?id\?: string \| null[\s\S]*?queueRev\?: number[\s\S]*?\}>/)
        assert.match(fn, /if \(!result\?\.id\) \{\s*(?:\/\/[^\n]*\n\s*)*attachToSessionIfNeeded\(targetKey\)\s*return true\s*\}/)
        assert.match(fn, new RegExp(`enqueuePendingItem\\(targetKey, result\\.id, optimisticText, '${mode}', result\\.queueRev, imageBlocks\\)`))
        assert.match(fn, /return false/, `${name} must signal failure`)
    }
})

test('useChatState: 本地不再持久化/猜谜修剪队列（reconcile 全家消失）', () => {
    assert.ok(!chatStateSource.includes('pendingQueueStore'), 'localStorage store must be gone')
    assert.ok(!chatStateSource.includes('reconcilePendingQueue'), 'local reconcile must be gone')
    assert.ok(!chatStateSource.includes('persistPendingQueue'), 'persist must be gone')
})

test('useChatState: removePendingItem 走 DELETE /queue/:id 并按响应快照对齐', () => {
    const fn = extractFn(chatStateSource, 'removePendingItem')
    assert.match(fn, /apiDelete<\{ deleted: boolean, queueRev\?: number, entries: ServerQueueEntry\[\] \}>/)
    assert.match(fn, /\/queue\/\$\{encodeURIComponent\(id\)\}/)
    assert.match(fn, /applyQueueSnapshot\(getSessionData\(targetKey\), result\?\.queueRev, result\?\.entries\)/)
})

test('useChatState: enqueuePendingItem 按 entryId 去重 + queueRev 门禁（防复活已消费条目）', () => {
    // 服务端 registerQueued 的 WS 快照可能先于 steer/follow HTTP 响应到达（跨连接无顺序保证）：
    // - 快照已含新条目 → 本地 append 必须按 id 去重，否则同一气泡出现两次；
    // - 消息入队后立即被 drain（本地已应用更新的快照）→ 凭「本地 rev > 登记 rev」跳过 append，
    //   否则复活幻影气泡且无后续快照修正。
    // 注：enqueuePendingItem 是 function 声明，extractFn 只识别 const 声明，手动截取
    const start = chatStateSource.indexOf('function enqueuePendingItem')
    assert.ok(start >= 0, 'enqueuePendingItem not found')
    const fn = chatStateSource.slice(start, chatStateSource.indexOf('\nfunction ', start + 1))
    assert.match(fn, /sd\.pendingQueue\.findIndex\(entry => entry\.id === id\)/)
    assert.match(fn, /sd\.queueRev > queueRev/)
})

test('useChatState: WS queue_state 快照经 queueRev 门禁整体替换本地队列', () => {
    assert.match(chatStateSource, /onServerMessage\(\(msg: any\) => \{/)
    // onServerMessage 重构后为正向分支（旧负向守卫 msg?.event !== 'queue_state' 已不存在）
    assert.match(chatStateSource, /if \(msg\.event === 'queue_state'\)/)
    assert.match(chatStateSource, /applyQueueSnapshot\(sd, msg\.payload\?\.queueRev, msg\.payload\?\.entries\)/)
})

test('子代理报告排队条目：对话流不渲染为用户气泡 + 状态条可见但不可删', () => {
    // 服务端 projectInbox 对 [bg-subagent-report] 前缀条目标 source:'extension'（两仓
    // 契约，seedagent sse-adapter）：busy 期入队的后台报告回执不得当用户消息渲染在
    // 对话流（排空回显走消息流时由前缀识别转报告气泡）；仅在 PendingQueueBar
    // 状态条可见（解析为人话预览）且不可删（用户排队消息维持可删）
    const sectionStart = chatMessagesSource.indexOf('// 4. 排队中的 steer / follow-up')
    assert.ok(sectionStart > 0, 'pending projection section not found')
    const sectionEnd = chatMessagesSource.indexOf('return {\n            messages: displayMessages,', sectionStart)
    assert.ok(sectionEnd > sectionStart, 'pending projection section end not found')
    const section = chatMessagesSource.slice(sectionStart, sectionEnd)
    assert.match(section, /if \(entry\.source === 'extension'\) continue/)
    const bar = read('src/components/chat/PendingQueueBar.vue')
    assert.match(bar, /const isProtectedReceipt = \(item: PendingItem\) => item\.source === 'extension'/)
    // 删除钮仅用户条目渲染（子代理回执删除即永久丢失，服务端 deleteQueued 同步守卫）
    assert.match(bar, /v-if="!isProtectedReceipt\(item\)"/)
    // 报告条目优先展示服务端结构化 queuePreview，缺省原文
    assert.match(bar, /item\.queuePreview \|\| item\.text/)
})

test('useChatState: attach message_state 走 applyAttachMessageState 应用快照', () => {
    const attachIdx = chatStateSource.indexOf('applyAttachMessageState(currentSessionData')
    assert.ok(attachIdx > 0)
})

test('chat-attach: AttachMessageState 携带 pendingQueue + queueRev，经门禁整体替换本地队列，并在快照/增量/空闲分支清空 liveToolPatches', () => {
    assert.match(chatAttachSource, /pendingQueue\?: ServerQueueEntry\[\]/)
    assert.match(chatAttachSource, /queueRev\?: number/)
    assert.match(chatAttachSource, /applyQueueSnapshot\(sessionData, state\.queueRev, state\.pendingQueue\)/)
    const clearMatches = chatAttachSource.match(/sessionData\.liveToolPatches = \{\}/g)?.length ?? 0
    assert.equal(clearMatches, 3, 'applyAttachMessageState 应在 messages 全量替换、deduped deltaMessages 追加、!isBusy 三处清空 liveToolPatches')
})

test('useChatState: abort 成功后清空本地队列（对齐服务端 clearQueuesAndAbort 清账本）', () => {
    const fn = extractFn(chatStateSource, 'abortChat')
    assert.match(fn, /sd\.pendingQueue = \[\]/)
    assert.ok(!fn.includes('persistPendingQueue'))
    assert.ok(fn.includes('sd.chatMessages = result.messages'), 'abort must persist messages from /abort response')
    assert.ok(!chatStateSource.includes('chatToolMessages'), 'retired chatToolMessages must be removed')
})

test('useChatState: tool_execution_end 同步写回 details 与终态并清理 liveToolPatches', () => {
    const handler = extractFn(chatStateSource, 'handleSSEEvent')
    assert.match(handler, /toolCallItem\.toolDetails = (?:markRawPayload\()?data\.result\.details\)?/)
    assert.match(handler, /delete sessionData\.liveToolPatches\[patchId\]/)
})

test('useChatState: retry/edit/navigate 分支改写后清空 liveToolPatches', () => {
    const skeletonStart = chatStateSource.indexOf('function beginBranchRewriteSSE')
    assert.ok(skeletonStart >= 0, 'beginBranchRewriteSSE 骨架应存在')
    const skeletonEnd = chatStateSource.indexOf('\nconst retryMessage', skeletonStart)
    assert.ok(skeletonEnd > skeletonStart, '骨架切片终点应有效（indexOf 不得返回 -1）')
    const skeleton = chatStateSource.slice(skeletonStart, skeletonEnd)
    assert.match(skeleton, /sessionData\.liveToolPatches = \{\}/, '骨架 must clear liveToolPatches after branch rewrite')
    for (const name of ['retryMessage', 'editMessage']) {
        assert.match(extractFn(chatStateSource, name), /beginBranchRewriteSSE\(targetKey/, `${name} 应经由共享骨架`)
    }
    const nav = extractFn(chatStateSource, 'navigateBranch')
    assert.match(nav, /sd\.liveToolPatches = \{\}/, 'navigateBranch must clear liveToolPatches after branch rewrite')
})

test('useChatState: getSessionData 初始化空队列（无 localStorage hydrate）+ pendingQueue computed 暴露', () => {
    assert.match(chatStateSource, /pendingQueue: \[\],/)
    assert.match(chatStateSource, /const pendingQueue = computed\(\(\) => getCurrentSessionDataReadonly\(\)\.pendingQueue\)/)
    assert.match(chatStateSource, /pendingQueue, removePendingItem,/)
})

test('useSessionsState: deleteSession 不再清理队列存储（本地无持久化可清）', () => {
    const fn = extractFn(sessionsStateSource, 'deleteSession')
    assert.ok(!fn.includes('pendingQueueStore'), 'no store to clean')
})

test('utils/pending-queue: 存储层已删除，仅保留纯函数 + 快照映射与门禁', () => {
    assert.ok(!pendingQueueSource.includes('localStorage'), 'no localStorage')
    assert.ok(!pendingQueueSource.includes('createPendingQueueStore'), 'store must be gone')
    assert.ok(!pendingQueueSource.includes('reconcileQueue'), 'local reconcile must be gone')
    assert.match(pendingQueueSource, /export function toPendingItems/)
    assert.match(pendingQueueSource, /export function applyQueueSnapshot/)
    assert.match(pendingQueueSource, /export function consumeQueueHead/)
    assert.match(pendingQueueSource, /export function extractUserText/)
})

test('useChatMessages: processedMessages 末尾追加 pending 气泡并标记 mode', () => {
    assert.match(chatMessagesSource, /const pendingQueue = state\.pendingQueue \|\| \[\]/)
    assert.match(chatMessagesSource, /pending: entry\.mode/)
    // DisplayMessage / ChatStateShape 字段
    assert.match(chatTypesSource, /pending\?: PendingSendMode/)
    assert.match(chatTypesSource, /pendingQueue\?: PendingItem\[\]/)
})

test('HomeView: 会话页输入框上方挂载 ChatDockArea（PendingQueueBar 经 dock 注册）', () => {
    assert.match(homeViewSource, /import ChatDockArea from '\.\.\/components\/chat\/ChatDockArea\.vue'/)
    assert.match(homeViewSource, /<ChatDockArea v-if="!isNewSessionPage && !isCreatingSession"/)
    assert.ok(!homeViewSource.includes('<PendingQueueBar'), 'HomeView must not mount PendingQueueBar directly')
    const dockAreaSource = read('src/components/chat/ChatDockArea.vue')
    assert.match(dockAreaSource, /<PendingQueueBar\s*\/>/, 'ChatDockArea must render core PendingQueueBar')
    assert.match(dockAreaSource, /getExtensionViewsBySlot\('chat-dock'/, 'ChatDockArea must render dynamic extension chat-dock views')
})

test('PendingQueueBar / MessageBubble: 排队可视化元素存在', () => {
    const barSource = read('src/components/chat/PendingQueueBar.vue')
    // 扩展自包含约定：容器不传 props，自取全局 store
    assert.match(barSource, /useChatState\(\)/)
    // 队列非空才渲染 + ✕ 直接调用服务端删除 + 删除提示
    assert.match(barSource, /v-if="chatState\.pendingQueue\.length > 0"/)
    // 展开面板封顶滚动（MusicBar 同款）：条目多时面板内部滚动，不把 dock 区顶出屏
    assert.match(barSource, /v-if="expanded" class="flex flex-col gap-1 pb-1\.5 pt-1 max-h-64 overflow-y-auto"/)
    assert.match(barSource, /chatState\.removePendingItem\(item\.id\)/)
    assert.match(barSource, /chat\.pendingQueue\.removeHint/)

    const bubbleSource = read('src/components/chat/MessageBubble.vue')
    // 半透明 + 徽标
    assert.match(bubbleSource, /message\.pending \? 'opacity-70' : ''/)
    assert.match(bubbleSource, /chat\.pendingQueue\.followBadge/)
    assert.match(bubbleSource, /chat\.pendingQueue\.steerBadge/)
})

test('MessageBubble: 排队徽标不得叠加垂直 padding（daisyUI 5 badge-xs 高度固定为 --size，py-* 会把内容区挤成 0：文字溢出边框、视觉不垂直居中）', () => {
    const bubbleSource = read('src/components/chat/MessageBubble.vue')
    const badgeMatch = bubbleSource.match(/<span v-if="message\.pending"[\s\S]*?>/) ?? []
    assert.ok(badgeMatch[0], 'pending badge span not found')
    // 任意纵向 padding（p/px/py/pt/pb/pl/pr/ps/pe）都会压破 badge 固定高度的内容盒
    assert.doesNotMatch(badgeMatch[0], /\bp(?:x|y|t|b|l|r|s|e)?-\S/)
})
