import { reactive, watch } from 'vue'
import { useUiSettingsStore } from '../stores/setting'

import { apiGet, apiPost, apiPatch, apiDelete, apiUpload, apiPatchMultipart } from './api-client'

// ==================== Types ====================
// 与服务端 AgentConfig（HarnessSettings 对齐）的对象 Partial 形态一致；
// 旧 API 的 compaction:boolean / retry:number 联合已删（服务端加载期归一）
export interface CompactionSettings {
    enabled?: boolean;
    reserveTokens?: number;
    keepRecentTokens?: number;
    backgroundTokens?: number;
}

export interface RetrySettings {
    enabled?: boolean;
    maxRetries?: number;
    baseDelayMs?: number;
    /** agent 级重试退避上限（pi 默认 60000ms） */
    maxAgentDelayMs?: number;
}

/** 进度提交频率（pi DEFAULT_PROGRESS_POLICY 默认 100/100/1000） */
export interface ProgressSettings {
    partialIntervalMs?: number;
    outputIntervalMs?: number;
    /** 延迟提交最迟落盘间隔（1.5.0 新增，默认 1000）：崩溃最多丢失约该时长内容 */
    persistWithinMs?: number;
}

/** 上游图片压缩（per-agent AgentConfig.imageCompression，服务端默认 2000×2000 / 4.5MB） */
export interface ImageCompressionSettings {
    enabled?: boolean;
    maxWidth?: number;
    maxHeight?: number;
    /** 单图 base64 字符数预算（服务端校验整数 [1, 100MB]；表单按 MB 展示换算） */
    maxBytes?: number;
}

/** 启动策略（agent 句柄 open 时的崩溃恢复行为，缺省 resume） */
export interface StartupSettings {
    interruptedForegroundTasks?: "settle" | "resume";
}

export interface AdditionalDirectory {
    id: string
    name: string
    path: string
}

export interface AgentInfo {
    id: string
    name?: string
    description?: string
    agentDir?: string
    workspaceDir?: string
    workspaceDirRaw?: string | null
    additionalDirectories?: AdditionalDirectory[]
    avatar?: string
    defaultProvider?: string
    defaultModel?: string
    defaultThinkingLevel?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max"
    modelScope?: "session" | "branch"
    steeringMode?: "all" | "one-at-a-time"
    followUpMode?: "all" | "one-at-a-time"
    /** run 失败后排队输入的处置（pi-durable afterFailedRun，服务端默认 keep：对齐上游 pi） */
    afterFailedRun?: "keep" | "continue" | "withdraw"
    /** 后台任务崩溃重启上限（pi-durable restartLimit，服务端默认 5）：同一任务连续被
     * 崩溃切断此次数无进展即 parked 停车；调大即时解 park。正整数。 */
    restartLimit?: number
    /** 会话级轮数上限（pi-durable 1.5.0 maxTurns，会话级 AgentState.maxTurns）：单个
     * run 的工具轮数达上限即结束（turn_limit），「continue」可凭本轮工具结果续跑；
     * 缺省 undefined = 不限。仅影响新建会话，改动对存量会话不追溯。正整数。 */
    maxTurns?: number
    /** 工具执行模式（pi-durable ToolExecutionMode，缺省 parallel） */
    toolExecution?: "parallel" | "sequential"
    compaction?: CompactionSettings
    retry?: RetrySettings
    progress?: ProgressSettings
    imageCompression?: ImageCompressionSettings
    startup?: StartupSettings
    sessionId?: string
    createdAt?: string
    skills?: string[]
}

/** 局部字段允许传 null（删键回落默认）的请求面 Patch 类型。 */
export type NullablePatch<T> = {
    [K in keyof T]?: T[K] | null;
}

export type CompactionSettingsPatch = NullablePatch<CompactionSettings> & {
    modelOverrides?: Record<string, NullablePatch<CompactionSettings> | null> | null;
}

export type RetrySettingsPatch = NullablePatch<RetrySettings>

export type ProgressSettingsPatch = NullablePatch<ProgressSettings>

export type ImageCompressionSettingsPatch = NullablePatch<ImageCompressionSettings>

/** PATCH /api/agents/:id 请求体（不含 agentId）：对齐服务端 UpdateAgentConfigRequest，
 *  允许 maxTurns / workspaceDir 及 compaction / retry / progress / imageCompression
 *  顶层与子字段传 null 删键回落默认。 */
export type UpdateAgentPatch = Partial<
    Omit<AgentInfo, 'id' | 'maxTurns' | 'workspaceDir' | 'compaction' | 'retry' | 'progress' | 'imageCompression'>
