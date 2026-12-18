import type { ASREngine } from './types.ts';
import { createRuntimeId } from '../runtime-id.ts';
// UUID generation — replaced ~openclaw import with runtime-safe helper
const generateUUID = () => createRuntimeId('asr');
import { useUiSettingsStore } from '../../stores/setting.ts';
import { isTauri } from '../environment.ts';

export const FUN_ASR_MAX_PENDING_AUDIO_CHUNKS = 8;
const FINISH_FLUSH_TIMEOUT_MS = 500;

interface TauriWebSocketConnection {
    send(message: string | number[]): Promise<void>;
    addListener(cb: (msg: any) => void): () => void;
    disconnect(): Promise<void>;
}

export class FunASRService implements ASREngine {
    private ws: TauriWebSocketConnection | null = null;
    private isConnecting: boolean = false;
    private isConnected: boolean = false;
    private isStopping: boolean = false;
    private startupCompleted: boolean = false;
    private startupError: Error | null = null;
    private sessionSeq: number = 0;
    private taskId: string = '';
    private unlisten: (() => void) | null = null;
    private stopTimer: ReturnType<typeof setTimeout> | null = null;
    private audioQueue: Uint8Array[] = [];
    private isFlushingAudio: boolean = false;
    private flushPromise: Promise<void> | null = null;

    // 简单的结果状态管理
    private sessionTranscript: string = '';
    private currentSentenceText: string = '';
    // 当前句子的开始时间，用来区分是否是新句子
    // DashScope 返回的 sentence.begin_time
    private currentSentenceBeginTime: number = -1;

    private onResultCallback: ((text: string, isFinal: boolean) => void) | null = null;
    private onErrorCallback: ((error: Error) => void) | null = null;

    // 北京地域 URL
    private static readonly URL = 'wss://dashscope.aliyuncs.com/api-ws/v1/inference/';

    private getApiKey(): string {
        const store = useUiSettingsStore();
        return store.getAsrConfig('fun-asr').token;
    }

    private getModel(): string {
        const store = useUiSettingsStore();
        return store.getAsrConfig('fun-asr').model || 'fun-asr-realtime';
    }

    async _connectWebSocket(apiKey: string): Promise<TauriWebSocketConnection> {
        if (!isTauri()) {
            throw new Error('FunASR is only supported in the Tauri desktop/mobile app because browsers block custom WebSocket headers.');
        }

        const { default: TauriWebSocket } = await import('@tauri-apps/plugin-websocket');
        return TauriWebSocket.connect(FunASRService.URL, {
            headers: {
                Authorization: `bearer ${apiKey}`
            }
        });
    }

    async start(
        onResult: (text: string, isFinal: boolean) => void,
        onError?: (error: Error) => void,
    ): Promise<void> {
        if (this.stopTimer) {
            this.cleanup();
        }

        if (this.isConnecting || this.isConnected) {
            console.warn('FunASR is already running.');
            return;
        }

        const apiKey = this.getApiKey();

        if (!apiKey) {
            throw new Error('API Key is missing. Please configure it in settings.');
        }

        const seq = ++this.sessionSeq;
        this.isConnecting = true;
        this.isStopping = false;
        this.startupCompleted = false;
        this.startupError = null;
        this.audioQueue = [];
        this.isFlushingAudio = false;
        this.flushPromise = null;
        this.onResultCallback = onResult;
        this.onErrorCallback = onError ?? null;
        this.taskId = generateUUID().replace(/-/g, '').slice(0, 32);

        // Reset state
        this.sessionTranscript = '';
        this.currentSentenceText = '';
        this.currentSentenceBeginTime = -1;

        try {
            console.log('Connecting to Aliyun ASR via Tauri WebSocket...');

            // 使用 Tauri WebSocket 插件连接，支持自定义 Headers
            const ws = await this._connectWebSocket(apiKey);

            // 建连期间若已调用 stop() 或被新会话取代，落地即断开，防止僵尸连接泄漏
            if (this.sessionSeq !== seq || !this.isConnecting) {
                try {
                    await ws.disconnect();
                } catch (e) {
                    console.warn('Error disconnecting aborted FunASR websocket:', e);
                }
                return;
            }

            this.ws = ws;
            this.unlisten = ws.addListener((msg: any) => {
                if (this.sessionSeq !== seq) return;

                if (msg.type === 'Text') {
                    try {
                        const message = JSON.parse(msg.data as string);
                        this.handleMessage(message);
                    } catch (e) {
                        console.error('Failed to parse message:', e);
                    }
                } else if (msg.type === 'Close') {
                    console.log('WebSocket closed:', msg.data);
                    this.cleanup();
                }
            });

            this.isConnecting = false;
            this.isConnected = true;
            console.log('Connected to Aliyun ASR');
            await this.sendRunTask();

            if (this.startupError) {
                throw this.startupError;
            }
            if (this.sessionSeq !== seq || !this.isConnected || this.ws !== ws) {
                return;
            }

            this.startupCompleted = true;

        } catch (error) {
            if (this.startupError) {
                const startupErr = this.startupError
                this.startupError = null
                throw startupErr
            }
            if (this.sessionSeq !== seq) {
                return;
            }
            console.error('Failed to connect to WebSocket:', error);
            this.cleanup();
            throw error;
        }
    }

