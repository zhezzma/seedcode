export interface TTSStreamCallbacks {
    onChunk: (data: Uint8Array) => void
    onEnd: () => void
    onError: (err: any) => void
}

export interface PcmTTSEngine {
    readonly streamFormat: 'pcm'

    stream(text: string, callbacks: TTSStreamCallbacks, signal?: AbortSignal): Promise<void>
}

export interface CompressedTTSEngine {
    readonly streamFormat: 'compressed'

    stream(text: string, callbacks: TTSStreamCallbacks, signal?: AbortSignal): Promise<void>

    ttsPromise(text: string, signal?: AbortSignal): Promise<Blob>
}

export interface BlobTTSEngine {
    readonly streamFormat: 'blob'

    ttsPromise(text: string, signal?: AbortSignal): Promise<Blob>
}

export type TTSEngine = PcmTTSEngine | CompressedTTSEngine | BlobTTSEngine
