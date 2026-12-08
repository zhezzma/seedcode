/**
 * 代理委托轨迹卡（ToolInvocation.vue）的纯判定与文案工具。
 *
 * 覆盖两类职责：
 * 1. 通用代理轨迹卡（subagent 与复用 SubagentDetails 契约的 acp_* 等外部代理委托工具）：
 *    extractAgentTraceResults 契约校验、formatAgentCardStatusText 头部汇总、isToolHeaderExpandable 展开判定；
 * 2. subagent 工具专属排队态解析（GYJClient-121759 复盘）：pi-durable 的 startToolRound 遇到
 *    sequential 工具把整轮转串行时，其余 subagent 进 checkpoint.pending 无进度 details，
 *    通过 extractSubagentTarget / isSubagentWaiting / subagentWaitingText 展示目标名并允许展开看 args。
 */

import { isAbortErrorMessage } from './chatMessageRender.ts'

export type ToolCardState = 'calling' | 'success' | 'error' | undefined

/**
 * args 归一化：useChatState 的 start/update 路径可能追加字符串（流式未拼完），
 * 权威 toolCall 块 / message_end 固化则是对象。能 parse 的 JSON 字符串转对象，其余回退 {}。
 */
export function normalizeToolArgs(args: unknown): Record<string, any> {
    if (args && typeof args === 'object' && !Array.isArray(args)) return args as Record<string, any>
    if (typeof args !== 'string') return {}
    const text = args.trim()
    if (!text.startsWith('{')) return {}
    try {
        const parsed = JSON.parse(text)
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
    } catch {
        return {}
    }
}

/**
 * 从 args 提取可辨认的子代理目标（展示用）：
 * - 预设子代理：agent 为字符串 id；
 * - 动态子代理：agent 为 {name, systemPrompt, …} 对象，或其 JSON 字符串形式（模型常见写法）；
 * - 后台工人管理：name；resume 按 id：session。
 * 都没有返回空串（调用方自行省略，避免双空格）。
 */
export function extractSubagentTarget(args: unknown): string {
    const a = normalizeToolArgs(args)
    const pick = (v: unknown): string => {
        if (typeof v === 'string' && v.trim()) return v.trim()
        if (v && typeof v === 'object') {
            const name = (v as Record<string, unknown>).name
            if (typeof name === 'string' && name.trim()) return name.trim()
        }
        return ''
    }
    let agent = a.agent
    // agent 本身可能是 JSON 字符串（与 seedagent subagents coerceAgentTarget 同规则：
    // 仅对 { 或 " 开头尝试解码；解析失败绝不回落原始 JSON，防大段 systemPrompt 泄露进卡片标题）
    if (typeof agent === 'string') {
        const trimmed = agent.trim()
        if (trimmed.startsWith('{')) {
            try {
                agent = JSON.parse(trimmed)
            } catch {
                const match = /"name"\s*:\s*("(?:[^"\\]|\\.)*")/.exec(trimmed)
                if (match) {
                    try {
                        agent = JSON.parse(match[1])
                    } catch {
                        agent = ''
                    }
                } else {
                    agent = ''
                }
            }
        } else if (trimmed.startsWith('"')) {
            try {
                agent = JSON.parse(trimmed)
            } catch {
                agent = ''
            }
        }
    }
    return pick(agent) || pick(a.name) || pick(a.session)
}

/**
 * 排队态：state=calling 且尚未收到任何进度 details——要么尚未 start（本轮被转串行，
 * 在 checkpoint.pending 里排队），要么 start 后首个 update 还没到。两者都按「等待中」展示。
 */
export function isSubagentWaiting(state: ToolCardState, results: unknown[] | undefined | null): boolean {
    return state === 'calling' && !(Array.isArray(results) && results.length > 0)
}

/**
 * 排队态头部文案，与运行态富状态同构：`${icon} ${toolName}: ${目标} ${label}`。
 * 目标不可辨认时省略（不出双空格）。icon/label 由调用方传（与组件内 getStatusIcon/
 * getStatusLabel 单一事实源，保持硬编码 zh 口径一致）。
 */
export function subagentWaitingText(toolName: string, args: unknown, label: string, icon = '⏳'): string {
    return [icon, `${toolName}:`, extractSubagentTarget(args), label].filter(Boolean).join(' ')
}

/** SubagentDetails 允许的 mode（含当前 foreground/background 与历史 v3 前的 single/parallel/chain/resume）。 */
const AGENT_DETAILS_MODES = new Set(['foreground', 'background', 'single', 'parallel', 'chain', 'resume'])

