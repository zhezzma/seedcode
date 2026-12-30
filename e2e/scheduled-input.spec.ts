import type { Page } from '@playwright/test'
import { test, expect, selectFamiliarChatModel } from './fixtures'
import type { E2EStack } from './stack'

type ProjectedMessage = {
    role: string
    content: unknown
    entryId?: string
    sender?: { key?: string; name: string }
    meta?: { seedScheduled?: { extensionId: string; kind: string; id: string; title: string; requestId: string } }
}
async function api<T>(stack: E2EStack, path: string, method = 'GET', body?: unknown): Promise<T> {
    const response = await stack.request(path, method, body)
    expect(response.ok, method + ' ' + path).toBe(true)
    const envelope = await response.json() as { ok: boolean; payload: T }
    expect(envelope.ok).toBe(true)
    return envelope.payload
}
function text(message: ProjectedMessage): string {
    if (typeof message.content === 'string') return message.content
    if (!Array.isArray(message.content)) return ''
    return message.content.flatMap((part: { type?: string; text?: string } | null) =>
        part?.type === 'text' && typeof part.text === 'string' ? [part.text] : []).join('\n')
}
const sessionPath = (sessionId: string) => '/chat/' + encodeURIComponent(sessionId)
const sessionIdFromPage = (page: Page) => decodeURIComponent(new URL(page.url()).pathname.split('/chat/')[1] || '')
const readMessages = (stack: E2EStack, sessionId: string) =>
    api<{ messages: ProjectedMessage[]; isStreaming: boolean }>(stack, '/api/chat/' + encodeURIComponent(sessionId) + '/messages')
async function openSidebar(page: Page, mobile: boolean) {
    if (mobile) await page.getByLabel('Open sidebar', { exact: true }).click()
}
async function sendHumanMessage(page: Page, mobile: boolean, prompt: string) {
    const input = page.locator('textarea:visible:not([readonly])')
    await expect(input).toBeEditable()
    await input.fill(prompt)
    if (mobile) {
        const send = input.locator('..').getByRole('button', { name: '', exact: true })
        await expect(send).toHaveCount(1)
        await send.click()
    } else await input.press('Control+Enter')
    await expect(page).toHaveURL(/\/chat\/[^/?]+/)
    await expect(page.getByText('E2E reply: ' + prompt, { exact: true })).toBeVisible()
    return sessionIdFromPage(page)
}
async function committedScheduledInput(stack: E2EStack, sessionId: string, extensionId: string, sourceId: string, title: string, marker: string) {
    const settled = async () => {
        const current = await readMessages(stack, sessionId)
        return !current.isStreaming && current.messages.some(m => m.role === 'assistant' &&
            text(m).includes(marker) && text(m).includes('not a new human message'))
    }
    await expect.poll(settled, { timeout: 30_000 }).toBe(true)
    const { messages } = await readMessages(stack, sessionId)
    // Exactly one committed attributed input for the occurrence; no second
    // ordinary pi.user-like projection of the same scheduled payload.
    const matching = messages.filter(m => m.role === 'user' && text(m).includes(marker))
    expect(matching).toHaveLength(1)
    const input = matching[0]!
    expect(input.sender).toMatchObject({ key: 'scheduled:' + extensionId, name: title })
    expect(input.meta?.seedScheduled).toMatchObject({ extensionId, kind: 'schedule', id: sourceId, title })
    expect(input.meta?.seedScheduled?.requestId).toBeTruthy()
    expect(input.entryId).toBeTruthy()
    return { entryId: input.entryId, requestId: input.meta!.seedScheduled!.requestId }
}
async function expectAttributedBubble(page: Page, title: string, marker: string) {
    const header = page.locator('.chat-header').filter({ hasText: title })
    await expect(header).toBeVisible()
    await expect(page.locator('.chat').filter({ has: header })).toContainText(marker)
    await expect(page.locator('.chat').filter({ has: header }).getByText('You', { exact: true })).toHaveCount(0)
}

