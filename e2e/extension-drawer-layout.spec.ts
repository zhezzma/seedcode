import type { Locator, Page } from '@playwright/test'
import { test, expect } from './fixtures'

/**
 * Extension drawer layout contract: the host hands the mounted view a definite
 * height (mount node fills the drawer scroll body), so a view whose root is
 * `h-full flex flex-col` with an inner `overflow-y-auto` region keeps its own
 * header fixed and scrolls only that region. The host body must not scroll.
 */
function drawerChain(page: Page, extensionId: string) {
    // Module-based openDrawer hosts carry only the extension id; slot views carry "<id>:<viewId>".
    const mount = page.locator(`[data-seed-ext-host="${extensionId}"] > [data-seed-ext-scope]`)
    const body = page.locator(`[data-seed-ext-host="${extensionId}"]`).locator('xpath=..')
    const root = mount.locator(':scope > div')
    return { body, mount, root }
}

async function box(locator: Locator, what = 'element') {
    const rect = await locator.boundingBox()
    expect(rect, `${what} must be laid out`).not.toBeNull()
    return rect!
}

async function expectViewFillsBody(body: Locator, root: Locator) {
    const bodyBox = await box(body, 'drawer body')
    const rootBox = await box(root, 'view root')
    // No host padding around the view: the view manages its own insets and scrolling.
    expect(rootBox.x).toBe(bodyBox.x)
    expect(rootBox.width).toBe(bodyBox.width)
    expect(Math.abs(rootBox.height - bodyBox.height), 'view root height must equal drawer body height').toBeLessThanOrEqual(1)
    const [scrollHeight, clientHeight, scrollTop] = await body.evaluate(el => [el.scrollHeight, el.clientHeight, el.scrollTop])
    expect(scrollHeight, 'host drawer body must not overflow').toBe(clientHeight)
    expect(scrollTop).toBe(0)
}

async function expectCenteredAvatar(root: Locator, expectedTop?: number) {
    const rootBox = await box(root)
    const header = root.locator(':scope > div.shrink-0')
    const avatar = header.getByRole('button', { name: 'Change avatar', exact: true })
    const close = root.getByRole('button', { name: 'Close panel', exact: true })
    const avatarBox = await box(avatar, 'drawer avatar')
    const closeBox = await box(close, 'drawer close')
    expect(avatarBox.width).toBe(72)
    expect(avatarBox.height).toBe(72)
    expect(Math.abs(avatarBox.x + 36 - (rootBox.x + rootBox.width / 2))).toBeLessThanOrEqual(1)
    expect(closeBox.x).toBeGreaterThan(avatarBox.x + avatarBox.width)
    expect(closeBox.y).toBeLessThanOrEqual(avatarBox.y + 1)
    if (expectedTop !== undefined) expect(Math.abs(avatarBox.y - expectedTop)).toBeLessThanOrEqual(1)
    await expect(close).toHaveCount(1)
    await expect(header.getByRole('button', { name: /^(Refresh|Refreshing)$/ })).toHaveCount(0)
    // Full height ownership means no host header above the extension's own header.
    expect(Math.abs(rootBox.y - (await box(header)).y)).toBeLessThanOrEqual(1)
    await expect(header.getByRole('button', { name: /^(Activity|Plans|Messages|Files|Customize)$/ })).toHaveCount(5)
}

