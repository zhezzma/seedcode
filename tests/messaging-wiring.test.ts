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
const chatAttachSource = read('src/utils/chat-attach.ts')
const homeViewSource = read('src/views/HomeView.vue')
const chatInputSource = read('src/components/chat/ChatInput.vue')
const messageBubbleSource = read('src/components/chat/MessageBubble.vue')
const virtualListSource = read('src/components/chat/VirtualMessageList.vue')
const sessionsStateSource = read('src/composables/useSessionsState.ts')
const extensionTypesSource = read('src/extensions/types.ts')
const zhSource = read('src/i18n/zh.ts')
const enSource = read('src/i18n/en.ts')

/** 截取 `const <name> = ...` 到下一个顶层 `\nconst ` 的文本（function 声明不截断切片） */
function extractFn(source: string, name: string): string {
    const start = source.indexOf(`const ${name} = `)
    assert.ok(start >= 0, `function ${name} not found`)
    const end = source.indexOf('\nconst ', start + 1)
    return source.slice(start, end === -1 ? undefined : end)
}

/** 截取 function 声明到下一个顶层 `\nfunction ` / `\nconst ` */
function extractFunction(source: string, name: string): string {
    const start = source.indexOf(`function ${name}`)
    assert.ok(start >= 0, `function ${name} not found`)
    const end = source.indexOf('\nfunction ', start + 1)
    const end2 = source.indexOf('\nconst ', start + 1)
    const candidates = [end, end2].filter((idx): idx is number => idx > start)
    return source.slice(start, candidates.length > 0 ? Math.min(...candidates) : undefined)
}

// 说明：messaging 的核心对账逻辑（revision 门禁、requestId→entryId 精确消解、
// 在途/失败保留、回执不覆盖权威态、重试幂等）已全部由 tests/messaging-queue.test.ts
// 的纯函数行为测试覆盖。本文件只锚定 Vue SFC / composable 的集成点——node --test
// 无法实例化依赖 Pinia/router 的 Vue 单例，沿用本仓既有 wiring 断言模式。

test('interaction mode is a session field, not an extension capability', () => {
    assert.doesNotMatch(extensionTypesSource, /messaging\?: boolean/)
    assert.ok(!extensionTypesSource.includes('Familiar'), 'capability must not hardcode Familiar')
    assert.match(sessionsStateSource, /interactionMode\?: 'task' \| 'messaging'/)
})

