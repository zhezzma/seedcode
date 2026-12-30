import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const testDir = path.dirname(fileURLToPath(import.meta.url))
// 源文件在 Windows 工作区为 CRLF：统一归一化行尾，避免源码钉子正则里的 \n 失配
const src = (...parts: string[]) => readFileSync(path.resolve(testDir, '../src', ...parts), 'utf8').replace(/\r\n/g, '\n')

test('chat state keeps tree data but no client rewrite-from-here action', () => {
    const source = src('composables/useChatState.ts')

    const types = src('types/chat.ts')
    assert.match(types, /sessionLeafId: string \| null/)
    assert.match(types, /preview\?: string/)
    assert.doesNotMatch(source, /rewriteFromHere/)
    assert.doesNotMatch(source, /rewrite-from-here/)
})

test('virtual message list exposes entry scrolling for virtualized rows', () => {
    const source = src('components/chat/VirtualMessageList.vue')

    assert.match(source, /const scrollToEntry = async \(entryId: string, stillCurrent = \(\) => true\)/)
    assert.match(source, /defineExpose\(\{\s*scrollToEntry,\s*activeEntryId\s*\}\)/)
    assert.match(source, /querySelectorAll<HTMLElement>\('\[data-key\]'\)/)
    assert.match(source, /scrollIntoView\(\{ block: 'center', inline: 'nearest' \}\)/)
    assert.match(source, /el\.classList\.contains\('virtual-row'\)/)
    // 成功必须建立在实际挂载的消息行上：整行居中，或（并入气泡的扩展卡）行内块级锚点居中
    assert.match(source, /if \(row\) \{[\s\S]*?focus\.scrollIntoView\(\{ block: 'center', inline: 'nearest' \}\)[\s\S]*?return true\s*\}/)
    assert.match(source, /const focus = anchor \?\? row/)
    assert.doesNotMatch(source, /if \(!row\) return true/)
})

// 条目 id 可指向并入 assistant 气泡的扩展卡（引用回复 / 待处理导航的定位锚）：
// scrollToEntry 须按块级 entryId 解析到所在行，并在长合并气泡内把卡本身滚到视口中心。
test('virtual list resolves merged ext-block entries and scrolls the card anchor into view', () => {
    const source = src('components/chat/VirtualMessageList.vue')

    assert.match(source, /const findItem = \(\) => enrichedItems\.value\.find\(item => ownsEntry\(item\.msg, entryId\)\)/)
    assert.match(source, /block\.type === 'ext-block' && block\.extEntryId === entryId/)
    assert.match(source, /const anchor = item\.msg\.entryId === entryId \? null : findEntryAnchor\(row, entryId\)/)
    assert.match(source, /if \(el\.dataset\.entryId === entryId\) return el/)
    // 闪光同样解析到扩展卡（MessageBubble 的块级闪光）
    assert.match(source, /:flash="isFlashTarget\(item\.msg\)" :flash-entry-id="flashEntryId"/)
    assert.match(source, /@locate-entry="handleLocateEntry"/)
})

