import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { createTraceMessageProjector, projectTraceEntriesToMessages } from '../src/utils/trace-messages.ts'
import type { DisplayBlock } from '../src/types/chat.ts'

/** 与 createContentConverter 同构的轻量转换器（无 Pinia/store 依赖） */
function simpleConvert(content: any): DisplayBlock[] {
    if (typeof content === 'string') return [{ type: 'text', text: content }]
    if (!Array.isArray(content)) return []
    const out: DisplayBlock[] = []
    for (const item of content) {
        if (item.type === 'text' && item.text) {
            out.push({ type: 'text', text: item.text })
        } else if (item.type === 'thinking' && item.thinking && item.thinking.trim()) {
            out.push({ type: 'thinking', text: item.thinking })
        } else if (item.type === 'toolCall') {
            out.push({
                type: 'tool',
                toolCallId: item.id || item.toolCallId,
                toolName: item.name,
                toolArgs: item.arguments,
                toolState: item.toolState || 'calling',
                toolResult: item.toolResult,
                toolError: item.toolError,
                toolDetails: item.toolDetails,
            })
        }
    }
    return out
}

test('toolResult 正确回填 toolState/toolResult/toolDetails（不再永久转圈）', () => {
    const entries = [
        { kind: 'entry', type: 'message', message: { role: 'user', content: 'Task: check files' } },
        {
            kind: 'entry',
            type: 'message',
            message: {
                role: 'assistant',
                content: [
                    { type: 'thinking', thinking: '先列出目录' },
                    { type: 'toolCall', id: 'tc-1', name: 'ls', arguments: { path: '.' } },
                ],
            },
        },
        {
            kind: 'entry',
            type: 'message',
            message: {
                role: 'toolResult',
                toolCallId: 'tc-1',
                content: [{ type: 'text', text: 'a.ts\nb.ts' }],
                isError: false,
                details: { count: 2 },
            },
        },
    ]

    const msgs = projectTraceEntriesToMessages(entries, simpleConvert)
    assert.equal(msgs.length, 2)
    const assistant = msgs[1]
    assert.equal(assistant.role, 'assistant')
    assert.equal(assistant.blocks.length, 2)

    const thinking = assistant.blocks[0]
    assert.equal(thinking.type, 'thinking')
    assert.equal(thinking.text, '先列出目录')

    const tool = assistant.blocks[1]
    assert.equal(tool.type, 'tool')
    assert.equal(tool.toolState, 'success')
    assert.deepEqual(tool.toolResult, [{ type: 'text', text: 'a.ts\nb.ts' }])
    assert.deepEqual(tool.toolDetails, { count: 2 })
    assert.equal(tool.toolError, undefined)
})

test('toolResult 失败（isError 或 details.status=error）写入 toolState=error 与 toolError', () => {
    const entries = [
        {
            kind: 'entry',
            type: 'message',
            message: {
                role: 'assistant',
                content: [
                    { type: 'toolCall', id: 'tc-err-1', name: 'bash', arguments: { command: 'exit 1' } },
                    { type: 'toolCall', id: 'tc-err-2', name: 'read', arguments: { path: '/nope' } },
                ],
            },
        },
        {
            kind: 'entry',
            type: 'message',
            message: {
                role: 'toolResult',
                toolCallId: 'tc-err-1',
                content: 'command failed',
                isError: true,
            },
        },
        {
            kind: 'entry',
            type: 'message',
            message: {
                role: 'toolResult',
                toolCallId: 'tc-err-2',
                content: [{ type: 'text', text: 'not found' }],
                isError: false,
                details: { status: 'error', error: 'ENOENT' },
            },
        },
    ]

    const msgs = projectTraceEntriesToMessages(entries, simpleConvert)
    assert.equal(msgs.length, 1)
    const [t1, t2] = msgs[0].blocks
    assert.equal(t1.toolState, 'error')
    assert.equal(t1.toolError, 'command failed')
    assert.equal(t1.toolResult, 'command failed')

    assert.equal(t2.toolState, 'error')
    assert.equal(t2.toolError, 'ENOENT')
    assert.deepEqual(t2.toolResult, [{ type: 'text', text: 'not found' }])
})

