import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

import { computeDisplayTailIndex } from '../src/utils/chatDisplayTail.ts'

const testDir = path.dirname(fileURLToPath(import.meta.url))

// 背景 bug：工具调用挂起、等扩展交互面板作答时，用户在输入框点「插入(steer)/排队(follow-up)」
// → 排队气泡追加到显示列表末尾 → 尾锚落到排队气泡上 → loading 指示器与「常驻渲染」键
// 离开真正的对话尾部（排队消息要等 run 边界才被消费）。
// 尾锚必须跳过排队态（pending）气泡。
test('尾锚跳过排队态气泡，落在真正的对话尾部', () => {
    const messages = [{ role: 'user' }, { role: 'assistant' }, { role: 'user', pending: 'steer' }]
    assert.equal(computeDisplayTailIndex(messages), 1)
})

test('多个排队气泡连在末尾 → 仍取其前第一条非排队项', () => {
    assert.equal(computeDisplayTailIndex([{ role: 'assistant' }, { pending: 'steer' }, { pending: 'followUp' }]), 0)
})

test('无排队气泡 → 末项（原语义不变）', () => {
    assert.equal(computeDisplayTailIndex([{ role: 'user' }, { role: 'assistant' }]), 1)
})

test('全是排队气泡 → 退回末项（不产生空尾锚）', () => {
    assert.equal(computeDisplayTailIndex([{ pending: 'steer' }]), 0)
})

test('空列表 → -1（与原 isLast 计算一致）', () => {
    assert.equal(computeDisplayTailIndex([]), -1)
})

test('VirtualMessageList 的 isLast 走该纯函数（防回退），且不再透传已废弃的 isLastMessage', () => {
    const source = readFileSync(path.resolve(testDir, '../src/components/chat/VirtualMessageList.vue'), 'utf8')
    assert.match(source, /const tailIndex = computeDisplayTailIndex\(props\.messages\)/)
    assert.match(source, /isLast: i === tailIndex/)
    assert.doesNotMatch(source, /is-last-message/)
})

test('MessageBubble 不再向通用扩展展示块透传已废弃的 isLastMessage', () => {
    const bubble = readFileSync(path.resolve(testDir, '../src/components/chat/MessageBubble.vue'), 'utf8')
    assert.doesNotMatch(bubble, /isLastMessage/)
})