test('scheduler run-now submits one attributed native input alongside actual human chat and survives restart without replay', async ({ page, stack, isMobile }) => {
    const human = 'E2E human baseline 314'
    const title = 'E2E scheduled source'
    const marker = 'E2E scheduled native occurrence 315'
    const route = '/api/extensions/scheduler'
    await stack.open(page)
    await openSidebar(page, isMobile)
    await page.getByRole('button', { name: 'New Chat', exact: true }).click()
    const sessionId = await sendHumanMessage(page, isMobile, human)
    // Do not race a still-running human submission with the scheduler admission.
    await expect.poll(async () => {
        const current = await readMessages(stack, sessionId)
        return !current.isStreaming && current.messages.some(m => m.role === 'assistant' && text(m).includes(human))
    }).toBe(true)
    const originalHuman = (await readMessages(stack, sessionId)).messages.find(m => m.role === 'user' && text(m) === human)
    expect(originalHuman).toBeTruthy()
    expect(originalHuman?.meta?.seedScheduled).toBeUndefined()
    expect(originalHuman?.sender?.key ?? '').not.toMatch(/^scheduled:/)

    // The task is disabled and far in the future; only the explicit Run Now
    // confirmation can execute it. Setup uses the real authenticated REST API.
    const job = await api<{ id: string }>(stack, route, 'POST', {
        name: title, description: 'Isolated E2E one-shot', enabled: false,
        scheduleKind: 'at', scheduleAt: new Date(Date.now() + 86_400_000).toISOString(),
        everyAmount: '', everyUnit: 'minutes', cronExpr: '', cronTz: 'UTC',
        payloadText: marker, deliveryTargets: [{ type: 'none' }],
        executionTarget: { type: 'existingSession', sessionId }, newBranchEachRun: false,
    })
    await openSidebar(page, isMobile)
    await page.getByRole('button', { name: 'Schedules', exact: true }).click()
    await expect(page.getByRole('heading', { name: title, exact: true })).toBeVisible()
    await page.getByTitle('Run Now', { exact: true }).click()
    const confirmation = page.locator('dialog[open]').filter({ hasText: 'Run this schedule now?' })
    await expect(confirmation).toBeVisible()
    const ran = page.waitForResponse(r => new URL(r.url()).pathname === route + '/' + job.id + '/run' && r.request().method() === 'POST')
    await confirmation.getByRole('button', { name: 'OK', exact: true }).click()
    expect((await ran).ok()).toBe(true)
    const receipt = await committedScheduledInput(stack, sessionId, 'scheduler', job.id, title, marker)
    const logs = await api<{ logs: { status: string; sessionId: string }[] }>(stack, route + '/' + job.id + '/logs')
    expect(logs.logs).toHaveLength(1)
    expect(logs.logs[0]).toMatchObject({ status: 'OK', sessionId })

    await page.goto(stack.baseUrl + sessionPath(sessionId))
    await expectAttributedBubble(page, title, marker)
    await stack.restart()
    await page.reload()
    await expectAttributedBubble(page, title, marker)
    expect(await committedScheduledInput(stack, sessionId, 'scheduler', job.id, title, marker)).toEqual(receipt)
    expect((await api<{ logs: unknown[] }>(stack, route + '/' + job.id + '/logs')).logs).toHaveLength(1)
})

