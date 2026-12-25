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
    // Four hollow dots are the visual icon, while the existing More label remains accessible.
    const moreIcon = more.locator('svg')
    await expect(moreIcon).toHaveAttribute('fill', 'none')
    await expect(moreIcon.locator('circle')).toHaveCount(4)
    await expect(more).toHaveText('More')
    const core = ['Agents', 'Models', 'Extensions', 'Prompt Templates', 'MCP Servers']
    // Official extensions come from the real registry, not mocked UI entries.
    await expect(nav.getByRole('button', { name: 'Schedules', exact: true })).toBeVisible()
    await expect(nav.getByRole('button', { name: 'Hooks', exact: true })).toBeVisible()
    const hooksUnpin = nav.getByRole('button', { name: 'Unpin Hooks', exact: true })
    if (isMobile) {
        await expect(hooksUnpin).toHaveCSS('opacity', '1')
    } else {
        await page.mouse.move(1000, 80)
        await expect(hooksUnpin).toHaveCSS('opacity', '0')
        await nav.getByRole('button', { name: 'Hooks', exact: true }).hover()
        await expect(hooksUnpin).toHaveCSS('opacity', '1')
        await page.mouse.move(1000, 80)
        await hooksUnpin.focus()
        await expect(hooksUnpin).toHaveCSS('opacity', '1')
        await hooksUnpin.blur()
    }
    for (const label of core) await expect(nav.getByRole('button', { name: label, exact: true })).toHaveCount(0)
    const initialCount = await nav.getByRole('button', { name: /^Unpin / }).count()
    expect(initialCount).toBeLessThanOrEqual(4)
    await more.click()
    await expect(popup).toBeVisible()
    if (!isMobile) {
        const anchor = await more.boundingBox()
        const menu = await popup.boundingBox()
        expect(menu!.x).toBeGreaterThanOrEqual(anchor!.x + anchor!.width)
    }
    await expect(popup.getByRole('button', { name: 'Hooks', exact: true })).toHaveCount(0)
    await expect(popup.getByText('Pinned', { exact: true })).toHaveCount(0)
    await expect(popup.getByText('More destinations', { exact: true })).toHaveCount(0)
    await expect(popup.getByRole('button', { name: 'Pin Agents', exact: true })).toHaveCSS('opacity', '1')
    await page.screenshot({ path: testInfo.outputPath('sidebar-more.png') })
    for (const label of core) {
        await expect(popup.getByRole('button', { name: label, exact: true })).toBeVisible()
        await popup.getByRole('button', { name: 'Pin ' + label, exact: true }).click()
        await expect(nav.getByRole('button', { name: label, exact: true })).toHaveCount(1)
        await expect(popup.getByRole('button', { name: label, exact: true })).toHaveCount(0)
    }
    // User-chosen count is not capped at four/five.
    await expect(nav.getByRole('button', { name: /^Unpin / })).toHaveCount(initialCount + core.length)
    await expect(popup.getByText('All entries are pinned')).toBeVisible()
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
        await expect(popup.getByRole('button', { name: 'Models', exact: true })).toHaveCount(0)
        await expect(popup.getByRole('button', { name: 'Pin Hooks', exact: true })).toBeVisible()
        const anchor = await more.boundingBox()
        const menu = await popup.boundingBox()
        expect(menu!.x).toBeGreaterThanOrEqual(anchor!.x + anchor!.width)
        await page.keyboard.press('Escape')
        await page.getByRole('button', { name: 'Expand sidebar' }).click()
        await nav.getByRole('button', { name: 'Models', exact: true }).hover()
        await nav.getByRole('button', { name: 'Unpin Models', exact: true }).click()
        await expect(nav.getByRole('button', { name: 'Models', exact: true })).toHaveCount(0)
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

test('Familiar stays selected after navigating into its real hidden conversation', async ({ page, stack, isMobile }, testInfo) => {
    await stack.open(page)
    const openSidebar = async () => {
        if (isMobile && !await page.locator('#sidebar-drawer').isChecked()) {
            await page.locator('[aria-label="Open sidebar"]:visible').click()
        }
    }
    await openSidebar()
    const nav = page.getByRole('navigation', { name: 'Navigation', exact: true })
    const familiar = nav.getByRole('button', { name: 'Familiar', exact: true })
    await familiar.click()
    await page.getByRole('combobox', { name: /Bind Host Agent/ }).selectOption(stack.agentId)
    await page.getByRole('textbox', { name: 'Name', exact: true }).fill('E2E Sidebar Familiar')
    await page.getByRole('button', { name: 'Start Talking', exact: true }).click()
    await expect(page).toHaveURL(/\/chat\/[^/?]+/)
    await openSidebar()
    await expect(familiar).toHaveAttribute('aria-current', 'page')
    await expect(familiar.locator('..')).toHaveClass(/bg-base-300/)
    await page.screenshot({ path: testInfo.outputPath('familiar-active.png') })

    // Active selection must be derived, not remembered from the clicked button.
    await page.reload()
    await openSidebar()
    await expect(familiar).toHaveAttribute('aria-current', 'page')
    await nav.getByRole('button', { name: 'Unpin Familiar', exact: true }).click()
    await nav.getByRole('button', { name: 'More', exact: true }).click()
    const popup = page.getByRole('region', { name: 'More', exact: true })
    await expect(popup.getByRole('button', { name: 'Familiar', exact: true })).toHaveAttribute('aria-current', 'page')
    await page.keyboard.press('Escape')
    await page.getByRole('button', { name: 'New Chat', exact: true }).click()
    await expect(page).toHaveURL(/\/new(?:\?|$)/)
    await openSidebar()
    await nav.getByRole('button', { name: 'More', exact: true }).click()
    await expect(popup.getByRole('button', { name: 'Familiar', exact: true })).not.toHaveAttribute('aria-current', 'page')
})