test('types/chat.ts：messaging 线协议 + 单份 items[] 队列模型（不长期保存三份状态）', () => {
    assert.match(chatTypesSource, /export interface MessagingPostBody \{[\s\S]*?requestId: string[\s\S]*?prompt: string/)
    assert.match(chatTypesSource, /export interface MessagingReceipt \{[\s\S]*?status: MessagingReceiptStatus/)
    assert.match(chatTypesSource, /export interface MessagingSnapshot \{[\s\S]*?revision: number[\s\S]*?pending: MessagingSnapshotPendingItem\[\][\s\S]*?delivered: MessagingSnapshotDeliveredItem\[\]/)
    assert.match(chatTypesSource, /export interface MessagingQueueState \{[\s\S]*?revision: number[\s\S]*?items: MessagingQueueItem\[\]/)
    assert.ok(!/interface MessagingQueueState \{[\s\S]*?server:/.test(chatTypesSource), 'no long-lived server[] state')
    assert.ok(!/interface MessagingQueueState \{[\s\S]*?delivered: Map/.test(chatTypesSource), 'no long-lived delivered Map')
    assert.match(chatTypesSource, /messagingQueue\?: MessagingQueueState/)
    assert.match(chatTypesSource, /messaging\?: \{\s*requestId: string[\s\S]*?status: MessagingItemStatus/)
})

test('useChatState：发送/回执/重试动作（独立 requestId、POST /messages、幂等重试）', () => {
    const send = extractFn(chatStateSource, 'sendMessagingMessage')
    assert.match(send, /createRuntimeId\('msg'\)/)
    assert.match(send, /buildPromptImageBlocks\(attachments\)/)
    assert.match(send, /buildPromptAttachmentRefs\(attachments\)/)
    assert.match(send, /addMessagingLocalItem\(sd\.messagingQueue \?\? createMessagingQueueState\(\), \{/)
    assert.match(send, /status: 'pending',\s*local: true,\s*requestBody: body/)
    assert.match(send, /void postMessagingMessage\(targetKey, body\)/)
    assert.ok(!send.includes('/chat`'), 'messaging must not reuse the native /chat endpoint')

    const post = extractFunction(chatStateSource, 'postMessagingMessage')
    assert.match(post, /apiPost<MessagingReceipt>\(`\/api\/chat\/\$\{encodeURIComponent\(targetKey\)\}\/messages`, body, true\)/)
    assert.match(post, /applyMessagingReceipt\(sd\.messagingQueue \?\? createMessagingQueueState\(\), receipt\)/)
    assert.match(post, /failMessagingLocalItem\(/)
    assert.match(post, /receipt\?\.status\) void refreshSettledMessages\(targetKey\)/)
    assert.match(post, /epoch !== \(sessionCacheEpoch\.get\(targetKey\) \?\? 0\)/)

    const retry = extractFn(chatStateSource, 'retryMessagingMessage')
    assert.match(retry, /sd\.messagingQueue\.items\.find\(entry => entry\.requestId === requestId\)/)
    assert.match(retry, /if \(!item\?\.requestBody \|\| !\['failed', 'cancelled', 'unsent'\]\.includes\(item\.status\)\) return false/)
    assert.match(retry, /retryOf: item\.status === 'unsent' \? requestId : undefined/)
    assert.match(retry, /retryMessagingLocalItem\(sd\.messagingQueue \?\? createMessagingQueueState\(\), requestId\)/)
    assert.match(retry, /void postMessagingMessage\(targetKey, item\.requestBody\)/)
})

test('useChatState：GET /messages 可选快照在全部历史入口对齐（服务端只有 GET snapshot）', () => {
    const apply = extractFunction(chatStateSource, 'applyMessagingSnapshotToSession')
    assert.match(apply, /sd\.chatMessages\.map\(message => message\.entryId\)/)
    assert.match(apply, /applyMessagingSnapshot\(sd\.messagingQueue \?\? createMessagingQueueState\(\), snapshot, visibleEntryIds\)/)

    const load = extractFn(chatStateSource, 'loadChatHistory')
    assert.match(load, /applyMessagingSnapshotToSession\(sd, \(result as \{ messaging\?: MessagingSnapshot \} \| undefined\)\?\.messaging\)/)
    const refresh = extractFn(chatStateSource, 'refreshSettledMessages')
    assert.match(refresh, /applyMessagingSnapshotToSession\(sd, \(result as \{ messaging\?: MessagingSnapshot \} \| undefined\)\?\.messaging\)/)
    const abort = extractFn(chatStateSource, 'abortChat')
    assert.match(abort, /void refreshSettledMessages\(targetKey\)/)
    const nav = extractFn(chatStateSource, 'navigateBranch')
    assert.match(nav, /sd\.messagingQueue = createMessagingQueueState\(\)/)
    assert.match(nav, /void refreshSettledMessages\(targetKey\)/)
    const reconcile = extractFunction(chatStateSource, 'reconcileEditAfterDisconnect')
    assert.match(reconcile, /applyMessagingSnapshotToSession\(sd, \(result as \{ messaging\?: MessagingSnapshot \} \| undefined\)\?\.messaging\)/)
    // 缓存会话切回：attach 不携带 messaging，messaging 会话 GET 刷新快照
    const setKey = extractFn(chatStateSource, 'setSessionKey')
    assert.match(setKey, /findSessionLocal\(key\)\?\.interactionMode === 'messaging'/)
    assert.match(setKey, /void refreshSettledMessages\(key\)/)
    // attach SSE message_state 不携带 messaging（服务端只在 GET /messages 暴露可选快照）
    assert.ok(!chatAttachSource.includes('messaging'), 'attach message_state must not carry messaging')
})

test('useChatState：队列生命周期（初始化 / reset / 分支改写 / 顶层 computed 暴露）', () => {
    assert.match(chatStateSource, /function createEmptySessionData\(\): ChatSessionData \{[\s\S]*?messagingQueue: createMessagingQueueState\(\)/)
    assert.match(chatStateSource, /const EMPTY_SESSION_DATA[\s\S]*?messagingQueue: Object\.freeze\(createMessagingQueueState\(\)\)/)
    assert.match(chatStateSource, /function createReactiveSessionData\(\)[\s\S]*?messagingQueue: shallowRef<MessagingQueueState>\(createMessagingQueueState\(\)\)/)
    const reset = extractFn(chatStateSource, 'handleCommandDelta')
    assert.match(reset, /case 'reset':[\s\S]*?sessionData\.messagingQueue = createMessagingQueueState\(\)/)
    const rewrite = extractFunction(chatStateSource, 'beginBranchRewriteSSE')
    assert.match(rewrite, /sessionData\.messagingQueue = createMessagingQueueState\(\)/)
    assert.match(chatStateSource, /const messagingQueue = computed\(\(\) => getCurrentSessionDataReadonly\(\)\.messagingQueue\)/)
    assert.match(chatStateSource, /pendingQueue, removePendingItem, messagingQueue,/)
    assert.match(chatStateSource, /sendMessagingMessage, retryMessagingMessage,/)
})

test('useChatMessages：messaging 独立投影复用气泡，不混入普通 pendingQueue 文本匹配', () => {
    assert.match(chatMessagesSource, /import \{ messagingDisplayItems \} from '\.\.\/utils\/messaging-queue'/)
    assert.match(chatMessagesSource, /const messagingQueue = state\.messagingQueue/)
    assert.match(chatMessagesSource, /const hasMessaging = Boolean\(messagingQueue && messagingQueue\.items\.length > 0\)/)
    assert.match(chatMessagesSource, /const convertToBlocks = \(hasStream \|\| hasPending \|\| hasMessaging\)/)
    assert.match(chatMessagesSource, /id: `messaging-\$\{item\.requestId\}`/)
    assert.match(chatMessagesSource, /messaging: \{\s*requestId: item\.requestId,\s*status: item\.status/)
    assert.match(chatMessagesSource, /for \(const entry of pendingQueue\) \{/)
})

test('MessageBubble / VirtualMessageList：状态徽标 + 失败明示 + 幂等重试事件转发', () => {
    assert.match(messageBubbleSource, /\(e: 'messaging-retry', requestId: string\): void/)
    assert.match(messageBubbleSource, /const messagingBadgeText = computed\(\(\) => \{/)
    assert.match(messageBubbleSource, /v-if="message\.messaging"/)
    assert.match(messageBubbleSource, /'messaging-failed' : 'messaging-terminal'/)
    assert.match(messageBubbleSource, /data-testid="messaging-retry"/)
    assert.match(messageBubbleSource, /emit\('messaging-retry', message\.messaging\.requestId\)/)
    assert.match(messageBubbleSource, /message\.messaging\?\.status === 'pending' \|\| message\.messaging\?\.status === 'unsent' \? 'opacity-70' : ''/)
    assert.match(virtualListSource, /\(e: 'messaging-retry', requestId: string\): void/)
    assert.match(virtualListSource, /const handleMessagingRetry = \(requestId: string\) => emit\('messaging-retry', requestId\)/)
    assert.match(virtualListSource, /@messaging-retry="handleMessagingRetry"/)
})

test('ChatInput：messaging 独立停止（忙或 pending 未 flush）+ 永远纸飞机发送；普通会话 markup 不变', () => {
    assert.match(chatInputSource, /const isMessaging = computed\(\(\) => chatState\.currentSession\?\.interactionMode === 'messaging'\)/)
    assert.match(chatInputSource, /const hasUnflushedMessaging = computed\(\(\) =>\s*\(chatState\.messagingQueue\?\.items \?\? \[\]\)\.some\(item => item\.status === 'pending'\),\s*\)/)
    assert.match(chatInputSource, /\(e: 'stop'\): void/)
    assert.match(chatInputSource, /const onStop = \(\) => \{\s*emit\('stop'\)/)
    assert.match(chatInputSource, /<template v-if="isMessaging">/)
    assert.match(chatInputSource, /<button v-if="isBusy \|\| hasUnflushedMessaging" @mousedown\.prevent @click="onStop"/)
    assert.match(chatInputSource, /data-testid="messaging-stop"/)
    assert.match(chatInputSource, /data-testid="messaging-send"/)
    assert.match(chatInputSource, /:disabled="disabled \|\| hasUploadingAttachments \|\| \(!inputText\.trim\(\) && attachments\.length === 0\)"/)
    // 普通会话嵌套 v-else 内 markup 与 messaging 无关（既有 wiring 锚定完全不变）
    assert.match(chatInputSource, /<template v-if="isBusy && \(inputText\.trim\(\) \|\| attachments\.length > 0\) && !busyCommandText">/)
    assert.match(chatInputSource, /<button v-else @mousedown\.prevent @click="onSend\(\)"/)
    assert.match(chatInputSource, /<StopIcon v-if="isBusy && !inputText\.trim\(\) && attachments\.length === 0" class="h-5 w-5" \/>/)
})

test('HomeView：非命令文本走 messaging 通道；空输入不触发停止；命令走原 /chat 控制通道', () => {
    const fn = extractFn(homeViewSource, 'handleSend')
    assert.match(fn, /const isMessagingSession = chatState\.currentSession\?\.interactionMode === 'messaging'/)
    assert.match(fn, /if \(isMessagingSession && !inputText && !hasAttachments\) return/)
    assert.match(fn, /if \(!isMessagingSession && isBusy\.value && !inputText && !hasAttachments\) \{/)
    assert.match(fn, /const isCommandText = !hasAttachments && /)
    assert.match(fn, /await loadCommands\(chatState\.agentsSelectedId \|\| undefined, \{ silent: true \}\)/)
    assert.match(fn, /if \(!isLoaded\.value\) \{ useToast\(\)\.warning/)
    assert.match(fn, /if \(isMessagingSession && !isNew && !isCommandText\) \{[\s\S]*?chatState\.sendMessagingMessage\(inputText, rawAttachments\)/)
    assert.match(homeViewSource, /const handleStop = async \(\) => \{[\s\S]*?await chatState\.abortChat\(\)/)
    assert.match(homeViewSource, /const retryMessagingMessage = \(requestId: string\) => \{[\s\S]*?chatState\.retryMessagingMessage\(requestId\)/)
    assert.match(homeViewSource, /@stop="handleStop"/)
    assert.match(homeViewSource, /@messaging-retry="retryMessagingMessage"/)
})

test('协议边界：不硬编码扩展 / 不新增 WS/SSE / 不污染普通 pendingQueue / i18n 齐全', () => {
    for (const [name, source] of [
        ['useChatState', chatStateSource],
        ['useChatMessages', chatMessagesSource],
        ['HomeView', homeViewSource],
        ['ChatInput', chatInputSource],
        ['MessageBubble', messageBubbleSource],
    ] as const) {
        assert.ok(!source.includes('Familiar'), `${name} must not hardcode Familiar`)
        assert.ok(!source.includes('messaging_state'), `${name} must not introduce a new WS/SSE event`)
        assert.ok(!source.includes('messaging_event'), `${name} must not introduce a new WS/SSE event`)
    }
    // WS 侧仍只消费既有 ext_event.refreshMessages（接收/flush/取消后由宿主触发已有刷新）
    assert.match(chatStateSource, /refreshMessages === 'always'[\s\S]*?refreshSettledMessages\(sessionId\)/)
    // messaging 队列独立 items[]，绝不写入 sessionData.pendingQueue；回显文本匹配只作用于普通队列
    const send = extractFn(chatStateSource, 'sendMessagingMessage')
    assert.ok(!send.includes('pendingQueue'), 'messaging send must not touch the native pendingQueue')
    const handler = extractFn(chatStateSource, 'handleSSEEvent')
    assert.match(handler, /consumeQueueHead\(sessionData\.pendingQueue, echoText, echoImageCount\)/)
    assert.ok(!handler.includes('consumeQueueHead(sessionData.messagingQueue'), 'no text matching against messaging queue')
    // i18n 六键
    for (const key of ['pending', 'unsent', 'delivered', 'failed', 'retry', 'stopTitle']) {
        assert.match(zhSource, new RegExp(`messaging: \\{[\\s\\S]*?${key}: `))
        assert.match(enSource, new RegExp(`messaging: \\{[\\s\\S]*?${key}: `))
    }
})
