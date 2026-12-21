import { AudioProcessor, computePcmRms } from './audioProcessor.ts';
import type { ASREngine, ASRStopOptions } from './types.ts';
import { CloudflareASRService } from './cloudflare-asr.ts';

export interface AsrSelection {
    engine: string;
    config: { baseUrl: string; accountId?: string; token: string; model: string; language?: 'zh' | 'en' };
}

export class SpeechRecognitionService {
    private audioProcessor: AudioProcessor;
    private currentEngine: ASREngine | null = null;
    private stoppingEngine: ASREngine | null = null;
    private isStarting: boolean = false;
    private isRunning: boolean = false;
    private startSeq: number = 0;
    private readonly getAsrSelection: () => AsrSelection;

    constructor(getAsrSelection: () => AsrSelection) {
        this.audioProcessor = new AudioProcessor();
        this.getAsrSelection = getAsrSelection;
    }

    private createEngine(
        engineType: string | null | undefined,
        config: AsrSelection['config'],
    ): ASREngine {
        if (engineType && engineType !== 'cloudflare') {
            console.warn(`Unknown ASR engine: ${engineType}, defaulting to Cloudflare Workers AI`);
        }
        return new CloudflareASRService(config);
    }

    /**
     * Start speech recognition (mic + ASR together)
     */
    async start(
        onResult: (text: string, isFinal: boolean) => void,
        onError?: (error: Error) => void,
        onAudioLevel?: (rms: number) => void,
    ): Promise<void> {
        if (this.isRunning || this.isStarting) {
            console.warn('Speech recognition is already running or starting.');
            return;
        }

        const seq = ++this.startSeq;
        this.isStarting = true;

        try {
            // Start Audio capture first so microphone/device errors surface before any remote ASR session is opened.
            await this.audioProcessor.start((pcmData) => {
                if (this.currentEngine && this.isRunning) {
                    if (onAudioLevel) {
                        onAudioLevel(computePcmRms(pcmData));
                    }
                    this.currentEngine.sendAudio(pcmData);
                }
            });

            if (this.startSeq !== seq) {
                return;
            }

            const selection = this.getAsrSelection();
            const engine = this.createEngine(selection.engine, selection.config);
            this.currentEngine = engine;

            // Start Engine after microphone is ready.
            const runtimeErrorHandler = (error: Error) => {
                if (this.startSeq !== seq) {
                    return;
                }
                if (this.currentEngine === engine) {
                    void this.cancel();
                }
                onError?.(error);
            };
            await engine.start(onResult, runtimeErrorHandler);
            if (this.startSeq !== seq || this.currentEngine !== engine) {
                return;
            }
            this.isRunning = true;

        } catch (error) {
            if (this.startSeq !== seq) {
                return;
            }
            console.error('Failed to start speech recognition:', error);
            this.isRunning = false;
            await this.cleanupResources();
            throw error;
        } finally {
            if (this.startSeq === seq) {
                this.isStarting = false;
            }
        }
    }

    async flush(): Promise<void> {
        if (!this.isRunning || !this.currentEngine?.flush) {
            return;
        }
        await this.currentEngine.flush();
    }

    async cancel(): Promise<void> {
        this.startSeq++;
        this.isStarting = false;
        this.isRunning = false;
        this.audioProcessor.stop();

        const engines: ASREngine[] = [];
        if (this.currentEngine) {
            engines.push(this.currentEngine);
            this.currentEngine = null;
        }
        if (this.stoppingEngine && !engines.includes(this.stoppingEngine)) {
            engines.push(this.stoppingEngine);
            this.stoppingEngine = null;
        }

        for (const engine of engines) {
            try {
                if (engine.cancel) {
                    await engine.cancel();
                } else {
                    await engine.stop({ discardBuffered: true });
                }
            } catch (error) {
                console.error('Error cancelling ASR engine:', error);
            }
        }
    }

    async stop(options?: ASRStopOptions): Promise<void> {
        if (!this.isRunning && !this.isStarting && !this.currentEngine) return;

        const wasStarting = this.isStarting;
        this.isStarting = false;
        this.isRunning = false;
        if (wasStarting) {
            this.startSeq++;
        }
        await this.cleanupResources(options);
    }

    private async cleanupResources(options?: ASRStopOptions): Promise<void> {
        this.audioProcessor.stop();

        const engine = this.currentEngine;
        this.currentEngine = null;
        if (engine) {
            this.stoppingEngine = engine;
            try {
                await engine.stop(options);
            } catch (error) {
                console.error('Error stopping ASR engine:', error);
            } finally {
                if (this.stoppingEngine === engine) {
                    this.stoppingEngine = null;
                }
            }
        }
    }
}