test('message bubble anchors extension cards by their real entry id and wires the quoted reply', () => {
    const bubble = src('components/chat/MessageBubble.vue')

    assert.match(bubble, /data-testid="ext-block"/)
    assert.match(bubble, /:data-entry-id="block\.extEntryId"/)
    assert.match(bubble, /entryId: block\.extEntryId \?\? message\.entryId \}/)
    assert.doesNotMatch(bubble, /isLastMessage/)
    assert.match(bubble, /data-testid="reply-quote"/)
    assert.match(bubble, /@click="emit\('locate-entry', message\.replyTo\.entryId\)"/)
    assert.match(bubble, /v-else-if="message\.replyTo" data-testid="reply-quote"/)
    // 原卡不可定位（不在当前分支 / 只读回放）时仅只读展示：渲染为 div，不绑定点击
    const readonlyStart = bubble.indexOf('<div v-else-if="message.replyTo"')
    const readonlyEnd = bubble.indexOf('<!-- Keep the edit draft', readonlyStart)
    assert.ok(readonlyStart > -1 && readonlyEnd > readonlyStart, 'read-only reply quote must exist')
    const readonlyQuote = bubble.slice(readonlyStart, readonlyEnd)
    assert.match(readonlyQuote, /\$t\('chat\.replyQuote\.unavailable'\)/)
    assert.doesNotMatch(readonlyQuote, /@click/, 'read-only reply quote must not be clickable')
    assert.match(bubble, /const replyTargetLocatable = computed\(\(\) => !props\.readonly && !!findReplyTargetCard\(/)
})

// HomeView：引用回复 / 待处理导航只定位当前分支（不切分支），落点闪光
test('home view locates entries in the current branch without navigating', () => {
    const source = src('views/HomeView.vue')

    assert.match(source, /const locateEntryInCurrentBranch = async \(entryId: string\) => \{/)
    const start = source.indexOf('const locateEntryInCurrentBranch')
    const fn = source.slice(start, source.indexOf('\nconst ', start + 1))
    assert.match(fn, /message\.type === 'custom_message' && message\.entryId === entryId/)
    assert.match(fn, /if \(activeTreeJumps\.value\.has\(scope\)\) \{\n\s*useToast\(\)\.warning\(t\('chat\.searchJumpBusy'\)\)\n\s*return\n\s*\}/)
    // 列表未挂载不是定位失败：await 前早退，不弹错误 toast
    assert.match(fn, /if \(!virtualMessageListRef\.value\) return\n\s*releaseAutoScrollByUserIntent\(\)\n\s*const located = await virtualMessageListRef\.value\.scrollToEntry\(entryId, current\)/)
    assert.match(fn, /flashEntry\(entryId\)/)
    assert.doesNotMatch(fn, /navigateBranch/, 'locating must never switch branches')
    assert.match(source, /<ChatDockArea v-if="!isNewSessionPage && !isCreatingSession" @locate-entry="locateEntryInCurrentBranch" \/>/)
    assert.match(source, /@locate-entry="locateEntryInCurrentBranch"\s*\n\s*@fork="forkMessage"/)
})

// 待处理导航挂在输入框上方的通用 dock（普通会话与扩展托管会话共用），Familiar 无特判
test('pending interaction bar lives in the shared dock above the composer', () => {
    const dock = src('components/chat/ChatDockArea.vue')
    assert.match(dock, /<PendingQueueBar \/>\s*\n\s*<PendingInteractionsBar @locate="emit\('locate-entry', \$event\)" \/>/)

    const bar = src('components/chat/PendingInteractionsBar.vue')
    assert.match(bar, /data-testid="pending-interactions-bar"/)
    assert.match(bar, /data-testid="pending-interactions-toggle" :aria-expanded="expanded"/)
    assert.match(bar, /data-testid="pending-interaction-item" :data-entry-id="item\.entryId" :data-kind="item\.interaction\.kind"/)
    assert.match(bar, /@click="locate\(item\.entryId\)"/)
})

test('chat header still exposes a tree button event for the session page', () => {
    const source = src('components/chat/ChatHeader.vue')

    assert.match(source, /QueueListIcon/)
    assert.match(source, /\(e: 'open-session-tree'\): void/)
    assert.match(source, /emit\('open-session-tree'\)/)
    assert.match(source, /\$t\('chat\.openSessionTree'\)/)
})

test('session tree modal emits jump-to-entry on message node click', () => {
    const source = src('components/chat/SessionTreeModal.vue')

    assert.match(source, /\(e: 'jump-to-entry', entryId: string\): void/)
    assert.match(source, /const canJump = \(entry: SessionTreeEntry\) => entry\.type === 'message'/)
    assert.match(source, /emit\('jump-to-entry', row\.entry\.id\)/)
    assert.match(source, /entry\.preview/)
    // TUI 风格：box-drawing 树形前缀
    assert.match(source, /'└─ ' : '├─ '/)
    assert.doesNotMatch(source, /rewrite-from-here/)
    assert.doesNotMatch(source, /rewriteFromHere/)
})

test('/tree 为纯 UI 客户端命令，busy 时放行（同 /taskbar，跳转守卫在 handleJumpToTreeEntry）', () => {
    const source = src('views/HomeView.vue')

    // 截取 isTreeCommand 拦截分支（到 4 空格缩进的收括号为止），分支内不得出现 busy 拦截
    const treeBranch = source.match(/const isTreeCommand = inputText\.trim\(\)\.toLowerCase\(\) === '\/tree'[\s\S]*?^    \}$/m)?.[0]
    assert.ok(treeBranch, '/tree 拦截分支应存在')
    assert.doesNotMatch(treeBranch, /isBusy\.value/, '/tree 打开树弹窗是只读 UI 操作，busy 时应放行')
    assert.doesNotMatch(treeBranch, /commandNotAvailableWhileBusy/, '/tree 分支不得弹「运行中不可用」toast')
    // 打开动作仍在：清空输入 + openSessionTree
    assert.match(treeBranch, /chatInputRef\.value\.inputText = ''/)
    assert.match(treeBranch, /await openSessionTree\(\)/)
})

test('home view opens tree from button or /tree and scrolls selected nodes', () => {
    const source = src('views/HomeView.vue')

    assert.match(source, /SessionTreeModal/)
    assert.match(source, /const virtualMessageListRef = ref<InstanceType<typeof VirtualMessageList> \| null>\(null\)/)
    assert.match(source, /const handleJumpToTreeEntry = async \(entryId: string, searchCurrent\?: \(\) => boolean\)/)
    // 分支判定以消息列表为准（chatMessages 恒为当前分支权威视图）：树只在
    // load/done/abort/navigate 刷新，运行中 attach 增量补进的 entryId 会领先于树，
    // 用 leaf→root 路径判定会把当前分支新条目误判为「别的分支」，busy 时误弹
    // 「请等待当前消息发送完成」（rail 点击最后几条的离谱 toast）
    assert.match(source, /const currentBranchIds = new Set\(/)
    assert.match(source, /chatState\.chatMessages[\s\S]*?\.map\(message => message\.entryId\)/)
    assert.doesNotMatch(source, /currentPathIds/)
    assert.match(source, /if \(!currentBranchIds\.has\(entryId\)\)/)
    assert.match(source, /findBranchLeafId\(entryId, branchIndexes\.value\)/)
    assert.match(source, /const navigated = await chatState\.navigateBranch\(leafId\)/)
    assert.match(source, /if \(!navigated\)/)
    // 向上找最近可见祖先（合并 / 空内容节点友好跳转）
    assert.match(source, /while \(target && !visibleIds\.has\(target\)\)/)
    assert.match(source, /if \(searchCurrent\) \{[\s\S]*?target = findSearchMessageBubble\(entryId, processedMessages\.value\)[\s\S]*?if \(!matched \|\| !target\) \{[\s\S]*?searchJumpUnavailable/)
    assert.match(source, /await virtualMessageListRef\.value\?\.scrollToEntry\(target, current\)/)
    assert.match(source, /const isTreeCommand = inputText\.trim\(\)\.toLowerCase\(\) === '\/tree'/)
    assert.match(source, /@open-session-tree="openSessionTree"/)
    assert.match(source, /@jump-to-entry="handleJumpToTreeEntry"/)
    assert.doesNotMatch(source, /rewriteFromHere/)
    assert.doesNotMatch(source, /rewrite-from-here/)
})

test('session tree modal uses iterative stack DFS without recursion and native dialog open attribute', () => {
    const treeSrc = src('components/chat/SessionTreeModal.vue')
    const infoSrc = src('components/chat/SessionInfoModal.vue')

    assert.match(treeSrc, /const stack: StackFrame\[\] = \[\]/)
    assert.match(treeSrc, /const visited = new Set<string>\(\)/)
    assert.match(treeSrc, /if \(visited\.has\(node\.id\)\) continue/)
    assert.match(treeSrc, /while \(stack\.length > 0\)/)
    assert.doesNotMatch(treeSrc, /const visit = \(/)
    assert.match(treeSrc, /<dialog v-if="open" open class="modal modal-open/)
    assert.match(infoSrc, /<dialog v-if="open" open class="modal modal-open/)
})
