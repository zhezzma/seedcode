import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

import {
    effectiveAgentStatus,
    extractAgentTraceResults,
    extractSubagentTarget,
    formatAgentCardStatusText,
    isSubagentWaiting,
    isToolCardAborted,
    isToolHeaderExpandable,
    normalizeAgentTraceRows,
    normalizeToolArgs,
    subagentWaitingText,
} from '../src/utils/agent-trace-card.ts'
import { sortAgentRows } from '../src/utils/agent-rows-sort.ts'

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

test('ToolInvocation.vue：代理轨迹卡无轨迹时头部可展开（箭头与展开体同条件）', () => {
    const src = componentSource()
    assert.match(src, /const headerExpandable = computed\(\(\) => isToolHeaderExpandable\(hasAgentTraceCard\.value, canViewTrace\.value\)\)/)
    assert.match(src, /<div v-if="headerExpandable" class="flex-none text-base-content\/50">/)
    assert.match(src, /<div v-if="isOpen && headerExpandable" class="px-3 py-2 pt-0 space-y-2"/)
})

// ─── extractAgentTraceResults / formatAgentCardStatusText / sortAgentRows ──

test('extractAgentTraceResults：只认 SubagentDetails 契约，精确排除 web_search / memory_search / acp_status / acp_login', () => {
    // 真实 subagent / acp_* 前台与后台 details 均通过
    const acp = {
        mode: 'foreground',
        action: 'spawn',
        sessionId: 'sess-1',
        results: [{ agent: 'Claude Code', status: 'completed', subagentSessionId: 'acp-claude-1' }],
    }
    assert.equal(extractAgentTraceResults(acp).length, 1)

    const bg = {
        mode: 'background',
        action: 'status',
        results: [{ agent: 'worker', status: 'working', bgName: 'bg-1' }],
    }
    assert.equal(extractAgentTraceResults(bg).length, 1)

    // web_search 与 memory_search 同样带 details.results，但绝不能被误判为代理进度卡
    const webSearch = {
        query: 'acp',
        resultCount: 1,
        engine: 'tavily',
        results: [{ title: 'ACP', url: 'https://agentclientprotocol.com', snippet: '...' }],
    }
    assert.deepEqual(extractAgentTraceResults(webSearch), [])

    const memorySearch = {
        count: 1,
        results: [{ path: 'mem.md', snippet: '...', score: 0.9 }],
        warnings: [],
    }
    assert.deepEqual(extractAgentTraceResults(memorySearch), [])

    // 无 details 的工具（acp_status / acp_login / 普通工具）
    assert.deepEqual(extractAgentTraceResults(undefined), [])
    assert.deepEqual(extractAgentTraceResults(null), [])
    // 历史 v3 仅带 { agent, exitCode }（无 status / subagentSessionId）也能通过契约提取
    assert.equal(extractAgentTraceResults({ mode: 'single', results: [{ agent: 'coder', exitCode: 0 }] }).length, 1)
    assert.deepEqual(extractAgentTraceResults({ mode: 'foreground', results: [{ bad: true }] }), [])
    assert.deepEqual(extractAgentTraceResults({ mode: 'foreground', results: [{ agent: 'bare-only' }] }), [])
    assert.deepEqual(extractAgentTraceResults({ mode: 'unknown', results: [{ agent: 'coder', exitCode: 0 }] }), [])
})

