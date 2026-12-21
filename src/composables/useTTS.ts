/**
 * 音频概念与在此实现中的用法：
 * 
 * 1. PCM (原始数据) -> Gemini TTS 使用
 *    - 最低延迟（实时）。
 *    - 原始音频采样通过 AudioContext 立即播放。
 *    - 实现：playWithPCM
 * 
 * 2. MSE (媒体源扩展) -> Edge TTS 使用
 *    - 低延迟（流式）。
 *    - 压缩音频块（MP3）被送入 SourceBuffer。
 *    - 实现：playWithMSE
 * 
 * 3. Blob (二进制大对象) -> Cloudflare Workers AI TTS / 兜底方案
 *    - 高延迟。
 *    - 播放开始前必须下载完整文件。
 *    - 实现：playWithBlob
 */
import { ref } from 'vue'
import type { BlobTTSEngine, CompressedTTSEngine, PcmTTSEngine, TTSEngine } from '../utils/tts/types'
import { createTTSEngine } from '../utils/tts'
import { decodePcm16LeChunk } from '../utils/tts/pcm.ts'
import { playStreamWithMSE } from '../utils/tts/mse.ts'
import { isEdgeTtsTauriOnlyError } from '../utils/tts/edge-tts.ts'

import { cleanTextForTTS, splitText } from '../utils/textUtils'
import { takeAudioControl, releaseAudioControl } from '../utils/audioManager'
import { isTtsConfigReady, useUiSettingsStore, type EngineConfig, type TTSEngineType } from '../stores/setting'
import { useToast } from './useToast'
import { i18n } from '../i18n'

// Shared state
const currentReadingMsgId = ref<string | null>(null)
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

    closeAudioContext(activeAudioContext)

    currentReadingMsgId.value = null
    releaseAudioControl(stopPlayback)
}

export interface TtsReadAloudOverride {
    engine: TTSEngineType
    config: EngineConfig<TTSEngineType>
    language?: 'zh' | 'en'
    onError?: (message: string) => void
}

/**
 * Read text aloud using the appropriate TTS engine
 */
