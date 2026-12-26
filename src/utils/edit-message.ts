import type { EditMessageMedia, PromptImageBlock, UserMessageContent } from '../types/chat.ts'
import { extractAttachmentsFromText, formatParsedAttachmentMarker, type ParsedAttachmentMarker } from './attachment-markers.ts'
import { extractUserText } from './pending-queue.ts'

/** A retained item keeps the channel chosen by the original user message. */
export interface EditDraftItem {
    id: string
    kind: 'image' | 'attachment'
    name: string
    url?: string
    mimeType?: string
    marker?: ParsedAttachmentMarker
    previewUrl?: string
    uploading?: boolean
    failed?: boolean
    brokenPreview?: boolean
}

export function canSubmitEdit(text: string, items: readonly EditDraftItem[], busy: boolean): boolean {
    return !busy && !items.some(item => item.uploading || item.failed || !item.url)
        && (!!text.trim() || items.length > 0)
}

/** No file metadata inferred from its extension for a retained attachment. */
export function buildEditMedia(items: readonly EditDraftItem[]): EditMessageMedia {
    const media: EditMessageMedia = { images: [], attachments: [] }
    const seen = new Set<string>()
    for (const item of items) {
        if (!item.url || item.uploading || item.failed || seen.has(item.url)) continue
        seen.add(item.url)
        if (item.kind === 'image') media.images.push({ url: item.url })
        else media.attachments.push({ url: item.url, name: item.name })
    }
    return media
}

export function buildOptimisticUserContent(text: string, images: readonly PromptImageBlock[], markers: readonly string[] = []): UserMessageContent {
    const body = markers.length ? (text ? `${text}
${markers.join('\n')}` : markers.join('\n')) : text
    if (!images.length) return body
    return [
        ...(body ? [{ type: 'text' as const, text: body }] : []),
        ...images.map(img => ({ ...img, data: '' as const })),
    ]
}

export function buildOptimisticEditContent(text: string, items: readonly EditDraftItem[]): UserMessageContent {
    const images: PromptImageBlock[] = []
    const markers: string[] = []
    const seen = new Set<string>()
    for (const item of items) {
        if (!item.url || item.uploading || item.failed || seen.has(item.url)) continue
        seen.add(item.url)
        if (item.kind === 'image') images.push({ type: 'image', url: item.url, mimeType: item.mimeType || 'application/octet-stream' })
        else if (item.marker) markers.push(formatParsedAttachmentMarker(item.marker))
    }
    return buildOptimisticUserContent(text, images, markers)
}

export function buildEditEchoSignature(content: unknown): string {
    const parsed = extractAttachmentsFromText(extractUserText(content))
    const images: string[] = []
    if (Array.isArray(content)) {
        for (const block of content) {
            if (block?.type === 'image' && typeof block.url === 'string') images.push(block.url)
        }
    }
    return JSON.stringify([parsed.text, images, parsed.attachments.map(a => a.url)])
}