test('formatAgentCardStatusText：单行/后台取首行；前台多结果（acp_fanout/race）汇总状态', () => {
    const icon = (s?: string) => (s === 'completed' ? '✅' : s === 'error' ? '❌' : '🧠')
    const label = (s?: string) => (s === 'completed' ? '已完成' : s === 'error' ? '出错' : '思考中')

    assert.equal(
        formatAgentCardStatusText('acp_agy', [{ agent: 'Antigravity', status: 'completed' }], 'foreground', icon, label),
        '✅ acp_agy: Antigravity 已完成',
    )
    assert.equal(
        formatAgentCardStatusText(
            'acp_fanout',
            [
                { agent: 'Alpha', status: 'thinking' },
                { agent: 'Beta', status: 'completed' },
            ],
            'foreground',
            icon,
            label,
        ),
        '⏳ acp_fanout: 运行中 1/2 · 已完成 1',
    )
    assert.equal(
        formatAgentCardStatusText(
            'acp_fanout',
            [
                { agent: 'Alpha', status: 'completed' },
                { agent: 'Beta', status: 'completed' },
            ],
            'foreground',
            icon,
            label,
        ),
        '✅ acp_fanout: 已完成 2/2',
    )
    assert.equal(
        formatAgentCardStatusText(
            'acp_review',
            [
                { agent: 'Winner', status: 'completed' },
                { agent: 'Loser', status: 'aborted' },
            ],
            'foreground',
            icon,
            label,
        ),
        '✅ acp_review: 成功 1 · 失败/中止 1',
    )
    assert.equal(
        formatAgentCardStatusText(
            'acp_fanout',
            [
                { agent: 'A', status: 'error' },
                { agent: 'B', status: 'error' },
            ],
            'foreground',
            icon,
            label,
        ),
        '❌ acp_fanout: 失败 2/2',
    )
    assert.equal(
        formatAgentCardStatusText(
            'acp_fanout',
            [
                { agent: 'A', status: 'aborted' },
                { agent: 'B', status: 'aborted' },
            ],
            'foreground',
            icon,
            label,
        ),
        '⛔ acp_fanout: 已中止 2/2',
    )
    assert.equal(
        formatAgentCardStatusText(
            'acp_fanout',
            [
                { agent: 'A', status: 'thinking' },
                { agent: 'B', status: 'error' },
            ],
            'foreground',
            icon,
            label,
            'calling',
        ),
        '⏳ acp_fanout: 运行中 1/2 · 失败/中止 1',
    )
    // 整张工具卡已结算（success）但历史快照残留非终态败者行：不再显示「⏳ 运行中」
    assert.equal(
        formatAgentCardStatusText(
            'acp_race',
            [
                { agent: 'Winner', status: 'completed' },
                { agent: 'StaleLoser', status: 'thinking' },
            ],
            'foreground',
            icon,
            label,
            'success',
        ),
        '✅ acp_race: 成功 1 · 失败/中止 1',
    )
    // 混合 error + aborted（completed=0）区分失败与中止计数
    assert.equal(
        formatAgentCardStatusText(
            'acp_fanout',
            [
                { agent: 'A', status: 'error' },
                { agent: 'B', status: 'aborted' },
            ],
            'foreground',
            icon,
            label,
            'error',
        ),
        '❌ acp_fanout: 失败 1 · 已中止 1',
    )
    // 历史 v3 成功卡片无 status 字段（或单行成功但未替换终态 details）归类为 completed（而非误标「已中止」）
    assert.equal(effectiveAgentStatus({ exitCode: 0 }, [{ exitCode: 0 }], 'single', 'success'), 'completed')
    assert.equal(effectiveAgentStatus({ exitCode: 1 }, [{ exitCode: 1 }], 'single', 'success'), 'error')
    assert.equal(
        formatAgentCardStatusText('subagent', [{ agent: 'coder', exitCode: 0 }], 'single', icon, label, 'success'),
        '✅ subagent: coder 已完成',
    )
    // normalizeAgentTraceRows：统一归一化行状态并清空 currentTool，使 sortAgentRows 不把残留败者排在胜者前面
    const normalizedRace = normalizeAgentTraceRows(
        [
            { agent: 'Winner', status: 'completed', lastActivityAt: 200, subagentSessionId: 'sub-w' },
            { agent: 'StaleLoser', status: 'tool_running', currentTool: 'bash', lastActivityAt: 100, subagentSessionId: 'sub-l' },
        ],
        'foreground',
        'success',
    )
    assert.equal(normalizedRace[1].status, 'aborted')
    assert.equal(normalizedRace[1].currentTool, undefined)
    assert.equal(sortAgentRows(normalizedRace)[0].agent, 'Winner')
    // 兼容历史 v3 前 subagent mode（single / parallel / chain / resume）
    for (const legacyMode of ['single', 'parallel', 'chain', 'resume']) {
        assert.equal(
            extractAgentTraceResults({ mode: legacyMode, results: [{ agent: 'worker', status: 'completed', subagentSessionId: 'sub-1' }] }).length,
            1,
        )
    }
    // 空 agent 名不出双空格
    assert.equal(formatAgentCardStatusText('acp_agy', [{ agent: '', status: 'completed' }], 'foreground', icon, label), '✅ acp_agy: 已完成')
})