/**
 * 从工具 details 提取符合 SubagentDetails 契约的代理结果列表（非此形状返回空数组）。
 * 必须同时校验 mode 与元素形状（agent 字符串 + status / subagentSessionId / exitCode 三者之一），
 * 防止 web_search / memory_search 等同样携带 details.results 的普通工具被误判为代理进度卡，
 * 同时保持对历史会话（mode: single/parallel/chain/resume 及历史 v3 仅含 agent+exitCode 行）的兼容。
 */
export function extractAgentTraceResults(details: unknown): any[] {
    if (!details || typeof details !== 'object') return []
    const d = details as Record<string, unknown>
    if (typeof d.mode !== 'string' || !AGENT_DETAILS_MODES.has(d.mode)) return []
    if (!Array.isArray(d.results)) return []
    return d.results.filter(
        (r): r is Record<string, unknown> =>
            !!r &&
            typeof r === 'object' &&
            typeof (r as Record<string, unknown>).agent === 'string' &&
            (typeof (r as Record<string, unknown>).status === 'string' ||
                typeof (r as Record<string, unknown>).subagentSessionId === 'string' ||
                typeof (r as Record<string, unknown>).exitCode === 'number'),
    )
}

const TERMINAL_AGENT_STATUSES = new Set(['completed', 'error', 'aborted'])
const HARNESS_DIAGNOSTICS_BLOCK_RE = /^<harness>\r?\n([\s\S]*?)\r?\n<\/harness>$/
const HARNESS_TOOL_ABORTED_LINE_RE = /^\[error\] Tool [^\r\n]+ was aborted$/m

function isHarnessAbortedBlock(text: unknown): boolean {
    if (typeof text !== 'string') return false
    const match = HARNESS_DIAGNOSTICS_BLOCK_RE.exec(text.trim())
    return match !== null && HARNESS_TOOL_ABORTED_LINE_RE.test(match[1])
}

function hasHarnessAbortedResult(value: unknown): boolean {
    if (typeof value === 'string') return isHarnessAbortedBlock(value)
    if (Array.isArray(value)) {
        if (value.length === 0) return false
        const last = value[value.length - 1]
        return !!last && typeof last === 'object' && (last as Record<string, unknown>).type === 'text'
            && isHarnessAbortedBlock((last as Record<string, unknown>).text)
    }
    if (value && typeof value === 'object') {
        const obj = value as Record<string, unknown>
        if (obj.type === 'text') return isHarnessAbortedBlock(obj.text)
        if ('content' in obj) return hasHarnessAbortedResult(obj.content)
    }
    return false
}

/**
 * 判定已失败工具卡是否源自「明确中止」（而非真实业务失败），用于把残留非终态代理行归为 aborted：
 * 1. pi-durable `ToolTask.abort`（用户停止，`abortReason !== "restart"`）落盘 `isError: true`
 *    并在 `toolResult.content` 末尾追加独立 `<harness>\n[error] Tool <name> was aborted\n</harness>` 诊断块
 *    （工具因 abort 无法再调用 `api.details()` 提交终态，`fromSlot` 只能携带中止前最后一次提交的非终态 details）；
 *    仅认 `<harness>...</harness>` 诊断块中的精确行，避免误伤普通工具输出里的 "aborted" 文本；
 * 2. 消息级中止（`markErroredToolBlocks` 对未执行的工具卡写入 `errorMessage`）：
 *    仅在无 `result` 且 `errorMessage` 非 JSON 载荷时，沿用 `isAbortErrorMessage` 判定。
 */
export function isToolCardAborted(result: unknown, errorMessage?: string | null): boolean {
    if (result !== undefined && result !== null) {
        return hasHarnessAbortedResult(result)
    }
    if (typeof errorMessage !== 'string') return false
    const trimmed = errorMessage.trim()
    if (!trimmed) return false
    if (isHarnessAbortedBlock(trimmed)) return true
    if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
        try {
            return hasHarnessAbortedResult(JSON.parse(trimmed))
        } catch {
            return false
        }
    }
    return isAbortErrorMessage(trimmed)
}

/**
 * 计算已结算前台代理行的有效终态（单点权威：卡片头部、行图标/文案、排序与轨迹抽屉共用）：
 * - 后台清单（mode === 'background'）或卡片仍在 calling 中：保留原始 status；
 * - 已是终态（completed / error / aborted）：原样保留；
 * - 卡片已 error 结算：若明确源自中止（cardAborted）归为 aborted，否则残留非终态统一归为 error；
 * - 卡片已 success 结算：
 *   - 行无 status（历史 v3 / 未写回 status）且带数字 exitCode，或任意行带非零 exitCode：
 *     按退出码归终态（0 → completed，非零 → error）。后端 SubagentDetailsResult 在运行态
 *     （initializing/thinking/tool_running）也会默认填充 exitCode: 0，因此运行中非终态且
 *     exitCode === 0 的行不能据此直判 completed，必须走下方兄弟行判定；
 *   - 否则多行卡片中已有其它 completed 兄弟行（典型：race 败者残留快照，含默认 exitCode: 0）→ aborted；
 *   - 否则（无 status 且无 exitCode，或单行成功但未替换终态 details）→ completed。
 */
