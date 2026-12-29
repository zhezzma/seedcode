/**
 * 已上传会话附件点击打开/下载共享分流（MessageBubble 与 PendingQueueBar 共用）。
 *
 * 严格按方案 §3.4 分流：
 * - 图片（白名单扩展名且体积 ≤32MB）：直连 /assets 开灯箱；超 32MB 或 0B 走认证下载（避开 /assets 413）；
 * - 音视频（白名单扩展名）：经 WorkspaceViewer.openAbsolute(att.url) 直连 /assets 播放；
 * - PDF：经 WorkspaceViewer.openAbsolute(att.absPath) 打开——/assets 公开端点不收文档类（415），
 *   WorkspaceFileView 按真实路径走认证 raw 端点取 blob，交 pdf.js 内嵌查看器（PdfJsViewer）渲染；
 * - 已知二进制扩展名（isBinaryExt）：跳过 POST /api/files/open 5MB 嗅探，直接认证流式下载；
 * - 文本/代码等其他文件：POST /api/files/open 预览，仅服务端判 binary 时回退下载；请求异常直接报错不二次请求。
 */

import { useMediaPreview } from './useMediaPreview'
import { useWorkspaceViewer } from './useWorkspaceViewer'
import { useUiSettingsStore } from '../stores/setting'
import { useToast } from './useToast'
import { downloadToFile, fetchAbsoluteFile, isBinaryExt, mediaKindFromPath } from './workspace-api'
import { MAX_IMAGE_ATTACHMENT_BYTES, parseAttachmentSizeBytes } from '../utils/attachment-markers'
import { resolveMediaUrl } from '../utils/media-url'
import { i18n } from '../i18n'

export interface UploadedAttachmentActionTarget {
    name: string
    sizeText?: string
    absPath: string
    url: string
}

export async function downloadSessionAttachment(att: { name: string; absPath: string }): Promise<void> {
    const toast = useToast()
    try {
        const savedPath = await downloadToFile('', att.absPath, att.name, 'absolute')
        toast.success(i18n.global.t('chat.downloadMediaSuccess', { path: savedPath }))
    } catch (e: any) {
        toast.error(e?.message || i18n.global.t('chat.attachmentDownloadFailed'))
    }
}

export async function openSessionAttachment(att: UploadedAttachmentActionTarget): Promise<void> {
    const uiSettings = useUiSettingsStore()
    const { openLightbox, openFileViewer } = useMediaPreview()
    const workspaceViewer = useWorkspaceViewer()
    const toast = useToast()

    const mediaKind = mediaKindFromPath(att.url)
    if (mediaKind === 'image') {
        const bytes = att.sizeText ? parseAttachmentSizeBytes(att.sizeText) : null
        // 仅当图片体积确认在 /assets 32MB 上限内时直连灯箱；超大/0B 图走认证下载避免 413 破图
        if (bytes !== null && bytes > 0 && bytes <= MAX_IMAGE_ATTACHMENT_BYTES) {
            const src = resolveMediaUrl(att.url, uiSettings.apiBaseUrl)
            if (src) {
                openLightbox(src)
                return
            }
        }
        await downloadSessionAttachment(att)
        return
    }

    if (mediaKind === 'audio' || mediaKind === 'video') {
        workspaceViewer.openAbsolute(att.url)
        return
    }

    // PDF 不能直连 att.url（/assets 对非媒体恒 415）：传真实磁盘路径，由 WorkspaceFileView
    // 经认证的 /api/files/raw 取 blob 渲染。
    if (mediaKind === 'pdf') {
        workspaceViewer.openAbsolute(att.absPath)
        return
    }

    if (isBinaryExt(att.absPath)) {
        await downloadSessionAttachment(att)
        return
    }

    let opened
    try {
        opened = await fetchAbsoluteFile(att.absPath)
    } catch (e: any) {
        toast.error(e?.message || i18n.global.t('chat.attachmentDownloadFailed'))
        return
    }
    if (!opened.binary) {
        openFileViewer(att.name, opened.content)
        return
    }
    await downloadSessionAttachment(att)
}
