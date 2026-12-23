export interface SessionMessageHit {
    sessionId: string
    agentId: string
    sessionName: string
    entryId: number
    branchId: number
    role: 'user' | 'assistant'
    timestamp: number
    snippet: string
    matchStart: number
    matchLength: number
}

export interface SessionMessageSearchResult {
    hits: SessionMessageHit[]
    total: number
    partial: boolean
    limit: number
    offset: number
}

export function buildSessionMessageSearchPath(query: string, agentId: string, offset = 0) {
    const params = new URLSearchParams({ q: query, limit: '30', offset: String(offset) })
    if (agentId) params.set('agentId', agentId)
    return `/api/sessions/messages/search?${params}`
}

export function splitSearchSnippet(hit: Pick<SessionMessageHit, 'snippet' | 'matchStart' | 'matchLength'>) {
    const start = Math.min(hit.snippet.length, Math.max(0, hit.matchStart))
    const end = Math.min(hit.snippet.length, start + Math.max(0, hit.matchLength))
    return {
        before: hit.snippet.slice(0, start),
        match: hit.snippet.slice(start, end),
        after: hit.snippet.slice(end),
    }
}

/** Search results can target only the exact entry or its actual projected merged bubble. */
export function findSearchMessageBubble(entryId: string, visible: readonly { entryId?: string; mergedEntryIds?: readonly string[] }[]) {
    return visible.find(message => message.entryId === entryId || message.mergedEntryIds?.includes(entryId))?.entryId ?? null
}