test('Familiar drawer keeps identity header and tabs fixed while only the tab content scrolls', async ({ page, stack }, testInfo) => {
    test.setTimeout(180_000)
    await stack.open(page)
    if ((page.viewportSize()?.width ?? 0) < 1024) await page.getByLabel('Open sidebar', { exact: true }).click()
    await page.getByRole('button', { name: 'Familiar', exact: true }).click()
    await page.getByRole('combobox', { name: 'Bind Host Agent' }).selectOption(stack.agentId)
    await page.getByRole('button', { name: 'Start Talking', exact: true }).click()
    const chatAvatar = page.getByRole('button', { name: 'Open Familiar panel' })
    const mobile = (page.viewportSize()?.width ?? 0) < 1024
    await expect(chatAvatar).toBeVisible()
    const initialTop = mobile ? (await box(chatAvatar)).y : undefined
    await chatAvatar.click()

    const { body, root } = drawerChain(page, 'familiar')
    const header = root.locator(':scope > div.shrink-0')
    const activityTab = header.getByRole('button', { name: 'Activity', exact: true })
    const content = root.locator(':scope > .overflow-y-auto')
    await expect(header).toBeVisible()
    await expect(content).toBeVisible()
    await expectCenteredAvatar(root, initialTop)
    const drawer = body.locator('xpath=..')
    await expect(drawer).toHaveAttribute('role', 'dialog')
    await expect(drawer.locator(':scope > .border-b')).toHaveCount(0)
    await page.screenshot({ path: testInfo.outputPath('familiar-centered-light.png'), animations: 'disabled' })

    // Real activities created through the panel form until the list outgrows the content region.
    const cap = 40
    let created = 0
    while (created < cap && !(await content.evaluate(el => el.scrollHeight > el.clientHeight))) {
        created++
        await root.getByRole('button', { name: 'New', exact: true }).click()
        await root.getByRole('textbox', { name: 'Activity title' }).fill(`E2E scroll ${created}`)
        await root.getByRole('button', { name: 'Create activity', exact: true }).click()
        // Creating opens the new activity's detail view; return to the list before measuring again.
        await expect(root.getByRole('heading', { name: `E2E scroll ${created}`, exact: true })).toBeVisible()
        await root.getByRole('button', { name: 'Activities', exact: true }).click()
        await expect(root.getByText(`E2E scroll ${created}`, { exact: true })).toBeVisible()
    }
    expect(created, 'list must overflow the content region').toBeGreaterThan(1)
    expect(await content.evaluate(el => el.scrollHeight > el.clientHeight), `list must overflow the content region (created ${created})`).toBe(true)
    await expectViewFillsBody(body, root)

    // Real wheel scrolling over the list moves the content region only (list is newest-first).
    const headerY = (await box(header, 'identity header')).y
    const oldest = root.getByText('E2E scroll 1', { exact: true })
    const oldestY = (await box(oldest, 'oldest activity')).y
    await content.hover()
    await page.mouse.wheel(0, 4000)
    await expect.poll(() => content.evaluate(el => el.scrollTop)).toBeGreaterThan(0)
    expect((await box(oldest, 'oldest activity after scroll')).y).toBeLessThan(oldestY)
    expect((await box(header, 'identity header')).y).toBe(headerY)
    await expect(activityTab).toBeInViewport()
    await expectViewFillsBody(body, root)
    // Visual artifact for review: header and tabs in place, list scrolled.
    await page.screenshot({ path: testInfo.outputPath('familiar-drawer-scrolled.png'), animations: 'disabled' })
    await page.mouse.wheel(0, -4000)
    await expect.poll(() => content.evaluate(el => el.scrollTop)).toBe(0)
    expect((await box(oldest, 'oldest activity after scroll back')).y).toBe(oldestY)
    expect((await box(header, 'identity header')).y).toBe(headerY)

    // The avatar is the only editor entry on every tab. Entering files/messages/memory still refreshes automatically.
    const avatarEditor = header.getByRole('button', { name: 'Change avatar', exact: true })
    const avatarDialog = root.getByRole('dialog', { name: 'Avatar', exact: true })
    for (const [tab, endpoint] of [['Activity', ''], ['Plans', ''], ['Messages', 'events'], ['Files', 'files'], ['Customize', 'memory']]) {
        const tabButton = header.getByRole('button', { name: tab, exact: true })
        const refreshed = endpoint ? page.waitForResponse(r => r.url().endsWith('/api/extensions/familiar/' + endpoint) && r.request().method() === 'GET' && r.ok()) : undefined
        await tabButton.click()
        await refreshed
        await expect(root.getByRole('button', { name: 'Avatar', exact: true })).toHaveCount(0)
        await avatarEditor.click()
        await expect(avatarDialog.getByRole('button', { name: 'Upload image', exact: true })).toBeVisible()
        await avatarDialog.getByRole('button', { name: 'Cancel', exact: true }).click()
        await expect(avatarDialog).not.toBeVisible()
        await expectViewFillsBody(body, root)
    }
    await expect(root.getByRole('button', { name: /IDENTITY\.md/ })).toBeVisible()
    await activityTab.click()
    await root.getByText('E2E scroll 1', { exact: true }).click()
    const back = root.getByRole('button', { name: 'Activities', exact: true })
    await expect(back).toBeVisible()
    await expect(header).not.toBeVisible()
    await expectViewFillsBody(body, root)
    await back.click()
    await expect(header).toBeVisible()
    await expectViewFillsBody(body, root)

    // Detail retains its own close button; reopening can return to the saved detail.
    await root.getByText('E2E scroll 1', { exact: true }).click()
    await root.getByRole('button', { name: 'Close panel', exact: true }).click()
    await expect(root).toHaveCount(0)
    await chatAvatar.click()
    await root.getByRole('button', { name: 'Activities', exact: true }).click()
    await root.getByRole('button', { name: 'Close panel', exact: true }).click()
    await expect(root).toHaveCount(0)

    // Perform the real theme command before opening the same panel again.
    const sidebar = page.getByLabel('Open sidebar', { exact: true })
    if (await sidebar.isVisible()) await sidebar.click()
    await page.getByRole('button', { name: 'Search chat messages', exact: true }).click()
    const search = page.getByRole('dialog', { name: 'Search chat messages' })
    await search.getByRole('button', { name: /Switch to commands/i }).click()
    const palette = page.getByRole('dialog', { name: 'Command palette' })
    await palette.getByRole('combobox').fill('dark')
    await palette.getByRole('option', { name: /Switch to dark theme/i }).click()
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
    if (mobile && await page.locator('#sidebar-drawer').isChecked()) {
        await page.locator('label[for="sidebar-drawer"].drawer-overlay').click({ position: { x: 360, y: 200 } })
        await expect(page.locator('#sidebar-drawer')).not.toBeChecked()
    }
    if (mobile) await page.setViewportSize({ width: 320, height: 844 })
    const darkTop = mobile ? (await box(chatAvatar)).y : undefined
    await chatAvatar.click()
    await expectCenteredAvatar(root, darkTop)
    await expectViewFillsBody(body, root)
    await page.screenshot({ path: testInfo.outputPath('familiar-centered-dark.png'), animations: 'disabled' })
    await root.getByText('E2E scroll 1', { exact: true }).click()
    await expect(root.getByRole('button', { name: 'Close panel', exact: true })).toBeInViewport()
    expect(await root.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
    await root.getByRole('button', { name: 'Close panel', exact: true }).click()
    await expect(root).toHaveCount(0)
})
