import type { Locator, Page } from '@playwright/test'
import { test, expect } from './fixtures'

test.use({ stackOptions: { feedResearchFixture: true, headerActionsFixture: true } })

async function measureHeader(page: Page, anchor: Locator, expected: number, hasTooltip = false) {
    const header = page.locator('.navbar').filter({ has: anchor })
    await expect(header).toBeVisible()
    const actions = header.locator(':scope > div:last-child')
    await expect.poll(async () => await actions.locator('button:visible, label.swap:visible, [role=button]:visible').count()).toBe(expected)
    const geometry = await actions.evaluate(el => {
        const bar = el.closest<HTMLElement>('.navbar')!
        const rect = bar.getBoundingClientRect()
        const controls = Array.from(el.querySelectorAll<HTMLElement>('button,label.swap,[role=button]'))
            .filter(button => button.getClientRects().length && button.getBoundingClientRect().width > 0)
            .map(button => {
                const b = button.getBoundingClientRect()
                return { label: button.title || button.getAttribute('aria-label'), left: b.left, right: b.right, width: b.width }
            }).sort((a, b) => a.left - b.left)
        const leftContentRight = Math.max(...Array.from(bar.firstElementChild!.querySelectorAll<HTMLElement>('button,[role=button],span'))
            .filter(node => node.getClientRects().length && node.getBoundingClientRect().top >= rect.top && node.getBoundingClientRect().bottom <= rect.bottom)
            .map(node => node.getBoundingClientRect().right), rect.left)
        return {
            leftContentRight,
            gap: getComputedStyle(el).columnGap,
            gaps: controls.slice(1).map((control, i) => control.left - controls[i]!.right),
            controls, left: rect.left, right: rect.right,
            barOverflow: bar.scrollWidth - bar.clientWidth,
            viewportOverflow: document.documentElement.scrollWidth - innerWidth,
        }
    })
    expect(geometry.gap).toBe('10px')
    for (const gap of geometry.gaps) expect(Math.abs(gap - 10)).toBeLessThanOrEqual(1)
    expect(geometry.controls[0]!.left).toBeGreaterThanOrEqual(geometry.left)
    expect(geometry.leftContentRight).toBeLessThanOrEqual(geometry.controls[0]!.left + 1)
    expect(geometry.controls.at(-1)!.right).toBeLessThanOrEqual(geometry.right + 1)
    // DaisyUI tooltip pseudo-elements contribute to scrollWidth even when invisible.
    if (!hasTooltip) expect(geometry.barOverflow).toBeLessThanOrEqual(1)
    expect(geometry.viewportOverflow).toBeLessThanOrEqual(1)
    return geometry
}