const readAloud = async (msgId: string, text: string, override?: TtsReadAloudOverride) => {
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

        const store = useUiSettingsStore()
        const engine = override?.engine ?? store.ttsEngine
        const config = override?.config ?? store.currentTtsConfig
        const language = override?.language ?? store.language
        if (!isTtsConfigReady(engine, config)) {
            const msg = i18n.global.t('tts.notConfigured')
            override?.onError?.(msg)
            useToast().error(msg)
            return
        }

        // Take control of audio
        takeAudioControl('TTS', stopPlayback)

        // Increment session ID to invalidate any stale playback
        sessionId = ++playbackSessionId
        abortController = new AbortController()
        activeAbortController = abortController
        currentReadingMsgId.value = msgId

        // Split text if too long
        const chunks = splitText(cleaned)
        const tts: TTSEngine = createTTSEngine(engine, {
            ...config,
            language,
        })

        for (const chunk of chunks) {
            // Check if we were stopped/interrupted during previous chunk
            if (currentReadingMsgId.value !== msgId || playbackSessionId !== sessionId || abortController.signal.aborted) break

            if (tts.streamFormat === 'pcm') {
                if (!sessionAudioContext || sessionAudioContext.state === 'closed') {
                    sessionAudioContext = new AudioContext({ sampleRate: 24000 })
                    activeAudioContext = sessionAudioContext
                }
                await playWithPCM(tts, chunk, msgId, sessionId, abortController.signal, sessionAudioContext)
            } else if (tts.streamFormat === 'blob') {
                await playWithBlob(tts, chunk, msgId, sessionId, abortController.signal)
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
        if (isEdgeTtsTauriOnlyError(error) && (sessionId === -1 || playbackSessionId === sessionId)) {
            const msg = i18n.global.t('tts.edgeTauriOnly')
            override?.onError?.(msg)
            useToast().error(msg)
        } else if ((sessionId === -1 || playbackSessionId === sessionId) && !abortController?.signal.aborted) {
            const message = error instanceof Error ? error.message : String(error)
            override?.onError?.(message)
            useToast().error(message)
        }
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
    tts: CompressedTTSEngine,
    text: string,
    _msgId: string,
    sessionId: number,
    signal: AbortSignal
): Promise<void> => {
    let fatalError: unknown = null
    return playStreamWithMSE(tts, text, signal, {
        isActive: () => playbackSessionId === sessionId,
        onError: (err) => {
            if (!signal.aborted && !fatalError) {
                fatalError = err
            }
        },
        onRegisterCleanup: (cleanup) => {
            activeCleanup = cleanup
        },
        onUnregisterCleanup: (cleanup) => {
            if (activeCleanup === cleanup) {
                activeCleanup = null
            }
        },
    }).then(() => {
        if (fatalError) throw fatalError
    })
}

/**
 * Play raw PCM audio using AudioContext (True Streaming)
 */
const playWithPCM = (
    tts: PcmTTSEngine,
    text: string,
    msgId: string,
    sessionId: number,
    signal: AbortSignal,
    ctx: AudioContext
): Promise<void> => {
    return new Promise((resolve, reject) => {
        if (signal.aborted || playbackSessionId !== sessionId || ctx.state === 'closed') {
            resolve()
            return
        }
        let cleaned = false
        let fatalError: unknown = null
        const chunkController = new AbortController()
        const onParentAbort = () => chunkController.abort()
        if (signal.aborted) {
            chunkController.abort()
        } else {
            signal.addEventListener('abort', onParentAbort, { once: true })
        }
        let nextStartTime = 0
        let pendingByte: number | null = null
        let endTimer: ReturnType<typeof setTimeout> | null = null
        const activeSources = new Set<AudioBufferSourceNode>()

        const cleanup = () => {
            if (cleaned) return
            cleaned = true
            pendingByte = null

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

            if (activeCleanup === cleanup) {
                activeCleanup = null
            }
            if (fatalError) {
                reject(fatalError)
            } else {
                resolve()
            }
        }

        activeCleanup = cleanup

        if (chunkController.signal.aborted || playbackSessionId !== sessionId) {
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
                if (data.length === 0) return

                // 16-bit PCM 每采样 2 字节（little-endian）：委托纯函数对齐奇偶分片并转 Float32
                const decoded = decodePcm16LeChunk(data, pendingByte)
                pendingByte = decoded.pendingByte
                if (decoded.samples.length === 0) return

                const buffer = ctx.createBuffer(1, decoded.samples.length, 24000)
                buffer.getChannelData(0).set(decoded.samples)

                const source = ctx.createBufferSource()
                source.buffer = buffer
                source.connect(ctx.destination)
                activeSources.add(source)
                source.onended = () => {
                    activeSources.delete(source)
                    source.onended = null
                    try {
                        source.disconnect()
                    } catch { }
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
                    fatalError = err
                }
                cleanup()
            }
        }, chunkController.signal).catch((err) => {
            if (!cleaned && !signal.aborted) {
                console.error('PCM Stream Error', err)
                fatalError = err
            }
            cleanup()
        })
    })
}

/**
 * Play audio using Blob (download then play)
 */
const playWithBlob = (
    tts: CompressedTTSEngine | BlobTTSEngine,
    text: string,
    msgId: string,
    sessionId: number,
    signal: AbortSignal
): Promise<void> => {
    return new Promise(async (resolve, reject) => {
        if (signal.aborted || playbackSessionId !== sessionId) {
            resolve()
            return
        }
        let cleaned = false
        let fatalError: unknown = null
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
                audio = null
            }

            if (url) {
                URL.revokeObjectURL(url)
                url = null
            }

            if (activeCleanup === cleanup) {
                activeCleanup = null
            }
            if (fatalError) {
                reject(fatalError)
            } else {
                resolve()
            }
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

            audio.onended = cleanup
            audio.onerror = cleanup

            audio.play().catch(() => {
                cleanup()
            })
        } catch (e) {
            if (isEdgeTtsTauriOnlyError(e)) {
                fatalError = e
            } else if (!cleaned && !signal.aborted) {
                console.error('Blob TTS Error', e)
                fatalError = e
            }
            cleanup()
        }
    })
}

/**
 * Composable for Text-to-Speech functionality
 */
export function useTTS() {
    return {
        currentReadingMsgId,
        readAloud,
        stopPlayback
    }
}
