import { randomUUID } from 'node:crypto'
import { test, expect } from './fixtures'
import type { E2EStack } from './stack'

/**
 * Independent acceptance coverage for messaging crash recovery.
 *
 * Drives the real isolated SeedAgent host (e2e/stack.ts) and the deterministic
 * local model only: a real SIGTERM/restart of the host process, no UI, no mocks
 * and no production data. The UI main flow lives in familiar-messaging.spec.ts.
 *
 * Scenarios:
 *  - default resume: a batch received while the FlushTask sleeps is delivered
 *    exactly once after the process restarts;
 *  - startup.interruptedForegroundTasks === "settle": the sleeping FlushTask is
 *    settled, the uncommitted batch is a bounded unsent tombstone, and retrying
 *    the same requestId opens no new turn;
 *  - a delivered entryId survives a restart unchanged.
 */

type MessagingImage = { url: string; mimeType: string }
type MessagingAttachment = { url: string; name: string; size: number }
type MessagingPending = {
    requestId: string
    text: string
    timestamp: number
    images?: MessagingImage[]
    attachments?: MessagingAttachment[]
    status: 'pending' | 'unsent'
}
type MessagingDelivered = { requestId: string; entryId: string; timestamp: number }
type MessagingSnapshot = {
    revision: number
    pending: MessagingPending[]
    delivered: MessagingDelivered[]
    cancelled: string[]
    withdrawn: string[]
}
type ProjectedMessage = { role: string; content: unknown; entryId?: string }
type MessagesPayload = {
    messages: ProjectedMessage[]
    isStreaming: boolean
    branchId?: number
    leafId?: string | null
    messaging?: MessagingSnapshot
}
type MessagingReceipt = { requestId: string; status: 'pending' | 'delivered' | 'unsent'; entryId?: string }
type Envelope<T> = { ok: boolean; payload: T; error?: string }

const messagesPath = (sessionId: string) => '/api/chat/' + encodeURIComponent(sessionId) + '/messages'
const knownRequests=new WeakMap<E2EStack,Set<string>>()
const familiarEnsurePath = '/api/extensions/familiar/ensure'
const agentPath = (agentId: string) => '/api/agents/' + encodeURIComponent(agentId)

function messageText(content: unknown): string {
    if (typeof content === 'string') return content
    if (Array.isArray(content)) return content
        .filter((block: { type?: string; text?: string } | null) => block?.type === 'text')
        .map(block => block!.text ?? '')
        .join('\n')
    return ''
}

async function api<T>(stack: E2EStack, path: string, method = 'GET', body?: unknown): Promise<T> {
    const response = await stack.request(path, method, body)
    expect(response.ok, method + ' ' + path).toBe(true)
    const envelope = await response.json() as Envelope<T>
    expect(envelope.ok, method + ' ' + path + ' ' + (envelope.error ?? '')).toBe(true)
    return envelope.payload
}

const readMessages = (stack: E2EStack, sessionId: string) => api<MessagesPayload>(stack, messagesPath(sessionId))

async function readMessaging(stack: E2EStack, sessionId: string): Promise<MessagingSnapshot> {
    const query=new URLSearchParams()
    for(const id of knownRequests.get(stack)??[])query.append('messagingRequestIds',id)
    const payload=await api<MessagesPayload>(stack,messagesPath(sessionId)+(query.size?'?'+query:''))
    expect(payload.messaging, 'messaging snapshot must be exposed for a messaging session').toBeDefined()
    return payload.messaging!
}

async function ensureFamiliarSession(stack: E2EStack, name: string): Promise<string> {
    const ensured = await api<{ sessionId: string }>(stack, familiarEnsurePath, 'POST', {
        agentId: stack.agentId,
        name,
    })
    expect(ensured.sessionId).toBeTruthy()
    return ensured.sessionId
}

function sendMessage(stack: E2EStack, sessionId: string, requestId: string, prompt: string): Promise<MessagingReceipt> {
    let ids=knownRequests.get(stack)
    if(!ids){ids=new Set();knownRequests.set(stack,ids)}
    ids.add(requestId)
    return api<MessagingReceipt>(stack, messagesPath(sessionId), 'POST', { requestId, prompt })
}

