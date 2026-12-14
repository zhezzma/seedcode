/**
 * 音频概念与在此实现中的用法：
 * 
 * 1. PCM (原始数据) -> Qwen TTS 使用
 *    - 最低延迟（实时）。
 *    - 原始音频采样通过 AudioContext 立即播放。
 *    - 实现：playWithPCM
 * 
 * 2. MSE (媒体源扩展) -> Edge TTS 使用
 *    - 低延迟（流式）。
 *    - 压缩音频块（MP3）被送入 SourceBuffer。
 *    - 实现：playWithMSE
 * 
 * 3. Blob (二进制大对象) -> 兜底方案
 *    - 高延迟。
 *    - 播放开始前必须下载完整文件。
 *    - 实现：playWithBlob
 */
import { ref } from 'vue'
import { TTSEngine } from '../utils/tts/types'
import { createTTSEngine } from '../utils/tts'

import { cleanTextForTTS, splitText } from '../utils/textUtils'
import { takeAudioControl, releaseAudioControl } from '../utils/audioManager'

// Shared state
const currentReadingMsgId = ref<string | null>(null)
const currentAudio = ref<HTMLAudioElement | { pause: () => void, removeAttribute: () => void } | null>(null)
let playbackSessionId = 0
let activeAbortController: AbortController | null = null
let activeCleanup: (() => void) | null = null
let activeAudioContext: AudioContext | null = null

const closeAudioContext = (ctx: AudioContext | null) => {
    if (!ctx) return
    if (activeAudioContext === ctx) {
        activeAudioContext = null
    }
    if (ctx.state !== 'closed') {
        try {
            ctx.close().catch(() => { })
        } catch { }
    }
}

/**
 * Composable for Text-to-Speech functionality
 */
