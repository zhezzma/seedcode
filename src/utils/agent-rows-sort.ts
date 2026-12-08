// 代理运行行展示排序（纯函数，无依赖——node:test 可直测，BgAgentsBar / useBackgroundAgents 与 ToolInvocation 代理进度卡共用）。
// 服务端 ext.subagent_state 的 agents 是 Record（名字插入序 = spawn 先后），前台并发委托（acp_fanout / race / parallel）
// 同样按槽位序排列，均不按运行态分层；列表排序统一在前端做（不动两仓契约）。

export interface SortableAgentRow {
    status?: string
    lastActivityAt?: number
}

const ACTIVE_STATUSES = new Set(['working', 'pending', 'initializing', 'thinking', 'tool_running'])

/** 运行中（含后台 working 与前台 initializing/thinking/tool_running/pending）置顶，其余按最近活动倒序
 *  （刚完成的贴着运行区，一眼看到在跑的 + 刚出结果的）。
 *  纯 createdAt 倒序会把早 spawn 但还在跑的老工人压到已完成堆下面，故按状态分层 +
 *  活动时间排。时间缺失（老快照）垫底；同序稳定（现代引擎稳定排序）。
 *  寻址（stop/send/tab 定位）按 name 或 subagentSessionId，与展示顺序无关。 */
export function sortAgentRows<T extends SortableAgentRow>(list: readonly T[]): T[] {
    const sorted = [...list]
    sorted.sort((a, b) => {
        const aActive = a.status !== undefined && ACTIVE_STATUSES.has(a.status)
        const bActive = b.status !== undefined && ACTIVE_STATUSES.has(b.status)
        if (aActive !== bActive) {
            return aActive ? -1 : 1
        }
        return (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0)
    })
    return sorted
}
