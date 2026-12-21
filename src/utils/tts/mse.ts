import type { CompressedTTSEngine } from './types.ts'

export interface MsePlaybackHooks {
    isActive: () => boolean
    onError?: (err: unknown) => void
    onRegisterCleanup?: (cleanup: () => void) => void
    onUnregisterCleanup?: (cleanup: () => void) => void
}

const SOURCE_OPEN_TIMEOUT_MS = 10_000

const isAbortError = (err: unknown): boolean =>
    typeof err === 'object' && err !== null && (err as { name?: unknown }).name === 'AbortError'

/**
 * 使用 MediaSource Extensions 流式播放压缩 TTS 音频（无 Vue 副作用，可直接单测）。
 */
export function playStreamWithMSE(
    tts: CompressedTTSEngine,
    text: string,
    signal: AbortSignal,
    hooks: MsePlaybackHooks,
): Promise<void> {
    return new Promise((resolve) => {
        if (signal.aborted || !hooks.isActive()) {
            resolve()
            return
        }
        let cleaned = false
        let sourceBuffer: SourceBuffer | null = null
        let sourceOpenTimer: ReturnType<typeof setTimeout> | null = null
        const chunkController = new AbortController()
        const mediaSource = new MediaSource()
        const url = URL.createObjectURL(mediaSource)
        const audio = new Audio()

        const clearSourceOpenTimer = () => {
            if (sourceOpenTimer !== null) {
                clearTimeout(sourceOpenTimer)
                sourceOpenTimer = null
            }
        }

        const cleanup = () => {
            if (cleaned) return
            cleaned = true

            clearSourceOpenTimer()
            mediaSource.removeEventListener?.('sourceopen', onSourceOpen)
            signal.removeEventListener('abort', onParentAbort)
            chunkController.abort()

            if (sourceBuffer && mediaSource.readyState === 'open' && sourceBuffer.updating) {
                try {
                    sourceBuffer.abort()
                } catch { }
            }
            sourceBuffer = null

            audio.onended = null
            audio.onerror = null
            try {
                audio.pause()
                audio.removeAttribute('src')
                audio.load()
            } catch { }

            URL.revokeObjectURL(url)
            hooks.onUnregisterCleanup?.(cleanup)
            resolve()
        }

        const onParentAbort = () => {
            chunkController.abort()
            cleanup()
        }

        const onSourceOpen = () => {
            clearSourceOpenTimer()
            if (cleaned || chunkController.signal.aborted || !hooks.isActive()) {
                cleanup()
                return
            }

            try {
                const sb = mediaSource.addSourceBuffer('audio/mpeg')
                sourceBuffer = sb
                const queue: Uint8Array[] = []
                let queueHead = 0
                let updating = false
                let streamEnded = false
                let playRequested = false

                const hasBufferedAudio = (): boolean => {
                    if (cleaned || mediaSource.readyState === 'closed') return false
                    try {
                        return sb.buffered.length > 0
                    } catch {
                        return false
                    }
                }

                const tryStartPlayback = () => {
                    if (cleaned || playRequested || !audio.paused || !hasBufferedAudio()) return
                    if (chunkController.signal.aborted || !hooks.isActive()) return
                    playRequested = true
                    try {
                        const playPromise = audio.play()
                        if (playPromise && typeof playPromise.catch === 'function') {
                            playPromise.catch((err) => {
                                playRequested = false
                                if (isAbortError(err)) return
                                if (!cleaned && !chunkController.signal.aborted && hooks.isActive()) {
                                    console.error('MSE audio play failed:', err)
                                    cleanup()
                                }
                            })
                        }
                    } catch (err) {
                        playRequested = false
                        if (!isAbortError(err) && !cleaned && !chunkController.signal.aborted && hooks.isActive()) {
                            console.error('MSE audio play failed:', err)
                            cleanup()
                        }
                    }
                }

                const maybeEndStream = () => {
                    if (cleaned) return
                    if (streamEnded && mediaSource.readyState === 'open' && !sb.updating && queueHead >= queue.length) {
                        try {
                            mediaSource.endOfStream()
                        } catch { }
                        if (!hasBufferedAudio()) {
                            cleanup()
                        } else {
                            tryStartPlayback()
                        }
                    }
                }

                const processQueue = () => {
                    if (cleaned || updating || sb.updating) return
                    if (queueHead >= queue.length) {
                        maybeEndStream()
                        return
                    }
                    updating = true
                    const nextChunk = queue[queueHead++]!
                    // 队空或游标过阈时释放已消费分片引用，避免长音频流保留已播放切片
                    if (queueHead >= queue.length) {
                        queue.length = 0
                        queueHead = 0
                    } else if (queueHead >= 64) {
                        queue.splice(0, queueHead)
                        queueHead = 0
                    }
                    try {
                        sb.appendBuffer(nextChunk as unknown as BufferSource)
                    } catch (err) {
                        updating = false
                        console.error('MSE appendBuffer failed:', err)
                        hooks.onError?.(err)
                        cleanup()
                    }
                }

                sb.addEventListener('updateend', () => {
                    updating = false
                    tryStartPlayback()
                    processQueue()
                })

                tts.stream(text, {
                    onChunk: (data) => {
                        if (cleaned || chunkController.signal.aborted || !hooks.isActive()) {
                            return
                        }
                        if (data.length === 0) return
                        if (mediaSource.readyState === 'open') {
                            queue.push(data)
                            processQueue()
                        }
                    },
                    onEnd: () => {
                        if (cleaned || chunkController.signal.aborted || !hooks.isActive()) {
                            return
                        }
                        streamEnded = true
                        maybeEndStream()
                    },
                    onError: (e) => {
                        if (!cleaned && !signal.aborted) {
                            console.error('TTS Stream Config Error', e)
                            hooks.onError?.(e)
                        }
                        if (mediaSource.readyState === 'open' && !sb.updating) {
                            try {
                                mediaSource.endOfStream('network')
                            } catch { }
                        }
                        cleanup()
                    }
                }, chunkController.signal).catch((err) => {
                    if (!cleaned && !signal.aborted) {
                        console.error('TTS Stream Error', err)
                        hooks.onError?.(err)
                    }
                    cleanup()
                })
            } catch {
                // SourceBuffer creation failed
                cleanup()
            }
        }

        if (signal.aborted) {
            onParentAbort()
            return
        }
        signal.addEventListener('abort', onParentAbort, { once: true })

        hooks.onRegisterCleanup?.(cleanup)

        audio.onended = cleanup
        audio.onerror = cleanup

        mediaSource.addEventListener('sourceopen', onSourceOpen, { once: true })
        // 在 audio.src / audio.load() 之前挂起超时定时器：若 load() 同步触发 sourceopen，
        // onSourceOpen 首行会立即 clearTimeout，避免同步/异步任一路径残留悬空定时器
        sourceOpenTimer = setTimeout(() => {
            sourceOpenTimer = null
            if (cleaned) return
            hooks.onError?.(new Error('MediaSource sourceopen timeout'))
            cleanup()
        }, SOURCE_OPEN_TIMEOUT_MS)

        // 先挂 sourceopen 再赋值 src + load()，避免同步/极快触发 sourceopen 时丢事件
        audio.src = url
        audio.load()
        // 点击手势同步栈内安全解锁（保留 Android WebView / macOS WKWebView 手势激活）；
        // 尚无缓冲时的初始解锁拒收绝不调用 cleanup()，正式起播交由首个 updateend 后的 tryStartPlayback()
        try {
            audio.play()?.catch(() => { })
        } catch { }
    })
}
