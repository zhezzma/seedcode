/**
 * 附件请求体序列化：将已上传的会话附件拆分为服务端 /chat /steer /follow-up 要求的
 * URL 引用块 `PromptImageBlock[]`（多模态图片）与 `PromptAttachmentRef[]`（非图片/超限文件）。
 *
 * 硬切对齐 seedagent/src/types.ts `PromptRequest['images']` 与 `PromptRequest['attachments']`：
 * 不再通过 base64 上行图片。
 */

import { isSendableImageAttachment } from './attachment-markers.ts'

export interface PromptImageBlock {
    type: 'image'
    url: string
    mimeType: string
}

export interface PromptAttachmentRef {
    name: string
    url: string
    mimeType: string
    size: number
}

export interface UploadedAttachmentLike {
    name: string
    mimeType: string
    size: number
    url?: string
    path?: string
}

export function buildPromptImageBlocks(
    attachments?: ReadonlyArray<UploadedAttachmentLike>,
): PromptImageBlock[] {
    if (!attachments || attachments.length === 0) return []
    const blocks: PromptImageBlock[] = []
    for (const att of attachments) {
        if (!att?.url) continue
        if (!isSendableImageAttachment(att.name, att.mimeType, att.size)) continue
        blocks.push({
            type: 'image',
            url: att.url,
            mimeType: att.mimeType || 'image/png',
        })
    }
    return blocks
}

export function buildPromptAttachmentRefs(
    attachments?: ReadonlyArray<UploadedAttachmentLike>,
): PromptAttachmentRef[] {
    if (!attachments || attachments.length === 0) return []
    const refs: PromptAttachmentRef[] = []
    for (const att of attachments) {
        if (!att?.url) continue
        if (isSendableImageAttachment(att.name, att.mimeType, att.size)) continue
        refs.push({
            name: att.name,
            url: att.url,
            mimeType: att.mimeType || 'application/octet-stream',
            size: att.size,
        })
    }
    return refs
}