test('toolResult isError 且 content 为 ContentBlock[] 时提取可读文本到 toolError', () => {
    const entries = [
        {
            kind: 'entry',
            type: 'message',
            message: {
                role: 'assistant',
                content: [{ type: 'toolCall', id: 'tc-arr-err', name: 'bash', arguments: { command: 'fail' } }],
            },
        },
        {
            kind: 'entry',
            type: 'message',
            message: {
                role: 'toolResult',
                toolCallId: 'tc-arr-err',
                content: [
                    { type: 'text', text: 'line1' },
                    { type: 'text', text: 'line2' },
                ],
                isError: true,
            },
        },
    ]

    const msgs = projectTraceEntriesToMessages(entries, simpleConvert)
    assert.equal(msgs.length, 1)
    const block = msgs[0].blocks[0]
    assert.equal(block.toolState, 'error')
    assert.equal(block.toolError, 'line1\nline2')
})

test('assistant 出错与 stopReason=aborted 时未完成工具收敛为 error 终态，仅非 abort 错误附带错误块', () => {
    const entries = [
        {
            kind: 'entry',
            type: 'message',
            message: {
                role: 'assistant',
                content: [{ type: 'toolCall', id: 'tc-a', name: 'bash', arguments: {} }],
                stopReason: 'error',
                errorMessage: 'Provider 502',
            },
        },
        {
            kind: 'entry',
            type: 'message',
            message: {
                role: 'assistant',
                content: [],
                stopReason: 'aborted',
            },
        },
        {
            kind: 'entry',
            type: 'message',
            message: {
                role: 'assistant',
                content: [
                    { type: 'text', text: 'partial before abort' },
                    { type: 'toolCall', id: 'tc-aborted', name: 'read', arguments: { path: 'x' } },
                ],
                stopReason: 'aborted',
            },
        },
        {
            kind: 'entry',
            type: 'message',
            message: {
                role: 'assistant',
                content: [],
                stopReason: 'error',
                errorMessage: 'Request was aborted.',
            },
        },
    ]

    const msgs = projectTraceEntriesToMessages(entries, simpleConvert)
    assert.equal(msgs.length, 3)

    // 1. 普通错误：工具收敛 + 错误块
    assert.equal(msgs[0].blocks[0].toolState, 'error')
    assert.equal(msgs[0].blocks[0].toolError, 'Provider 502')
    assert.equal(msgs[0].blocks[1].type, 'error')
    assert.equal(msgs[0].blocks[1].error, 'Provider 502')

    // 2. 空 stopReason='aborted' 被过滤；半截 stopReason='aborted'（即使无 errorMessage）收敛悬空工具且不加错误块
    assert.equal(msgs[1].blocks.length, 2)
    assert.equal(msgs[1].blocks[0].type, 'text')
    assert.equal(msgs[1].blocks[0].text, 'partial before abort')
    assert.equal(msgs[1].blocks[1].type, 'tool')
    assert.equal(msgs[1].blocks[1].toolState, 'error')
    assert.equal(msgs[1].blocks[1].toolError, 'Aborted')

    // 3. 零正则嗅探：stopReason !== 'aborted' 时，即使文案含 aborted 也按普通错误处理
    assert.equal(msgs[2].blocks.length, 1)
    assert.equal(msgs[2].blocks[0].type, 'error')
    assert.equal(msgs[2].blocks[0].error, 'Request was aborted.')
})

