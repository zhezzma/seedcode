/**
 * 图片附件序列化：将浏览器 FileReader 产出的 Data URL 转为服务端 POST /api/chat/:sessionId/chat
 * 要求的标准 base64 PromptImageBlock（对齐 seedagent/src/types.ts `PromptRequest['images']`）。
 */

export interface PromptImageBlock {
    type: 'image'
    source: {
        type: 'base64'
        mediaType: string
        data: string
    }
}

// 仅在逗号前的短头部运行线性正则（[^;,] 排除分号杜绝嵌套量词 ReDoS），
// 不把几十 MB 的 base64 主体塞进正则捕获组。
const DATA_URL_HEADER_RE = /^data:([^;,]+)(?:;[^;,]*)*;base64$/i
const IMAGE_MEDIA_TYPE_RE = /^image\/[a-z0-9.+-]+$/

export function parseDataUrlToPromptImageBlock(dataUrl: string): PromptImageBlock | null {
    if (typeof dataUrl !== 'string') return null
    const commaIdx = dataUrl.indexOf(',')
    if (commaIdx <= 0) return null
    const headerMatch = DATA_URL_HEADER_RE.exec(dataUrl.slice(0, commaIdx))
    if (!headerMatch) return null
    const mediaType = (headerMatch[1] ?? '').trim().toLowerCase()
    if (!IMAGE_MEDIA_TYPE_RE.test(mediaType)) return null
    const data = dataUrl.slice(commaIdx + 1).replace(/[\r\n]+/g, '').trim()
    if (!data || /\s/.test(data)) return null
    return {
        type: 'image',
        source: {
            type: 'base64',
            mediaType,
            data,
        },
    }
}

export function buildPromptImageBlocks(
    attachments?: ReadonlyArray<{ dataUrl?: string }>,
): PromptImageBlock[] {
    if (!attachments || attachments.length === 0) return []
    const blocks: PromptImageBlock[] = []
    for (const att of attachments) {
        if (!att?.dataUrl) continue
        const block = parseDataUrlToPromptImageBlock(att.dataUrl)
        if (block) blocks.push(block)
    }
    return blocks
}
