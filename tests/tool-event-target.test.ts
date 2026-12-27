import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

import { findToolBlockInMessages } from '../src/utils/tool-event-target.ts'

const testDir = path.dirname(fileURLToPath(import.meta.url))

test('findToolBlockInMessages 命中历史消息中的 toolCall block（按 id 精确匹配）', () => {
    const block = { type: 'toolCall', id: 'call-1', name: 'subagent', arguments: { mode: 'single' } }
    const messages: any[] = [
        { role: 'user', content: 'go' },
        { role: 'assistant', content: [{ type: 'text', text: 'thinking' }, block] },
    ]
    assert.equal(findToolBlockInMessages(messages, 'call-1'), block)
})

test('findToolBlockInMessages 未命中返回 null（无 id / 不存在 / 类型不符）', () => {
    const messages: any[] = [
        { role: 'assistant', content: [{ type: 'toolCall', id: 'call-2', name: 'bash' }] },
        { role: 'assistant', content: '纯字符串消息' },
    ]
    assert.equal(findToolBlockInMessages(messages, undefined), null)
    assert.equal(findToolBlockInMessages(messages, 'call-999'), null)
    assert.equal(findToolBlockInMessages([], 'call-2'), null)
})

test('findToolBlockInMessages 反向扫描：最后一条消息中的 block 优先返回', () => {
    const older = { type: 'toolCall', id: 'dup', name: 'old' }
    const newer = { type: 'toolCall', id: 'dup', name: 'new' }
    const messages: any[] = [
        { role: 'assistant', content: [older] },
        { role: 'assistant', content: [newer] },
    ]
    assert.equal(findToolBlockInMessages(messages, 'dup'), newer)
})

