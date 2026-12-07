/**
 * subagent 工具卡头部的纯判定（ToolInvocation.vue 调用）。
 *
 * 背景（GYJClient-121759 复盘）：pi-durable 的 startToolRound 只要本轮含一个
 * sequential 工具，就把整轮工具调用转串行——其余 subagent 调用进 checkpoint.pending，
 * 没有 tool_execution_start、没有进度 details；前端只能把它们渲染成「正在调用 subagent...」
 * 占位，且头部点击无任何动作（既无轨迹可开、也不让展开）。排队卡至少要能看出是
 * 哪个子代理、点了能展开看 args。
 */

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

/**
 * 头部是否可展开（有 body 可看）：普通工具卡恒可；subagent 卡仅在无轨迹可开时可展开
 * （resume 清单 / 排队中 / 尚未拿到 subagentSessionId / 失败兜底）——有轨迹时点击直接开轨迹。
 */
export function isToolHeaderExpandable(isSubagentTool: boolean, canViewTrace: boolean): boolean {
    return !isSubagentTool || !canViewTrace
}
