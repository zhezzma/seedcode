import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

import {
    extractSubagentTarget,
    isSubagentWaiting,
    isToolHeaderExpandable,
    normalizeToolArgs,
    subagentWaitingText,
} from '../src/utils/subagent-card.ts'

const testDir = path.dirname(fileURLToPath(import.meta.url))
const componentSource = () => readFileSync(path.resolve(testDir, '../src/components/chat/ToolInvocation.vue'), 'utf8')

// ─── normalizeToolArgs ───────────────────────────────────────────────────────

test('normalizeToolArgs：对象原样、JSON 字符串解析、非 JSON/空值回退 {}', () => {
    const obj = { mode: 'foreground', agent: 'x' }
    assert.equal(normalizeToolArgs(obj), obj)
    assert.deepEqual(normalizeToolArgs('{"a":1}'), { a: 1 })
    assert.deepEqual(normalizeToolArgs('{"a":1'), {})
    assert.deepEqual(normalizeToolArgs(''), {})
    assert.deepEqual(normalizeToolArgs(undefined), {})
    assert.deepEqual(normalizeToolArgs(null), {})
    assert.deepEqual(normalizeToolArgs(42), {})
})

// ─── extractSubagentTarget ───────────────────────────────────────────────────

test('extractSubagentTarget：预设子代理 id（字符串）直接返回', () => {
    assert.equal(extractSubagentTarget({ agent: 'reviewer' }), 'reviewer')
})

test('extractSubagentTarget：动态子代理 agent 为对象 → 取 name', () => {
    assert.equal(extractSubagentTarget({ agent: { name: 'review_physics', systemPrompt: 'x' } }), 'review_physics')
})

test('extractSubagentTarget：动态子代理 agent 为 JSON 字符串（模型常见写法）→ 解析后取 name', () => {
    // GYJClient-121759 复盘：模型把 {name, systemPrompt} 序列化成字符串传 agent
    const args = { mode: 'foreground', agent: '{"name":"review_view_layers","systemPrompt":"…"}', message: '…' }
    assert.equal(extractSubagentTarget(args), 'review_view_layers')
})

test('extractSubagentTarget：后台工人按 name；resume 按 session；都没有返回空串', () => {
    assert.equal(extractSubagentTarget({ mode: 'background', action: 'send', name: 'bg-1' }), 'bg-1')
    assert.equal(extractSubagentTarget({ action: 'resume', session: 'sub-abc' }), 'sub-abc')
    assert.equal(extractSubagentTarget({ action: 'status' }), '')
    assert.equal(extractSubagentTarget(undefined), '')
})

test('extractSubagentTarget：整个 args 为 JSON 字符串（流式拼接）也能解析', () => {
    assert.equal(extractSubagentTarget('{"agent":"review_tests"}'), 'review_tests')
})

test('extractSubagentTarget：残缺/损坏的 { JSON 字符串绝不泄露原文（有 name 提取 name，无则回退空串/name/session）', () => {
    // 缺闭合 } 但已含 name：提取 name，绝不把整段 systemPrompt 塞进标题
    const truncatedWithName = '{"name":"review_physics","systemPrompt":"You are a very long prompt...'
    assert.equal(extractSubagentTarget({ agent: truncatedWithName }), 'review_physics')

    // 含转义字符的 name 也能正确解码
    const escapedName = '{"name":"review_\\"core\\"","systemPrompt":"...'
    assert.equal(extractSubagentTarget({ agent: escapedName }), 'review_"core"')

    // 残缺 JSON 且无 name：绝不返回原始 { 字符串，回退空串或 a.name / a.session
    const truncatedNoName = '{"systemPrompt":"VERY_LONG_SECRET_PROMPT...'
    assert.equal(extractSubagentTarget({ agent: truncatedNoName }), '')
    assert.equal(extractSubagentTarget({ agent: '{broken', name: 'bg-2' }), 'bg-2')
    assert.equal(extractSubagentTarget({ agent: '{broken', session: 'sub-9' }), 'sub-9')
    assert.equal(subagentWaitingText('subagent', { agent: truncatedNoName }, '等待中'), '⏳ subagent: 等待中')
})

