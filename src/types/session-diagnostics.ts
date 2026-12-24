/** Content-free projection of the docked branch; no prompts, messages or raw task records. */
export interface SessionDiagnostics {
    sampledAt: number
    branchId: number
    active: boolean
    runActive: boolean
    runTurns: number | null
    compactionCount: number
    retry: { attempt: number; from: number; at: number } | null
    deferredPollAt: number | null
    failureReason: 'model_error' | 'no_model' | 'aborted' | 'reset' | 'faulted' | 'orphaned' | 'interrupted' | 'restart_limit' | 'nothing_to_answer' | 'turn_limit' | null
    compactionFailure: 'manual' | 'threshold' | 'overflow' | null
    queue: { steer: number; followUp: number; write: number }
    model: { provider: string; modelId: string; thinkingLevel: string } | null
    tools: string[]
    deferredToolCount: number
    modelUsage: { input: number; output: number; cacheRead: number; cacheWrite: number; cost: number }
    tasks: Array<{ id: number; kind: string; status: 'running' | 'pending' | 'waiting' | 'sleeping' | 'completing'; background: boolean; abortRequested: boolean; restarts: number; wakeAt?: number; waitingCount?: number }>
    truncated: boolean
}