function userMessages(payload: MessagesPayload, text: string): ProjectedMessage[] {
    return payload.messages.filter(message => message.role === 'user' && messageText(message.content).includes(text))
}

function modelCallsFor(stack: E2EStack, text: string): number {
    return stack.modelCalls.filter(call => call.stream && call.prompt.includes(text)).length
}

async function waitForStreaming(stack: E2EStack, sessionId: string, timeout = 30_000): Promise<void> {
    await expect.poll(async () => (await readMessages(stack, sessionId)).isStreaming, { timeout }).toBe(true)
}

async function waitForPending(stack: E2EStack, sessionId: string, requestId: string, timeout = 30_000): Promise<void> {
    await expect.poll(async () => (await readMessaging(stack, sessionId)).pending.some(item => item.requestId === requestId), { timeout }).toBe(true)
}

async function waitForDelivered(stack: E2EStack, sessionId: string, requestId: string, timeout = 60_000): Promise<void> {
    await expect.poll(async () => (await readMessaging(stack, sessionId)).delivered.some(item => item.requestId === requestId), { timeout }).toBe(true)
}

/**
 * Start a long foreground run, then receive a message while the FlushTask sleeps.
 * The batch must still be pending immediately before the restart: the FlushTask
 * only sleeps while the foreground run is busy, so this pins the sleep window.
 */
async function receiveDuringSleep(stack: E2EStack, sessionId: string, holdPrompt: string, pendingPrompt: string) {
    const holdRequestId = 'e2e-messaging-recovery-hold-' + randomUUID()
    const pendingRequestId = 'e2e-messaging-recovery-pending-' + randomUUID()
    await sendMessage(stack, sessionId, holdRequestId, holdPrompt)
    await waitForStreaming(stack, sessionId)
    await sendMessage(stack, sessionId, pendingRequestId, pendingPrompt)
    await waitForPending(stack, sessionId, pendingRequestId)
    const before = await readMessaging(stack, sessionId)
    expect(before.pending.some(item => item.requestId === pendingRequestId)).toBe(true)
    expect(before.delivered.some(item => item.requestId === pendingRequestId)).toBe(false)
    return { holdRequestId, pendingRequestId }
}