test('shared top navigation uses the same PC spacing for chat and extension actions', async ({ page, stack, isMobile }, testInfo) => {
    const created = await stack.request('/api/sessions/' + stack.agentId, 'POST', { firstMessage: 'A long conversation title to exercise narrow top navigation without hiding any action buttons' })
    expect(created.ok).toBe(true)
    const id = (await created.json()).payload.id
    const app = await stack.request('/api/extensions/spaces/apps', 'POST', { id: 'header-fixture', name: 'Header fixture with a long title', html: '<html><body>isolated fixture</body></html>' })
    expect(app.status).toBe(201)
    await stack.open(page)
    const sidebar = page.getByLabel('Open sidebar', { exact: true })
    if (await sidebar.isVisible()) await sidebar.click()
    await page.getByRole('button', { name: 'Familiar', exact: true }).click()
    await page.getByRole('combobox', { name: 'Bind Host Agent' }).selectOption(stack.agentId)
    await page.getByRole('button', { name: 'Start Talking', exact: true }).click()
    await expect(page.getByRole('button', { name: 'Open Familiar panel' })).toBeVisible()
    const familiarRoute = new URL(page.url()).pathname
    const widths = isMobile ? [390, 320] : [1440]
    for (const width of widths) {
        await page.setViewportSize({ width, height: isMobile ? 844 : 900 })
        await stack.open(page, '/chat/' + encodeURIComponent(id))
        const phone = page.getByTitle('Start voice call', { exact: true })
        await expect(phone).toBeVisible()
        await expect(page.getByTitle('Notifications: Disabled', { exact: true })).toHaveCount(0)
        const chat = await measureHeader(page, phone, isMobile ? 5 : 3)
        await testInfo.attach(`chat-${width}`, { body: JSON.stringify(chat), contentType: 'application/json' })
        await page.screenshot({ path: testInfo.outputPath(`chat-${width}.png`), animations: 'disabled' })
        await stack.open(page, familiarRoute)
        await expect(page.getByRole('button', { name: 'Open Familiar panel' })).toBeVisible()
        const familiarHeader = await measureHeader(page, page.getByTitle('Start voice call', { exact: true }), isMobile ? 4 : 3)
        await testInfo.attach(`familiar-${width}`, { body: JSON.stringify(familiarHeader), contentType: 'application/json' })
        await page.screenshot({ path: testInfo.outputPath(`familiar-${width}.png`), animations: 'disabled' })
        await stack.open(page, '/ext/feed/feed')
        const feed = await measureHeader(page, page.getByTestId('feed-tools').locator('button').first(), 3)
        await testInfo.attach(`feed-${width}`, { body: JSON.stringify(feed), contentType: 'application/json' })
        await page.screenshot({ path: testInfo.outputPath(`feed-${width}.png`), animations: 'disabled' })
        await stack.open(page, '/ext/spaces/app?id=header-fixture')
        const spaces = await measureHeader(page, page.getByTitle('Edit with AI', { exact: true }), 3)
        await testInfo.attach(`spaces-${width}`, { body: JSON.stringify(spaces), contentType: 'application/json' })
        await page.screenshot({ path: testInfo.outputPath(`spaces-${width}.png`), animations: 'disabled' })
        await stack.open(page, '/ext/hooks/hooks')
        const hooks = await measureHeader(page, page.getByTitle('New Hook', { exact: true }), 1)
        await testInfo.attach(`hooks-${width}`, { body: JSON.stringify(hooks), contentType: 'application/json' })
        await page.screenshot({ path: testInfo.outputPath(`hooks-${width}.png`), animations: 'disabled' })
        await stack.open(page, '/logs')
        const log = await measureHeader(page, page.locator('label.swap'), 2, true)
        await testInfo.attach(`log-${width}`, { body: JSON.stringify(log), contentType: 'application/json' })
        await page.screenshot({ path: testInfo.outputPath(`log-${width}.png`), animations: 'disabled' })
        await stack.open(page, '/models?providerId=e2e-provider')
        const model = await measureHeader(page, page.getByTitle('Sync', { exact: true }), 3)
        await testInfo.attach(`model-detail-${width}`, { body: JSON.stringify(model), contentType: 'application/json' })
        await page.screenshot({ path: testInfo.outputPath(`model-detail-${width}.png`), animations: 'disabled' })
        await stack.open(page, '/chat/' + encodeURIComponent(id))
        const entry = page.getByTitle('README.md', { exact: true })
        if (!await entry.isVisible()) await page.getByTitle('Workspace (Ctrl+B)', { exact: true }).click()
        await expect(entry).toBeVisible()
        await entry.click()
        const viewer = page.getByRole('region', { name: /README\.md$/ })
        const heading = viewer.locator('.markdown-body').getByRole('heading', { name: 'E2E workspace' })
        await expect(heading).toBeVisible()
        await heading.evaluate(node => {
            const selection = window.getSelection()!
            const range = document.createRange()
            range.selectNodeContents(node)
            selection.removeAllRanges()
            selection.addRange(range)
            document.dispatchEvent(new Event('selectionchange'))
        })
        await expect(viewer.getByTitle('Reference selection', { exact: true })).toBeVisible()
        const detail = viewer.locator('.navbar')
        const controls = detail.locator(':scope > div:last-child > button:visible')
        await expect(controls).toHaveCount(6)
        const geometry = await detail.evaluate(el => {
            const bar = el.getBoundingClientRect()
            const left = el.firstElementChild!.getBoundingClientRect()
            const buttons = Array.from(el.querySelectorAll<HTMLElement>(':scope > div:last-child > button')).map(button => {
                const b = button.getBoundingClientRect()
                return { left: b.left, right: b.right, width: b.width, top: b.top, bottom: b.bottom }
            })
            return { buttons, leftRight: left.right, barRight: bar.right, overflow: el.scrollWidth - el.clientWidth }
        })
        expect(geometry.buttons).toHaveLength(6)
        expect(geometry.buttons.every(button => button.width === 32)).toBe(true)
        expect(geometry.buttons[0]!.left).toBeGreaterThanOrEqual(geometry.leftRight - 1)
        for (let i = 1; i < geometry.buttons.length; i++) expect(geometry.buttons[i]!.left - geometry.buttons[i - 1]!.right).toBeCloseTo(10, 0)
        expect(geometry.buttons.at(-1)!.right).toBeLessThanOrEqual(geometry.barRight)
        expect(geometry.overflow).toBeLessThanOrEqual(1)
        await testInfo.attach(`workspace-detail-${width}`, { body: JSON.stringify(geometry), contentType: 'application/json' })
        await page.screenshot({ path: testInfo.outputPath(`workspace-detail-${width}.png`), animations: 'disabled' })
    }
    expect(stack.modelRequests).toBe(0)
})
