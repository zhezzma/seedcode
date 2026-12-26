import type { Page } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, expect } from './fixtures'
import type { E2EStack } from './stack'
import { extractAttachmentsFromText } from '../src/utils/attachment-markers'

type Message = { role: string; content: unknown; entryId: string }
type ReadMessages = { messages: Message[]; isStreaming: boolean }
const userBubble = (page: Page) => page.locator('.chat-end')
const draftFor = (page: Page) => page.getByTestId('message-edit-draft')
const rawText = (content: unknown): string => typeof content === 'string' ? content
    : Array.isArray(content) ? content.filter(b => b?.type === 'text').map(b => b.text).join('\n') : ''
const images = (message: Message): string[] => Array.isArray(message.content)
    ? message.content.filter(b => b?.type === 'image').map(b => b.url) : []
async function readMessages(stack: E2EStack, sessionId: string): Promise<ReadMessages> {
    const res = await stack.request('/api/chat/' + encodeURIComponent(sessionId) + '/messages')
    expect(res.ok).toBe(true)
    return (await res.json()).payload
}
async function settledUser(stack: E2EStack, sessionId: string, predicate: (m: Message) => boolean) {
    await expect.poll(async () => {
        const { messages, isStreaming } = await readMessages(stack, sessionId)
        return !isStreaming && messages.filter(m => m.role === 'user' && predicate(m)).length === 1
    }, { timeout: 30_000 }).toBe(true)
    const current = await readMessages(stack, sessionId)
    return current.messages.find(m => m.role === 'user' && predicate(m))!
}
async function edit(page: Page) {
    const editButton = userBubble(page).getByTitle('Edit', { exact: true })
    await expect(editButton).toHaveCount(1)
    await editButton.click()
    const draft = draftFor(page)
    await expect(draft).toBeVisible()
    return draft
}
test('real inline message edit retains old branch, replaces media, permits empty text and preserves rejected draft', async ({ stack, page, isMobile }, testInfo) => {
    const png = readFileSync(join(stack.workspaceDir, 'docs', 'tiny.png'))
    await stack.open(page)
    const sidebar = page.getByLabel('Open sidebar', { exact: true })
    if (await sidebar.isVisible()) await sidebar.click()
    await page.getByRole('button', { name: 'New Chat', exact: true }).click()
    await expect(page).toHaveURL(/\/new(?:\?|$)/)
    const composer = page.locator('textarea:visible:not([readonly])')
    await expect(composer).toBeEditable()
    await page.locator('input[type=file][multiple]').setInputFiles([
        { name: 'old-image.png', mimeType: 'image/png', buffer: png },
        { name: 'old-note.txt', mimeType: 'text/plain', buffer: Buffer.from('original note') },
    ])
    await composer.fill('attachment edit fixture')
    if (isMobile) await composer.locator('..').locator('button.btn-primary').click()
    else await composer.press('Control+Enter')
    await expect(page).toHaveURL(/\/chat\/[^/?]+/)
    const sessionId = decodeURIComponent(new URL(page.url()).pathname.split('/chat/')[1]!)
    const original = await settledUser(stack, sessionId, msg => rawText(msg.content).includes('attachment edit fixture'))
    const oldImages = images(original)
    const oldFiles = extractAttachmentsFromText(rawText(original.content)).attachments
    expect(oldImages).toHaveLength(1)
    expect(oldFiles.map(f => f.name)).toEqual(['old-note.txt'])
    await expect(userBubble(page)).toHaveCount(1)
    const draft = await edit(page)
    const editor = draft.getByRole('textbox', { name: 'Edit message' })
    await expect(editor).toHaveValue('attachment edit fixture')
    await expect(draft.getByTestId('edit-media-item')).toHaveCount(2)
    await expect(draft.getByTestId('edit-media-item').filter({ has: page.locator('img') })).toHaveCount(1)
    const bounds = await draft.boundingBox()
    expect(bounds).not.toBeNull()
    expect(bounds!.x).toBeGreaterThanOrEqual(-1)
    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(page.viewportSize()!.width + 1)
    await page.screenshot({ path: testInfo.outputPath('edit-draft.png') })
    await editor.focus()
    // A click on an otherwise noninteractive part of the draft must not send
    // keyboard focus down to the persistent main composer.
    await draft.evaluate(el => el.dispatchEvent(new MouseEvent('click', { bubbles: true })))
    await expect(editor).toBeFocused()
    await draft.locator('[data-media-kind=image] button').first().click()
    const lightbox = page.locator('[role=dialog][aria-modal=true]')
    await expect(lightbox).toBeVisible()
    await lightbox.getByTitle('Close', { exact: true }).click()
    await expect(lightbox).toHaveCount(0)
    await editor.fill('')
    // Remove both old references, then upload a distinct image. The original
    // physical files must remain valid on the original sibling branch.
    await draft.getByRole('button', { name: /Remove .*old-image\.png/ }).click()
    await draft.getByRole('button', { name: 'Remove old-note.txt' }).click()
    const submit = page.getByTestId('edit-submit')
    await expect(submit).toBeDisabled()
    await draft.getByTestId('edit-file-input').setInputFiles({ name: 'replacement.png', mimeType: 'image/png', buffer: png })
    await expect(draft.getByTestId('edit-media-item')).toHaveCount(1)
    await expect(submit).toBeEnabled()
    // Exercise the same paste helper used by the ordinary composer, without
    // mocking uploads or backend messages.
    const pasteUploadPath = /\/attachments\?name=pasted-note\.txt$/
    let releaseUpload!: () => void
    const uploadGate = new Promise<void>(resolve => { releaseUpload = resolve })
    // Hold the real request before sending it to the isolated server. No fake
    // response: the server receives and stores this upload after removal.
    await page.route(pasteUploadPath, async route => {
        await uploadGate
        await route.continue()
    })
    try {
        const pendingUpload = page.waitForRequest(pasteUploadPath)
        const finishedUpload = page.waitForResponse(pasteUploadPath)
        await editor.evaluate(el => {
            const clipboardData = new DataTransfer()
            clipboardData.items.add(new File(['pasted note'], 'pasted-note.txt', { type: 'text/plain' }))
            el.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }))
        })
        await pendingUpload
        await expect(draft.getByRole('button', { name: 'Remove pasted-note.txt' })).toBeVisible()
        await expect(submit).toBeDisabled()
        await draft.getByRole('button', { name: 'Remove pasted-note.txt' }).click()
        releaseUpload()
        expect((await finishedUpload).ok()).toBe(true)
        await expect(draft.getByRole('button', { name: 'Remove pasted-note.txt' })).toHaveCount(0)
    } finally {
        releaseUpload()
        await page.unroute(pasteUploadPath)
    }
    await expect(submit).toBeEnabled()
    const editedResponse = page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith('/edit'))
    if (isMobile) await submit.click()
    else await editor.press('Control+Enter')
    const res = await editedResponse
    expect(res.ok()).toBe(true)
    const body = res.request().postDataJSON()
    expect(body.newText).toBe('')
    expect(body.media.images).toHaveLength(1)
    expect(body.media.attachments).toEqual([])
    expect(body.expectedBranchId).toBeGreaterThan(0)
    expect(body.expectedTipId).toBeTruthy()
    expect(body.requestId).toBeTruthy()
    expect(body.media.images[0].url).toMatch(/^\/assets\//)
    expect(body.media.images[0].url).not.toBe(oldImages[0])
    const changed = await settledUser(stack, sessionId, msg => images(msg).includes(body.media.images[0].url))
    expect(changed.entryId).not.toBe(original.entryId)
    expect(rawText(changed.content)).toBe('')
    expect(images(changed)).toEqual([body.media.images[0].url])
    await expect(draft).toHaveCount(0)
    await expect(userBubble(page)).toHaveCount(1)
    const previous = page.getByRole('button', { name: 'Previous branch', exact: true })
    await expect(previous.last()).toBeVisible()
    await previous.last().click()
    const restored = await settledUser(stack, sessionId, msg => msg.entryId === original.entryId)
    expect(images(restored)).toEqual(oldImages)
    expect(extractAttachmentsFromText(rawText(restored.content)).attachments).toEqual(oldFiles)
    await expect(userBubble(page)).toContainText('old-note.txt')
    await expect(userBubble(page).locator('img')).toHaveCount(1)
    await expect.poll(() => userBubble(page).locator('img').evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0)
    await userBubble(page).getByText('old-note.txt', { exact: true }).click()
    const filePreview = page.locator('[role=dialog][aria-modal=true]')
    await expect(filePreview).toContainText('original note')
    await filePreview.getByRole('button').click()

    // Another device changes the branch after the editor captured its CAS.
    // The real server rejects the stale draft before moving the branch.
    const staleDraft = await edit(page)
    const staleEditor = staleDraft.getByRole('textbox', { name: 'Edit message' })
    await staleEditor.fill('stale draft - keep me')
    const moved = await stack.request('/api/chat/' + encodeURIComponent(sessionId) + '/navigate', 'POST', { entryId: original.entryId })
    expect(moved.ok).toBe(true)
    const staleResponse = page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith('/edit'))
    await page.getByTestId('edit-submit').click()
    expect((await staleResponse).status()).toBe(409)
    await expect(staleEditor).toHaveValue('stale draft - keep me')
    await expect(staleDraft.getByTestId('edit-media-item')).toHaveCount(2)
    await staleEditor.press('Escape')
    await expect(staleDraft).toHaveCount(0)
    await expect(userBubble(page)).toContainText('attachment edit fixture')
    for (const url of [oldImages[0]!, body.media.images[0].url]) {
        expect((await stack.request(url)).ok).toBe(true)
    }
    expect(readFileSync(oldFiles[0]!.absPath, 'utf8')).toBe('original note')
})

