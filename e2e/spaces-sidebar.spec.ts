import type { Locator } from '@playwright/test'
import { test, expect } from './fixtures'

const appsPath = '/api/extensions/spaces/apps'
const html = '<!doctype html><html><body><p>Space sidebar fixture</p></body></html>'
const moreLabel = 'View more'

async function expectWithinVisualViewport(panel: Locator) {
    await expect(panel).toBeVisible()
    const bounds = await panel.evaluate(el => {
        const rect = el.getBoundingClientRect()
        const viewport = window.visualViewport
        const left = viewport?.offsetLeft ?? 0
        const top = viewport?.offsetTop ?? 0
        return {
            left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom,
            viewportLeft: left, viewportTop: top,
            viewportRight: left + (viewport?.width ?? window.innerWidth),
            viewportBottom: top + (viewport?.height ?? window.innerHeight),
        }
    })
    expect(bounds.left).toBeGreaterThanOrEqual(bounds.viewportLeft - 1)
    expect(bounds.right).toBeLessThanOrEqual(bounds.viewportRight + 1)
    expect(bounds.top).toBeGreaterThanOrEqual(bounds.viewportTop - 1)
    expect(bounds.bottom).toBeLessThanOrEqual(bounds.viewportBottom + 1)
}

test('Spaces sidebar lists only four apps and opens the complete Spaces home via View more', async ({ page, stack, isMobile }, testInfo) => {
    const create = async (n: number) => {
        const response = await stack.request(appsPath, 'POST', { id: 'sidebar-space-' + n, name: 'E2E Space ' + n, html })
        expect(response.status).toBe(201)
    }
    const names = async () => {
        const response = await stack.request(appsPath)
        expect(response.ok).toBe(true)
        return (await response.json()).payload.apps.map((app: { name: string }) => app.name) as string[]
    }
    for (let n = 1; n <= 4; n++) await create(n)
    await stack.open(page)
    const openSidebar = page.locator('[aria-label="Open sidebar"]:visible')
    if (isMobile) await openSidebar.click()
    await expect(page.getByRole('button', { name: 'Spaces', exact: true })).toHaveCSS('font-size', '14px')
    await expect(page.getByRole('button', { name: 'Spaces', exact: true })).toHaveCSS('font-weight', '600')
    const rows = page.getByText(/^E2E Space [1-5]$/, { exact: true })
    const more = page.getByRole('button', { name: moreLabel, exact: true })
    await expect(rows).toHaveCount(4)
    await expect(more).toHaveCount(0)

    if (isMobile) {
        // A short/narrow visible viewport (e.g. landscape or keyboard) forces
        // the item menu to fit independently from the expanded sidebar.
        const initial = page.viewportSize()!
        await page.setViewportSize({ width: 320, height: 440 })
        const trigger = rows.last().locator('..').getByRole('button', { name: 'More', exact: true })
        const menu = page.locator('body > ul[data-seed-ext-scope="spaces"]')
        await trigger.tap()
        await expectWithinVisualViewport(menu)
        await expect(trigger).toHaveAttribute('aria-expanded', 'true')
        // Simulate delayed delivery of a scroll notification after the browser
        // already brought the anchor into view. Geometry has not changed.
        await page.evaluate(() => window.dispatchEvent(new Event('scroll')))
        await expect(menu.getByRole('button', { name: 'Rename' })).toBeVisible()
        await expect(menu.getByRole('button', { name: 'Pin', exact: true })).toBeVisible()
        await page.screenshot({ path: testInfo.outputPath('spaces-item-menu-small.png') })
        await page.touchscreen.tap(5, 5)
        await expect(menu).not.toBeVisible()
        await trigger.tap()
        await expect(menu).toBeVisible()
        await page.keyboard.press('Escape')
        await expect(menu).not.toBeVisible()
        await trigger.tap()
        await expect(menu).toBeVisible()
        await page.setViewportSize(initial)
        await expectWithinVisualViewport(menu)
        await page.keyboard.press('Escape')
        await expect(menu).not.toBeVisible()
    }

    if (!isMobile) {
        await page.getByRole('button', { name: 'Collapse sidebar' }).click()
        await page.getByRole('button', { name: 'Spaces', exact: true }).click()
        const popover = page.locator('body > div[data-seed-ext-scope="spaces"]')
        await expectWithinVisualViewport(popover)
        await expect(popover.getByText(/^E2E Space [1-5]$/, { exact: true })).toHaveCount(4)
        await expect(popover.getByRole('button', { name: moreLabel, exact: true })).toHaveCount(0)
        await expect(popover.getByRole('button', { name: 'Manage All Spaces' })).toBeVisible()
        await page.keyboard.press('Escape')
        await page.getByRole('button', { name: 'Expand sidebar' }).click()
    }

    // The fifth app arrives through the real server's change event.
    await create(5)
    // Preserve server-defined pinned/recent ordering and keep hidden apps accessible via home.
    const all = await names()
    expect(all).toHaveLength(5)
    await expect(more).toBeVisible()
    await expect(rows).toHaveText(all.slice(0, 4))
    await expect(page.getByText(all[4], { exact: true })).toHaveCount(0)
    await page.screenshot({ path: testInfo.outputPath('spaces-sidebar-four.png') })

    if (!isMobile) {
        await page.getByRole('button', { name: 'Collapse sidebar' }).click()
        await page.getByRole('button', { name: 'Spaces', exact: true }).click()
        const popover = page.locator('body > div[data-seed-ext-scope="spaces"]')
        await expect(popover.getByText(/^E2E Space [1-5]$/, { exact: true })).toHaveText(all.slice(0, 4))
        await popover.getByRole('button', { name: moreLabel, exact: true }).click()
        await expect(popover).not.toBeVisible()
    } else {
        await more.click()
        await expect(page.locator('#sidebar-drawer')).not.toBeChecked()
    }

    await expect(page).toHaveURL(/\/ext\/spaces\/home$/)
    await expect(page.getByRole('heading', { name: 'My Spaces', exact: true })).toBeVisible()
    for (const name of all) await expect(page.getByRole('heading', { name, exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: /^(Pin|Unpin)$/ })).toHaveCount(0)
})