test('extractSubagentTarget：双引号包裹的 JSON 字符串解包（对齐后端 coerceAgentTarget），损坏引号不泄露', () => {
    assert.equal(extractSubagentTarget({ agent: '"reviewer"' }), 'reviewer')
    assert.equal(extractSubagentTarget({ agent: '""' }), '')
    assert.equal(extractSubagentTarget({ agent: '"unterminated' }), '')
    assert.equal(extractSubagentTarget({ agent: '"unterminated', name: 'bg-1' }), 'bg-1')
})

// ─── isSubagentWaiting ───────────────────────────────────────────────────────

test('isSubagentWaiting：calling 且无进度 details → 排队态；有 results 或非 calling → 否', () => {
    assert.equal(isSubagentWaiting('calling', undefined), true)
    assert.equal(isSubagentWaiting('calling', []), true)
    assert.equal(isSubagentWaiting('calling', [{ agent: 'w1', status: 'thinking' }]), false)
    assert.equal(isSubagentWaiting('success', undefined), false)
    assert.equal(isSubagentWaiting('error', undefined), false)
    assert.equal(isSubagentWaiting(undefined, undefined), false)
})

// ─── subagentWaitingText ─────────────────────────────────────────────────────

test('subagentWaitingText：显示「⏳ subagent: <目标> 等待中」，而不是「正在调用 subagent...」', () => {
    const text = subagentWaitingText('subagent', { agent: '{"name":"review_physics"}' }, '等待中')
    assert.equal(text, '⏳ subagent: review_physics 等待中')
})

test('subagentWaitingText：无可辨认目标时不出双空格', () => {
    assert.equal(subagentWaitingText('subagent', { action: 'status' }, '等待中'), '⏳ subagent: 等待中')
})

// ─── isToolHeaderExpandable ──────────────────────────────────────────────────

test('isToolHeaderExpandable：普通工具恒可展开；subagent 卡仅在无轨迹可开时可展开', () => {
    assert.equal(isToolHeaderExpandable(false, false), true)
    assert.equal(isToolHeaderExpandable(true, true), false) // 有轨迹：点击直接开轨迹，无展开体
    assert.equal(isToolHeaderExpandable(true, false), true) // 排队中 / 尚未拿到 sessionId / 失败兜底
})

// ─── ToolInvocation.vue 接线（静态断言） ────────────────────────────────────

test('ToolInvocation.vue：排队中的 subagent 卡头部文案走 subagentWaitingText（不再显示「正在调用 subagent...」）', () => {
    const src = componentSource()
    assert.match(src, /subagentWaitingText\(/)
    // subagent 分支不得再落到通用的 tool.calling 占位
    assert.doesNotMatch(src, /if \(isSubagentTool\.value && props\.state === 'calling'\) return t\('tool\.calling'/)
})

test('ToolInvocation.vue：subagent 卡无轨迹时头部可展开（箭头与展开体同条件）', () => {
    const src = componentSource()
    assert.match(src, /const headerExpandable = computed\(\(\) => isToolHeaderExpandable\(isSubagentTool\.value, canViewTrace\.value\)\)/)
    assert.match(src, /<div v-if="headerExpandable" class="flex-none text-base-content\/50">/)
    assert.match(src, /<div v-if="isOpen && headerExpandable" class="px-3 py-2 pt-0 space-y-2"/)
})

test('ToolInvocation.vue：头部点击——有轨迹开轨迹，否则展开（subagent 卡不再是点击死区）', () => {
    const src = componentSource()
    const fn = src.match(/function onHeaderClick\(\) \{[\s\S]*?\n\}/)?.[0]
    assert.ok(fn, 'onHeaderClick 应存在')
    assert.match(fn, /if \(canViewTrace\.value\) \{\s*openTrace\(\)\s*return\s*\}/)
    assert.match(fn, /toggleOpen\(\)/)
    // 旧的三分支（resume 清单 / 轨迹 / 仅 error 兜底）已被收敛：subagent 无轨迹一律可展开
    assert.doesNotMatch(src, /subagentErrorExpandable/)
})
