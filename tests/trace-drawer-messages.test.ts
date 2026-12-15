import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { projectTraceEntriesToMessages } from '../src/utils/trace-messages.ts'
import type { DisplayBlock } from '../src/composables/useChatMessages.ts'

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

test('assistant 带 errorMessage 时未完成工具收敛为 error 终态，非 abort 错误附带错误块', () => {
    const entries = [
        {
            kind: 'entry',
            type: 'message',
            message: {
                role: 'assistant',
                content: [{ type: 'toolCall', id: 'tc-a', name: 'bash', arguments: {} }],
                errorMessage: 'Provider 502',
            },
        },
        {
            kind: 'entry',
            type: 'message',
            message: {
                role: 'assistant',
                content: [],
                errorMessage: 'Request was aborted.',
            },
        },
    ]

    const msgs = projectTraceEntriesToMessages(entries, simpleConvert)
    assert.equal(msgs.length, 1)
    assert.equal(msgs[0].blocks[0].toolState, 'error')
    assert.equal(msgs[0].blocks[0].toolError, 'Provider 502')
    assert.equal(msgs[0].blocks[1].type, 'error')
    assert.equal(msgs[0].blocks[1].error, 'Provider 502')
})

test('ExtensionOverlayHost 懒加载 ExtensionTraceDrawer 且通用轨迹抽屉支持次级头、状态/轮次、错误态、compaction 重拉与实时防重入', () => {
    const overlaySrc = readFileSync(resolve('src/components/extensions/ExtensionOverlayHost.vue'), 'utf-8')
    const traceDrawerSrc = readFileSync(resolve('src/components/extensions/ExtensionTraceDrawer.vue'), 'utf-8')
    const apiSrc = readFileSync(resolve('src/composables/api-client.ts'), 'utf-8')
    const runtimeSrc = readFileSync(resolve('src/extensions/extension-runtime.ts'), 'utf-8')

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
    assert.match(apiSrc, /export async function apiPut<T = any>\(path: string, body\?: any, silent = false\)/)
    assert.match(apiSrc, /export async function apiPatch<T = any>\(path: string, body\?: any, silent = false\)/)
    assert.match(apiSrc, /export async function apiDelete<T = any>\(path: string, silent = false\)/)
    assert.match(runtimeSrc, /return apiPut\(path, body, o\?\.silent\)/)
    assert.match(runtimeSrc, /return apiPatch\(path, body, o\?\.silent\)/)
    assert.match(runtimeSrc, /return apiDelete\(path, o\?\.silent\)/)

    // Transition 200ms 延迟卸载防护：离开瞬间立刻 cleanup() + 模块级代际号避免误清重开实例的 trace: surface
    assert.match(traceDrawerSrc, /<script lang="ts">[\s\S]*?let latestTraceDrawerGen = 0[\s\S]*?<\/script>/)
    assert.match(traceDrawerSrc, /const instanceGen = \+\+latestTraceDrawerGen/)
    assert.match(traceDrawerSrc, /if \(instanceGen === latestTraceDrawerGen\) \{\s*clearSurfacesByPrefix\('trace:'\)\s*\}/)
    assert.match(traceDrawerSrc, /defineExpose\(\{\s*cleanup\s*\}\)/)
    assert.match(overlaySrc, /@before-leave="onTraceDrawerBeforeLeave"/)
    assert.match(overlaySrc, /ref="traceDrawerRef"/)
    assert.match(overlaySrc, /traceDrawerRef\.value\?\.cleanup\?\.\(\)/)
})
