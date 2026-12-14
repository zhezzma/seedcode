import { AudioProcessor } from './audioProcessor';
import { useUiSettingsStore } from '../../stores/setting';
import { ASREngine } from './types';
import { FunASRService } from './fun-asr';
import { VoiceGatewayASRService } from './voice-gateway';

export class SpeechRecognitionService {
    private audioProcessor: AudioProcessor;
    private currentEngine: ASREngine | null = null;
    private isRunning: boolean = false;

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

        const store = useUiSettingsStore();

        try {
            // Start Audio capture first so microphone/device errors surface before any remote ASR session is opened.
            await this.audioProcessor.start((pcmData) => {
                if (this.currentEngine && this.isRunning) {
                    this.currentEngine.sendAudio(pcmData);
                }
            });

            this.currentEngine = this.createEngine(store.asrEngine);

            // Start Engine after microphone is ready.
            await this.currentEngine.start(onResult);
            this.isRunning = true;

        } catch (error) {
            console.error('Failed to start speech recognition:', error);
            await this.cleanupPartialStart();
            throw error;
        }
    }

    async stop(): Promise<void> {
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

        if (this.currentEngine) {
            try {
                await this.currentEngine.stop();
            } catch (error) {
                console.error('Error stopping ASR engine:', error);
            }
            this.currentEngine = null;
        }
    }
}