    async sendAudio(pcmData: Int16Array): Promise<void> {
        if (!this.ws || !this.isConnected || this.isStopping) {
            return;
        }

        // 拷贝紧凑字节快照入有界队列，延迟到真正发送时再转换 number[]，避免慢网下并发 IPC 无限堆积
        const bytes = new Uint8Array(pcmData.buffer, pcmData.byteOffset, pcmData.byteLength).slice();

        if (this.audioQueue.length >= FUN_ASR_MAX_PENDING_AUDIO_CHUNKS) {
            this.audioQueue.shift();
        }
        this.audioQueue.push(bytes);

        await this.flushAudioQueue();
    }

    private flushAudioQueue(): Promise<void> {
        if (this.isFlushingAudio) {
            return this.flushPromise ?? Promise.resolve();
        }

        const seq = this.sessionSeq;
        this.isFlushingAudio = true;

        // 声明与赋值分离：finally 里要拿 promise 自身做身份比较（只清掉自己的 flushPromise）。
        // const 自引用过不了 TS2454，且在「循环体未经历 await 就退出 → finally 同步执行」时会撞 TDZ；
        // 用 ! 断言放行闭包内的读取——该极端路径下读到的是 undefined，身份比较为 false，无害
        let promise!: Promise<void>;
        promise = (async () => {
            try {
                while (
                    this.audioQueue.length > 0
                    && this.ws
                    && this.isConnected
                    && !this.isStopping
                    && this.sessionSeq === seq
                ) {
                    const chunk = this.audioQueue.shift()!;
                    const ws = this.ws;
                    try {
                        await ws.send(Array.from(chunk));
                    } catch (e) {
                        console.error('Failed to send audio data:', e);
                    }
                }
            } finally {
                if (this.sessionSeq === seq) {
                    this.isFlushingAudio = false;
                }
                if (this.flushPromise === promise) {
                    this.flushPromise = null;
                }
            }
        })();

        this.flushPromise = promise;
        return promise;
    }

    async stop(): Promise<void> {
        if (this.isStopping) {
            return;
        }

        if (this.isConnecting) {
            this.cleanup();
            return;
        }

        if (!this.isConnected) {
            this.cleanup();
            return;
        }

        const seq = this.sessionSeq;
        const ws = this.ws;
        this.isStopping = true;
        this.audioQueue = [];

        const inFlightFlush = this.flushPromise;
        if (inFlightFlush) {
            let flushTimeoutId: ReturnType<typeof setTimeout> | null = null;
            try {
                await Promise.race([
                    inFlightFlush,
                    new Promise<void>((resolve) => {
                        flushTimeoutId = setTimeout(resolve, FINISH_FLUSH_TIMEOUT_MS);
                    }),
                ]);
            } finally {
                if (flushTimeoutId) {
                    clearTimeout(flushTimeoutId);
                }
            }
        }

        if (this.sessionSeq !== seq || !this.isConnected || this.ws !== ws) return;

        if (ws) {
            const finishTaskMessage = {
                header: {
                    action: 'finish-task',
                    task_id: this.taskId,
                    streaming: 'duplex'
                },
                payload: {
                    input: {}
                }
            };
            try {
                await ws.send(JSON.stringify(finishTaskMessage));
            } catch (e) {
                console.error('Error sending finish-task:', e);
            }
        }

        // 跨 await 保护：等待期间若已 cleanup 或已被新 start() 建立新连接，绝不误杀
        if (this.sessionSeq !== seq || !this.isConnected || this.ws !== ws) return;

        // 短暂延迟后完全断开
        this.clearStopTimer();
        this.stopTimer = setTimeout(() => {
            this.stopTimer = null;
            if (this.sessionSeq === seq) {
                this.cleanup();
            }
        }, 1000);
    }

