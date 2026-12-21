export interface ASRStopOptions {
    discardBuffered?: boolean;
}

export interface ASREngine {
    start(
        onResult: (text: string, isFinal: boolean) => void,
        onError?: (error: Error) => void,
    ): Promise<void>;
    sendAudio(pcmData: Int16Array): void | Promise<void>;
    flush?(): Promise<void>;
    cancel?(): Promise<void>;
    stop(options?: ASRStopOptions): Promise<void>;
}