test('Familiar one-time wake is an attributed native schedule, settles once and remains visible after restart', async ({ page, stack, isMobile }) => {
    const route = '/api/extensions/familiar'
    const title = 'E2E familiar planned wake'
    const marker = 'E2E familiar native occurrence 316'
    await stack.open(page)
    await openSidebar(page, isMobile)
    await page.getByRole('button', { name: 'Familiar', exact: true }).click()
    await page.getByRole('textbox', { name: 'Name', exact: true }).fill('E2E Wake Companion')
    await selectFamiliarChatModel(page)
    const ensure = page.waitForResponse(r => new URL(r.url()).pathname === route + '/ensure' && r.request().method() === 'POST')
    await page.getByRole('button', { name: 'Start Talking', exact: true }).click()
    const ensured = await ensure
    expect(ensured.ok()).toBe(true)
    expect(ensured.request().postDataJSON()).not.toHaveProperty('agentId')
    const { sessionId } = (await ensured.json()).payload as { sessionId: string }
    expect(sessionId).toBeTruthy()
    await expect.poll(() => sessionIdFromPage(page)).toBe(sessionId)
    const state = await api<{ config: { boundAgentId: string; name: string; sessionId: string } }>(stack, route + '/state')
    expect(state.config).toMatchObject({ boundAgentId: 'familiar', name: 'E2E Wake Companion', sessionId })
    expect(state.config.boundAgentId).not.toBe(stack.agentId)
    await page.getByRole('button', { name: /^Open Familiar panel/ }).click()
    await page.getByRole('button', { name: 'Plans', exact: true }).click()

    type Plan = { id: string; title: string; status: string; lastRun?: { status: string; at: number } }
    // REST setup allows second-resolution time without awkward minute-boundary
    // waits in the datetime-local picker; the actual Durable wake timer runs.
    const created = await api<{plans: Plan[]}>(stack, route + '/wakes', 'POST', {
        action: 'create', title, prompt: marker, runAt: new Date(Date.now() + 8_000).toISOString(),
    })
    const plan = created.plans.find(p => p.title === title)
    expect(plan).toBeTruthy()
    const readPlan = async () => (await api<{plans: Plan[]}>(stack, route + '/wakes')).plans.find(p => p.id === plan!.id)
    await expect.poll(async () => {
        const state = await readPlan()
        return state?.status === 'completed' && state.lastRun?.status === 'triggered'
    }, { timeout: 35_000 }).toBe(true)
    const runAt = (await readPlan())!.lastRun!.at
    const receipt = await committedScheduledInput(stack, sessionId, 'familiar', plan!.id, title, marker)

    await page.reload()
    await expectAttributedBubble(page, title, marker)
    await page.getByRole('button', { name: /^Open Familiar panel/ }).click()
    await page.getByRole('button', { name: 'Plans', exact: true }).click()
    const row = page.getByRole('button').filter({ hasText: title })
    await expect(row).toContainText('Completed')
    await row.click()
    await expect(page.getByText(/Last: .*Triggered/)).toBeVisible()

    await stack.restart()
    await page.reload()
    await expectAttributedBubble(page, title, marker)
    expect(await committedScheduledInput(stack, sessionId, 'familiar', plan!.id, title, marker)).toEqual(receipt)
    expect(await readPlan()).toMatchObject({ status: 'completed', lastRun: { status: 'triggered', at: runAt } })
})

test('scheduler reset runs expose branch navigation in real chat', async ({ page, stack, isMobile }) => {
    const route = '/api/extensions/scheduler'
    await stack.open(page)
    await openSidebar(page, isMobile)
    await page.getByRole('button', { name: 'New Chat', exact: true }).click()
    const sessionId = await sendHumanMessage(page, isMobile, 'E2E branch baseline')
    await expect.poll(async () => !(await readMessages(stack, sessionId)).isStreaming).toBe(true)

    for (const n of [1, 2]) {
        const title = `E2E scheduled branch ${n}`
        const marker = `E2E scheduled reset payload ${n}`
        const job = await api<{ id: string }>(stack, route, 'POST', {
            name: title, description: 'Isolated branch regression', enabled: false,
            scheduleKind: 'at', scheduleAt: new Date(Date.now() + 86_400_000).toISOString(),
            everyAmount: '', everyUnit: 'minutes', cronExpr: '', cronTz: 'UTC',
            payloadText: marker, deliveryTargets: [{ type: 'none' }],
            executionTarget: { type: 'existingSession', sessionId }, newBranchEachRun: true,
        })
        await api(stack, route + '/' + job.id + '/run', 'POST')
        await committedScheduledInput(stack, sessionId, 'scheduler', job.id, title, marker)
    }

    await page.goto(stack.baseUrl + sessionPath(sessionId))
    await expectAttributedBubble(page, 'E2E scheduled branch 2', 'E2E scheduled reset payload 2')
    const branch = page.getByText('3/3', { exact: true })
    await expect(branch).toBeVisible()
    await branch.locator('..').getByRole('button').first().click()
    await expectAttributedBubble(page, 'E2E scheduled branch 1', 'E2E scheduled reset payload 1')
    const previous = page.getByText('2/3', { exact: true })
    await expect(previous).toBeVisible()
    await previous.locator('..').getByRole('button').last().click()
    await expectAttributedBubble(page, 'E2E scheduled branch 2', 'E2E scheduled reset payload 2')
    await expect(page.getByText('3/3', { exact: true })).toBeVisible()
})