test('sortAgentRows：前台活跃态（thinking/tool_running/initializing）同样置顶，不被更晚结束的终态压底', () => {
    const sorted = sortAgentRows([
        { agent: 'DoneLater', status: 'completed', lastActivityAt: 200 },
        { agent: 'StillRunning', status: 'thinking', lastActivityAt: 100 },
    ])
    assert.equal(sorted[0].agent, 'StillRunning')
})

test('ToolInvocation.vue：非 subagent 委托工具由 extractAgentTraceResults 契约驱动，消费点齐全且关闭 managedConfig', () => {
    const src = componentSource()
    assert.match(src, /extractAgentTraceResults\(props\.details\)/)
    assert.match(src, /hasAgentTraceCard\.value && agentTraceRows\.value\.length > 0/)
    assert.match(src, /hasAgentTraceCard\.value && agentTraceResults\.value\.some/)
    assert.match(src, /v-if="hasAgentTraceCard && agentTraceResults\.length > 0"/)
    // 禁止硬编码 acp_ 前缀判断（避免误伤 acp_status/acp_login）
    assert.doesNotMatch(src, /['"`]acp_|\/\^acp_/)
    assert.match(src, /managedConfig:\s*false/)
})

test('ToolInvocation.vue：头部点击——有轨迹开轨迹，否则展开（subagent 卡不再是点击死区）', () => {
    const src = componentSource()
    const fn = src.match(/function onHeaderClick\(\) \{[\s\S]*?\n\}/)?.[0]
    assert.ok(fn, 'onHeaderClick 应存在')
    assert.match(fn, /if \(canViewTrace\.value\) \{\s*openTrace\(.+\)\s*return\s*\}/)
    assert.match(fn, /toggleOpen\(\)/)
    // 旧的三分支（resume 清单 / 轨迹 / 仅 error 兜底）已被收敛：subagent 无轨迹一律可展开
    assert.doesNotMatch(src, /subagentErrorExpandable/)
})

// ─── effectiveAgentStatus：显式 exitCode 优先于兄弟行推断 ────────────────────

test('effectiveAgentStatus：已结算多行卡中带显式 exitCode 的行按退出码归终态，不被 completed 兄弟行误判为 aborted', () => {
    const rows = [
        { agent: 'Done', status: 'completed', subagentSessionId: 's1' },
        // 历史/未写回 status 但带退出码的行：exitCode 0 = 真实成功退出
        { agent: 'AlsoDone', subagentSessionId: 's2', exitCode: 0 },
    ]
    assert.equal(effectiveAgentStatus(rows[1], rows, 'parallel', 'success'), 'completed')
    assert.equal(effectiveAgentStatus({ agent: 'Failed', exitCode: 1 }, rows, 'parallel', 'success'), 'error')
    // 头部汇总同步纠正：不再把成功行计入「失败/中止」
    assert.equal(
        formatAgentCardStatusText('acp_fanout', rows, 'foreground', () => '', () => '', 'success'),
        '✅ acp_fanout: 已完成 2/2',
    )
    // race 败者残留快照（无 exitCode 或带后端运行态默认 exitCode: 0、status 非终态）均按兄弟行推断为 aborted
    const race = [
        { agent: 'Winner', status: 'completed', exitCode: 0 },
        { agent: 'StaleLoser', status: 'thinking' },
        { agent: 'StaleLoserWithDefaultExit', status: 'thinking', exitCode: 0 },
        { agent: 'StaleToolLoser', status: 'tool_running', currentTool: 'bash', exitCode: 0 },
        { agent: 'StaleInitLoser', status: 'initializing', exitCode: 0 },
    ]
    assert.equal(effectiveAgentStatus(race[1], race, 'foreground', 'success'), 'aborted')
    assert.equal(effectiveAgentStatus(race[2], race, 'foreground', 'success'), 'aborted')
    assert.equal(effectiveAgentStatus(race[3], race, 'foreground', 'success'), 'aborted')
    assert.equal(effectiveAgentStatus(race[4], race, 'foreground', 'success'), 'aborted')
    assert.equal(
        formatAgentCardStatusText(
            'acp_race',
            [
                { agent: 'Winner', status: 'completed', exitCode: 0 },
                { agent: 'StaleLoser', status: 'thinking', exitCode: 0 },
            ],
            'foreground',
            () => '',
            () => '',
            'success',
        ),
        '✅ acp_race: 成功 1 · 失败/中止 1',
    )
    const normalizedRaceWithDefaultExit = normalizeAgentTraceRows(
        [
            { agent: 'Winner', status: 'completed', exitCode: 0, lastActivityAt: 200 },
            { agent: 'StaleLoser', status: 'tool_running', currentTool: 'bash', exitCode: 0, lastActivityAt: 100 },
        ],
        'foreground',
        'success',
    )
    assert.equal(normalizedRaceWithDefaultExit[1].status, 'aborted')
    assert.equal(normalizedRaceWithDefaultExit[1].currentTool, undefined)
    // 非终态但带非零 exitCode 仍优先按退出码归 error；单行运行态带默认 exitCode: 0 在成功卡中归 completed
    assert.equal(effectiveAgentStatus({ agent: 'Crashed', status: 'thinking', exitCode: 1 }, race, 'foreground', 'success'), 'error')
    assert.equal(
        effectiveAgentStatus(
            { agent: 'Solo', status: 'thinking', exitCode: 0 },
            [{ agent: 'Solo', status: 'thinking', exitCode: 0 }],
            'foreground',
            'success',
        ),
        'completed',
    )
    // 后台清单 / 未结算卡不归一化
    assert.equal(effectiveAgentStatus(rows[1], rows, 'background', 'success'), undefined)
    assert.equal(effectiveAgentStatus({ agent: 'x', exitCode: 0 }, [{ agent: 'x', exitCode: 0 }], 'single', 'calling'), undefined)
})

test('历史 v3 端到端链路：extractAgentTraceResults → normalizeAgentTraceRows → formatAgentCardStatusText', () => {
    const icon = (s?: string) => (s === 'completed' ? '✅' : s === 'error' ? '❌' : '⏳')
    const label = (s?: string) => (s === 'completed' ? '已完成' : s === 'error' ? '出错' : '运行中')

    const singleDetails = {
        mode: 'single',
        results: [{ agent: 'coder', exitCode: 0 }],
    }
    const singleExtracted = extractAgentTraceResults(singleDetails)
    assert.equal(singleExtracted.length, 1)
    const singleNormalized = normalizeAgentTraceRows(singleExtracted, singleDetails.mode, 'success')
    assert.equal(singleNormalized[0].status, 'completed')
    assert.equal(
        formatAgentCardStatusText('subagent', singleNormalized, singleDetails.mode, icon, label, 'success'),
        '✅ subagent: coder 已完成',
    )

    const parallelDetails = {
        mode: 'parallel',
        results: [
            { agent: 'reviewer', exitCode: 0 },
            { agent: 'tester', exitCode: 1 },
        ],
    }
    const parallelExtracted = extractAgentTraceResults(parallelDetails)
    assert.equal(parallelExtracted.length, 2)
    const parallelNormalized = normalizeAgentTraceRows(parallelExtracted, parallelDetails.mode, 'success')
    assert.deepEqual(
        parallelNormalized.map((r) => r.status),
        ['completed', 'error'],
    )
    assert.equal(
        formatAgentCardStatusText('subagent', parallelNormalized, parallelDetails.mode, icon, label, 'success'),
        '✅ subagent: 成功 1 · 失败/中止 1',
    )
})

// ─── M-2：pi-durable 中止工具卡区分 aborted 与真实 error ─────────────────────

test('isToolCardAborted：精准识别 pi-durable <harness> abort 诊断与消息级 abort，绝不误伤真实业务错误', () => {
    // 1. pi-durable ToolTask.abort（用户停止）标准落盘形态：content 末尾独立 <harness> 诊断块
    const abortedSingle = [{ type: 'text', text: '<harness>\n[error] Tool subagent was aborted\n</harness>' }]
    assert.equal(isToolCardAborted(abortedSingle, JSON.stringify(abortedSingle)), true)

    // 携带部分输出与前后其它诊断（如 Output truncated）也能识别
    const abortedWithOutputAndWarn = [
        { type: 'text', text: 'partial tool output' },
        {
            type: 'text',
            text: '<harness>\n[warn] Output truncated: 2 lines, 100 bytes dropped\n[error] Tool acp_fanout was aborted\n</harness>',
        },
    ]
    assert.equal(isToolCardAborted(abortedWithOutputAndWarn, JSON.stringify(abortedWithOutputAndWarn)), true)

    // 2. 消息级中止（markErroredToolBlocks：无 result，纯 errorMessage）
    assert.equal(isToolCardAborted(undefined, 'The operation was aborted'), true)
    assert.equal(isToolCardAborted(null, 'This operation was aborted'), true)
    assert.equal(isToolCardAborted(undefined, 'Request was aborted'), true)

    // 3. 仅传 JSON 形态 errorMessage（兜底）：识别 <harness> abort，但不误伤普通 JSON 错误文本
    assert.equal(
        isToolCardAborted(undefined, JSON.stringify({ content: abortedSingle })),
        true,
    )
    assert.equal(
        isToolCardAborted(undefined, JSON.stringify([{ type: 'text', text: 'upstream fetch failed: This operation was aborted' }])),
        false,
    )

    // 4. 真实业务错误绝不能误判为 aborted（即使正文里包含 "aborted" 或 "Tool ... was aborted"）
    assert.equal(
        isToolCardAborted(
            [{ type: 'text', text: 'upstream API failed: The operation was aborted' }],
            JSON.stringify([{ type: 'text', text: 'upstream API failed: The operation was aborted' }]),
        ),
        false,
    )
    assert.equal(
        isToolCardAborted(
            [{ type: 'text', text: 'Tool subagent was aborted (ordinary stdout, not harness)' }],
            undefined,
        ),
        false,
    )
    assert.equal(
        isToolCardAborted(
            [{ type: 'text', text: '<harness>\n[error] Tool subagent threw: ECONNRESET\n</harness>' }],
            undefined,
        ),
        false,
    )
    assert.equal(
        isToolCardAborted(
            [{ type: 'text', text: '<harness>\n[error] This operation was aborted\n</harness>' }],
            undefined,
        ),
        false,
    )
    assert.equal(
        isToolCardAborted(
            [{ type: 'text', text: '<harness>\n[error] Tool subagent was interrupted and may have partially run\n</harness>' }],
            undefined,
        ),
        false,
    )
    assert.equal(isToolCardAborted(undefined, 'API rate limit exceeded'), false)
    assert.equal(isToolCardAborted([], undefined), false)
})

test('M-2 端到端：用户停止中止 subagent/acp_fanout 时，残留非终态归为 aborted，已有终态保留，真实 error 保持 error', () => {
    const icon = (s?: string) => (s === 'completed' ? '✅' : s === 'aborted' ? '⛔' : s === 'error' ? '❌' : '🧠')
    const label = (s?: string) => (s === 'completed' ? '已完成' : s === 'aborted' ? '已中止' : s === 'error' ? '出错' : '思考中')

    const abortedContent = [{ type: 'text', text: '<harness>\n[error] Tool subagent was aborted\n</harness>' }]
    const cardAborted = isToolCardAborted(abortedContent, JSON.stringify(abortedContent))
    assert.equal(cardAborted, true)

    // 单行前台 subagent 在 tool_running 时被用户停止：归一化为 aborted 并清空 currentTool
    const singleRows = [{ agent: 'reviewer', status: 'tool_running', currentTool: 'bash', exitCode: 0 }]
    const singleNormalized = normalizeAgentTraceRows(singleRows, 'foreground', 'error', cardAborted)
    assert.equal(singleNormalized[0].status, 'aborted')
    assert.equal(singleNormalized[0].currentTool, undefined)
    assert.equal(
        formatAgentCardStatusText('subagent', singleNormalized, 'foreground', icon, label, 'error', cardAborted),
        '⛔ subagent: reviewer 已中止',
    )

    // 多行 acp_fanout 全部运行中被停止：头部汇总为「⛔ acp_fanout: 已中止 2/2」而非「❌ 失败 2/2」
    const fanoutRows = [
        { agent: 'Alpha', status: 'thinking', exitCode: 0 },
        { agent: 'Beta', status: 'tool_running', currentTool: 'read', exitCode: 0 },
    ]
    const fanoutNormalized = normalizeAgentTraceRows(fanoutRows, 'foreground', 'error', cardAborted)
    assert.deepEqual(fanoutNormalized.map((r) => r.status), ['aborted', 'aborted'])
    assert.equal(
        formatAgentCardStatusText('acp_fanout', fanoutNormalized, 'foreground', icon, label, 'error', cardAborted),
        '⛔ acp_fanout: 已中止 2/2',
    )

    // 混合场景：1 已完成 + 1 已真实失败 + 1 运行中被停止 → 已有终态原样保留，仅残留非终态归 aborted
    const mixedRows = [
        { agent: 'Done', status: 'completed', exitCode: 0 },
        { agent: 'Failed', status: 'error', exitCode: 1 },
        { agent: 'Stopped', status: 'thinking', exitCode: 0 },
    ]
    const mixedNormalized = normalizeAgentTraceRows(mixedRows, 'foreground', 'error', cardAborted)
    assert.deepEqual(mixedNormalized.map((r) => r.status), ['completed', 'error', 'aborted'])

    // 真实业务错误（cardAborted = false）：残留非终态仍归为 error
    const realErrContent = [{ type: 'text', text: '<harness>\n[error] ECONNRESET\n</harness>' }]
    const realErrAborted = isToolCardAborted(realErrContent, JSON.stringify(realErrContent))
    assert.equal(realErrAborted, false)
    assert.equal(effectiveAgentStatus({ status: 'thinking' }, [{ status: 'thinking' }], 'foreground', 'error', realErrAborted), 'error')
    assert.equal(
        formatAgentCardStatusText('acp_fanout', fanoutRows, 'foreground', icon, label, 'error', realErrAborted),
        '❌ acp_fanout: 失败 2/2',
    )
})

test('ToolInvocation.vue：向 normalizeAgentTraceRows 与 formatAgentCardStatusText 传递 cardAborted 接线', () => {
    const src = componentSource()
    assert.match(src, /isToolCardAborted\(props\.result,\s*props\.errorMessage\)/)
    assert.match(src, /normalizeAgentTraceRows\(extractAgentTraceResults\(props\.details\),\s*props\.details\?\.mode,\s*props\.state,\s*cardAborted\.value\)/)
    assert.match(src, /formatAgentCardStatusText\(props\.toolName,\s*agentTraceRows\.value,\s*props\.details\?\.mode,\s*getStatusIcon,\s*getStatusLabel,\s*props\.state,\s*cardAborted\.value\)/)
})
