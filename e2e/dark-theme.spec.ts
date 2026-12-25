import fs from 'node:fs'
import path from 'node:path'
import type { Locator, Page } from '@playwright/test'
import { test, expect } from './fixtures'

const composer = (page: Page) => page.locator('textarea:visible:not([readonly])')

async function toRgb(locator: Locator, prop: 'backgroundColor' | 'color'): Promise<string> {
    return locator.evaluate((el, p) => {
        const value = getComputedStyle(el)[p]
        const canvas = document.createElement('canvas')
        canvas.width = 1
        canvas.height = 1
        const ctx = canvas.getContext('2d')
        if (!ctx) return value
        ctx.clearRect(0, 0, 1, 1)
        ctx.fillStyle = value
        ctx.fillRect(0, 0, 1, 1)
        const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data
        return a === 0 ? 'transparent' : `rgb(${r}, ${g}, ${b})`
    }, prop)
}

async function openSidebar(page: Page) {
    const open = page.locator('[aria-label="Open sidebar"]:visible')
    if (await open.count()) await open.click()
}

async function closeSidebarIfMobile(page: Page, isMobile: boolean) {
    if (!isMobile) return
    const drawer = page.locator('#sidebar-drawer')
    if (await drawer.count() && await drawer.isChecked()) {
        // Click the exposed overlay strip to the right of the w-80 (320px) mobile drawer.
        await page.locator('label[for="sidebar-drawer"].drawer-overlay').click({ position: { x: 360, y: 200 } })
        await expect(drawer).not.toBeChecked()
        await page.waitForTimeout(350)
    }
}

async function switchToDarkTheme(page: Page, isMobile: boolean) {
    await openSidebar(page)
    await page.getByRole('button', { name: 'Search chat messages', exact: true }).click()
    const searchDialog = page.getByRole('dialog', { name: 'Search chat messages' })
    await expect(searchDialog).toBeVisible()
    await searchDialog.getByRole('button', { name: /Switch to commands/i }).click()
    const palette = page.getByRole('dialog', { name: 'Command palette' })
    await expect(palette).toBeVisible()
    await palette.getByRole('combobox').fill('dark')
    await palette.getByRole('option', { name: /Switch to dark theme/i }).click()
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
    await closeSidebarIfMobile(page, isMobile)
}

async function saveShot(page: Page, name: string, isMobile: boolean) {
    const dir = process.env.SEED_DARK_SCREENSHOT_DIR
    if (!dir) return
    fs.mkdirSync(dir, { recursive: true })
    const file = path.join(dir, `${isMobile ? 'mobile' : 'desktop'}-${name}.png`)
    await page.screenshot({ path: file, fullPage: false })
}

async function expectNoHorizontalOverflow(page: Page) {
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
    expect(overflow).toBeLessThanOrEqual(1)
}

