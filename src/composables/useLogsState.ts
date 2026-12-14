import { reactive } from 'vue'

import { apiGet } from './api-client'

// ==================== Types ====================
export interface LogEntry {
    timestamp: string
    level: string
    message: string
    agentId?: string
    meta?: any
}

export interface LogsState {
    logsLoading: boolean
    logsError: string | null
    logsEntries: LogEntry[]
    // Pagination
    total: number
    page: number
    pageSize: number
    totalPages: number
}

export interface LoadLogsOptions {
    quiet?: boolean
    date?: string
    level?: string
    agentId?: string
    pageSize?: number
    page?: number
}

// ==================== State ====================
const state = reactive<LogsState>({
    logsLoading: false,
    logsError: null,
    logsEntries: [],
    total: 0,
    page: 1,
    pageSize: 20,
    totalPages: 0
})

// 记住最近一次显式传入的筛选条件，prevPage / nextPage 翻页时沿用（不丢 level/date/agentId）
const activeFilters: { date?: string; level?: string; agentId?: string } = {}
let loadSeq = 0

// ==================== Actions ====================

const loadLogs = async (opts?: LoadLogsOptions) => {
    const seq = ++loadSeq
    if (opts) {
        if ('date' in opts) activeFilters.date = opts.date
        if ('level' in opts) activeFilters.level = opts.level
        if ('agentId' in opts) activeFilters.agentId = opts.agentId
    }
    if (!opts?.quiet) {
        state.logsLoading = true
    }
    state.logsError = null
    try {
        const params = new URLSearchParams()
        if (activeFilters.date) params.set('date', activeFilters.date)
        if (activeFilters.level) params.set('level', activeFilters.level)
        if (activeFilters.agentId) params.set('agentId', activeFilters.agentId)

        const page = opts?.page || state.page
        const pageSize = opts?.pageSize || state.pageSize
        params.set('page', String(page))
        params.set('pageSize', String(pageSize))

        const result = await apiGet<{ entries: LogEntry[]; total: number; page: number; pageSize: number }>(
            `/api/logs?${params.toString()}`,
            !!opts?.quiet
        )
        if (seq !== loadSeq) return

        if (result && Array.isArray(result.entries)) {
            state.logsEntries = result.entries
            state.total = result.total || 0
            state.page = result.page || 1
            state.pageSize = result.pageSize || 20
            state.totalPages = Math.ceil(state.total / state.pageSize)
        } else {
            state.logsEntries = []
            state.total = 0
            state.totalPages = 0
        }
    } catch (err: any) {
        if (seq !== loadSeq) return
        console.error('Failed to load logs:', err)
        state.logsError = err?.message || String(err)
    } finally {
        if (seq !== loadSeq) return
        state.logsLoading = false
    }
}

const nextPage = () => {
    if (state.page < state.totalPages) {
        return loadLogs({ page: state.page + 1 })
    }
}

const prevPage = () => {
    if (state.page > 1) {
        return loadLogs({ page: state.page - 1 })
    }
}

const _logsState = Object.assign(state, {
    loadLogs,
    nextPage,
    prevPage
})

export function useLogsState() {
    return _logsState
}

