import type { Page } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, expect } from './fixtures'
import type { E2EStack } from './stack'

/**
 * Real-browser coverage for the opt-in messaging session capability.
 *
 * Every case drives the existing Familiar native conversation, the real SeedAgent
 * host and the deterministic local OpenAI-compatible model registered by
 * e2e/stack.ts. Nothing is mocked: receipts, snapshots and history reads below are
 * the real HTTP responses from the isolated host, and every send/stop/refresh is a
 * real user interaction in Chromium/Edge. The suite runs unchanged for the desktop
 * (1440x900) and mobile (390x844, touch) projects.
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

const composer = (page: Page) => page.locator('textarea:visible:not([readonly])')
const sendButton = (page: Page) => composer(page).locator('..').locator('button.btn-primary')
const userBubbles = (page: Page) => page.locator('.chat-end')
const messagesPath = (sessionId: string) => '/api/chat/' + encodeURIComponent(sessionId) + '/messages'
const knownRequests = new WeakMap<E2EStack, Set<string>>()
function rememberRequest(stack: E2EStack, id: string) {
    let ids=knownRequests.get(stack)
    if(!ids){ids=new Set();knownRequests.set(stack,ids)}
    ids.add(id)
}
function receiptPath(stack:E2EStack,sessionId:string){
    const query=new URLSearchParams()
    for(const id of knownRequests.get(stack)??[])query.append('messagingRequestIds',id)
    return messagesPath(sessionId)+(query.size?'?'+query:'')
}
const sessionIdFromPage = (page: Page) => decodeURIComponent(new URL(page.url()).pathname.split('/chat/')[1] || '')

function messageText(content: unknown): string {
    if (typeof content === 'string') return content
    if (Array.isArray(content)) return content
        .filter((block: { type?: string; text?: string } | null) => block?.type === 'text')
        .map(block => block!.text ?? '')
        .join('\n')
    return ''
}

function imageBlocks(content: unknown): Array<{ type: string; url?: string; mimeType?: string }> {
    return Array.isArray(content) ? content.filter((block: { type?: string } | null) => block?.type === 'image') : []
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
    const payload = await api<MessagesPayload>(stack, receiptPath(stack,sessionId))
    expect(payload.messaging, 'messaging snapshot must be exposed for a messaging session').toBeDefined()
    return payload.messaging!
}

async function openFamiliar(page: Page, stack: E2EStack): Promise<string> {
    page.on('request',request=>{
        if(request.method()==='POST'&&/\/api\/chat\/[^/]+\/messages$/.test(new URL(request.url()).pathname)){
            const id=request.postDataJSON()?.requestId
            if(typeof id==='string')rememberRequest(stack,id)
        }
    })
    await stack.open(page)
    const sidebar = page.getByLabel('Open sidebar', { exact: true })
    if (await sidebar.isVisible()) await sidebar.click()
    await page.getByRole('button', { name: 'Familiar', exact: true }).click()
    await page.getByRole('combobox', { name: 'Bind Host Agent' }).selectOption(stack.agentId)
    await page.getByRole('button', { name: 'Start Talking', exact: true }).click()
    await expect(page.getByRole('button', { name: 'Open Familiar panel' })).toBeVisible()
    await expect(page).toHaveURL(/\/chat\/[^/?]+/)
    return sessionIdFromPage(page)
}

async function fillComposer(page: Page, text: string): Promise<void> {
    const input = composer(page)
    await expect(input).toBeEditable()
    await input.fill(text)
}

async function clickSend(page: Page): Promise<void> {
    const button = sendButton(page)
    await expect(button).toBeEnabled()
    await button.click()
}

async function sendByClick(page: Page, text: string): Promise<void> {
    await fillComposer(page, text)
    await clickSend(page)
}

async function sendByShortcut(page: Page, text: string, isMobile: boolean): Promise<void> {
    await fillComposer(page, text)
    if (isMobile) await clickSend(page)
    else await composer(page).press('Control+Enter')
}

async function waitForModelCall(stack: E2EStack, prefix: string, timeout = 30_000): Promise<void> {
    await expect.poll(() => stack.modelCalls.some(call => call.stream && call.prompt.startsWith(prefix)), { timeout }).toBe(true)
}

async function waitForUserDelivered(stack: E2EStack, sessionId: string, text: string, timeout = 30_000): Promise<void> {
    await expect.poll(async () => {
        const [payload, snapshot] = await Promise.all([readMessages(stack, sessionId), readMessaging(stack, sessionId)])
        const message = payload.messages.find(item => item.role === 'user' && messageText(item.content).includes(text))
        return Boolean(message?.entryId) && snapshot.delivered.some(item => item.entryId === message!.entryId)
    }, { timeout }).toBe(true)
}

async function waitForSettle(stack: E2EStack, sessionId: string, timeout = 30_000): Promise<void> {
    await expect.poll(async () => !(await readMessages(stack, sessionId)).isStreaming, { timeout }).toBe(true)
}

function deliveredEntryIds(snapshot: MessagingSnapshot): string[] {
    return snapshot.delivered.map(item => item.entryId).sort()
}

test.describe('Familiar messaging', () => {
    test('deduplicates the same requestId, rejects conflicting content and keeps rapid identical sends distinct', async ({ page, stack }, testInfo) => {
        const sessionId = await openFamiliar(page, stack)
        const requestId = 'e2e-messaging-idempotent-' + Date.now()
        rememberRequest(stack,requestId)
        const prompt = 'E2E MESSAGING IDEMPOTENT SAME'
        const post = (body: unknown) => stack.request(messagesPath(sessionId), 'POST', body)

        // Receipt status advances from pending to delivered without changing identity.
        const first = await post({ requestId, prompt })
        expect(first.ok).toBe(true)
        const firstReceipt = (await first.json() as Envelope<MessagingReceipt>).payload
        expect(firstReceipt.requestId).toBe(requestId)
        expect(['pending', 'delivered']).toContain(firstReceipt.status)

        await waitForUserDelivered(stack, sessionId, prompt)
        await waitForSettle(stack, sessionId)
        const original = (await readMessaging(stack, sessionId)).delivered.find(item => item.requestId === requestId)!
        const settled = { requestId, status: 'delivered', entryId: original.entryId }
        expect(await api(stack, messagesPath(sessionId), 'POST', { requestId, prompt })).toEqual(settled)

        // Same requestId + different content is a hard conflict, not a new message.
        const conflict = await post({ requestId, prompt: 'E2E MESSAGING IDEMPOTENT DIFFERENT' })
        expect(conflict.status).toBe(409)
        expect((await conflict.json() as Envelope<never>).ok).toBe(false)
        const afterConflict = await post({ requestId, prompt })
        expect((await afterConflict.json() as Envelope<MessagingReceipt>).payload).toEqual(settled)
        const snapshot = await readMessaging(stack, sessionId)
        expect(snapshot.delivered.some(item => item.requestId === requestId)).toBe(true)
        await page.screenshot({ path: testInfo.outputPath('messaging-idempotent-receipt.png'), animations: 'disabled' })

        // Start a separate idle turn immediately, keeping its real model stream
        // busy while the rapid pair is accepted for the next round.
        const warmup = 'E2E MEDIA QUEUE HOLD messaging rapid warmup'
        await sendByClick(page, warmup)
        await waitForModelCall(stack, warmup)
        await waitForUserDelivered(stack, sessionId, warmup)
        await expect.poll(async () => (await readMessages(stack, sessionId)).isStreaming).toBe(true)
        expect(stack.modelCalls.filter(call => call.stream && call.prompt.includes(warmup))).toHaveLength(1)

        // Truly rapid identical sends: no waiting between them. The client must
        // never deduplicate messaging by content, so both requestIds survive.
        const rapid = 'E2E MESSAGING RAPID SAME'
        await sendByClick(page, rapid)
        await sendByClick(page, rapid)
        await expect.poll(async () => (await readMessaging(stack, sessionId)).pending.filter(item => item.text === rapid && item.status === 'pending').length).toBe(2)
        expect(stack.modelCalls.filter(call => call.stream && call.prompt.includes(rapid))).toHaveLength(0)
        await expect.poll(async () => {
            const payload = await readMessages(stack, sessionId)
            return payload.messages.filter(item => item.role === 'user' && messageText(item.content).includes(rapid)).length
        }, { timeout: 30_000 }).toBe(2)
        await waitForSettle(stack, sessionId)
        const payload = await readMessages(stack, sessionId)
        const rapidMessages = payload.messages.filter(item => item.role === 'user' && messageText(item.content).includes(rapid))
        expect(rapidMessages).toHaveLength(2)
        expect(rapidMessages[0]!.entryId).toBeTruthy()
        expect(rapidMessages[1]!.entryId).toBeTruthy()
        expect(rapidMessages[0]!.entryId).not.toBe(rapidMessages[1]!.entryId)
        // The rapid pair is flushed as one atomic batch: exactly one model request
        // carries both independent history entries.
        expect(stack.modelCalls.filter(call => call.stream && call.prompt.includes(rapid))).toHaveLength(1)
        const finalSnapshot = await readMessaging(stack, sessionId)
        expect(finalSnapshot.delivered.filter(item => rapidMessages.some(message => message.entryId === item.entryId))).toHaveLength(2)
        // Both independent history entries are visible as real user bubbles.
        await expect(userBubbles(page).filter({ hasText: rapid })).toHaveCount(2)
        await page.screenshot({ path: testInfo.outputPath('messaging-idempotent-rapid.png'), animations: 'disabled' })
    })

    test('keeps one send button and queues a busy interjection for the next round', async ({ page, stack }, testInfo) => {
        const sessionId = await openFamiliar(page, stack)
        const first = 'E2E MEDIA QUEUE HOLD messaging'
        const interjection = '/unknown-e2e E2E MESSAGING INTERJECT NEXT ROUND'
        await sendByClick(page, first)
        await waitForModelCall(stack, first)
        await expect.poll(async () => (await readMessages(stack, sessionId)).isStreaming).toBe(true)

        // A messaging session has a single send action: the native steer/follow-up
        // dual lanes must not appear while the composer holds text.
        await expect(page.getByRole('button', { name: /Steer: inject/ })).toHaveCount(0)
        await expect(page.getByRole('button', { name: /Follow-up: queue/ })).toHaveCount(0)
        await fillComposer(page, interjection)
        const button = sendButton(page)
        await expect(button).toBeEnabled()
        await expect(button).toHaveCount(1)
        const posted = page.waitForResponse(response => response.request().method() === 'POST' && response.url().endsWith('/messages'))
        await button.click()
        const response = await posted
        expect(response.ok()).toBe(true)
        const receipt = (await response.json() as Envelope<MessagingReceipt>).payload
        expect(receipt.requestId).toBeTruthy()
        expect(['pending', 'delivered']).toContain(receipt.status)
        await expect.poll(async () => (await readMessaging(stack, sessionId)).pending.some(item => item.text.includes(interjection)), { timeout: 10_000 }).toBe(true)
        await page.screenshot({ path: testInfo.outputPath('messaging-busy-pending.png'), animations: 'disabled' })

        // The interjection is flushed only after the current reply settles.
        await waitForModelCall(stack, interjection)
        await waitForUserDelivered(stack, sessionId, interjection)
        await waitForSettle(stack, sessionId)
        const payload = await readMessages(stack, sessionId)
        expect(payload.messages.filter(item => item.role === 'user' && messageText(item.content).includes(first))).toHaveLength(1)
        expect(payload.messages.filter(item => item.role === 'user' && messageText(item.content).includes(interjection))).toHaveLength(1)
        expect(payload.messages.filter(item => item.role === 'assistant' && messageText(item.content).includes('E2E reply:'))).toHaveLength(2)
        await expect(userBubbles(page).filter({ hasText: interjection })).toHaveCount(1)
        await page.screenshot({ path: testInfo.outputPath('messaging-interjection-delivered.png'), animations: 'disabled' })
    })

    test('stop uses its own button, marks the unflushed batch unsent and leaves delivered history intact', async ({ page, stack }, testInfo) => {
        const sessionId = await openFamiliar(page, stack)
        const first = 'E2E MEDIA QUEUE HOLD stop'
        const queued = 'E2E MESSAGING STOP QUEUE'
        await sendByClick(page, first)
        await waitForModelCall(stack, first)
        await expect.poll(async () => (await readMessages(stack, sessionId)).isStreaming).toBe(true)
        await sendByClick(page, queued)
        await expect.poll(async () => (await readMessaging(stack, sessionId)).pending.some(item => item.text.includes(queued)), { timeout: 10_000 }).toBe(true)

        // Stop is an independent control, never the composer send action.
        const stop = page.getByTestId('messaging-stop')
        await expect(stop).toBeVisible()
        await expect(stop).toBeEnabled()
        const aborted = page.waitForResponse(response => response.request().method() === 'POST' && response.url().endsWith('/abort'))
        await stop.click()
        expect((await aborted).ok()).toBe(true)
        await expect.poll(async () => {
            const snapshot = await readMessaging(stack, sessionId)
            return snapshot.pending.some(item => item.text.includes(queued) && item.status === 'unsent')
        }, { timeout: 10_000 }).toBe(true)
        const snapshot = await readMessaging(stack, sessionId)
        const payload = await readMessages(stack, sessionId)
        const firstMessage = payload.messages.find(item => item.role === 'user' && messageText(item.content).includes(first))
        expect(firstMessage?.entryId).toBeTruthy()
        expect(snapshot.delivered.some(item => item.entryId === firstMessage!.entryId)).toBe(true)
        await page.screenshot({ path: testInfo.outputPath('messaging-stop-unsent.png'), animations: 'disabled' })

        // Retry is an explicit new identity: the old unsent cannot be reused or delivered later.
        const old=snapshot.pending.find(item=>item.text.includes(queued))!
        const retryResponse=page.waitForResponse(response=>response.request().method()==='POST'&&response.url().endsWith('/messages'))
        await userBubbles(page).filter({hasText:queued}).getByTestId('messaging-retry').click()
        const retryRequest=(await retryResponse).request().postDataJSON()
        expect(retryRequest.retryOf).toBe(old.requestId)
        expect(retryRequest.requestId).not.toBe(old.requestId)
        await waitForUserDelivered(stack,sessionId,queued)
        await waitForSettle(stack,sessionId)
        const retried=await readMessaging(stack,sessionId)
        expect(retried.cancelled).toContain(old.requestId)
        expect(retried.pending.some(item=>item.requestId===old.requestId)).toBe(false)
        expect(retried.delivered.some(item=>item.requestId===retryRequest.requestId)).toBe(true)
        expect((await readMessages(stack,sessionId)).messages.filter(item=>item.role==='user'&&messageText(item.content).includes(queued))).toHaveLength(1)
        await expect(userBubbles(page).filter({hasText:queued})).toHaveCount(1)

        // A new turn after the stop boundary still runs normally.
        const after = 'E2E MESSAGING AFTER STOP'
        await sendByClick(page, after)
        await waitForUserDelivered(stack, sessionId, after)
        await waitForSettle(stack, sessionId)
        const finalPayload = await readMessages(stack, sessionId)
        expect(finalPayload.messages.filter(item => item.role === 'user' && messageText(item.content).includes(after))).toHaveLength(1)
        await page.screenshot({ path: testInfo.outputPath('messaging-after-stop.png'), animations: 'disabled' })
    })

    test('withdraws only selected queued messages across devices, then delivers the next new message', async ({page,stack},testInfo)=>{
        const sessionId=await openFamiliar(page,stack)
        const peer=await page.context().newPage()
        const url='/chat/'+encodeURIComponent(sessionId)
        await stack.open(peer,url)
        const first='E2E MEDIA QUEUE HOLD withdraw queued'
        const a='E2E WITHDRAW FIRST'
        const b='E2E WITHDRAW SECOND'
        const idA='withdraw-a-'+Date.now()
        const idB='withdraw-b-'+Date.now()
        const post=async(requestId:string,prompt:string)=>{
            rememberRequest(stack,requestId)
            await api(stack,messagesPath(sessionId),'POST',{requestId,prompt})
        }
        const withdraw=async(id:string,text:string)=>{
            const button=userBubbles(page).filter({hasText:text}).getByTestId('messaging-withdraw')
            await expect(button).toBeVisible()
            const response=page.waitForResponse(r=>r.request().method()==='DELETE'&&r.url().endsWith('/'+encodeURIComponent(id)))
            await button.click()
            expect((await response).ok()).toBe(true)
        }
        try {
            await sendByClick(page,first)
            await waitForModelCall(stack,first)
            await post(idA,a);await post(idB,b)
            const queuedBubble=userBubbles(page).filter({hasText:b})
            const queuedUndo=queuedBubble.getByTestId('messaging-withdraw')
            await expect(queuedBubble).toHaveCount(1)
            await expect(queuedBubble.locator('xpath=ancestor::*[contains(@class,"virtual-row")][1]')).toHaveAttribute('data-key','idx-messaging-'+idB)
            await expect(queuedUndo).toBeVisible()
            await expect(queuedUndo).toHaveAttribute('aria-label','Withdraw')
            await expect(queuedUndo).toHaveText('')
            await expect(queuedBubble.locator('.chat-header').getByTestId('messaging-withdraw')).toHaveCount(0)
            const footer=queuedBubble.locator('.chat-footer')
            const copy=footer.getByTitle('Copy',{exact:true})
            await expect(copy).toBeVisible()
            await expect(footer.getByTestId('messaging-withdraw')).toBeVisible()
            expect(await footer.evaluate(el=>{
                const [copy,undo]=Array.from(el.children)
                const a=copy.getBoundingClientRect(), b=undo.getBoundingClientRect()
                return copy.getAttribute('title')==='Copy'&&undo.getAttribute('data-testid')==='messaging-withdraw'&&a.width===b.width&&a.height===b.height&&a.y===b.y&&a.right<=b.left
            })).toBe(true)
            await expect(userBubbles(peer).filter({hasText:a}).getByTestId('messaging-withdraw')).toBeVisible()
            await page.screenshot({path:testInfo.outputPath('queued-withdraw.png'),animations:'disabled'})
            await withdraw(idA,a)
            await expect(userBubbles(page).filter({hasText:a})).toHaveCount(0)
            await expect(userBubbles(peer).filter({hasText:a})).toHaveCount(0)
            await expect(userBubbles(page).filter({hasText:b}).getByTestId('messaging-withdraw')).toBeVisible()
            expect((await readMessaging(stack,sessionId)).withdrawn).toContain(idA)
            await withdraw(idB,b)
            await expect(userBubbles(page).filter({hasText:b})).toHaveCount(0)
            await expect(userBubbles(peer).filter({hasText:b})).toHaveCount(0)
            expect((await readMessaging(stack,sessionId)).withdrawn).toEqual(expect.arrayContaining([idA,idB]))
            await waitForSettle(stack,sessionId)
            const next='E2E NEW MESSAGE AFTER ALL WITHDRAWN'
            await sendByClick(page,next)
            await waitForUserDelivered(stack,sessionId,next)
            await waitForSettle(stack,sessionId)
            const snapshot=await readMessaging(stack,sessionId)
            expect(snapshot.pending).toHaveLength(0)
            expect((await readMessages(stack,sessionId)).messages.filter(item=>item.role==='user'&&[a,b].some(s=>messageText(item.content).includes(s)))).toHaveLength(0)
            expect(await api(stack,messagesPath(sessionId),'POST',{requestId:idA,prompt:a})).toMatchObject({requestId:idA,status:'cancelled',withdrawn:true})
            await expect(userBubbles(page).filter({hasText:next}).getByTestId('messaging-withdraw')).toHaveCount(0)
            const deliveredEntry=(await readMessages(stack,sessionId)).messages.find(msg=>msg.role==='user'&&messageText(msg.content).includes(next))?.entryId
            const delivered=snapshot.delivered.find(item=>item.entryId===deliveredEntry)
            expect(delivered).toBeDefined()
            expect((await stack.request(messagesPath(sessionId)+'/'+encodeURIComponent(delivered!.requestId),'DELETE')).status).toBe(409)
            await page.reload()
            await expect(userBubbles(page).filter({hasText:next})).toBeVisible()
            await expect(userBubbles(page).filter({hasText:a})).toHaveCount(0)
            await expect(userBubbles(page).filter({hasText:b})).toHaveCount(0)
        } finally {await peer.close()}
    })

    test('withdraws a terminal unsent item even in task mode and stays absent across restart',async({page,stack},testInfo)=>{
        test.setTimeout(120_000)
        const sessionId=await openFamiliar(page,stack)
        const first='E2E MEDIA QUEUE HOLD withdraw unsent'
        const text='E2E TERMINAL WITHDRAW'
        const requestId='withdraw-terminal-'+Date.now()
        rememberRequest(stack,requestId)
        await sendByClick(page,first)
        await waitForModelCall(stack,first)
        await api(stack,messagesPath(sessionId),'POST',{requestId,prompt:text})
        await expect(userBubbles(page).filter({hasText:text}).getByTestId('messaging-withdraw')).toBeVisible()
        await page.getByTestId('messaging-stop').click()
        await waitForSettle(stack,sessionId)
        await expect.poll(async()=>(await readMessaging(stack,sessionId)).pending.some(item=>item.requestId===requestId&&item.status==='unsent')).toBe(true)
        await api(stack,'/api/chat/'+encodeURIComponent(sessionId)+'/interaction-mode','POST',{interactionMode:'task'})
        const bubble=userBubbles(page).filter({hasText:text})
        await expect(bubble.getByTestId('messaging-terminal')).toBeVisible()
        await expect(bubble.getByTestId('messaging-retry')).toHaveCount(0)
        await expect(bubble.locator('.chat-footer').getByTestId('messaging-withdraw')).toBeVisible()
        await expect(bubble.locator('.chat-footer').getByTitle('Copy',{exact:true})).toBeVisible()
        await page.screenshot({path:testInfo.outputPath('terminal-withdraw.png'),animations:'disabled'})
        const response=page.waitForResponse(r=>r.request().method()==='DELETE'&&r.url().endsWith('/'+encodeURIComponent(requestId)))
        await bubble.getByTestId('messaging-withdraw').click()
        expect((await response).ok()).toBe(true)
        await expect(bubble).toHaveCount(0)
        await stack.restart()
        await page.reload()
        await expect(userBubbles(page).filter({hasText:first})).toBeVisible()
        await expect(bubble).toHaveCount(0)
        expect((await readMessages(stack,sessionId)).messages.filter(item=>item.role==='user'&&messageText(item.content).includes(text))).toHaveLength(0)
        expect((await readMessaging(stack,sessionId)).withdrawn).toContain(requestId)
    })
    test('persists delivered history and snapshot across refresh and cross-page navigation', async ({ page, stack }, testInfo) => {
        const sessionId = await openFamiliar(page, stack)
        const first = 'E2E MESSAGING PERSIST FIRST'
        await sendByClick(page, first)
        await waitForUserDelivered(stack, sessionId, first)
        await waitForSettle(stack, sessionId)
        const before = await readMessaging(stack, sessionId)
        expect(before.delivered.length).toBeGreaterThanOrEqual(1)

        // Refresh the real page; the isolated host keeps running.
        await page.reload()
        await expect(page).toHaveURL(new RegExp('/chat/' + encodeURIComponent(sessionId)))
        await expect(userBubbles(page).filter({ hasText: first })).toHaveCount(1)
        const afterRefresh = await readMessaging(stack, sessionId)
        expect(deliveredEntryIds(afterRefresh)).toEqual(deliveredEntryIds(before))

        // Cross-page: leave to /new and come back to the same session.
        await page.goto(stack.baseUrl + '/new')
        await expect(page).toHaveURL(/\/new/)
        await page.goto(stack.baseUrl + '/chat/' + encodeURIComponent(sessionId))
        await expect(page).toHaveURL(new RegExp('/chat/' + encodeURIComponent(sessionId)))
        await expect(userBubbles(page).filter({ hasText: first })).toHaveCount(1)
        const afterReturn = await readMessaging(stack, sessionId)
        expect(deliveredEntryIds(afterReturn)).toEqual(deliveredEntryIds(before))
        await page.screenshot({ path: testInfo.outputPath('messaging-persist.png'), animations: 'disabled' })
    })

    test('context reset cancels a received item and a late POST response cannot revive it', async ({page,stack})=>{
        const sessionId=await openFamiliar(page,stack)
        const hold='E2E MEDIA QUEUE HOLD reset context',queued='E2E MESSAGING CANCEL ON RESET'
        await sendByClick(page,hold)
        await waitForModelCall(stack,hold)
        let markReceived!:(id:string)=>void,releaseResponse!:()=>void
        const received=new Promise<string>(resolve=>{markReceived=resolve})
        const release=new Promise<void>(resolve=>{releaseResponse=resolve})
        await page.route('**/api/chat/*/messages',async route=>{
            if(route.request().method()!=='POST'||route.request().postDataJSON()?.prompt!==queued){await route.continue();return}
            const response=await route.fetch()
            expect(response.ok()).toBe(true)
            markReceived(route.request().postDataJSON().requestId)
            await release
            await route.fulfill({response})
        })
        try{
            await sendByClick(page,queued)
            const requestId=await received
            await expect.poll(async()=>(await readMessaging(stack,sessionId)).pending.some(item=>item.requestId===requestId)).toBe(true)
            await page.getByTestId('messaging-stop').click()
            await waitForSettle(stack,sessionId)
            await expect.poll(async()=>(await readMessaging(stack,sessionId)).pending.some(item=>item.requestId===requestId&&item.status==='unsent')).toBe(true)
            await sendByClick(page,'/reset')
            await expect.poll(async()=>(await readMessaging(stack,sessionId)).cancelled.includes(requestId)).toBe(true)
            releaseResponse()
            const retry=await api<MessagingReceipt>(stack,messagesPath(sessionId),'POST',{requestId,prompt:queued})
            expect(retry.status).toBe('cancelled')
            await expect(userBubbles(page).filter({hasText:queued})).toHaveCount(0)
            expect((await readMessages(stack,sessionId)).messages.some(item=>item.role==='user'&&messageText(item.content).includes(queued))).toBe(false)
            const next='E2E MESSAGING AFTER RESET'
            await sendByClick(page,next)
            await waitForUserDelivered(stack,sessionId,next)
            await expect(userBubbles(page).filter({hasText:next})).toHaveCount(1)
        }finally{releaseResponse()}
    })

    test('sends image attachments through the real upload path', async ({ page, stack }, testInfo) => {
        const png = readFileSync(join(stack.workspaceDir, 'docs', 'tiny.png'))
        const sessionId = await openFamiliar(page, stack)
        const text = '/reset E2E MESSAGING ATTACHMENT'
        await page.locator('input[type=file][multiple]').setInputFiles({ name: 'messaging-image.png', mimeType: 'image/png', buffer: png })
        const posted = page.waitForResponse(response => response.request().method() === 'POST' && response.url().endsWith('/messages'))
        await sendByClick(page, text)
        const response = await posted
        expect(response.ok()).toBe(true)
        const body = response.request().postDataJSON() as { prompt: string; requestId: string; images?: MessagingImage[]; attachments?: MessagingAttachment[] }
        expect(body.prompt).toBe(text)
        expect(body.requestId).toBeTruthy()
        expect(body.images).toHaveLength(1)
        expect(body.images![0]!.mimeType).toBe('image/png')
        expect(body.images![0]!.url).toMatch(/^\/assets\//)
        await waitForUserDelivered(stack, sessionId, text)
        await waitForSettle(stack, sessionId)
        const payload = await readMessages(stack, sessionId)
        const message = payload.messages.find(item => item.role === 'user' && messageText(item.content).includes(text))
        expect(message?.entryId).toBeTruthy()
        expect(imageBlocks(message!.content)).toHaveLength(1)
        const snapshot = await readMessaging(stack, sessionId)
        expect(snapshot.delivered.some(item => item.entryId === message!.entryId)).toBe(true)
        await expect(userBubbles(page).filter({ hasText: text })).toHaveCount(1)
        await page.screenshot({ path: testInfo.outputPath('messaging-attachment.png'), animations: 'disabled' })
    })

    test('ordinary task steer and follow-up use the same footer withdraw icon and native exact queue deletion',async({page,stack,isMobile},testInfo)=>{
        await stack.open(page,'/new')
        const first='E2E MEDIA QUEUE HOLD task withdraw'
        const follow='E2E TASK WITHDRAW FOLLOW'
        const steer='E2E TASK WITHDRAW STEER'
        await sendByShortcut(page,first,isMobile)
        await expect(page).toHaveURL(/\/chat\/[^/?]+/)
        const sessionId=sessionIdFromPage(page)
        await waitForModelCall(stack,first)
        const post=async(text:string,lane:'follow-up'|'steer')=>{
            await fillComposer(page,text)
            const response=page.waitForResponse(r=>r.request().method()==='POST'&&r.url().endsWith('/'+lane))
            await page.getByRole('button',{name:lane==='steer'?'Steer: inject into the current reply immediately':'Follow-up: queue and send after the current reply finishes',exact:true}).click()
            const posted=await response
            expect(posted.ok()).toBe(true)
            const id=(await posted.json() as Envelope<{id?:string}>).payload.id
            expect(id).toBeTruthy()
            return id!
        }
        await post(follow,'follow-up')
        await post(steer,'steer')
        const followBubble=userBubbles(page).filter({hasText:follow})
        const steerBubble=userBubbles(page).filter({hasText:steer})
        for(const bubble of [followBubble,steerBubble]){
            await expect(bubble).toHaveCount(1)
            await expect(bubble.locator('xpath=ancestor::*[contains(@class,"virtual-row")][1]')).toHaveAttribute('data-key',/^idx-pending-/)
            const footer=bubble.locator('.chat-footer')
            const button=footer.getByTestId('messaging-withdraw')
            await expect(button).toBeVisible()
            await expect(button).toHaveAttribute('aria-label','Withdraw')
            await expect(footer.getByTitle('Copy',{exact:true})).toBeVisible()
            await expect(bubble.locator('.chat-header').getByTestId('messaging-withdraw')).toHaveCount(0)
        }
        await page.screenshot({path:testInfo.outputPath('task-queue-withdraw.png'),animations:'disabled'})
        const remove=async(bubble:ReturnType<typeof userBubbles>)=>{
            // A POST receipt can be replaced by the current held ID in the native
            // queue snapshot. The real DELETE therefore uses the displayed identity.
            const response=page.waitForResponse(r=>r.request().method()==='DELETE'&&new URL(r.url()).pathname.startsWith('/api/chat/'+encodeURIComponent(sessionId)+'/queue/'))
            await bubble.getByTestId('messaging-withdraw').click()
            const deleted=await response
            expect(deleted.ok()).toBe(true)
            const result=await deleted.json() as Envelope<{deleted:boolean;entries:Array<{id:string;text:string;mode:string}>}>
            expect(result.payload.deleted).toBe(true)
            await expect(bubble).toHaveCount(0)
            return result.payload.entries
        }
        const remaining=await remove(followBubble)
        expect(remaining.some(item=>item.text===steer&&item.mode==='steer')).toBe(true)
        expect(remaining.some(item=>item.text===follow)).toBe(false)
        await expect(steerBubble.getByTestId('messaging-withdraw')).toBeVisible()
        expect((await remove(steerBubble)).some(item=>[follow,steer].includes(item.text))).toBe(false)
        await waitForSettle(stack,sessionId)
        expect(stack.modelCalls.some(call=>call.stream&&[follow,steer].some(text=>call.prompt.includes(text)))).toBe(false)
        const next='E2E TASK NORMAL AFTER WITHDRAW'
        await sendByShortcut(page,next,isMobile)
        await expect(page.getByText('E2E reply: '+next,{exact:true})).toBeVisible({timeout:30_000})
        await expect(userBubbles(page).filter({hasText:next}).getByTestId('messaging-withdraw')).toHaveCount(0)
        const history=await readMessages(stack,sessionId)
        expect(history.messaging).toBeUndefined()
        expect(history.messages.some(item=>item.role==='user'&&[follow,steer].some(text=>messageText(item.content).includes(text)))).toBe(false)
        await page.reload()
        await expect(userBubbles(page).filter({hasText:next})).toBeVisible()
        await expect(followBubble).toHaveCount(0)
        await expect(steerBubble).toHaveCount(0)
    })
    test('ordinary conversations keep the native send path without a messaging snapshot', async ({ page, stack, isMobile }, testInfo) => {
        await stack.open(page, '/new')
        await expect(page).toHaveURL(/\/new/)
        const text = 'E2E ORDINARY CONVERSATION UNCHANGED'
        await sendByShortcut(page, text, isMobile)
        await expect(page).toHaveURL(/\/chat\/[^/?]+/)
        const sessionId = sessionIdFromPage(page)
        await expect(page.getByText('E2E reply: ' + text, { exact: true })).toBeVisible({ timeout: 30_000 })
        const payload = await readMessages(stack, sessionId)
        expect(payload.messaging).toBeUndefined()
        expect(payload.messages.filter(item => item.role === 'user' && messageText(item.content).includes(text))).toHaveLength(1)
        expect(payload.messages.filter(item => item.role === 'assistant')).toHaveLength(1)
        await expect(userBubbles(page).filter({ hasText: text })).toHaveCount(1)
        await page.screenshot({ path: testInfo.outputPath('ordinary-conversation.png'), animations: 'disabled' })
    })

    test.describe('session settings', () => {
    test.use({ stackOptions: { headerActionsFixture: true } })
    test('interaction mode ignores delayed POST and detail GET, and refreshes cached hidden session after missed offline event',async({page,stack,isMobile})=>{
        test.setTimeout(120_000)
        const create=async(name:string)=>{
            const row=await api<{id:string}>(stack,'/api/sessions/'+stack.agentId,'POST',{firstMessage:name})
            return row.id
        }
        const aName='Mode race ordinary A', bName='Mode race ordinary B'
        const a=await create(aName),b=await create(bName)
        const modePath=(id:string)=>'/api/chat/'+encodeURIComponent(id)+'/interaction-mode'
        let dropModeFor:string|undefined, dropped=0, reconnects=0
        let socket:import('@playwright/test').WebSocketRoute|undefined
        await page.routeWebSocket('**/*',ws=>{
            if(new URL(ws.url()).host!==new URL(stack.baseUrl).host){ws.close({code:1008,reason:'E2E local only'});return}
            socket=ws
            const server=ws.connectToServer()
            server.onMessage(message=>{
                if(typeof message==='string'){
                    try{
                        const event=JSON.parse(message)
                        if(event.event==='hello_ok')reconnects++
                        if(dropModeFor&&event.event==='session_changed'&&event.payload?.sessionId===dropModeFor&&event.payload?.interactionMode){dropped++;return}
                    }catch{}
                }
                ws.send(message)
            })
        })
        const hidden=await openFamiliar(page,stack)
        const panel=page.getByTestId('session-settings')
        const mode=panel.getByRole('combobox',{name:'Interaction mode'})
        const closeWorkspace=async()=>{
            if(isMobile && await page.locator('#workspace-drawer').isChecked()){
                await page.getByRole('tablist',{name:'Workspace'}).locator('..').getByTitle('Close',{exact:true}).click()
            }
        }
        const switchOrdinary=async(name:string,id:string)=>{
            await closeWorkspace()
            const sidebar=page.getByLabel('Open sidebar',{exact:true})
            if(await sidebar.isVisible())await sidebar.click()
            await page.locator('a').getByText(name,{exact:true}).click()
            await expect(page).toHaveURL(new RegExp('/chat/'+encodeURIComponent(id)+'$'))
        }
        const showSettings=async()=>{
            if(!await panel.isVisible() || (isMobile && !await page.locator('#workspace-drawer').isChecked())){
                const tab=page.getByRole('tab',{name:'Session',exact:true})
                if(!await tab.isVisible() || (isMobile && !await page.locator('#workspace-drawer').isChecked()))
                    await page.getByTitle('Workspace (Ctrl+B)',{exact:true}).click()
                await tab.click()
            }
            await expect(panel).toBeVisible()
        }
        await showSettings()
        await expect(mode).toHaveValue('messaging')
        await switchOrdinary(aName,a)
        await showSettings()
        await expect(mode).toHaveValue('task')
        // The old POST is already committed at the host, but its HTTP response is delayed.
        let releasePost!:()=>void, postReady!:()=>void
        const postHeld=new Promise<void>(resolve=>{releasePost=resolve})
        const posted=new Promise<void>(resolve=>{postReady=resolve})
        const postPattern='**'+modePath(a)
        const holdPost=async(route:import('@playwright/test').Route)=>{
            const response=await route.fetch()
            expect(response.ok()).toBe(true)
            postReady();await postHeld
            await route.fulfill({response})
        }
        await page.route(postPattern,holdPost)
        try{
            await mode.selectOption('messaging');await posted
            await expect(mode).toHaveValue('messaging')
            await api(stack,modePath(a),'POST',{interactionMode:'task'})
            await expect(mode).toHaveValue('task')
            releasePost()
            await expect(mode).toBeEnabled()
            await expect(mode).toHaveValue('task')
        }finally{releasePost();await page.unroute(postPattern,holdPost)}
        // The opposite ordering: a POST is held before it reaches the server.
        // A newer detail read returns the old mode, and the write's WS event is
        // deliberately missed. A successful conflicting response must re-read.
        let executePost!:()=>void, latePostReady!:()=>void
        const executeWait=new Promise<void>(resolve=>{executePost=resolve})
        const lateReady=new Promise<void>(resolve=>{latePostReady=resolve})
        const delayExecution=async(route:import('@playwright/test').Route)=>{
            latePostReady();await executeWait;await route.continue()
        }
        await page.route(postPattern,delayExecution)
        try{
            await mode.selectOption('messaging');await lateReady
            await switchOrdinary(bName,b);await switchOrdinary(aName,a)
            await showSettings();await expect(mode).toHaveValue('task')
            const beforeDrop=dropped
            dropModeFor=a
            executePost()
            await expect.poll(()=>dropped).toBeGreaterThan(beforeDrop)
            await expect(mode).toHaveValue('messaging')
            dropModeFor=undefined
            await api(stack,modePath(a),'POST',{interactionMode:'task'})
            await expect(mode).toHaveValue('task')
        }finally{dropModeFor=undefined;executePost();await page.unroute(postPattern,delayExecution)}
        // A stale detail response captured before a newer server event must not
        // overwrite the event as the user navigates back into the conversation.
        await switchOrdinary(bName,b)
        let releaseGet!:()=>void,getReady!:()=>void
        const getHeld=new Promise<void>(resolve=>{releaseGet=resolve})
        const fetched=new Promise<void>(resolve=>{getReady=resolve})
        const infoPattern='**/api/sessions/'+encodeURIComponent(a)+'/info'
        const holdGet=async(route:import('@playwright/test').Route)=>{
            const response=await route.fetch()
            expect(response.ok()).toBe(true)
            getReady();await getHeld
            await route.fulfill({response})
        }
        await page.route(infoPattern,holdGet)
        try{
            await switchOrdinary(aName,a);await fetched
            await api(stack,modePath(a),'POST',{interactionMode:'messaging'})
            await showSettings()
            await expect(mode).toHaveValue('messaging')
            releaseGet()
            await expect(mode).toHaveValue('messaging')
        }finally{releaseGet();await page.unroute(infoPattern,holdGet)}
        // A hidden session not currently selected misses a mode event, then the
        // socket reconnects. Re-entering it must read fresh detail, not cache.
        dropModeFor=hidden
        await api(stack,modePath(hidden),'POST',{interactionMode:'task'})
        await expect.poll(()=>dropped).toBeGreaterThan(0)
        dropModeFor=undefined
        const beforeReconnect=reconnects
        let releaseList!:()=>void,listReady!:()=>void
        const listWait=new Promise<void>(resolve=>{releaseList=resolve})
        const listFetched=new Promise<void>(resolve=>{listReady=resolve})
        const listPattern='**/api/sessions'
        let listHeld=false
        const holdList=async(route:import('@playwright/test').Route)=>{
            if(listHeld){await route.continue();return}
            listHeld=true
            const response=await route.fetch()
            expect(response.ok()).toBe(true)
            listReady();await listWait
            await route.fulfill({response})
        }
        await page.route(listPattern,holdList)
        try{
            socket?.close({code:1001,reason:'E2E reconnect'})
            await expect.poll(()=>reconnects,{timeout:30_000}).toBeGreaterThan(beforeReconnect)
            await listFetched
            // Reconnect's list was captured before this newer mode event.
            await api(stack,modePath(a),'POST',{interactionMode:'task'})
            await expect(mode).toHaveValue('task')
            const listResponse=page.waitForResponse(r=>r.request().method()==='GET'&&new URL(r.url()).pathname==='/api/sessions')
            releaseList();await (await listResponse).finished()
            await expect(mode).toHaveValue('task')
        }finally{releaseList();await page.unroute(listPattern,holdList)}
        await closeWorkspace()
        const sidebar=page.getByLabel('Open sidebar',{exact:true})
        if(await sidebar.isVisible())await sidebar.click()
        await page.getByRole('button',{name:'Familiar',exact:true}).click()
        await expect(page).toHaveURL(new RegExp('/chat/'+encodeURIComponent(hidden)+'$'))
        await showSettings()
        await expect(mode).toHaveValue('task')
    })
    test('session settings switches ordinary mode, notification and compaction independently', async ({ page, stack, isMobile }, testInfo) => {
        page.on('request', request => {
            if (request.method() === 'POST' && /\/api\/chat\/[^/]+\/messages$/.test(new URL(request.url()).pathname)) {
                const id = request.postDataJSON()?.requestId
                if (typeof id === 'string') rememberRequest(stack, id)
            }
        })
        await stack.open(page, '/new')
        const initial = 'E2E SESSION SETTINGS START'
        await sendByShortcut(page, initial, isMobile)
        await expect(page).toHaveURL(/\/chat\/[^/?]+/)
        const id = sessionIdFromPage(page)
        await waitForSettle(stack, id)
        const detail = () => api<{ interactionMode: string; interactionModeEditable: boolean }>(stack, `/api/sessions/${id}/info`)
        const compactionPath = `/api/chat/${id}/compaction`
        const notifyPath = `/api/extensions/notify/settings/sessions/${id}?agentId=${encodeURIComponent(stack.agentId)}`
        expect(await detail()).toMatchObject({ interactionMode: 'task', interactionModeEditable: true })
        const modelOverrides = { 'e2e-provider/e2e-model': { reserveTokens: 123 } }
        await api(stack, compactionPath, 'POST', { compaction: { enabled: true, modelOverrides } })
        const openSettings = async () => {
            const panel = page.getByTestId('session-settings')
            if (!await panel.isVisible()) {
                const workspace = page.getByTitle('Workspace (Ctrl+B)', { exact: true })
                const tab = page.getByRole('tab', { name: 'Session' })
                if (!await tab.isVisible() && !await page.getByTitle('More tabs', { exact: true }).isVisible()) await workspace.click()
                await expect(tab).toBeVisible()
                await tab.click()
            }
            await expect(panel).toBeVisible()
            return panel
        }
        const panel = await openSettings()
        const mode = panel.getByRole('combobox', { name: 'Interaction mode' })
        await expect(mode).toHaveValue('task')
        await expect(page.getByTitle('Notifications: Disabled', { exact: true })).toHaveCount(0)
        const notify = panel.getByRole('checkbox', { name: 'Notifications' })
        await expect(notify).toBeEnabled()
        await notify.check()
        await expect.poll(async () => (await api<{enabled:boolean}>(stack,notifyPath)).enabled).toBe(true)
        await notify.uncheck()
        await expect.poll(async () => (await api<{enabled:boolean}>(stack,notifyPath)).enabled).toBe(false)
        await expect(panel.getByText('Session Compaction', { exact: true })).toBeVisible()
        await expect(panel.getByText('Session ID', { exact: true }).locator('..').locator('dd')).toHaveText(id)
        await expect(panel.getByRole('button', { name: 'Save', exact: true })).toHaveCount(0)
        const strategy = panel.getByRole('combobox', { name: 'Strategy' })
        const compaction = () => api<{compaction: {enabled?: boolean; reserveTokens?: number; keepRecentTokens?: number; modelOverrides?: Record<string, unknown>} | null}>(stack, compactionPath)
        await strategy.selectOption('override')
        await expect.poll(async () => (await compaction()).compaction).not.toBeNull()
        const reserve = panel.getByRole('spinbutton', { name: 'Reserve tokens' })
        const keep = panel.getByRole('spinbutton', { name: 'Keep recent tokens' })
        const enabled = panel.getByRole('checkbox', { name: 'Enable compaction' })
        await reserve.fill('1024')
        expect((await compaction()).compaction?.reserveTokens).toBeUndefined()
        await reserve.press('Enter')
        await expect.poll(async () => (await compaction()).compaction?.reserveTokens).toBe(1024)
        // A slow first write must not override the newer fields. All requests still use the real server.
        let releaseWrite!: () => void
        const delayed = new Promise<void>(resolve => { releaseWrite = resolve })
        let requestArrived!: () => void
        const arrived = new Promise<void>(resolve => { requestArrived = resolve })
        const path = '**' + compactionPath
        let held = false
        const delayFirst = async (route: import('@playwright/test').Route) => {
            if (!held && route.request().method() === 'POST') {
                held = true
                requestArrived()
                await delayed
            }
            await route.continue()
        }
        await page.route(path, delayFirst)
        await keep.fill('2048')
        await keep.press('Enter')
        await arrived
        await enabled.uncheck()
        releaseWrite()
        await expect.poll(async () => (await compaction()).compaction).toMatchObject({enabled:false, reserveTokens:1024, keepRecentTokens:2048, modelOverrides})
        await page.unroute(path, delayFirst)
        // Reject one write as the actual API would: user sees why, and visible state reverts.
        const failWrite = async (route: import('@playwright/test').Route) => {
            if (route.request().method() === 'POST') await route.fulfill({status:409,contentType:'application/json',body:JSON.stringify({ok:false,error:'Compaction fixture rejected'})})
            else await route.continue()
        }
        await page.route(path, failWrite)
        await reserve.fill('4096')
        await reserve.press('Enter')
        await expect(page.getByText('Compaction fixture rejected',{exact:true})).toBeVisible()
        await expect(reserve).toHaveValue('1024')
        await page.unroute(path,failWrite)
        // Keep a newer uncommitted numeric draft if an earlier write fails late.
        let releaseFailure!:()=>void
        let failureArrived!:()=>void
        const failureWait=new Promise<void>(resolve=>{releaseFailure=resolve})
        const failureReady=new Promise<void>(resolve=>{failureArrived=resolve})
        const delayedFailure=async(route:import('@playwright/test').Route)=>{
            if(route.request().method()!=='POST'){await route.continue();return}
            failureArrived();await failureWait
            await route.fulfill({status:409,contentType:'application/json',body:JSON.stringify({ok:false,error:'Earlier write rejected'})})
        }
        await page.route(path,delayedFailure)
        try {
            await reserve.fill('4096');await reserve.press('Enter');await failureReady
            await keep.fill('3072')
            releaseFailure()
            await expect(page.getByText('Earlier write rejected',{exact:true})).toBeVisible()
            await expect(keep).toHaveValue('3072')
        } finally {releaseFailure()}
        await page.unroute(path,delayedFailure)
        await keep.press('Enter')
        await expect.poll(async()=>(await compaction()).compaction).toMatchObject({keepRecentTokens:3072,modelOverrides})
        await reserve.fill('')
        await reserve.press('Enter')
        await expect.poll(async () => (await compaction()).compaction?.reserveTokens).toBeUndefined()
        await page.reload()
        await openSettings()
        await expect(strategy).toHaveValue('override')
        await expect(keep).toHaveValue('3072')
        await expect(enabled).not.toBeChecked()
        await expect(reserve).toHaveValue('')
        await strategy.selectOption('follow')
        await expect.poll(async () => (await compaction()).compaction).toBeNull()
        await mode.selectOption('messaging')
        await expect.poll(async () => (await detail()).interactionMode).toBe('messaging')
        await expect(mode).toHaveValue('messaging')
        await page.screenshot({ path: testInfo.outputPath('session-settings.png'), animations: 'disabled' })
        if (isMobile) await panel.locator('..').locator('..').getByTitle('Close', { exact: true }).click()
        else await page.getByTitle('Workspace (Ctrl+B)', { exact: true }).click()
        const text = 'E2E MEDIA QUEUE HOLD ordinary messaging mode'
        const posted = page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith('/messages'))
        await sendByClick(page, text)
        expect((await posted).ok()).toBe(true)
        await waitForModelCall(stack,text)
        await openSettings()
        const refused = page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith('/interaction-mode'))
        await mode.selectOption('task')
        expect((await refused).status()).toBe(409)
        await expect(mode).toHaveValue('messaging')
        await waitForUserDelivered(stack,id,text)
        await waitForSettle(stack,id)
        await mode.selectOption('task')
        await expect.poll(async () => (await detail()).interactionMode).toBe('task')
        await expect(mode).toHaveValue('task')
        await page.reload()
        await openSettings()
        await expect(mode).toHaveValue('task')
        expect((await readMessages(stack,id)).messaging?.pending ?? []).toHaveLength(0)
        expect((await readMessages(stack,id)).messages.filter(item=>item.role==='user' && messageText(item.content).includes(text))).toHaveLength(1)
        // A deliberately stopped pending message is terminal, not a reason to lock settings forever.
        await mode.selectOption('messaging')
        await expect.poll(async () => (await detail()).interactionMode).toBe('messaging')
        const closeSettings = async () => {
            if (isMobile) await panel.locator('..').locator('..').getByTitle('Close', { exact: true }).click()
            else await page.getByTitle('Workspace (Ctrl+B)', { exact: true }).click()
        }
        await closeSettings()
        const hold = 'E2E MEDIA QUEUE HOLD settings unsent'
        const queued = 'E2E SETTINGS TERMINAL UNSENT'
        await sendByClick(page, hold)
        await waitForModelCall(stack, hold)
        const pendingResponse = page.waitForResponse(r=>r.request().method()==='POST'&&r.url().endsWith('/messages'))
        await sendByClick(page, queued)
        const old = (await pendingResponse).request().postDataJSON().requestId as string
        rememberRequest(stack, old)
        await expect.poll(async()=> (await readMessaging(stack,id)).pending.some(item=>item.requestId===old)).toBe(true)
        await page.getByTestId('messaging-stop').click()
        await waitForSettle(stack,id)
        await expect.poll(async()=> (await readMessaging(stack,id)).pending.some(item=>item.requestId===old&&item.status==='unsent')).toBe(true)
        await expect(page.getByTestId('messaging-stop')).toHaveCount(0)
        await openSettings()
        await mode.selectOption('task')
        await expect.poll(async()=> (await detail()).interactionMode).toBe('task')
        await closeSettings()
        await page.reload()
        const unsent = userBubbles(page).filter({hasText:queued})
        await expect(unsent.getByTestId('messaging-terminal')).toBeVisible()
        await expect(unsent.getByTestId('messaging-retry')).toHaveCount(0)
        expect((await readMessaging(stack,id)).pending.some(item=>item.requestId===old&&item.status==='unsent')).toBe(true)
        await openSettings()
        await mode.selectOption('messaging')
        await expect.poll(async()=> (await detail()).interactionMode).toBe('messaging')
        await closeSettings()
        const retried = page.waitForResponse(r=>r.request().method()==='POST'&&r.url().endsWith('/messages'))
        await unsent.getByTestId('messaging-retry').click()
        expect((await retried).request().postDataJSON().retryOf).toBe(old)
        await waitForUserDelivered(stack,id,queued)
        await waitForSettle(stack,id)
        expect((await readMessages(stack,id)).messages.filter(item=>item.role==='user' && messageText(item.content).includes(queued))).toHaveLength(1)
    })
    })
})
