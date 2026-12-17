/**
 * 会话级附件标记解析与工具函数（纯函数，无 Vue/Store 依赖）。
 *
 * 与服务端 seedagent/src/agent/session/session-attachments.ts 保持严格同口径：
 * - 单行锚定标记：
 *   `[附件已上传：<name>（<人类可读size>）｜本地路径：<abs>｜地址：<url>｜需要内容时用工具读取该路径。]`
 * - MessageBubble、useChatMessages、PendingQueueBar、buildUserEchoKey、consumeQueueHead
 *   共用同一解析函数，避免回显双气泡与排队视图失步。
 */

/** 通用单附件上传上限（256MB，对齐服务端 ATTACHMENT_MAX_BYTES） */
export const MAX_ATTACHMENT_BYTES = 256 * 1024 * 1024

/** 图片多模态通道上限（32MB，对齐服务端 IMAGE_MAX_BYTES / /assets 限制） */
export const MAX_IMAGE_ATTACHMENT_BYTES = 32 * 1024 * 1024

/** 与服务端 media-whitelist.ts IMAGE_MIME 一致的图片扩展名白名单（要求点前至少 1 字符，对齐服务端 lastDot > 0 规则，防 .png 点文件失配） */
const SENDABLE_IMAGE_EXT_RE = /[^/\\]\.(png|jpe?g|gif|webp|bmp|ico)$/i

export interface ParsedAttachmentMarker {
    name: string
    sizeText: string
    absPath: string
    url: string
}

const ATTACHMENT_MARKER_LINE_RE =
    /^\[附件已上传：([^\r\n｜\[\]（）]+)（([^\r\n）]+)）｜本地路径：([^\r\n｜]+)｜地址：(\/assets\/[^\r\n｜]+)｜需要内容时用工具读取该路径。\]$/

/**
 * 判定附件是否走多模态 `images` 通道（其余如 >32MB 图片、SVG、HEIC、点文件 `.png` 等自动走普通 `attachments`）。
 */
export function isSendableImageAttachment(name: string, _mimeType: string, size: number): boolean {
    if (!name || !SENDABLE_IMAGE_EXT_RE.test(name)) return false
    if (!Number.isFinite(size) || size <= 0 || size > MAX_IMAGE_ATTACHMENT_BYTES) return false
    return true
}

/** 将 `formatAttachmentSize` 产出的人类可读体积解析为字节数（无法解析返回 null） */
export function parseAttachmentSizeBytes(sizeText: string): number | null {
    const match = /^\s*(\d+(?:\.\d+)?)\s*(B|KB|MB|GB|TB)\s*$/i.exec(sizeText)
    if (!match) return null
    const value = Number(match[1])
    if (!Number.isFinite(value) || value < 0) return null
    const unit = match[2].toUpperCase()
    const multipliers: Record<string, number> = {
        B: 1,
        KB: 1024,
        MB: 1024 ** 2,
        GB: 1024 ** 3,
        TB: 1024 ** 4,
    }
    return Math.round(value * multipliers[unit])
}

/** 人类可读文件大小格式化（与服务端 formatAttachmentSize 一致） */
export function formatAttachmentSize(bytes: number): string {
    if (!Number.isFinite(bytes) || bytes < 0) return '0 B'
    if (bytes < 1024) return `${Math.floor(bytes)} B`
    const units = ['KB', 'MB', 'GB', 'TB']
    let value = bytes / 1024
    let unitIdx = 0
    while (value >= 1024 && unitIdx < units.length - 1) {
        value /= 1024
        unitIdx += 1
    }
    const fixed = value >= 100 ? value.toFixed(0) : value >= 10 ? value.toFixed(1) : value.toFixed(2)
    return `${fixed.replace(/\.0+$/, '').replace(/(\.\d*[1-9])0+$/, '$1')} ${units[unitIdx]}`
}

/** 净化展示名称（与服务端 sanitizeAttachmentDisplayName 一致：先取 basename 再去控制字符与标记分隔符） */
export function sanitizeAttachmentDisplayName(rawName: string): string {
    const normalized = (rawName ?? '').replace(/\\/g, '/')
    const parts = normalized.split('/')
    const base = (parts[parts.length - 1] ?? '').trim()
    const cleaned = base
        .replace(/[\x00-\x1f\x7f]/g, '')
        .replace(/[｜\[\]（）]/g, '_')
        .trim()
    return cleaned || 'attachment'
}

/** 构造单行附件标记（供前端乐观气泡与排队气泡渲染，与服务端落盘格式一致） */
export function buildAttachmentMarkerLine(att: {
    name: string
    size: number
    path: string
    url: string
}): string {
    const name = sanitizeAttachmentDisplayName(att.name)
    const sizeText = formatAttachmentSize(att.size)
    return `[附件已上传：${name}（${sizeText}）｜本地路径：${att.path}｜地址：${att.url}｜需要内容时用工具读取该路径。]`
}

/** 将已解析的附件标记重新序列化为标准单行标记（供 /edit 保留既有附件使用，避免手写模板） */
export function formatParsedAttachmentMarker(att: ParsedAttachmentMarker): string {
    const name = sanitizeAttachmentDisplayName(att.name)
    return `[附件已上传：${name}（${att.sizeText}）｜本地路径：${att.absPath}｜地址：${att.url}｜需要内容时用工具读取该路径。]`
}

/** 解析单行附件标记；非标记行返回 null */
export function parseAttachmentMarkerLine(line: string): ParsedAttachmentMarker | null {
    const match = ATTACHMENT_MARKER_LINE_RE.exec(line.trim())
    if (!match) return null
    return {
        name: match[1],
        sizeText: match[2],
        absPath: match[3],
        url: match[4],
    }
}

/**
 * 从消息文本中按行剥离所有附件标记，返回 `{ text, attachments }`。
 * 整行锚定匹配，正文中的普通内容不会被误切。
 */
export function extractAttachmentsFromText(rawText: string): {
    text: string
    attachments: ParsedAttachmentMarker[]
} {
    if (!rawText || !rawText.includes('[附件已上传：')) {
        return { text: rawText || '', attachments: [] }
    }
    const lines = rawText.split(/\r?\n/)
    const plainLines: string[] = []
    const attachments: ParsedAttachmentMarker[] = []
    for (const line of lines) {
        const parsed = parseAttachmentMarkerLine(line)
        if (parsed) {
            attachments.push(parsed)
        } else {
            plainLines.push(line)
        }
    }
    return {
        text: plainLines.join('\n').trim(),
        attachments,
    }
}
