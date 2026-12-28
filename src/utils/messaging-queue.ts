import type {
    MessagingAttachmentRef, MessagingQueueItem, MessagingQueueState,
    MessagingReceipt, MessagingSnapshot,
} from '../types/chat.ts'
import { buildAttachmentMarkerLine } from './attachment-markers.ts'

export function createMessagingQueueState(): MessagingQueueState {
    return { revision: 0, items: [] }
}

/** Receipt projection is bounded by the particular optimistic/pending items this client knows. */
export function messagingMessagesPaths(sessionId: string, state?: MessagingQueueState): string[] {
    const path = `/api/chat/${encodeURIComponent(sessionId)}/messages`
    const ids = [...new Set((state?.items ?? []).filter(item => item.status !== 'cancelled' || item.withdrawn).map(item => item.requestId))]
    const paths: string[] = []
    for (let offset = 0; offset < ids.length; offset += 128) {
        const query = new URLSearchParams()
        for (const id of ids.slice(offset, offset + 128)) query.append('messagingRequestIds', id)
        paths.push(`${path}?${query}`)
    }
    return paths.length ? paths : [path]
}

function cancelledItem(item: MessagingQueueItem): MessagingQueueItem {
    const prompt = item.requestBody?.prompt ?? item.prompt ?? item.text
    const hadMedia = Boolean(item.images?.length || item.attachments?.length || item.requestBody?.images?.length || item.requestBody?.attachments?.length)
    return {
        requestId: item.requestId, text: prompt, prompt, timestamp: item.timestamp, status: 'cancelled', local: true,
        ...(!hadMedia && prompt.trim() ? { requestBody: { requestId: item.requestId, prompt } } : {}),
    }
}

export function buildMessagingDisplayText(text: string, attachments?: readonly MessagingAttachmentRef[]): string {
    if (!attachments?.length) return text
    const markers = attachments.map(file => buildAttachmentMarkerLine({ ...file, path: file.url }))
    return [text, ...markers].filter(Boolean).join('\n')
}

/** Only unresolved bubbles live here. The native steer/follow-up queue has different identity rules. */
export function applyMessagingSnapshot(
    state: MessagingQueueState,
    snapshot: MessagingSnapshot | null | undefined,
    visibleEntryIds?: ReadonlySet<string>,
): MessagingQueueState {
    if (!snapshot || !Number.isSafeInteger(snapshot.revision) || snapshot.revision < state.revision) return state
    const delivered = new Map(snapshot.delivered.map(row => [row.requestId, row.entryId]))
    const cancelled = new Set(snapshot.cancelled)
    const withdrawn = new Set(snapshot.withdrawn)
    const locallyWithdrawn = new Set(state.items.filter(item => item.withdrawn).map(item => item.requestId))
    // A query can request a new receipt without increasing the server queue revision.
    if (snapshot.revision === state.revision && !state.items.some(item => delivered.has(item.requestId) || cancelled.has(item.requestId) || withdrawn.has(item.requestId) || (item.entryId && visibleEntryIds?.has(item.entryId)))) return state
    const items: MessagingQueueItem[] = snapshot.pending.filter(item => !locallyWithdrawn.has(item.requestId) && !withdrawn.has(item.requestId)).map(item => ({
        ...item,
        prompt: item.text,
        text: buildMessagingDisplayText(item.text, item.attachments),
        images: item.images?.map(image => ({ ...image, type: 'image' })),
        ...(item.status === 'unsent' ? { requestBody: {
            requestId: item.requestId, prompt: item.text,
            ...(item.images?.length ? { images: item.images.map(image => ({ ...image, type: 'image' as const })) } : {}),
            ...(item.attachments?.length ? { attachments: item.attachments } : {}),
        } } : {}),
        local: false,
    }))
    const pending = new Set(items.map(item => item.requestId))
    for (const item of state.items) {
        if (pending.has(item.requestId)) continue
        if (delivered.has(item.requestId) || withdrawn.has(item.requestId)) continue
        if (item.withdrawn) { items.push(item); continue }
        if (cancelled.has(item.requestId)) {
            if (!state.items.some(next => next.requestBody?.retryOf === item.requestId)) items.push(item.status === 'cancelled' ? item : cancelledItem(item))
            continue
        }
        if (item.status === 'cancelled') { items.push(item); continue }
        // POST delivered can overtake the first history read. The explicit receipt
        // above is authoritative even if that entry is on another branch.
        const entryId = item.entryId
        if (entryId) {
            if (!visibleEntryIds?.has(entryId)) {
                items.push({ ...item, entryId, status: 'delivered', local: false, error: undefined, requestBody: undefined })
            }
        } else if (item.local && (item.status === 'pending' || item.status === 'failed')) {
            items.push(item)
        }
    }
    return { revision: snapshot.revision, items }
}

export function addMessagingLocalItem(state: MessagingQueueState, item: MessagingQueueItem): MessagingQueueState {
    if (state.items.some(i => i.requestId === item.requestId)) return state
    return { ...state, items: [...state.items, { ...item, local: true }] }
}

// Once a snapshot has accepted an item, neither a late response nor a network error can downgrade it.
function updateLocal(state: MessagingQueueState, id: string, patch: Partial<MessagingQueueItem>): MessagingQueueState {
    const index = state.items.findIndex(item => item.local && item.requestId === id && (item.status === 'pending' || item.status === 'failed'))
    if (index < 0) return state
    const items = state.items.slice()
    items[index] = { ...items[index], ...patch }
    return { ...state, items }
}

export function applyMessagingReceipt(state: MessagingQueueState, receipt: MessagingReceipt | null | undefined): MessagingQueueState {
    if (!receipt) return state
    if (receipt.withdrawn) {
        return { ...state, items: state.items.map(item => item.requestId === receipt.requestId ? {
            requestId: item.requestId, text: '', timestamp: item.timestamp, status: 'cancelled', withdrawn: true,
        } : item) }
    }
    if (receipt.status === 'cancelled') {
        return { ...state, items: state.items.map(item => item.requestId === receipt.requestId && item.status !== 'cancelled' ? cancelledItem(item) : item) }
    }
    return updateLocal(state, receipt.requestId, { status: receipt.status, entryId: receipt.entryId, error: undefined,
        ...(receipt.status === 'delivered' ? { requestBody: undefined } : {}),
    })
}

export function failMessagingLocalItem(state: MessagingQueueState, requestId: string, error: string): MessagingQueueState {
    return updateLocal(state, requestId, { status: 'failed', error })
}

export function retryMessagingLocalItem(state: MessagingQueueState, requestId: string): MessagingQueueState {
    return updateLocal(state, requestId, { status: 'pending', error: undefined })
}

export function dismissMessagingLocalItem(state: MessagingQueueState, requestId: string): MessagingQueueState {
    return { ...state, items: state.items.filter(item => item.requestId !== requestId || (item.status !== 'cancelled' && item.status !== 'failed')) }
}

export function messagingDisplayItems(state: MessagingQueueState | null | undefined, visibleEntryIds: ReadonlySet<string>): MessagingQueueItem[] {
    const items = state?.items ?? []
    const retrying = new Set(items.flatMap(item => item.requestBody?.retryOf ? [item.requestBody.retryOf] : []))
    return items.filter(item => !item.withdrawn && (!item.entryId || !visibleEntryIds.has(item.entryId)) && !retrying.has(item.requestId))
}
