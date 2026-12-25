import type { Page } from '@playwright/test'
import { test, expect } from './fixtures'

const composer = (page: Page) => page.locator('textarea:visible:not([readonly])')
const activeSession = (page: Page) => decodeURIComponent(new URL(page.url()).pathname.split('/chat/')[1] || '')
async function openSidebar(page: Page) {
    const open = page.locator('[aria-label="Open sidebar"]:visible')
    if (await open.count()) await open.click()
}
async function newChat(page: Page) {
    await openSidebar(page)
    await page.getByRole('button', { name: 'New Chat', exact: true }).click()
    await expect(page).toHaveURL(/\/new(?:\?|$)/)
    await expect(composer(page)).toBeEditable()
}
async function send(page: Page, text: string, mobile: boolean) {
    const input = composer(page)
    await expect(input).toBeEditable()
    await input.fill(text)
    if (mobile) {
        // The current icon-only send action has no accessible name; scope to
        // the composer and require the unique unnamed button, not global CSS.
        const button = input.locator('..').getByRole('button', { name: '', exact: true })
        await expect(button).toHaveCount(1)
        await button.click()
    } else {
        await input.press('Control+Enter')
    }
    await expect(page).toHaveURL(/\/chat\/[^/?]+/)
    await expect(page.getByText('E2E reply: ' + text, { exact: true })).toBeVisible({ timeout: 30_000 })
    await expect(page.getByRole('link', { name: 'Workspace guide' })).toBeVisible()
    return activeSession(page)
}
async function openSearch(page: Page) {
    await openSidebar(page)
    await page.getByRole('button', { name: 'Search chat messages', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'Search chat messages' })
    await expect(dialog).toBeVisible()
    return dialog
}

test('creates two real sessions, streams and persists a reply, and searches history back to the correct message', async ({ stack, page, isMobile }) => {
    await stack.open(page)
    await newChat(page)
    const firstText = 'E2E first history marker 314159'
    const first = await send(page, firstText, isMobile)
    // Wait on the real server's committed history, not just streamed DOM text.
    await expect.poll(async () => {
        const response = await stack.request('/api/sessions/messages/search?q=' + encodeURIComponent(firstText))
        if (!response.ok) return false
        const body = await response.json()
        return body.payload.hits.some((hit: {sessionId:string;role:string;snippet:string}) =>
            hit.sessionId === first && hit.role === 'assistant' && hit.snippet.includes(firstText))
    }, { timeout: 20_000 }).toBe(true)

    await newChat(page)
    const secondText = 'E2E second current marker 271828'
    const second = await send(page, secondText, isMobile)
    expect(second).not.toBe(first)

    const dialog = await openSearch(page)
    await dialog.getByRole('button', { name: 'Filter agent' }).click()
    await dialog.getByRole('button', { name: 'E2E Agent', exact: true }).click()
    const search = dialog.getByRole('searchbox', { name: 'Search chat messages' })
    await search.fill('E2E nonexistent unique text 161803')
    await expect(dialog.getByText('No matching messages')).toBeVisible()
    await search.fill(firstText)
    const result = dialog.getByRole('button').filter({ hasText: firstText }).filter({ hasText: 'Assistant' })
    await expect(result).toHaveCount(1)
    await result.click()
    await expect(dialog).not.toBeVisible()
    await expect.poll(() => activeSession(page)).toBe(first)
    await expect(page.getByText('E2E reply: ' + firstText, { exact: true })).toBeVisible()
    await expect(page.getByText('E2E reply: ' + secondText, { exact: true })).not.toBeVisible()

    await page.reload()
    await expect.poll(() => activeSession(page)).toBe(first)
    await expect(page.getByText('E2E reply: ' + firstText, { exact: true })).toBeVisible()
    const info = await stack.request('/api/sessions/' + encodeURIComponent(first) + '/info')
    expect(info.ok).toBe(true)
    await expect.poll(async () => {
        const response = await stack.request('/api/sessions/search?q=' + encodeURIComponent(first))
        if (!response.ok) return false
        return JSON.stringify(await response.json()).includes(first)
    }).toBe(true)
})

