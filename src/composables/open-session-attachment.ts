/**
 * 已上传会话附件点击打开/下载共享分流（MessageBubble 与 PendingQueueBar 共用）。
 *
 * 严格按方案 §3.4 分流：
 * - 图片（白名单扩展名且体积 ≤32MB）：直连 /assets 开灯箱；超 32MB 或 0B 走认证下载（避开 /assets 413）；
 * - 音视频（白名单扩展名）：经 WorkspaceViewer.openAbsolute(att.url) 直连 /assets 播放；
 * - 已知二进制扩展名（isBinaryExt）：跳过 POST /api/files/open 5MB 嗅探，直接认证流式下载；
 * - 文本/代码等其他文件：POST /api/files/open 预览，若服务端判 binary 则回退下载；401/403/404 直接报错不二次请求。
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

    if (isBinaryExt(att.absPath)) {
        await downloadSessionAttachment(att)
        return
    }

    try {
        const opened = await fetchAbsoluteFile(att.absPath)
        if (!opened.binary) {
            openFileViewer(att.name, opened.content)
            return
        }
    } catch (e: any) {
        if ([401, 403, 404].includes(e?.code)) {
            toast.error(e?.message || i18n.global.t('chat.attachmentDownloadFailed'))
            return
        }
    }
    await downloadSessionAttachment(att)
}
