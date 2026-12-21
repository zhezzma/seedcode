/** 聊天媒体全局单播（MarkdownRenderer 内嵌播放器 + 经 bindExclusiveMedia 注册的扩展媒体）。
 *  新播放暂停其他所有聊天媒体——选择器单点集中，零扩展特判，防多处各自维护漂移；
 *  同时维护显式注册集以支持穿透 ShadowRoot 暂停影子树内媒体。 */
export const CHAT_MEDIA_SELECTOR = '.markdown-body audio, .markdown-body video, [data-ext-exclusive-media]'

const registeredExclusiveMedia = new Set<HTMLMediaElement>()

export function registerExclusiveChatMedia(el: HTMLMediaElement): () => void {
    registeredExclusiveMedia.add(el)
    return () => {
        registeredExclusiveMedia.delete(el)
    }
}

/** 暂停除 except 外所有正在播放的聊天媒体（全局单播的「新播放」侧调用；传 null 时暂停全部）。 */
export function pauseOtherChatMedia(except: HTMLMediaElement | null): void {
    document.querySelectorAll<HTMLMediaElement>(CHAT_MEDIA_SELECTOR).forEach(el => {
        if (el !== except && !el.paused) el.pause()
    })
    for (const el of registeredExclusiveMedia) {
        if (el !== except && !el.paused) el.pause()
    }
}
