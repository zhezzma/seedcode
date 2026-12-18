import { reactive } from 'vue'

import { apiGet, apiPost, apiDelete } from './api-client'
import { useCommandState } from './useCommandState'

// ==================== Types ====================

export interface PromptInfo {
    id: string
    name: string
    description: string
    content: string
    filePath: string
    scope: 'system' | 'global' | 'agent'
}

interface PromptState {
    systemPrompts: PromptInfo[]
    globalPrompts: PromptInfo[]
    agentPrompts: Record<string, PromptInfo[]>
    pendingLoads: number
    readonly loading: boolean
}

// ==================== State ====================
const state = reactive<PromptState>({
    systemPrompts: [],
    globalPrompts: [],
    agentPrompts: {},
    pendingLoads: 0,
    get loading() {
        return this.pendingLoads > 0
    },
})

// ==================== Export ====================


// ==================== Actions ====================

// ── System Prompts (read-only) ──

const loadSystemPrompts = async () => {
    state.pendingLoads++
    try {
        const res = await apiGet<{ prompts: PromptInfo[] }>('/api/prompts/system')
        state.systemPrompts = res?.prompts || []
    } catch (err) {
        console.error('Failed to load system prompts:', err)
        state.systemPrompts = []
    } finally {
        state.pendingLoads = Math.max(0, state.pendingLoads - 1)
    }
}

// ── Global Prompts (CRUD) ──

const loadGlobalPrompts = async () => {
    state.pendingLoads++
    try {
        const res = await apiGet<{ prompts: PromptInfo[] }>('/api/prompts/global')
        state.globalPrompts = res?.prompts || []
    } catch (err) {
        console.error('Failed to load global prompts:', err)
        state.globalPrompts = []
    } finally {
        state.pendingLoads = Math.max(0, state.pendingLoads - 1)
    }
}

const saveGlobalPrompt = async (data: { id: string; name: string; description?: string; content: string }) => {
    await apiPost('/api/prompts/global', data)
    await loadGlobalPrompts()
    useCommandState().updateGlobalPromptCaches({
        name: data.id,
        description: data.description || '',
        source: 'prompt',
        extensionPath: undefined,
    })
}

const deleteGlobalPrompt = async (promptId: string) => {
    await apiDelete(`/api/prompts/global/${promptId}`)
    await loadGlobalPrompts()
    useCommandState().updateGlobalPromptCaches(null, promptId)
}

// ── Agent Prompts (CRUD) ──

const loadAgentPrompts = async (agentId: string) => {
    try {
        const res = await apiGet<{ prompts: PromptInfo[] }>(`/api/prompts/${agentId}`)
        state.agentPrompts[agentId] = res?.prompts || []
        return state.agentPrompts[agentId]
    } catch (err) {
        console.error(`Failed to load prompts for agent ${agentId}:`, err)
        state.agentPrompts[agentId] = []
        return []
    }
}

const saveAgentPrompt = async (agentId: string, data: { id: string; name: string; description?: string; content: string }) => {
    await apiPost(`/api/prompts/${agentId}`, data)
    await loadAgentPrompts(agentId)
    useCommandState().upsertCommand({
        name: data.id,
        description: data.description || '',
        source: 'prompt',
        extensionPath: undefined,
    }, agentId)
}

const deleteAgentPrompt = async (agentId: string, promptId: string) => {
    await apiDelete(`/api/prompts/${agentId}/${promptId}`)
    await loadAgentPrompts(agentId)
    useCommandState().removeCommand(promptId, agentId, 'prompt')
}

const _promptState = Object.assign(state, {
    loadSystemPrompts,
    loadGlobalPrompts,
    saveGlobalPrompt,
    deleteGlobalPrompt,
    loadAgentPrompts,
    saveAgentPrompt,
    deleteAgentPrompt,
})

export function usePromptState() {
    return _promptState
}