test.describe('messaging recovery', () => {
    test('default resume delivers a batch received during sleep exactly once across restart', async ({ stack }) => {
        test.setTimeout(180_000)
        const sessionId = await ensureFamiliarSession(stack, 'E2E messaging resume')
        const holdPrompt = 'E2E MEDIA QUEUE HOLD messaging recovery resume'
        const pendingPrompt = 'E2E MESSAGING RECOVERY RESUME PENDING'
        const { pendingRequestId } = await receiveDuringSleep(stack, sessionId, holdPrompt, pendingPrompt)

        await stack.restart()

        await waitForDelivered(stack, sessionId, pendingRequestId)
        const snapshot = await readMessaging(stack, sessionId)
        const delivered = snapshot.delivered.filter(item => item.requestId === pendingRequestId)
        expect(delivered).toHaveLength(1)
        expect(delivered[0]!.entryId).toBeTruthy()

        const payload = await readMessages(stack, sessionId)
        expect(userMessages(payload, pendingPrompt)).toHaveLength(1)
        expect(userMessages(payload, holdPrompt)).toHaveLength(1)
        expect(userMessages(payload, pendingPrompt)[0]!.entryId).toBe(delivered[0]!.entryId)
        // Exactly one model round carries the recovered batch; no replay.
        expect(modelCallsFor(stack, pendingPrompt)).toBe(1)
    })

    test('settle keeps an uncommitted batch unsent after restart; only explicit new-id retry delivers', async ({ stack, page }) => {
        test.setTimeout(180_000)
        // The policy is read when the restarted process first opens the agent.
        await api(stack, agentPath(stack.agentId), 'PATCH', {
            startup: { interruptedForegroundTasks: 'settle' },
        })
        const sessionId = await ensureFamiliarSession(stack, 'E2E messaging settle')
        const holdPrompt = 'E2E MEDIA QUEUE HOLD messaging recovery settle'
        const pendingPrompt = 'E2E MESSAGING RECOVERY SETTLE PENDING'
        const { pendingRequestId } = await receiveDuringSleep(stack, sessionId, holdPrompt, pendingPrompt)

        await stack.restart()

        // Settle aborts the sleeping FlushTask; the uncommitted batch is a bounded
        // unsent tombstone, never replayed into a new model round.
        await expect.poll(async () => {
            const snapshot = await readMessaging(stack, sessionId)
            return snapshot.pending.find(item => item.requestId === pendingRequestId)?.status === 'unsent'
        }, { timeout: 60_000 }).toBe(true)
        const settled = await readMessaging(stack, sessionId)
        expect(settled.delivered.some(item => item.requestId === pendingRequestId)).toBe(false)
        expect(userMessages(await readMessages(stack, sessionId), pendingPrompt)).toHaveLength(0)
        expect(modelCallsFor(stack, pendingPrompt)).toBe(0)

        // Same requestId + same content returns the original unsent receipt.
        const retry = await sendMessage(stack, sessionId, pendingRequestId, pendingPrompt)
        expect(retry.requestId).toBe(pendingRequestId)
        expect(retry.status).toBe('unsent')
        const afterRetry = await readMessaging(stack, sessionId)
        expect(afterRetry.pending.filter(item => item.requestId === pendingRequestId)).toHaveLength(1)
        expect(afterRetry.delivered.some(item => item.requestId === pendingRequestId)).toBe(false)
        expect(userMessages(await readMessages(stack, sessionId), pendingPrompt)).toHaveLength(0)
        expect(modelCallsFor(stack, pendingPrompt)).toBe(0)

        // Reopening the actual client exposes the durable unsent bubble and its explicit retry.
        await stack.open(page,'/chat/'+encodeURIComponent(sessionId))
        const bubble=page.locator('.chat-end').filter({hasText:pendingPrompt})
        await expect(bubble).toHaveCount(1)
        const retryResponse=page.waitForResponse(r=>r.request().method()==='POST'&&r.url().endsWith('/messages'))
        await bubble.getByTestId('messaging-retry').click()
        const newBody=(await retryResponse).request().postDataJSON()
        expect(newBody.retryOf).toBe(pendingRequestId)
        expect(newBody.requestId).not.toBe(pendingRequestId)
        knownRequests.get(stack)!.add(newBody.requestId)
        await waitForDelivered(stack,sessionId,newBody.requestId)
        const afterExplicit=await readMessaging(stack,sessionId)
        expect(afterExplicit.cancelled).toContain(pendingRequestId)
        expect(afterExplicit.pending.some(item=>item.requestId===pendingRequestId)).toBe(false)
        expect(userMessages(await readMessages(stack,sessionId),pendingPrompt)).toHaveLength(1)
        await expect(bubble).toHaveCount(1)
    })

    test('a delivered entryId survives a restart and reopen unchanged', async ({ stack }) => {
        test.setTimeout(180_000)
        const sessionId = await ensureFamiliarSession(stack, 'E2E messaging entryId')
        const prompt = 'E2E MESSAGING RECOVERY ENTRY ID'
        const requestId = 'e2e-messaging-recovery-entryid-' + randomUUID()
        await sendMessage(stack, sessionId, requestId, prompt)
        await waitForDelivered(stack, sessionId, requestId)
        const before = await readMessaging(stack, sessionId)
        const delivered = before.delivered.find(item => item.requestId === requestId)
        expect(delivered?.entryId).toBeTruthy()
        const beforeMessage = userMessages(await readMessages(stack, sessionId), prompt)[0]
        expect(beforeMessage?.entryId).toBe(delivered!.entryId)

        await stack.restart()

        await waitForDelivered(stack, sessionId, requestId)
        const after = await readMessaging(stack, sessionId)
        expect(after.delivered.find(item => item.requestId === requestId)?.entryId).toBe(delivered!.entryId)
        const afterMessage = userMessages(await readMessages(stack, sessionId), prompt)[0]
        expect(afterMessage?.entryId).toBe(delivered!.entryId)
    })
})