test('清单 4：仅接受嵌套 raw.message，忽略扁平消息，同时保留 { id?, timestamp?, message } 形态', () => {
    const entries = [
        // 扁平旧形态：严格忽略
        { role: 'user', content: 'legacy flat user' },
        { role: 'assistant', content: [{ type: 'text', text: 'legacy flat assistant' }] },
        // 非对象 message：安全忽略
        { kind: 'entry', type: 'message', message: null },
        // 轻量嵌套形态（保留 id 与 timestamp 透传）
        { id: 'custom-u1', timestamp: 1700000001, message: { role: 'user', content: 'nested user' } },
        // 标准契约形态
        { kind: 'entry', type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'nested assistant' }], timestamp: 1700000002 } },
    ]

    const msgs = projectTraceEntriesToMessages(entries, simpleConvert)
    assert.equal(msgs.length, 2)
    assert.equal(msgs[0].id, 'custom-u1')
    assert.equal(msgs[0].timestamp, 1700000001)
    assert.equal(msgs[0].blocks[0].text, 'nested user')
    assert.equal(msgs[1].role, 'assistant')
    assert.equal(msgs[1].timestamp, 1700000002)
    assert.equal(msgs[1].blocks[0].text, 'nested assistant')
})

test('ExtensionOverlayHost 懒加载 ExtensionTraceDrawer 且通用轨迹抽屉支持次级头、状态/轮次、错误态、compaction 重拉与实时防重入', () => {
    const overlaySrc = readFileSync(resolve('src/components/extensions/ExtensionOverlayHost.vue'), 'utf-8')
    const traceDrawerSrc = readFileSync(resolve('src/components/extensions/ExtensionTraceDrawer.vue'), 'utf-8')
    const apiSrc = readFileSync(resolve('src/composables/api-client.ts'), 'utf-8')
    const runtimeSrc = readFileSync(resolve('src/composables/extensions/extension-runtime.ts'), 'utf-8')

    // 宿主按需懒加载 + v-if="activeTraceDrawer" 挂载，卸载清理状态机与 A2UI surface 前缀
    assert.match(overlaySrc, /defineAsyncComponent\(\(\) => import\('\.\/ExtensionTraceDrawer\.vue'\)\)/)
    assert.match(overlaySrc, /<ExtensionTraceDrawer[\s\S]*?v-if="activeTraceDrawer"[\s\S]*?@close="activeTraceDrawer = null"/)
    assert.match(traceDrawerSrc, /onBeforeUnmount\([\s\S]*?cleanupTraceSubscription\(\)/)
    assert.match(traceDrawerSrc, /clearSurfacesByPrefix\('trace:'\)/)

    // 通用次级头：headerView 与状态徽标/轮次同排，不硬编码具体扩展
    assert.match(traceDrawerSrc, /v-if="showTraceSubHeader"/)
    assert.match(traceDrawerSrc, /class="contents"[\s\S]*?:module="drawer\.options\.headerView"/)
    assert.match(traceDrawerSrc, /activeTraceStatusBadge/)
    assert.match(traceDrawerSrc, /Turn \{\{ activeTraceTurns \}\}/)
    // 通用错误态、空态、compaction total 收缩重拉、delta 防重入、消息操作接线
    assert.match(traceDrawerSrc, /traceLoadError/)
    assert.match(traceDrawerSrc, /res\.total < reqOffset/)
    assert.match(traceDrawerSrc, /traceDeltaPending/)
    assert.match(traceDrawerSrc, /:is-busy="traceActive"/)
    assert.match(traceDrawerSrc, /@copy="copyTraceMessage"/)
    assert.match(traceDrawerSrc, /@read-aloud="readAloudTraceMessage"/)
    // api-client & extension-runtime 统一透传 silent
    assert.match(apiSrc, /export async function apiPut<T = any>\(path: string, body\?: any, silent: ErrorSilence = false\)/)
    assert.match(apiSrc, /export async function apiPatch<T = any>\(path: string, body\?: any, silent: ErrorSilence = false\)/)
    assert.match(apiSrc, /export async function apiDelete<T = any>\(path: string, silent: ErrorSilence = false\)/)
    assert.match(runtimeSrc, /return apiPut\(path, body, errorSilence\(o\?\.silent\)\)/)
    assert.match(runtimeSrc, /return apiPatch\(path, body, errorSilence\(o\?\.silent\)\)/)
    assert.match(runtimeSrc, /return apiDelete\(path, errorSilence\(o\?\.silent\)\)/)

    // Transition 200ms 延迟卸载防护：离开瞬间立刻 cleanup() + 模块级代际号避免误清重开实例的 trace: surface
    assert.match(traceDrawerSrc, /<script lang="ts">[\s\S]*?let latestTraceDrawerGen = 0[\s\S]*?<\/script>/)
    assert.match(traceDrawerSrc, /const instanceGen = \+\+latestTraceDrawerGen/)
    assert.match(traceDrawerSrc, /if \(instanceGen === latestTraceDrawerGen\) \{\s*clearSurfacesByPrefix\('trace:'\)\s*\}/)
    assert.match(traceDrawerSrc, /defineExpose\(\{\s*cleanup\s*\}\)/)
    assert.match(overlaySrc, /@before-leave="onTraceDrawerBeforeLeave"/)
    assert.match(overlaySrc, /ref="traceDrawerRef"/)
    assert.match(overlaySrc, /traceDrawerRef\.value\?\.cleanup\?\.\(\)/)

    // E-01: 增量投影 + 展示窗口上限（消费 createTraceMessageProjector，空 tab 切换重置，i18n 省略横幅）
    assert.match(traceDrawerSrc, /import \{ createTraceMessageProjector \} from '\.\.\/\.\.\/utils\/trace-messages'/)
    assert.match(traceDrawerSrc, /const MAX_TRACE_MESSAGES = \d+/)
    assert.match(traceDrawerSrc, /function resetTraceProjection\(/)
    assert.match(traceDrawerSrc, /function appendTraceEntries\(/)
    assert.match(traceDrawerSrc, /cleanupTraceSubscription\(\)\s*resetTraceProjection\(\)/)
    assert.match(traceDrawerSrc, /\$t\('agentTrace\.omittedCount', \{ omitted: traceOmittedCount, shown: traceMessages\.length \}\)/)
    assert.match(traceDrawerSrc, /traceOmittedCount/)
    assert.doesNotMatch(traceDrawerSrc, /traceRawEntries/)

    // 清单 7.4：TERMINAL_TRACE_STATUSES 收敛（删 failed/orphaned/faulted，补 interrupted）与 traceTabDone 主判据
    // 终态状态优先级高于异常推送的 done: false（防 status:'idle' + done:false 陷入 8s 轮询）
    assert.match(traceDrawerSrc, /const TERMINAL_TRACE_STATUSES = new Set\(\['completed', 'error', 'aborted', 'interrupted', 'idle'\]\)/)
    assert.doesNotMatch(traceDrawerSrc, /'failed'|'orphaned'|'faulted'/)
    assert.match(traceDrawerSrc, /const traceTabDone = ref<boolean \| undefined>\(undefined\)/)
    assert.match(
        traceDrawerSrc,
        /const traceActive = computed\(\(\) => \{\s*const st = effectiveTraceStatus\.value\s*if \(st && TERMINAL_TRACE_STATUSES\.has\(st\)\) return false\s*return typeof traceTabDone\.value === 'boolean' \? !traceTabDone\.value : Boolean\(st\)\s*\}\)/,
    )
    assert.match(
        traceDrawerSrc,
        /if \(typeof meta\.status === 'string' && TERMINAL_TRACE_STATUSES\.has\(meta\.status\)\) \{\s*(?:\/\/[^\n]*\n\s*)?traceTabDone\.value = true\s*\}/,
    )
    assert.match(traceDrawerSrc, /case 'interrupted':[\s\S]*?badge-warning/)
    assert.match(traceDrawerSrc, /case 'interrupted': return 'bg-warning'/)

    // 清单 7.1：MessageBubble 删除 ext-block 的死别名 content
    const bubbleSrc = readFileSync(resolve('src/components/chat/MessageBubble.vue'), 'utf-8')
    assert.doesNotMatch(bubbleSrc, /content:\s*block\.extPayload/)

    // i18n：补充 agentTrace.status.interrupted，删除 failed 与 extraFieldsHint
    const zhSrc = readFileSync(resolve('src/i18n/zh.ts'), 'utf-8')
    const enSrc = readFileSync(resolve('src/i18n/en.ts'), 'utf-8')
    assert.match(zhSrc, /interrupted:\s*'已中断'/)
    assert.match(enSrc, /interrupted:\s*'Interrupted'/)
    assert.doesNotMatch(zhSrc, /extraFieldsHint/)
    assert.doesNotMatch(enSrc, /extraFieldsHint/)
})

test('createTraceMessageProjector 500+ 条滑窗裁剪保持窗口上限与省略计数准确', () => {
    const projector = createTraceMessageProjector({
        convertContent: simpleConvert,
        maxMessages: 500,
    })

    // 首批 520 条消息：裁剪头部 20 条，保留最新 500 条
    const batch1 = Array.from({ length: 520 }, (_, i) => ({
        id: `m-${i}`,
        message: { role: i % 2 === 0 ? 'user' : 'assistant', content: `msg-${i}` },
    }))
    assert.equal(projector.append(batch1), true)

    let snap = projector.getSnapshot()
    assert.equal(snap.messages.length, 500)
    assert.equal(snap.omittedCount, 20)
    assert.equal(snap.projectedEntryCount, 520)
    assert.equal(snap.messages[0].id, 'm-20')
    assert.equal(snap.messages[499].id, 'm-519')

    // 增量再追加 15 条：累计省略 35 条，窗口仍为 500
    const batch2 = Array.from({ length: 15 }, (_, i) => ({
        id: `m-${520 + i}`,
        message: { role: 'user', content: `msg-${520 + i}` },
    }))
    assert.equal(projector.append(batch2), true)
    snap = projector.getSnapshot()
    assert.equal(snap.messages.length, 500)
    assert.equal(snap.omittedCount, 35)
    assert.equal(snap.projectedEntryCount, 535)
    assert.equal(snap.messages[0].id, 'm-35')
    assert.equal(snap.messages[499].id, 'm-534')

    // 空批次返回 false，不触发无意义替换
    const prevMessagesRef = snap.messages
    assert.equal(projector.append([]), false)
    assert.equal(projector.getSnapshot().messages, prevMessagesRef)
})

test('createTraceMessageProjector 同批/跨批 toolResult 回填、滑窗后索引校准与 reset() 清理', () => {
    const projector = createTraceMessageProjector({
        convertContent: simpleConvert,
        maxMessages: 3,
    })

    // 1. 同批：assistant 含两个 toolCall，同一批次里回填第一个 toolResult
    assert.equal(
        projector.append([
            {
                id: 'u-0',
                message: { role: 'user', content: 'start' },
            },
            {
                id: 'a-1',
                message: {
                    role: 'assistant',
                    content: [
                        { type: 'toolCall', id: 'tc-1', name: 'ls', arguments: {} },
                        { type: 'toolCall', id: 'tc-2', name: 'read', arguments: { path: 'x' } },
                    ],
                },
            },
            {
                message: {
                    role: 'toolResult',
                    toolCallId: 'tc-1',
                    content: 'ok-1',
                    isError: false,
                },
            },
        ]),
        true,
    )

    const snap1 = projector.getSnapshot()
    assert.equal(snap1.messages.length, 2)
    const u0Ref = snap1.messages[0]
    assert.equal(snap1.messages[1].blocks[0].toolState, 'success')
    assert.equal(snap1.messages[1].blocks[0].toolResult, 'ok-1')
    assert.equal(snap1.messages[1].blocks[1].toolState, 'calling')

    // 2. 跨批回填 tc-2：仅浅替换 a-1，u-0 保持原引用
    assert.equal(
        projector.append([
            {
                message: {
                    role: 'toolResult',
                    toolCallId: 'tc-2',
                    content: [{ type: 'text', text: 'boom' }],
                    isError: true,
                    details: { code: 1 },
                },
            },
        ]),
        true,
    )
    const snap2 = projector.getSnapshot()
    assert.equal(snap2.messages[0], u0Ref)
    assert.notEqual(snap2.messages[1], snap1.messages[1])
    assert.equal(snap2.messages[1].blocks[0].toolState, 'success')
    assert.equal(snap2.messages[1].blocks[1].toolState, 'error')
    assert.equal(snap2.messages[1].blocks[1].toolError, 'boom')
    assert.deepEqual(snap2.messages[1].blocks[1].toolDetails, { code: 1 })

    // 3. 触发滑窗裁剪（maxMessages=3）：再推 3 条消息，u-0 与 a-1 被裁掉，a-3 仍在窗口内
    assert.equal(
        projector.append([
            { id: 'u-2', message: { role: 'user', content: 'next' } },
            {
                id: 'a-3',
                message: {
                    role: 'assistant',
                    content: [{ type: 'toolCall', id: 'tc-3', name: 'bash', arguments: {} }],
                },
            },
            { id: 'u-4', message: { role: 'user', content: 'tail' } },
        ]),
        true,
    )
    const snap3 = projector.getSnapshot()
    assert.equal(snap3.omittedCount, 2)
    assert.deepEqual(snap3.messages.map((m) => m.id), ['u-2', 'a-3', 'u-4'])

    // 已裁掉的 tc-1 收到迟到 toolResult：安全忽略并返回 false
    assert.equal(
        projector.append([{ message: { role: 'toolResult', toolCallId: 'tc-1', content: 'late', isError: false } }]),
        false,
    )

    // 仍在窗口内的 tc-3 收到跨批 toolResult：按 absIndex - omittedCount 精确回填到 a-3
    assert.equal(
        projector.append([{ message: { role: 'toolResult', toolCallId: 'tc-3', content: 'done-3', isError: false } }]),
        true,
    )
    const snap4 = projector.getSnapshot()
    assert.equal(snap4.messages[1].id, 'a-3')
    assert.equal(snap4.messages[1].blocks[0].toolState, 'success')
    assert.equal(snap4.messages[1].blocks[0].toolResult, 'done-3')

    // 4. reset() 彻底清零消息、省略数、entry 序号与 toolIndex
    projector.reset()
    const snapAfterReset = projector.getSnapshot()
    assert.deepEqual(snapAfterReset, { messages: [], omittedCount: 0, projectedEntryCount: 0 })
    // reset 后默认 ID 从 trace-0 重新编号
    assert.equal(projector.append([{ message: { role: 'user', content: 'fresh' } }]), true)
    assert.equal(projector.getSnapshot().messages[0].id, 'trace-0')
    // reset 后旧 toolCallId 不应命中
    assert.equal(
        projector.append([{ message: { role: 'toolResult', toolCallId: 'tc-3', content: 'ghost', isError: false } }]),
        false,
    )
})

test('EX-3: createTraceMessageProjector 滑窗裁剪通过 onDropMessages 通知被裁消息且 ExtensionTraceDrawer 清理 trace: surface', () => {
    const droppedIds: string[] = []
    const projector = createTraceMessageProjector({
        convertContent: simpleConvert,
        maxMessages: 2,
        onDropMessages(dropped) {
            droppedIds.push(...dropped.map((m) => m.id))
        },
    })
    projector.append([
        { id: 'm-1', message: { role: 'user', content: 'one' } },
        { id: 'm-2', message: { role: 'user', content: 'two' } },
        { id: 'm-3', message: { role: 'user', content: 'three' } },
    ])
    assert.deepEqual(droppedIds, ['m-1'])
    assert.deepEqual(projector.getSnapshot().messages.map((m) => m.id), ['m-2', 'm-3'])

    const traceDrawerSrc = readFileSync(resolve('src/components/extensions/ExtensionTraceDrawer.vue'), 'utf-8')
    assert.match(traceDrawerSrc, /onDropMessages\s*\(dropped\)[\s\S]*?deleteSurface\(sid\)/)
})