test('Space AI edit and runtime repair keep neutral icon-only controls and prefill the right prompt', async ({ page, stack }) => {
    const appId = 'sidebar-ai-controls'
    const appName = 'E2E AI Controls'
    const appHtml = '<!doctype html><html><body><button id="raise">Raise an error</button>'
        + '<script>document.getElementById("raise").addEventListener("click", () => { throw new Error("E2E space runtime failure") })</script></body></html>'
    const created = await stack.request(appsPath, 'POST', { id: appId, name: appName, html: appHtml })
    expect(created.status).toBe(201)

    async function assertNeutralIcon(button: Locator, label: string) {
        await expect(button).toBeVisible()
        await expect(button).toHaveAttribute('aria-label', label)
        await expect(button).toHaveAttribute('title', label)
        await expect(button).toHaveText('')
        const icon = button.locator('svg')
        await expect(icon).toHaveCount(1)
        await expect(icon).toBeVisible()
        // Resolve the real theme color in the button's own shadow/host context.
        const colors = await icon.evaluate(el => {
            const probe = document.createElement('span')
            probe.style.color = 'var(--color-base-content)'
            probe.style.display = 'none'
            el.parentElement!.appendChild(probe)
            try {
                return { actual: getComputedStyle(el).color, neutral: getComputedStyle(probe).color }
            } finally { probe.remove() }
        })
        expect(colors.actual).toBe(colors.neutral)
    }

    const editPrompt = 'Update space "' + appName + '" (id: ' + appId + '): '
    const input = page.locator('textarea:visible:not([readonly])')
    await stack.open(page, '/ext/spaces/home')
    const cardEdit = page.getByRole('button', { name: 'AI Edit', exact: true })
    await assertNeutralIcon(cardEdit, 'AI Edit')
    await cardEdit.click()
    await expect(page).toHaveURL(/\/new(?:\?|$)/)
    await expect(input).toHaveValue(editPrompt)

    const appUrl = stack.baseUrl + '/ext/spaces/app?id=' + encodeURIComponent(appId)
    await page.goto(appUrl)
    const appEdit = page.getByRole('button', { name: 'Edit with AI', exact: true })
    await assertNeutralIcon(appEdit, 'Edit with AI')
    await appEdit.click()
    await expect(page).toHaveURL(/\/new(?:\?|$)/)
    await expect(input).toHaveValue(editPrompt)

    await page.goto(appUrl)
    await page.frameLocator('iframe[title="E2E AI Controls"]').getByRole('button', { name: 'Raise an error' }).click()
    const fix = page.getByRole('button', { name: 'Fix with AI', exact: true })
    await assertNeutralIcon(fix, 'Fix with AI')
    await fix.click()
    await expect(page).toHaveURL(/\/new(?:\?|$)/)
    await expect(input).toHaveValue(/^Fix runtime error in space "E2E AI Controls" \(id: sidebar-ai-controls\): .*E2E space runtime failure/)
})
