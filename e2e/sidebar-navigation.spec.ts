import { test, expect } from './fixtures'

test('real core and extension sidebar pages can be pinned, unpinned, and reopened from More', async ({ page, stack, isMobile }, testInfo) => {
    await stack.open(page)
    const openSidebar = async () => {
        if (isMobile && !await page.locator('#sidebar-drawer').isChecked()) {
            await page.locator('[aria-label="Open sidebar"]:visible').click()
        }
    }
    await openSidebar()
    const nav = page.getByRole('navigation', { name: 'Navigation', exact: true })
    const more = nav.getByRole('button', { name: 'More', exact: true })
    const popup = page.getByRole('region', { name: 'More', exact: true })
    const core = ['Agents', 'Models', 'Extensions', 'Prompt Templates', 'MCP Servers']
    // Official extensions come from the real registry, not mocked UI entries.
    await expect(nav.getByRole('button', { name: 'Schedules', exact: true })).toBeVisible()
    await expect(nav.getByRole('button', { name: 'Hooks', exact: true })).toBeVisible()
    for (const label of core) await expect(nav.getByRole('button', { name: label, exact: true })).toHaveCount(0)
    const initialCount = await nav.getByRole('button', { name: /^Unpin / }).count()
    expect(initialCount).toBeLessThanOrEqual(4)
    await more.click()
    await expect(popup).toBeVisible()
    await page.screenshot({ path: testInfo.outputPath('sidebar-more.png') })
    for (const label of core) {
        await expect(popup.getByRole('button', { name: label, exact: true })).toBeVisible()
        await popup.getByRole('button', { name: 'Pin ' + label, exact: true }).click()
        await expect(nav.getByRole('button', { name: label, exact: true })).toHaveCount(1)
    }
    // User-chosen count is not capped at four/five.
    await expect(nav.getByRole('button', { name: /^Unpin / })).toHaveCount(initialCount + core.length)
    await page.screenshot({ path: testInfo.outputPath('sidebar-pinned.png') })
    const viewport = page.viewportSize()!
    const assertInsideViewport = async () => {
        await expect.poll(async () => {
            const box = await popup.boundingBox()
            const size = page.viewportSize()!
            return Boolean(box && box.x >= 0 && box.y >= 0 && box.width > 0 && box.height > 0 &&
                box.x + box.width <= size.width && box.y + box.height <= size.height)
        }).toBe(true)
    }
    await assertInsideViewport()
    if (isMobile) {
        await page.setViewportSize({ width: 320, height: 480 })
        await assertInsideViewport()
        await page.screenshot({ path: testInfo.outputPath('sidebar-short-viewport.png') })
        await page.setViewportSize(viewport)
        await assertInsideViewport()
    }
    await page.keyboard.press('Escape')
    await expect(popup).not.toBeVisible()

    await nav.getByRole('button', { name: 'Unpin Hooks', exact: true }).click()
    await nav.getByRole('button', { name: 'Unpin Agents', exact: true }).click()
    await page.reload()
    await openSidebar()
    await expect(nav.getByRole('button', { name: 'Schedules', exact: true })).toBeVisible()
    await expect(nav.getByRole('button', { name: 'Models', exact: true })).toBeVisible()
    await expect(nav.getByRole('button', { name: 'Agents', exact: true })).toHaveCount(0)
    await expect(nav.getByRole('button', { name: 'Hooks', exact: true })).toHaveCount(0)
    await more.click()
    await popup.getByRole('button', { name: 'Hooks', exact: true }).click()
    await expect(page).toHaveURL(/\/ext\/hooks\/hooks$/)
    await expect(popup).not.toBeVisible()
    if (isMobile) await page.getByRole('button', { name: 'Back', exact: true }).click()
    await openSidebar()
    await more.click()
    if (!isMobile) await expect(popup.getByRole('button', { name: 'Hooks', exact: true })).toHaveAttribute('aria-current', 'page')
    await popup.getByRole('button', { name: 'Agents', exact: true }).click()
    await expect(page).toHaveURL(/\/agents(?:\?|$)/)
    await expect(popup).not.toBeVisible()
    if (isMobile) await page.getByRole('button', { name: 'Back', exact: true }).click()
    await openSidebar()
    if (!isMobile) {
        await page.getByRole('button', { name: 'Collapse sidebar' }).click()
        await more.click()
        await expect(popup.getByRole('button', { name: 'Unpin Models', exact: true })).toBeVisible()
        await popup.getByRole('button', { name: 'Unpin Models', exact: true }).click()
        await expect(nav.getByRole('button', { name: 'Models', exact: true })).toHaveCount(0)
        await page.keyboard.press('Escape')
        await page.getByRole('button', { name: 'Expand sidebar' }).click()
    }
    // Empty preference survives a reload instead of silently restoring defaults.
    const remaining = initialCount + core.length - (isMobile ? 2 : 3)
    const unpinButtons = nav.getByRole('button', { name: /^Unpin / })
    // Mobile route back and drawer opening are animated; wait for the actual rows.
    await expect(unpinButtons).toHaveCount(remaining)
    for (let count = remaining; count > 0; count--) {
        await unpinButtons.first().click()
        await expect(unpinButtons).toHaveCount(count - 1)
    }
    await page.reload()
    await openSidebar()
    await expect(more).toBeVisible()
    await expect(nav.getByRole('button', { name: /^Unpin / })).toHaveCount(0)
    await more.click()
    await expect(popup.getByRole('button', { name: 'Pin Schedules', exact: true })).toBeVisible()
    await popup.getByRole('button', { name: 'Pin Schedules', exact: true }).click()
    await expect(nav.getByRole('button', { name: 'Schedules', exact: true })).toBeVisible()
    await page.keyboard.press('Escape')
})