test('useChatState 的 update/end 两个 case 均接入历史二级查找（防回归静态断言）', () => {
    const source = readFileSync(path.resolve(testDir, '../src/composables/useChatState.ts'), 'utf8')
    const uses = source.match(/findToolBlockInMessages\(/g)?.length ?? 0
    assert.ok(
        uses >= 2, // update/end 各 1 处调用（import 语句不带括号不计入）
        `useChatState.ts 应有 update/end 两处 findToolBlockInMessages 调用，实际 ${uses}`,
    )
})

test('二级查找仅作兑底：每次调用必须紧跟 if (!toolCallItem) 守卫，不得越过 stream 查找直接命中历史', () => {
    const source = readFileSync(path.resolve(testDir, '../src/composables/useChatState.ts'), 'utf8')
    const guarded = source.match(/if \(!toolCallItem\) \{\s*\r?\n\s*toolCallItem = findToolBlockInMessages\(/g)?.length ?? 0
    assert.equal(
        guarded, 2,
        'findToolBlockInMessages 的两处调用必须都在 if (!toolCallItem) 守卫内（live 流优先，历史仅兑底）',
    )
})

test('退役 chatToolMessages 已移除，历史工具卡更新经 liveToolPatches 并在 resetStreamState 清空（静态断言）', () => {
    const source = readFileSync(path.resolve(testDir, '../src/composables/useChatState.ts'), 'utf8')
    assert.ok(!source.includes('chatToolMessages'), 'retired chatToolMessages must be removed')
    assert.match(source, /sd\.liveToolPatches = \{\}/)
    assert.match(source, /sessionData\.liveToolPatches/)
})

test('集成：reactive 历史块的就地赋值能触发 computed 重算（响应性契约）', async () => {
    const { reactive, computed, effect } = await import('vue')

    // 模拟 useChatState.getSessionData：reactive 深层代理
    const block = { type: 'toolCall', id: 'call-r', name: 'subagent', arguments: {}, toolState: 'calling' }
    const sessionData = reactive({
        chatMessages: [{ role: 'assistant', content: [{ type: 'text', text: 'hi' }, block] }],
    })

    // 模拟 processedMessages：从代理链读块字段建 DisplayBlock（同 useChatMessages converter 形状）
    const processed = computed(() =>
        sessionData.chatMessages.flatMap((m: any) =>
            (Array.isArray(m.content) ? m.content : []).map((item: any) => ({
                type: item.type,
                toolCallId: item.id,
                toolState: item.toolState,
                toolDetails: item.toolDetails,
            })),
        ),
    )

    let snapshots: any[] = []
    effect(() => { snapshots = processed.value })
    assert.equal(snapshots.find((b) => b.toolCallId === 'call-r')?.toolDetails, undefined)

    // 走被测函数拿到块引用并就地赋值（同 handleSSEEvent 回退路径）
    const found = findToolBlockInMessages(sessionData.chatMessages as any, 'call-r')
    assert.ok(found, '应命中历史块')
    found!.toolDetails = { statusText: '思考中', results: [{ agent: 'w1', subagentSessionId: 'sub-r' }] }
    found!.toolState = 'tool_running'

    // effect 应已被触发，且读到新值（响应性链路成立）
    const updated = snapshots.find((b) => b.toolCallId === 'call-r')
    assert.equal(updated?.toolDetails?.results?.[0]?.subagentSessionId, 'sub-r')
    assert.equal(updated?.toolState, 'tool_running')
})

test('useChatState 的 start case 同样接入 stream+历史查重（重放/重连双卡防回归）', () => {
    const source = readFileSync(path.resolve(testDir, '../src/composables/useChatState.ts'), 'utf8')
    const startCase = source.match(/case 'tool_execution_start':[\s\S]*?\n\s*break/)?.[0]
    assert.ok(startCase, 'tool_execution_start case 应存在')
    // stream 按 id 查重 + 历史按 id 查重，命中即跳过 push
    assert.match(startCase, /stream\.find\(item => item\.type === 'toolCall' && item\.id === data\.toolCallId\)/)
    assert.match(startCase, /findToolBlockInMessages\(sessionData\.chatMessages, data\.toolCallId\)/)
    assert.match(startCase, /if \(existing\) break/)
})

test('useChatState: sendMessage / abortChat / loadChatHistory 清理 delta buffer 与 liveToolPatches', () => {
    const source = readFileSync(path.resolve(testDir, '../src/composables/useChatState.ts'), 'utf8')
    const sendStart = source.indexOf('const sendMessage = ')
    const sendEnd = source.indexOf('\nconst handleCommandDelta', sendStart)
    const sendFn = source.slice(sendStart, sendEnd)
    const clearBufIdx = sendFn.indexOf('clearDeltaBuffer(targetKey)')
    const clearPatchIdx = sendFn.indexOf('sessionData.liveToolPatches = {}')
    const initStreamIdx = sendFn.indexOf('sessionData.chatStream = []')
    assert.ok(clearBufIdx > 0 && clearBufIdx < initStreamIdx, 'sendMessage 应在初始化新流前清理 delta buffer')
    assert.ok(clearPatchIdx > 0 && clearPatchIdx < initStreamIdx, 'sendMessage 应在初始化新流前清空 liveToolPatches')

    const abortStart = source.indexOf('const abortChat = ')
    const abortEnd = source.indexOf('\nconst loadChatHistory', abortStart)
    const abortFn = source.slice(abortStart, abortEnd)
    assert.match(
        abortFn,
        /sse\.abort\(\)\s*\r?\n\s*sseConnections\.delete\(targetKey\)\s*\r?\n\s*clearDeltaBuffer\(targetKey\)/,
        'abortChat 应在断开 SSE 处立刻清理 delta buffer',
    )

    const loadStart = source.indexOf('const loadChatHistory = ')
    const loadEnd = source.indexOf('\n/**\n * 切换到已有会话', loadStart)
    const loadFn = source.slice(loadStart, loadEnd)
    assert.match(loadFn, /sd\.chatMessages = result\?\.messages \|\| \[\]\s*\r?\n\s*sd\.settledBranchId = result\?\.isStreaming \? undefined : result\?\.branchId\s*\r?\n\s*sd\.settledLeafId = result\?\.isStreaming \? undefined : result\?\.leafId\s*\r?\n\s*sd\.liveToolPatches = \{\}/)
})

test('useChatState: tool_execution_end 保留 prevPatch.toolDetails 并对齐 toolResult 错误口径', () => {
    const source = readFileSync(path.resolve(testDir, '../src/composables/useChatState.ts'), 'utf8')
    const endCase = source.match(/case 'tool_execution_end':[\s\S]*?\n\s*break/)?.[0]
    assert.ok(endCase, 'tool_execution_end case 应存在')
    assert.match(endCase, /if \(!data\.result\?\.details && prevPatch\?\.toolDetails !== undefined\) \{\s*\r?\n\s*toolCallItem\.toolDetails = (?:markRawPayload\()?prevPatch\.toolDetails\)?/)
    assert.match(endCase, /const isDetailError = !data\.isError && data\.result\?\.details\?\.status === 'error'/)
    assert.match(endCase, /toolCallItem\.toolState = \(data\.isError \|\| isDetailError\) \? 'error' : 'success'/)
    assert.match(endCase, /typeof data\.result\?\.content === 'string' \? data\.result\.content : JSON\.stringify\(data\.result\?\.content\)/)
    assert.match(endCase, /data\.result\?\.details\?\.error \|\| 'Unknown error'/)
})