export function useTTS() {
    /**
     * Stop current audio playback
     */
    const stopPlayback = () => {
        console.log('[TTS] stopPlayback called')

        // Invalidate current session to prevent lingering callbacks (e.g. MSE onChunk) from restarting playback
        playbackSessionId++

        if (activeAbortController) {
            const controller = activeAbortController
            activeAbortController = null
            controller.abort()
        }

        if (activeCleanup) {
            const cleanup = activeCleanup
            activeCleanup = null
            try {
                cleanup()
            } catch (e) {
                console.error('[TTS] Error during active cleanup:', e)
            }
        }

        const audio = currentAudio.value
        if (audio) {
            try {
                audio.pause()
                if ('removeAttribute' in audio) {
                    audio.removeAttribute('src')
                }
            } catch (e) {
                console.error('[TTS] Error stopping audio:', e)
            }
            currentAudio.value = null
        }

        closeAudioContext(activeAudioContext)

        currentReadingMsgId.value = null
        releaseAudioControl(stopPlayback)
    }

    /**
     * Check if a message is currently being read
     */
    const isReading = (msgId: string) => currentReadingMsgId.value === msgId

    /**
     * Read text aloud using the appropriate TTS engine
     */
    const readAloud = async (msgId: string, text: string) => {
        console.log('[TTS] readAloud called. Target:', msgId, 'Current:', currentReadingMsgId.value)
        let sessionId = -1
        let abortController: AbortController | null = null
        let sessionAudioContext: AudioContext | null = null

        try {
            // If clicking the current playing message, stop it
            if (currentReadingMsgId.value === msgId) {
                console.log('[TTS] Stopping current playback via toggle')
                stopPlayback()
                return
            }

            // Stop existing playback
            stopPlayback()

            const cleaned = cleanTextForTTS(text)
            if (!cleaned) return

            // Take control of audio
            takeAudioControl('TTS', stopPlayback)

            // Increment session ID to invalidate any stale playback
            sessionId = ++playbackSessionId
            abortController = new AbortController()
            activeAbortController = abortController
            currentReadingMsgId.value = msgId

            // Split text if too long
            const chunks = splitText(cleaned)

            for (const chunk of chunks) {
                // Check if we were stopped/interrupted during previous chunk
                if (currentReadingMsgId.value !== msgId || playbackSessionId !== sessionId || abortController.signal.aborted) break

                const tts: TTSEngine = createTTSEngine()
                if (tts.streamFormat === 'pcm') {
                    if (!sessionAudioContext || sessionAudioContext.state === 'closed') {
                        const AudioContextCtor = window.AudioContext || (window as any).webkitAudioContext
                        sessionAudioContext = new AudioContextCtor({ sampleRate: 24000 })
                        activeAudioContext = sessionAudioContext
                    }
                    await playWithPCM(tts, chunk, msgId, sessionId, abortController.signal, sessionAudioContext)
                } else {
                    if (window.MediaSource && MediaSource.isTypeSupported('audio/mpeg')) {
                        await playWithMSE(tts, chunk, msgId, sessionId, abortController.signal)
                    } else {
                        await playWithBlob(tts, chunk, msgId, sessionId, abortController.signal)
                    }
                }
            }

            // Finished all chunks naturally
            if (currentReadingMsgId.value === msgId) {
                if (playbackSessionId === sessionId) {
                    currentReadingMsgId.value = null
                    releaseAudioControl(stopPlayback)
                }
            }
        } catch (error) {
            console.error('TTS Error:', error)
            if (sessionId === -1 || playbackSessionId === sessionId) {
                currentReadingMsgId.value = null
                releaseAudioControl(stopPlayback)
            }
        } finally {
            if (abortController && activeAbortController === abortController) {
                activeAbortController = null
            }
            closeAudioContext(sessionAudioContext)
        }
    }

    /**
     * Play audio using MediaSource Extensions (streaming)
     */
    const playWithMSE = (
        tts: TTSEngine,
        text: string,
        _msgId: string,
        sessionId: number,
        signal: AbortSignal
    ): Promise<void> => {
        return new Promise((resolve) => {
            if (signal.aborted || playbackSessionId !== sessionId) {
                resolve()
                return
            }
            let cleaned = false
            const chunkController = new AbortController()
            const onParentAbort = () => chunkController.abort()
            if (signal.aborted) {
                chunkController.abort()
            } else {
                signal.addEventListener('abort', onParentAbort, { once: true })
            }
            const mediaSource = new MediaSource()
            const url = URL.createObjectURL(mediaSource)
            const audio = new Audio(url)
            currentAudio.value = audio

            const cleanup = () => {
                if (cleaned) return
                cleaned = true

                signal.removeEventListener('abort', onParentAbort)
                chunkController.abort()

                audio.onended = null
                audio.onerror = null
                try {
                    audio.pause()
                    audio.removeAttribute('src')
                } catch { }

                if (currentAudio.value === audio) {
                    currentAudio.value = null
                }

                URL.revokeObjectURL(url)

                if (activeCleanup === cleanup) {
                    activeCleanup = null
                }
                resolve()
            }

            activeCleanup = cleanup

            audio.onended = cleanup
            audio.onerror = cleanup

            mediaSource.addEventListener('sourceopen', () => {
                if (cleaned || chunkController.signal.aborted || playbackSessionId !== sessionId) {
                    cleanup()
                    return
                }

                try {
                    const sb = mediaSource.addSourceBuffer('audio/mpeg')
                    const queue: Uint8Array[] = []
                    let updating = false
                    let streamEnded = false

                    const maybeEndStream = () => {
                        if (cleaned) return
                        if (streamEnded && mediaSource.readyState === 'open' && !sb.updating && queue.length === 0) {
                            try {
                                mediaSource.endOfStream()
                            } catch { }
                        }
                    }

                    const processQueue = () => {
                        if (cleaned || updating || sb.updating) return
                        if (queue.length === 0) {
                            maybeEndStream()
                            return
                        }
                        updating = true
                        try {
                            sb.appendBuffer(queue.shift()! as unknown as BufferSource)
                        } catch {
                            updating = false
                            if (queue.length > 0) {
                                processQueue()
                            } else {
                                maybeEndStream()
                            }
                        }
                    }

                    sb.addEventListener('updateend', () => {
                        updating = false
                        processQueue()
                    })

                    tts.stream(text, {
                        onChunk: (data) => {
                            if (cleaned || chunkController.signal.aborted || playbackSessionId !== sessionId) {
                                return
                            }
                            if (mediaSource.readyState === 'open') {
                                queue.push(data)
                                processQueue()
                                if (audio.paused && sb.buffered.length > 0) {
                                    if (!cleaned && !chunkController.signal.aborted && playbackSessionId === sessionId) {
                                        audio.play().catch(() => { })
                                    }
                                }
                            }
                        },
                        onEnd: () => {
                            if (cleaned || chunkController.signal.aborted || playbackSessionId !== sessionId) {
                                return
                            }
                            streamEnded = true
                            maybeEndStream()
                        },
                        onError: (e) => {
                            if (!cleaned && !signal.aborted) {
                                console.error('TTS Stream Config Error', e)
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
                        }
                        cleanup()
                    })
                } catch {
                    // SourceBuffer creation failed
                    cleanup()
                }
            })

            audio.play().catch(() => { cleanup() })
        })
    }

    /**
     * Play raw PCM audio using AudioContext (True Streaming)
     */
    const playWithPCM = (
        tts: TTSEngine,
        text: string,
        msgId: string,
        sessionId: number,
        signal: AbortSignal,
        ctx: AudioContext
    ): Promise<void> => {
        return new Promise((resolve) => {
            if (signal.aborted || playbackSessionId !== sessionId || ctx.state === 'closed') {
                resolve()
                return
            }
            let cleaned = false
            const chunkController = new AbortController()
            const onParentAbort = () => chunkController.abort()
            if (signal.aborted) {
                chunkController.abort()
            } else {
                signal.addEventListener('abort', onParentAbort, { once: true })
            }
            let nextStartTime = 0
            let endTimer: ReturnType<typeof setTimeout> | null = null
            const activeSources = new Set<AudioBufferSourceNode>()

            const cleanup = () => {
                if (cleaned) return
                cleaned = true

                signal.removeEventListener('abort', onParentAbort)
                chunkController.abort()

                if (endTimer) {
                    clearTimeout(endTimer)
                    endTimer = null
                }

                for (const source of activeSources) {
                    source.onended = null
                    try {
                        source.stop()
                    } catch { }
                    try {
                        source.disconnect()
                    } catch { }
                }
                activeSources.clear()

                if (currentAudio.value === pcmAudioHandle) {
                    currentAudio.value = null
                }

                if (activeCleanup === cleanup) {
                    activeCleanup = null
                }
                resolve()
            }

            const pcmAudioHandle = {
                pause: () => {
                    cleanup()
                },
                removeAttribute: () => { },
            }

            activeCleanup = cleanup
            currentAudio.value = pcmAudioHandle

            if (chunkController.signal.aborted || playbackSessionId !== sessionId || ctx.state === 'closed') {
                cleanup()
                return
            }

            if (ctx.state === 'suspended') {
                ctx.resume().catch(() => { })
            }

            tts.stream(text, {
                onChunk: (data: Uint8Array) => {
                    // Abort if session changed or message changed
                    if (cleaned || chunkController.signal.aborted || currentReadingMsgId.value !== msgId || ctx.state === 'closed' || playbackSessionId !== sessionId) return

                    // Convert 16-bit PCM to Float32
                    const numSamples = Math.floor(data.length / 2)
                    if (numSamples <= 0) return

                    const float32 = new Float32Array(numSamples)
                    const view = new DataView(data.buffer, data.byteOffset, numSamples * 2)

                    for (let i = 0; i < numSamples; i++) {
                        const int16 = view.getInt16(i * 2, true) // Little-endian
                        float32[i] = int16 / 32768.0
                    }

                    const buffer = ctx.createBuffer(1, numSamples, 24000)
                    buffer.getChannelData(0).set(float32)

                    const source = ctx.createBufferSource()
                    source.buffer = buffer
                    source.connect(ctx.destination)
                    activeSources.add(source)
                    source.onended = () => {
                        activeSources.delete(source)
                    }

                    const currentTime = ctx.currentTime
                    if (nextStartTime < currentTime) {
                        nextStartTime = currentTime
                    }

                    source.start(nextStartTime)
                    nextStartTime += buffer.duration
                },
                onEnd: () => {
                    if (cleaned || chunkController.signal.aborted || playbackSessionId !== sessionId) return
                    // Wait for playback to finish
                    const delay = (nextStartTime - ctx.currentTime) * 1000
                    endTimer = setTimeout(() => {
                        endTimer = null
                        cleanup()
                    }, Math.max(0, delay + 100))
                },
                onError: (err) => {
                    if (!cleaned && !signal.aborted) {
                        console.error('PCM Stream Error', err)
                    }
                    cleanup()
                }
            }, chunkController.signal).catch((err) => {
                if (!cleaned && !signal.aborted) {
                    console.error('PCM Stream Error', err)
                }
                cleanup()
            })
        })
    }

    /**
     * Play audio using Blob (download then play)
     */
    const playWithBlob = (
        tts: TTSEngine,
        text: string,
        msgId: string,
        sessionId: number,
        signal: AbortSignal
    ): Promise<void> => {
        return new Promise(async (resolve) => {
            if (signal.aborted || playbackSessionId !== sessionId) {
                resolve()
                return
            }
            let cleaned = false
            const chunkController = new AbortController()
            const onParentAbort = () => chunkController.abort()
            if (signal.aborted) {
                chunkController.abort()
            } else {
                signal.addEventListener('abort', onParentAbort, { once: true })
            }
            let url: string | null = null
            let audio: HTMLAudioElement | null = null

            const cleanup = () => {
                if (cleaned) return
                cleaned = true

                signal.removeEventListener('abort', onParentAbort)
                chunkController.abort()

                if (audio) {
                    audio.onended = null
                    audio.onerror = null
                    try {
                        audio.pause()
                        audio.removeAttribute('src')
                    } catch { }
                    if (currentAudio.value === audio) {
                        currentAudio.value = null
                    }
                    audio = null
                }

                if (url) {
                    URL.revokeObjectURL(url)
                    url = null
                }

                if (activeCleanup === cleanup) {
                    activeCleanup = null
                }
                resolve()
            }

            activeCleanup = cleanup

            try {
                // Abort if session changed before blob is ready
                if (chunkController.signal.aborted || playbackSessionId !== sessionId) {
                    cleanup()
                    return
                }
                const blob = await tts.ttsPromise(text, chunkController.signal)

                // Double check if we were stopped during fetch
                if (cleaned || chunkController.signal.aborted || currentReadingMsgId.value !== msgId || playbackSessionId !== sessionId) {
                    cleanup()
                    return
                }

                url = URL.createObjectURL(blob)
                audio = new Audio(url)
                // Assign to global currentAudio
                currentAudio.value = audio

                audio.onended = cleanup
                audio.onerror = cleanup

                audio.play().catch(() => {
                    cleanup()
                })
            } catch (e) {
                if (!cleaned && !signal.aborted) {
                    console.error('Blob TTS Error', e)
                }
                cleanup()
            }
        })
    }

    return {
        currentReadingMsgId,
        currentAudio,
        isReading,
        readAloud,
        stopPlayback
    }
}