> & {
    maxTurns?: number | null
    workspaceDir?: string | null
    compaction?: CompactionSettingsPatch | null
    retry?: RetrySettingsPatch | null
    progress?: ProgressSettingsPatch | null
    imageCompression?: ImageCompressionSettingsPatch | null
}

export type UpdateAgentInput = FormData | ({ agentId: string } & UpdateAgentPatch)

export interface AgentTool {
    name: string
    description?: string
    parameters?: any
    denied: boolean
    deferred?: boolean
}

export interface AgentsState {
    agentsList: AgentInfo[],
    // Agent tools state
    agentTools: Record<string, AgentTool[]>
    agentToolsBusy: Record<string, boolean>
}

// ==================== State ====================
const state = reactive<AgentsState>({
    agentsList: [],
    agentTools: {},
    agentToolsBusy: {},
})

// ==================== Actions ====================

const loadAgents = async () => {
    const agents = await apiGet<AgentInfo[]>('/api/agents')
    state.agentsList = agents || []
}

// Config mutations capture the transport when dispatched. If the active
// gateway changes while waiting, the response still belongs to its original
// server and must not replace the newly selected server's agent cache.
function trackMutationGateway() {
    const settings = useUiSettingsStore()
    let current = true
    const stop = watch(
        [() => settings.activeGatewayId, () => settings.apiBaseUrl, () => settings.token],
        () => { current = false },
        { flush: 'sync' },
    )
    return { isCurrent: () => current, stop }
}

const createAgent = async (params: FormData | any) => {
    const gateway = trackMutationGateway()
    try {
        let res
        if (params instanceof FormData) {
            res = await apiUpload<AgentInfo>('/api/agents', params)
        } else {
            res = await apiPost<AgentInfo>('/api/agents', params)
        }
        if (res && gateway.isCurrent()) {
            state.agentsList.push(res)
        }
        return res
    } finally { gateway.stop() }
}

const updateAgent = async (params: UpdateAgentInput) => {
    const gateway = trackMutationGateway()
    try {
        let res
        if (params instanceof FormData) {
            const agentId = params.get('id') as string
            if (!agentId) throw new Error("Agent ID is required")
            res = await apiPatchMultipart<AgentInfo>(`/api/agents/${agentId}`, params)
        } else {
            const { agentId, ...body } = params
            res = await apiPatch<AgentInfo>(`/api/agents/${agentId}`, body)
        }
        if (res && gateway.isCurrent()) {
            const index = state.agentsList.findIndex(a => a.id === res.id)
            if (index !== -1) {
                state.agentsList[index] = res
            }
        }
        return res
    } finally { gateway.stop() }
}

const deleteAgent = async (params: { agentId: string }, onRemoved?: () => void) => {
    const res = await apiDelete(`/api/agents/${params.agentId}`)
    state.agentsList = state.agentsList.filter(a => a.id !== params.agentId)
    onRemoved?.()
    return res
}

const loadAgentTools = async (agentId: string) => {
    state.agentToolsBusy[agentId] = true
    try {
        const res = await apiGet<{
            tools: { name: string, description?: string, parameters?: any, deferred?: boolean }[],
            disabledTools: string[]
        }>(`/api/agents/${agentId}/tools`)

        if (res) {
            state.agentTools[agentId] = res.tools.map(t => ({
                name: t.name,
                description: t.description,
                parameters: t.parameters,
                denied: res.disabledTools.includes(t.name),
                deferred: Boolean(t.deferred),
            }))
        }
    } catch (err: any) {
        console.error(`Failed to load tools for agent ${agentId}:`, err)
    } finally {
        state.agentToolsBusy[agentId] = false
    }
}

const toggleAgentTool = async (agentId: string, toolName: string, enable: boolean) => {
    try {
        const tools = state.agentTools[agentId]
        if (tools) {
            const tool = tools.find(t => t.name === toolName)
            if (tool) {
                tool.denied = !enable
            }
        }
        const body = enable ? { enable: [toolName] } : { disable: [toolName] }
        const res = await apiPatch<{ disabledTools?: string[] }>(`/api/agents/${agentId}/tools`, body)
        const currentTools = state.agentTools[agentId]
        if (Array.isArray(res?.disabledTools) && currentTools) {
            const disabled = new Set(res.disabledTools)
            for (const t of currentTools) {
                t.denied = disabled.has(t.name)
            }
        } else {
            await loadAgentTools(agentId)
        }
    } catch (err: any) {
        console.error(`Failed to toggle tool ${toolName} for agent ${agentId}:`, err)
        await loadAgentTools(agentId)
    }
}

const _agentsState = Object.assign(state, {
    loadAgents,
    createAgent,
    updateAgent,
    deleteAgent,
    loadAgentTools,
    toggleAgentTool,
})

export function useAgentsState() {
    return _agentsState
}

