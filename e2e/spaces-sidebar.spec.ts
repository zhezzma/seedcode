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
})