    private clearStopTimer() {
        if (this.stopTimer) {
            clearTimeout(this.stopTimer);
            this.stopTimer = null;
        }
    }

    private cleanup() {
        this.sessionSeq++;
        this.clearStopTimer();
        this.audioQueue = [];
        this.isFlushingAudio = false;
        this.flushPromise = null;
        this.isStopping = false;
        this.isConnecting = false;
        this.isConnected = false;
        this.startupCompleted = false;

        if (this.unlisten) {
            try {
                this.unlisten();
            } catch (e) {
                console.warn('Error removing websocket listener:', e);
            }
            this.unlisten = null;
        }
        if (this.ws) {
            const conn = this.ws;
            this.ws = null;
            try {
                Promise.resolve(conn.disconnect()).catch((e) => {
                    console.warn('Error disconnecting websocket:', e);
                });
            } catch (e) {
                console.warn('Error disconnecting websocket:', e);
            }
        }
        this.onResultCallback = null;
        this.onErrorCallback = null;
    }

    private handleMessage(message: any) {
        if (!message || !message.header) return;

        switch (message.header.event) {
            case 'task-started':
                console.log('Task started');
                break;
            case 'result-generated':
                const sentence = message.payload?.output?.sentence;
                if (!sentence) return;

                const text = sentence.text;
                const beginTime = sentence.begin_time;
                // DashScope sends cumulative text for current sentence usually? 
                // Wait, logic from before:
                // "如果 beginTime 变了，说明是新的一句"

                if (this.onResultCallback) {
                    // Check if new sentence started
                    if (this.currentSentenceBeginTime !== -1 && this.currentSentenceBeginTime !== beginTime) {
                        // Previous sentence finished. Append to transcript.
                        this.sessionTranscript += (this.sessionTranscript ? ' ' : '') + this.currentSentenceText;
                        this.currentSentenceText = text;
                        this.currentSentenceBeginTime = beginTime;
                    } else {
                        // Same sentence updating or first sentence
                        this.currentSentenceText = text;
                        if (this.currentSentenceBeginTime === -1) {
                            this.currentSentenceBeginTime = beginTime;
                        }
                    }

                    // Assemble full text
                    const fullText = this.sessionTranscript + (this.sessionTranscript ? ' ' : '') + this.currentSentenceText;
                    this.onResultCallback(fullText, false);
                }
                break;
            case 'task-finished':
                console.log('Task finished');
                this.cleanup();
                break;
            case 'task-failed': {
                const errorMsg = message.header.error_message || 'Unknown error';
                console.error('Task failed:', errorMsg);
                const err = new Error(`ASR Task Failed: ${errorMsg}`);
                if (!this.startupCompleted) {
                    this.startupError = err;
                    this.cleanup();
                    return;
                }
                const onError = this.onErrorCallback;
                this.cleanup();
                onError?.(err);
                break;
            }
            default:
                // console.log('Unhandled event:', message.header.event);
                break;
        }
    }

    private async sendRunTask() {
        if (!this.ws) return;

        const runTaskMessage = {
            header: {
                action: 'run-task',
                task_id: this.taskId,
                streaming: 'duplex'
            },
            payload: {
                task_group: 'audio',
                task: 'asr',
                function: 'recognition',
                model: this.getModel(),
                parameters: {
                    sample_rate: 16000,
                    format: 'pcm'
                },
                input: {}
            }
        };

        await this.ws.send(JSON.stringify(runTaskMessage));
    }
}
