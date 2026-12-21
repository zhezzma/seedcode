
const TARGET_SAMPLE_RATE = 16000

export const VOICE_ACTIVITY_RMS_THRESHOLD = 0.015

/**
 * 计算 16-bit signed PCM 分片的归一化均方根音量（0 ~ 1）。
 */
export function computePcmRms(pcmData: Int16Array): number {
    if (pcmData.length === 0) {
        return 0
    }
    let sumSq = 0
    for (let i = 0; i < pcmData.length; i++) {
        const sample = pcmData[i] / 0x8000
        sumSq += sample * sample
    }
    return Math.sqrt(sumSq / pcmData.length)
}

/**
 * 将任意采样率的 Float32 PCM 线性重采样为 16kHz 并量化为 16-bit signed PCM。
 * 当 inputSampleRate === 16000 时直接零重采样量化。
 */
export function downsampleTo16kPcm(input: Float32Array, inputSampleRate: number): Int16Array {
    if (input.length === 0) {
        return new Int16Array(0)
    }

    if (!Number.isFinite(inputSampleRate) || inputSampleRate <= 0 || inputSampleRate === TARGET_SAMPLE_RATE) {
        const output = new Int16Array(input.length)
        for (let i = 0; i < input.length; i++) {
            const s = Math.max(-1, Math.min(1, input[i]))
            output[i] = s < 0 ? s * 0x8000 : s * 0x7FFF
        }
        return output
    }

    const ratio = inputSampleRate / TARGET_SAMPLE_RATE
    const outputLength = Math.max(1, Math.round(input.length / ratio))
    const output = new Int16Array(outputLength)
    const lastInputIdx = input.length - 1

    for (let i = 0; i < outputLength; i++) {
        const pos = i * ratio
        const idx = Math.floor(pos)
        const frac = pos - idx
        const s0 = input[Math.min(idx, lastInputIdx)]
        const s1 = input[Math.min(idx + 1, lastInputIdx)]
        const interpolated = s0 + (s1 - s0) * frac
        const clamped = Math.max(-1, Math.min(1, interpolated))
        output[i] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7FFF
    }

    return output
}

export class AudioProcessor {
    private context: AudioContext | null = null;
    private mediaStream: MediaStream | null = null;
    private processor: ScriptProcessorNode | null = null;
    private input: MediaStreamAudioSourceNode | null = null;
    private startSeq: number = 0;

    async start(onData: (data: Int16Array) => void) {
        // 先释放旧资源并推进代数，避免并发重入或未停旧会话覆写 mediaStream/AudioContext 导致麦克风常亮泄漏
        this.stop();
        const seq = ++this.startSeq;

        try {
            // 1. Get microphone stream
            const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
            if (this.startSeq !== seq) {
                stream.getTracks().forEach(track => track.stop());
                return;
            }
            this.mediaStream = stream;

            // 2. Create AudioContext (prefer 16kHz; fall back to linear downsampling when hardware ignores request)
            const context = new AudioContext({
                sampleRate: TARGET_SAMPLE_RATE,
            });
            if (this.startSeq !== seq) {
                try {
                    void context.close().catch(() => {});
                } catch { }
                return;
            }
            this.context = context;

            const actualSampleRate = context.sampleRate;
            if (actualSampleRate !== TARGET_SAMPLE_RATE) {
                console.warn(`AudioContext sampleRate is ${actualSampleRate}, downsampling linearly to ${TARGET_SAMPLE_RATE}Hz.`);
            }

            this.input = context.createMediaStreamSource(stream);

            // 保留 ScriptProcessorNode 以兼容非 HTTPS / 旧 WebView 环境（AudioWorklet 强依赖 SecureContext）
            // 2048 samples @ 16kHz = ~128ms
            const bufferSize = 2048;
            this.processor = context.createScriptProcessor(bufferSize, 1, 1);

            this.processor.onaudioprocess = (e) => {
                const inputData = e.inputBuffer.getChannelData(0);
                const pcmData = downsampleTo16kPcm(inputData, actualSampleRate);
                onData(pcmData);
            };

            this.input.connect(this.processor);
            this.processor.connect(context.destination); // Needed for processing to happen in some browsers

        } catch (error) {
            if (this.startSeq === seq) {
                console.error('Failed to start audio recording:', error);
                this.stop();
            }
            throw error;
        }
    }

    stop() {
        this.startSeq++;
        if (this.processor) {
            this.processor.disconnect();
            this.processor.onaudioprocess = null;
            this.processor = null;
        }
        if (this.input) {
            this.input.disconnect();
            this.input = null;
        }
        if (this.mediaStream) {
            this.mediaStream.getTracks().forEach(track => track.stop());
            this.mediaStream = null;
        }
        if (this.context) {
            try {
                void this.context.close().catch(() => {});
            } catch { }
            this.context = null;
        }
    }
}
