import { AudioProcessor } from './audioProcessor.ts';
import { useUiSettingsStore } from '../../stores/setting.ts';
import type { ASREngine } from './types.ts';
import { FunASRService } from './fun-asr.ts';
import { VoiceGatewayASRService } from './voice-gateway.ts';

export class SpeechRecognitionService {
    private audioProcessor: AudioProcessor;
    private currentEngine: ASREngine | null = null;
    private isRunning: boolean = false;
    private startSeq: number = 0;

    static resolveEngineType(engineType: string | null | undefined): 'fun-asr' | 'voice-gateway' {
        if (engineType === 'voice-gateway') {
            return 'voice-gateway';
        }

        if (engineType && engineType !== 'fun-asr') {
            console.warn(`Unknown ASR engine: ${engineType}, defaulting to FunASR`);
        }

        return 'fun-asr';
    }

    constructor() {
        this.audioProcessor = new AudioProcessor();
    }

    private createEngine(engineType: string | null | undefined): ASREngine {
        switch (SpeechRecognitionService.resolveEngineType(engineType)) {
            case 'voice-gateway':
                return new VoiceGatewayASRService();
            case 'fun-asr':
            default:
                return new FunASRService();
        }
    }

    /**
     * Start speech recognition (mic + ASR together)
     */
    async start(onResult: (text: string, isFinal: boolean) => void): Promise<void> {
        if (this.isRunning) {
            console.warn('Speech recognition is already running.');
            return;
        }

        const seq = ++this.startSeq;
        const store = useUiSettingsStore();

        try {
            // Start Audio capture first so microphone/device errors surface before any remote ASR session is opened.
            await this.audioProcessor.start((pcmData) => {
                if (this.currentEngine && this.isRunning) {
                    this.currentEngine.sendAudio(pcmData);
                }
            });

            if (this.startSeq !== seq) {
                this.audioProcessor.stop();
                return;
            }

            const engine = this.createEngine(store.asrEngine);
            this.currentEngine = engine;

            // Start Engine after microphone is ready.
            await engine.start(onResult);
            if (this.startSeq !== seq || this.currentEngine !== engine) {
                return;
            }
            this.isRunning = true;

        } catch (error) {
            if (this.startSeq !== seq) {
                return;
            }
            console.error('Failed to start speech recognition:', error);
            await this.cleanupPartialStart();
            throw error;
        }
    }

    async stop(): Promise<void> {
        this.startSeq++;
        if (!this.isRunning && !this.currentEngine) return;

        this.isRunning = false;
        await this.cleanupResources();
    }

    private async cleanupPartialStart(): Promise<void> {
        this.isRunning = false;
        await this.cleanupResources();
    }

    private async cleanupResources(): Promise<void> {
        this.audioProcessor.stop();

        const engine = this.currentEngine;
        this.currentEngine = null;
        if (engine) {
            try {
                await engine.stop();
            } catch (error) {
                console.error('Error stopping ASR engine:', error);
            }
        }
    }
}