test('opens chat markdown links, follows relative documents, returns through history and closes the viewer', async ({ stack, page, isMobile }) => {
    await stack.open(page)
    await newChat(page)
    const text = 'E2E workspace navigation marker 141421'
    const session = await send(page, text, isMobile)
    await page.getByRole('link', { name: 'Workspace guide' }).click()
    let guide = page.getByRole('region', { name: /docs[\\/]guide\.md$/i })
    await expect(guide).toBeVisible()
    await expect(guide.getByRole('heading', { name: 'Workspace guide', exact: true })).toBeVisible()
    await guide.getByRole('link', { name: 'Nested note', exact: true }).click()
    const nested = page.getByRole('region', { name: /nested[\\/]note\.md$/i })
    await expect(nested.getByRole('heading', { name: 'Nested note', exact: true })).toBeVisible()
    await nested.getByTitle('Back', { exact: true }).click()
    await expect(guide.getByRole('heading', { name: 'Workspace guide', exact: true })).toBeVisible()
    await guide.getByRole('button', { name: 'Close', exact: true }).click()
    await expect(guide).not.toBeVisible()
    await expect.poll(() => activeSession(page)).toBe(session)
    await expect(page.getByText('E2E reply: ' + text, { exact: true })).toBeVisible()

    // Actual workspace file tree and Preview action, independently of the
    // assistant's markdown link. No route or file response interception.
    const readme = page.getByTitle('README.md', { exact: true })
    if (!await readme.isVisible()) await page.getByTitle('Workspace (Ctrl+B)', { exact: true }).click()
    await expect(readme).toBeVisible()
    await readme.click()
    const rootFile = page.getByRole('region', { name: /README\.md$/i })
    await expect(rootFile).toBeVisible()
    await expect(rootFile.locator('.markdown-body')).toBeVisible()
    await expect(rootFile.getByRole('link', { name: 'Workspace guide' })).toBeVisible()
    await rootFile.getByRole('link', { name: 'Workspace guide' }).click()
    await expect(guide.getByRole('heading', { name: 'Workspace guide', exact: true })).toBeVisible()
    await guide.getByTitle('Back', { exact: true }).click()
    await expect(rootFile.getByRole('link', { name: 'Workspace guide' })).toBeVisible()
    await rootFile.getByRole('button', { name: 'Close', exact: true }).click()
    await expect(rootFile).not.toBeVisible()
    await expect.poll(() => activeSession(page)).toBe(session)
})

test('connection tooltip stays within the visible header viewport and closes via keyboard or touch', async ({ stack, page, isMobile }) => {
    await stack.open(page)
    await newChat(page)
    const status = page.getByRole('button', { name: 'Connected', exact: true })
    await expect(status).toBeVisible()
    if (isMobile) await status.tap()
    else await status.focus()
    if (!isMobile) await status.press('Enter')
    const tip = page.locator('#chat-status-tooltip')
    await expect(status).toHaveAttribute('aria-expanded', 'true')
    await expect(tip).toBeVisible()
    const box = await tip.boundingBox()
    const viewport = page.viewportSize()
    expect(box).not.toBeNull()
    expect(viewport).not.toBeNull()
    expect(box!.x).toBeGreaterThanOrEqual(-1)
    expect(box!.x + box!.width).toBeLessThanOrEqual(viewport!.width + 1)
    expect(box!.y + box!.height).toBeLessThanOrEqual(viewport!.height + 1)
    if (isMobile) await composer(page).tap()
    else await status.press('Escape')
    await expect(status).toHaveAttribute('aria-expanded', 'false')
    await expect(tip).not.toBeVisible()
})

test('discovers and executes deferred extension tools in a real chat', async ({ stack, page, isMobile }) => {
    await stack.open(page)
    await newChat(page)
    await send(page, 'E2E DISCOVER SPACE APP', isMobile)
    await expect(page.getByText('E2E TOOL DISCOVERY FAILED', { exact: false })).toHaveCount(0)
    await expect(page.getByText('E2E native discovery complete', { exact: true })).toBeVisible()
})