test('live media queue promotes one user bubble before the next reply settles', async ({ stack, page, isMobile }) => {
    const initial = 'E2E MEDIA QUEUE HOLD initial'
    const queuedText = 'E2E MEDIA QUEUE HOLD queued'
    const png = readFileSync(join(stack.workspaceDir, 'docs', 'tiny.png'))
    await stack.open(page)
    const sidebar = page.getByLabel('Open sidebar', { exact: true })
    if (await sidebar.isVisible()) await sidebar.click()
    await page.getByRole('button', { name: 'New Chat', exact: true }).click()
    const composer = page.locator('textarea:visible:not([readonly])')
    await composer.fill(initial)
    if (isMobile) await composer.locator('..').locator('button.btn-primary').click()
    else await composer.press('Control+Enter')
    await expect(page).toHaveURL(/\/chat\/[^/?]+/)
    const sessionId = decodeURIComponent(new URL(page.url()).pathname.split('/chat/')[1]!)
    await expect.poll(() => stack.modelCalls.some(c => c.stream && c.prompt.startsWith(initial))).toBe(true)
    expect((await readMessages(stack, sessionId)).isStreaming).toBe(true)
    await page.locator('input[type=file][multiple]').setInputFiles([
        { name: 'queued-image.png', mimeType: 'image/png', buffer: png },
        { name: 'queued-file.txt', mimeType: 'text/plain', buffer: Buffer.from('live queued file') },
    ])
    await composer.fill(queuedText)
    // Both ordinary queue lanes place the same host-attested input. Desktop
    // uses follow-up and mobile uses steer to cover each real branch.
    const queuePath = isMobile ? '/steer' : '/follow-up'
    const sendQueue = page.getByRole('button', { name: isMobile
        ? 'Steer: inject into the current reply immediately'
        : 'Follow-up: queue and send after the current reply finishes', exact: true })
    await expect(sendQueue).toBeEnabled()
    const posted = page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith(queuePath))
    await sendQueue.click()
    expect((await posted).ok()).toBe(true)
    const liveBubble = userBubble(page).filter({ hasText: queuedText })
    if (!isMobile) {
        await expect(liveBubble).toHaveCount(1)
        await expect(liveBubble.getByText('Queued', { exact: true })).toBeVisible()
    }
    // The real model provider delays the next stream's text. Check the live
    // state while it is still running, not after done/history refresh.
    await expect.poll(() => stack.modelCalls.some(c => c.stream && c.prompt.startsWith(queuedText)), { timeout: 30_000 }).toBe(true)
    await expect(liveBubble).toHaveCount(1, { timeout: 2_000 })
    await expect(liveBubble.getByText('Queued', { exact: true })).toHaveCount(0, { timeout: 2_000 })
    await expect(liveBubble.getByText('Injecting', { exact: true })).toHaveCount(0, { timeout: 2_000 })
    await expect(liveBubble.getByText('queued-file.txt', { exact: true })).toBeVisible({ timeout: 2_000 })
    await expect(liveBubble.locator('img')).toHaveCount(1, { timeout: 2_000 })
    expect((await readMessages(stack, sessionId)).isStreaming).toBe(true)
    const settled = await settledUser(stack, sessionId, msg => rawText(msg.content).startsWith(queuedText))
    expect(images(settled)).toHaveLength(1)
    expect(extractAttachmentsFromText(rawText(settled.content)).attachments.map(f => f.name)).toEqual(['queued-file.txt'])
    await expect(liveBubble).toHaveCount(1)
})
