// src/utils/taskbar-snapshot.ts
// 从会话消息流提取会话工作步骤（tasklist）全量快照（服务端工具结果的 details 持久化格式）。
// 纯函数、零 vue 依赖 —— node --test 回归基线直接可跑。
// 历史（GET /messages）与流式（SSE）同一入口，天然覆盖刷新/重连/实时更新三场景。
// 注意：工具名字面量 'tasklist' 与服务端唯一真相源同值——
// seedagent/src/extensions/tasklist/tasklist.ts 的 export const TOOL_NAME；改名须两仓同步，否则面板静默消失。
// 命名约定：本面板是「会话工作步骤」；「任务清单」一词留给外部待办类扩展，两者不混用。

export type TaskBarTaskStatus = 'pending' | 'in_progress' | 'completed' | 'deleted'

export interface TaskBarTask {
    id: number
    subject: string
    description?: string
    activeForm?: string
    status: TaskBarTaskStatus
}

export interface TaskBarSnapshot {
    tasks: TaskBarTask[]
    nextId: number
}

/** 提取器只关心的最小消息形状（兼容 /messages 原始消息与流式增量）。 */
export interface MinimalMessage {
    role?: string
    toolName?: string
    details?: unknown
}

function isTaskBarDetails(v: unknown): v is { tasks: TaskBarTask[]; nextId: number; rev?: number } {
    if (!v || typeof v !== 'object') return false
    const d = v as Record<string, unknown>
    // Number.isSafeInteger：非整数 nextId（如 2.5）会让服务端 create 派生出非法 id 快照，
    // 该快照再被本守卫拒绝 → 双端静默失步（与服务端守卫同强度）
    if (!Array.isArray(d.tasks) || typeof d.nextId !== 'number' || !Number.isSafeInteger(d.nextId)) return false
    // rev 可选（向下兼容无 rev 的历史 SQLite 记录）；存在时必须为非负安全整数
    if (d.rev !== undefined && (typeof d.rev !== 'number' || !Number.isSafeInteger(d.rev) || d.rev < 0)) return false
    // 规模上限：与服务端守卫同值，防手编/失控数据拖垮渲染
    if (d.tasks.length > 1000) return false
    // 逐项形状守卫：防旧版本/手编数据把面板渲染炸掉（id 必须整数，小数/负数渲染成 #1.5/#-1）
    if (
        !d.tasks.every(
            (t) =>
                t && typeof t === 'object' &&
                Number.isInteger((t as TaskBarTask).id) &&
                typeof (t as TaskBarTask).subject === 'string' &&
                typeof (t as TaskBarTask).status === 'string' &&
                ((t as TaskBarTask).description === undefined || typeof (t as TaskBarTask).description === 'string') &&
                ((t as TaskBarTask).activeForm === undefined || typeof (t as TaskBarTask).activeForm === 'string'),
        )
    )
        return false
    // id/nextId 一致性 + 唯一性（与服务端守卫同源）：正整数 id、nextId ≥ 1、所有 id < nextId；
    // 重复 id 会使 Vue :key 冲突、徽章语义混乱
    if ((d.nextId as number) < 1) return false
    const ids = new Set(d.tasks.map((t) => (t as TaskBarTask).id))
    if (ids.size !== d.tasks.length) return false
    const nextId = d.nextId as number
    return d.tasks.every((t) => (t as TaskBarTask).id >= 1 && (t as TaskBarTask).id < nextId)
}

/**
 * 正序扫描，取最新形状匹配的 tasklist 工具结果快照；没有则 null。
 * - 同一连续 toolResult 段（同一并行工具轮次）内携带 rev 时，拒绝低 rev 覆盖高 rev，
 *   抵御并行 ToolTask 乱序 settle 导致旧快照覆盖新状态；
 * - 遇到非 toolResult 消息（user / assistant 等）重置轮内 rev 基线，确保独立 fork 后
 *   新会话从 rev=1 起的新快照不会被原会话遗留的高 rev 历史压制；
 * - 历史记录无 rev 时保持 last-write-wins，零破坏性兼容旧库数据。
 */
export function extractTaskBarSnapshot(messages: MinimalMessage[]): TaskBarSnapshot | null {
    let snap: TaskBarSnapshot | null = null
    let roundMaxRev = -1
    for (const m of messages) {
        if (!m) continue
        if (m.role !== 'toolResult') {
            roundMaxRev = -1
            continue
        }
        if (m.toolName !== 'tasklist') continue
        if (!isTaskBarDetails(m.details)) continue
        const rev = m.details.rev
        if (rev !== undefined) {
            if (rev < roundMaxRev) continue
            roundMaxRev = rev
        } else {
            roundMaxRev = -1
        }
        snap = { tasks: m.details.tasks.map((t) => ({ ...t })), nextId: m.details.nextId }
    }
    return snap
}

// ============================================================
// 面板关闭记忆状态机（纯函数纳入 node --test 基线）
// 语义：✕ 任何状态可关闭；重现只由「新步骤创建」触发；
// 回退（快照回到已见过的结构）、改名、完成、删除都不再影响面板可见性。
// ============================================================

export interface TaskBarPanelMemory {
    /** 见过（曾显示/已关闭）的活步骤 id；新 id 出现 = 新工作开始 = 面板重现 */
    seen: number[]
    /** 用户是否已关闭当前清单 */
    dismissed: boolean
}

/**
 * 快照驱动面板记忆状态机：返回新记忆；无变化返回原引用（调用方据引用判断是否落盘）。
 * - 新活步骤 id 出现 → dismissed=false（面板重现）
 * - clear（空快照且 nextId 归位）→ 记忆重置（新周期视为全新工作）
 * - 其余一切变化（完成/删除/改名/回退）→ 记忆不变（已关就保持隐藏，没关就保持显示）
 */
export function applySnapshotToMemory(mem: TaskBarPanelMemory, snapshot: TaskBarSnapshot | null): TaskBarPanelMemory {
    if (!snapshot) return mem
    const live = snapshot.tasks.filter((t) => t.status !== 'deleted')
    // clear 的标志：快照清空且 nextId 归位（delete 全部不清 nextId，不会误触）
    if (live.length === 0 && snapshot.nextId === 1) {
        return mem.seen.length > 0 || mem.dismissed ? { seen: [], dismissed: false } : mem
    }
    const seen = new Set(mem.seen)
    if (!live.some((t) => !seen.has(t.id))) return mem // 无新活步骤：记忆不变
    for (const t of live) seen.add(t.id)
    return { seen: [...seen].sort((a, b) => a - b), dismissed: false }
}

/**
 * 并入活步骤 id（去重升序）：dismiss 时把当前可见清单固化进 seen，
 * 防止 seen 落后于可见清单（快照稳定期挂载 → 非 immediate watch 从未触发）时，
 * 已关步骤被误判为新步骤而复活面板。
 */
export function unionSeen(seen: number[], liveIds: number[]): number[] {
    const set = new Set(seen)
    for (const id of liveIds) set.add(id)
    return [...set].sort((a, b) => a - b)
}

/**
 * 双源拼接入口：流式条目必须排在历史之后（last-write-wins 按数组位置取末条）。
 * 抽成独立函数并纳入测试基线：若有人交换拼接顺序或在中间插入去重/切片，
 * 流式实时更新会静默退化为「回合结束才更新」——这是必须被测试钉住的顺序假设。
 */
export function extractTaskBarSnapshotFromSources(
    history: MinimalMessage[],
    streaming: MinimalMessage[],
): TaskBarSnapshot | null {
    return extractTaskBarSnapshot([...history, ...streaming])
}