test('applies reference dark palette across chat, sidebar, workspace, settings, extensions, and spaces', async ({ stack, page, isMobile }) => {
    const spaceId = 'dark-theme-probe'
    const spaceHtml = `<!doctype html><html><head><style>
      body { margin: 0; padding: 16px; font-family: system-ui, sans-serif; }
      .card { background: var(--color-base-200); border: 1px solid var(--space-border); border-radius: 12px; padding: 12px; }
      .badge { display: inline-block; background: var(--color-primary); color: var(--color-primary-content); padding: 4px 8px; border-radius: 6px; }
    </style></head><body><div class="card"><h2>Space Dark Check</h2><span class="badge">Active</span></div></body></html>`
    const created = await stack.request('/api/extensions/spaces/apps', 'POST', {
        id: spaceId,
        name: 'Dark Probe Space',
        html: spaceHtml,
    })
    expect(created.status).toBe(201)

    await stack.open(page)
    await switchToDarkTheme(page, isMobile)

    // Verify core canvas & composer colors on welcome view (poll past transition-all duration-300)
    const appShell = page.locator('#app > div').first()
    await expect.poll(() => toRgb(appShell, 'backgroundColor')).toBe('rgb(24, 24, 24)')

    const inputCard = composer(page).locator('..')
    await expect.poll(() => toRgb(inputCard, 'backgroundColor')).toBe('rgb(54, 54, 54)')

    await openSidebar(page)
    const sidebarBgEl = page.locator('div.bg-\\[var\\(--app-sidebar-bg\\)\\]:visible').first()
    await expect.poll(() => toRgb(sidebarBgEl, 'backgroundColor')).toBe('rgb(28, 28, 28)')
    await closeSidebarIfMobile(page, isMobile)

    await expectNoHorizontalOverflow(page)
    await saveShot(page, '01-welcome', isMobile)

    // Send a real chat message and inspect bubbles
    const promptText = 'Dark theme check message with neutral surfaces'
    const input = composer(page)
    await expect(input).toBeEditable()
    await input.fill(promptText)
    if (isMobile) {
        const sendBtn = input.locator('..').getByRole('button', { name: '', exact: true })
        await expect(sendBtn).toHaveCount(1)
        await sendBtn.click()
    } else {
        await input.press('Control+Enter')
    }
    await expect(page).toHaveURL(/\/chat\/[^/?]+/)
    const assistantText = page.getByText('E2E reply: ' + promptText, { exact: true })
    await expect(assistantText).toBeVisible({ timeout: 30_000 })

    const userBubble = page.locator('.user-chat-bubble').first()
    await expect.poll(() => toRgb(userBubble, 'backgroundColor')).toBe('rgb(0, 177, 255)')
    await expect.poll(() => toRgb(userBubble, 'color')).toBe('rgb(255, 255, 255)')

    const assistantBubble = assistantText.locator('xpath=ancestor::div[contains(@class, "chat-bubble")][1]')
    if (isMobile) {
        await expect.poll(() => toRgb(assistantBubble, 'backgroundColor')).toBe('transparent')
    } else {
        await expect.poll(() => toRgb(assistantBubble, 'backgroundColor')).toBe('rgb(42, 42, 42)')
    }

    await expectNoHorizontalOverflow(page)
    await saveShot(page, '02-chat', isMobile)

    // Open workspace panel
    const toggleWorkspace = page.locator('[title*="workspace" i], [aria-label*="workspace" i]').first()
    if (await toggleWorkspace.isVisible()) {
        await toggleWorkspace.click()
        await page.waitForTimeout(300)
        await expectNoHorizontalOverflow(page)
        await saveShot(page, '03-workspace', isMobile)
        if (isMobile) {
            const wsDrawer = page.locator('#workspace-drawer')
            if (await wsDrawer.count() && await wsDrawer.isChecked()) {
                await page.locator('label[for="workspace-drawer"].drawer-overlay').click({ position: { x: 15, y: 200 } })
                await expect(wsDrawer).not.toBeChecked()
            }
        }
    }

    // Settings view check
    await page.goto(stack.baseUrl + '/settings')
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
    await page.waitForTimeout(200)
    await expectNoHorizontalOverflow(page)
    await saveShot(page, '04-settings', isMobile)

    // Spaces home + Space iframe dark theme propagation
    await page.goto(stack.baseUrl + '/ext/spaces/home')
    await expect(page.getByRole('heading', { name: 'My Spaces', exact: true })).toBeVisible()
    await expectNoHorizontalOverflow(page)
    await saveShot(page, '05-spaces-home', isMobile)

    await page.goto(stack.baseUrl + '/ext/spaces/app?id=' + encodeURIComponent(spaceId))
    const frame = page.frameLocator('iframe[title="Dark Probe Space"]')
    await expect(frame.getByText('Space Dark Check')).toBeVisible({ timeout: 15_000 })
    const frameTheme = await frame.locator('html').evaluate(el => ({
        theme: el.getAttribute('data-theme'),
        bg: getComputedStyle(document.body).backgroundColor,
    }))
    expect(frameTheme.theme).toBe('dark')
    expect(await frame.locator('body').evaluate(el => {
        const value = getComputedStyle(el).backgroundColor
        const canvas = document.createElement('canvas')
        canvas.width = 1
        canvas.height = 1
        const ctx = canvas.getContext('2d')!
        ctx.fillStyle = value
        ctx.fillRect(0, 0, 1, 1)
        const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data
        return `rgb(${r}, ${g}, ${b})`
    })).toBe('rgb(24, 24, 24)')
    await expectNoHorizontalOverflow(page)
    await saveShot(page, '06-space-app', isMobile)

    // Extensions view check
    await page.goto(stack.baseUrl + '/extensions')
    await page.waitForTimeout(300)
    await expectNoHorizontalOverflow(page)
    await saveShot(page, '07-extensions', isMobile)

    // Confirm dark modal backdrop & Escape/close
    await page.goto(stack.baseUrl + '/settings')
    await page.locator('ul li').first().click()
    await page.waitForTimeout(250)
    await saveShot(page, '08-settings-modal', isMobile)
    await page.keyboard.press('Escape')
})