export function effectiveAgentStatus(
    row: { status?: string; exitCode?: number } | undefined,
    rows: readonly { status?: string; exitCode?: number }[],
    mode: unknown,
    cardState?: ToolCardState,
    cardAborted = false,
): string | undefined {
    const status = row?.status
    const settledForeground = mode !== 'background' && (cardState === 'success' || cardState === 'error')
    if (!settledForeground || TERMINAL_AGENT_STATUSES.has(status ?? '')) return status
    if (cardState === 'error') return cardAborted ? 'aborted' : 'error'
    if (typeof row?.exitCode === 'number' && (!status || row.exitCode !== 0)) {
        return row.exitCode === 0 ? 'completed' : 'error'
    }
    if (rows.length > 1 && rows.some((item) => item?.status === 'completed')) return 'aborted'
    return 'completed'
}

/**
 * 对代理结果列表做已结算终态归一化：防止已结算卡片的行列表、sortAgentRows 排序、
 * currentTool 展示与 AgentTraceDrawer 徽标/traceActive 仍停留在过期的 thinking/tool_running。
 */
export function normalizeAgentTraceRows<T extends { status?: string; exitCode?: number; currentTool?: string }>(
    rows: readonly T[],
    mode: unknown,
    cardState?: ToolCardState,
    cardAborted = false,
): T[] {
    return rows.map((row) => {
        const nextStatus = effectiveAgentStatus(row, rows, mode, cardState, cardAborted)
        const clearTool = TERMINAL_AGENT_STATUSES.has(nextStatus ?? '') && row.currentTool !== undefined
        if (nextStatus === row.status && !clearTool) return row
        return {
            ...row,
            status: nextStatus,
            ...(clearTool ? { currentTool: undefined } : {}),
        }
    })
}

/**
 * 代理进度卡头部文案：单行或后台清单沿用 `${icon} ${toolName}: ${agent} ${label}`；
 * 前台多结果（acp_fanout / race / parallel 等并发委托）按全体成员汇总展示，避免只反映单条而掩盖全局。
 * 当整张工具卡已结算（cardState 为 success/error）且非后台清单时，经 effectiveAgentStatus 归一化残留非终态条目。
 */
export function formatAgentCardStatusText(
    toolName: string,
    rows: readonly { agent?: string; status?: string; exitCode?: number }[],
    mode: unknown,
    getIcon: (status?: string) => string,
    getLabel: (status?: string) => string,
    cardState?: ToolCardState,
    cardAborted = false,
): string {
    if (rows.length > 1 && mode !== 'background') {
        let active = 0
        let completed = 0
        let failed = 0
        let aborted = 0
        for (const row of rows) {
            const st = effectiveAgentStatus(row, rows, mode, cardState, cardAborted)
            if (st === 'completed') completed += 1
            else if (st === 'error') failed += 1
            else if (st === 'aborted') aborted += 1
            else active += 1
        }
        if (active > 0) {
            const parts = [`运行中 ${active}/${rows.length}`]
            if (completed > 0) parts.push(`已完成 ${completed}`)
            if (failed + aborted > 0) parts.push(`失败/中止 ${failed + aborted}`)
            return `⏳ ${toolName}: ${parts.join(' · ')}`
        }
        if (failed === 0 && aborted === 0) return `✅ ${toolName}: 已完成 ${completed}/${rows.length}`
        if (completed === 0 && failed === 0) return `⛔ ${toolName}: 已中止 ${aborted}/${rows.length}`
        if (completed === 0 && aborted === 0) return `❌ ${toolName}: 失败 ${failed}/${rows.length}`
        if (completed === 0) return `❌ ${toolName}: 失败 ${failed} · 已中止 ${aborted}`
        return `✅ ${toolName}: 成功 ${completed} · 失败/中止 ${failed + aborted}`
    }
    const r = rows[0]
    const st = effectiveAgentStatus(r, rows, mode, cardState, cardAborted)
    const icon = getIcon(st)
    const label = getLabel(st)
    return [icon, `${toolName}:`, r?.agent, label].filter(Boolean).join(' ')
}

/**
 * 头部是否可展开（有 body 可看）：普通工具卡恒可；代理轨迹卡仅在无轨迹可开时可展开
 * （resume 清单 / 排队中 / 尚未拿到 subagentSessionId / 失败兜底）——有轨迹时点击直接开轨迹。
 */
export function isToolHeaderExpandable(hasAgentTraceCard: boolean, canViewTrace: boolean): boolean {
    return !hasAgentTraceCard || !canViewTrace
}
