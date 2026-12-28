import { test, expect, selectFamiliarChatModel } from './fixtures'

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
    if (isMobile) {
        // A real touch tap, rather than a synthetic mouse click, toggles More.
        await more.tap()
        await expect(popup).toBeVisible()
        await more.tap()
        await expect(popup).not.toBeVisible()
    } else {
        await more.hover()
        await expect(popup).toBeVisible()
        const anchor = (await more.boundingBox())!
        const menu = (await popup.boundingBox())!
        const mouseY = anchor.y + anchor.height / 2
        // The 8px gap must not dismiss the right-side submenu.
        await page.mouse.move(anchor.x + anchor.width + 4, mouseY)
        await expect(popup).toBeVisible()
        await page.mouse.move(menu.x + 10, mouseY)
        // Stay over the panel longer than the 220ms leave delay.
        await page.waitForTimeout(300)
        await expect(popup).toBeVisible()
        await page.mouse.move(1000, 80)
        await expect(popup).not.toBeVisible()

        await more.focus()
        await more.press('Enter')
        await expect(popup).toBeVisible()
        await expect(popup.getByRole('button', { name: 'Agents', exact: true })).toBeFocused()
        await page.keyboard.press('Escape')
        await expect(popup).not.toBeVisible()
        await expect(more).toBeFocused()

        // A mouse click must not turn off a menu just opened by hover.
        await more.hover()
        await expect(popup).toBeVisible()
        await more.click()
        await expect(popup).toBeVisible()
        await page.keyboard.press('Escape')
        await expect(popup).not.toBeVisible()
        await page.waitForTimeout(300)
        await expect(popup).not.toBeVisible()

        // A narrow desktop window still has a real mouse, even in drawer layout.
        const desktopViewport = page.viewportSize()!
        await page.setViewportSize({ width: 800, height: 720 })
        await page.locator('[aria-label="Open sidebar"]:visible').click()
        await more.hover()
        await expect(popup).toBeVisible()
        await page.keyboard.press('Escape')
        await expect(popup).not.toBeVisible()
        await page.mouse.move(700, 50)
        await page.setViewportSize(desktopViewport)
    }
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
    await openSidebar()
    await more.click()
    if (!isMobile) await expect(popup.getByRole('button', { name: 'Hooks', exact: true })).toHaveAttribute('aria-current', 'page')
    await popup.getByRole('button', { name: 'Agents', exact: true }).click()
    await expect(page).toHaveURL(/\/agents(?:\?|$)/)
    await expect(popup).not.toBeVisible()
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
    // Drawer opening is animated; wait for the actual rows.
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
    await page.getByRole('textbox', { name: 'Name', exact: true }).fill('E2E Sidebar Familiar')
    await selectFamiliarChatModel(page)
    await page.getByRole('button', { name: 'Start Talking', exact: true }).click()
    await expect(page).toHaveURL(/\/chat\/[^/?]+/)
    await openSidebar()
    await expect(familiar).toHaveAttribute('aria-current', 'page')
    await expect(familiar.locator('..')).toHaveClass(/bg-base-300/)
    const familiarId=decodeURIComponent(new URL(page.url()).pathname.split('/chat/')[1]!)
    const agents=await stack.request('/api/agents')
    expect(agents.ok).toBe(true)
    expect((await agents.json()).payload).toContainEqual(expect.objectContaining({id:'familiar',name:'\u966a\u4f34\u7cbe\u7075 \u00b7 E2E Sidebar Familiar'}))
    const session=await stack.request('/api/sessions/'+encodeURIComponent(familiarId)+'/info')
    expect(session.ok).toBe(true)
    expect((await session.json()).payload).toMatchObject({agentId:'familiar',sessionCategory:'familiar',hiddenFromListings:true,origin:{'familiar-dedicated':expect.any(Object)}})
    const sessions=await stack.request('/api/sessions')
    expect(sessions.ok).toBe(true)
    expect((await sessions.json()).payload.sessions.some((row:{id:string})=>row.id===familiarId)).toBe(false)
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

test('More hover closes even when the mouse moves directly into a Space iframe or outside the window', async ({ page, stack, isMobile }) => {
    test.skip(isMobile, 'Mouse hover is a desktop-only interaction')
    const appId = 'sidebar-hover-iframe'
    const appName = 'Hover iframe test'
    const created = await stack.request('/api/extensions/spaces/apps', 'POST', {
        id: appId, name: appName,
        html: '<!doctype html><html><body><h1>Hover iframe</h1><div style="height:500px">Sandboxed Space</div></body></html>',
    })
    expect(created.status).toBe(201)
    await stack.open(page, '/ext/spaces/app?id=' + appId)
    const nav = page.getByRole('navigation', { name: 'Navigation', exact: true })
    const more = nav.getByRole('button', { name: 'More', exact: true })
    const popup = page.getByRole('region', { name: 'More', exact: true })
    const iframe = page.locator('iframe[title="Hover iframe test"]')
    await expect(page.frameLocator('iframe[title="Hover iframe test"]').getByRole('heading', { name: 'Hover iframe' })).toBeVisible()

    async function moveFromTriggerIntoPanel() {
        await more.hover()
        await expect(popup).toBeVisible()
        await expect(iframe).toHaveCSS('pointer-events', 'none')
        const anchor = (await more.boundingBox())!
        const panel = (await popup.boundingBox())!
        const y = anchor.y + anchor.height / 2
        await page.mouse.move(anchor.x + anchor.width + 4, y)
        await page.mouse.move(panel.x + 10, y)
        await page.waitForTimeout(300)
        await expect(popup).toBeVisible()
    }

    await moveFromTriggerIntoPanel()
    const frameBox = (await iframe.boundingBox())!
    // A direct physical pointer jump into the sandboxed child browsing context
    // must close the parent menu even if the parent never sees pointermove.
    await page.mouse.move(frameBox.x + frameBox.width - 20, frameBox.y + frameBox.height / 2)
    await expect(popup).not.toBeVisible()
    await expect(more).toHaveAttribute('aria-expanded', 'false')
    await expect(iframe).toHaveCSS('pointer-events', 'auto')

    await moveFromTriggerIntoPanel()
    await page.mouse.move(-5, -5)
    await expect(popup).not.toBeVisible()

    // Moving the panel itself by pinning an entry must not count as a user
    // moving the mouse away; keep the submenu open until the next real move.
    await moveFromTriggerIntoPanel()
    await popup.getByRole('button', { name: 'Pin Agents', exact: true }).click()
    await expect(nav.getByRole('button', { name: 'Agents', exact: true })).toBeVisible()
    await page.waitForTimeout(300)
    await expect(popup).toBeVisible()
    // No extra hover over the repositioned panel: the pointer jumps straight
    // from its old location into the iframe area. Parent hit-testing still works.
    await page.mouse.move(frameBox.x + frameBox.width - 20, frameBox.y + frameBox.height / 2)
    await expect(popup).not.toBeVisible()
})


test('mobile top-level destinations share sidebar navigation and genuine details retain Back', async ({ page, stack, isMobile }) => {
    test.skip(!isMobile, 'Desktop already has a persistent sidebar')
    const created = await stack.request('/api/extensions/spaces/apps', 'POST', {
        id: 'nav-peer', name: 'Peer Space', html: '<!doctype html><p>Peer application</p>',
    })
    expect(created.status).toBe(201)
    await stack.open(page)
    const hamburger = page.locator('[aria-label="Open sidebar"]:visible')
    const back = page.getByRole('button', { name: 'Back', exact: true })
    const nav = page.getByRole('navigation', { name: 'Navigation', exact: true })
    const popup = page.getByRole('region', { name: 'More', exact: true })
    async function openDestination(label: string, url: RegExp) {
        await expect(hamburger).toHaveCount(1)
        await expect(back).toHaveCount(0)
        await hamburger.click()
        // The extension manifest and the drawer transition may still be settling.
        await expect(nav.getByRole('button', { name: 'Familiar', exact: true })).toBeVisible()
        const pinned = nav.getByRole('button', { name: label, exact: true })
        if (label === 'Hooks' || label === 'Schedules') await pinned.click()
        else {
            await nav.getByRole('button', { name: 'More', exact: true }).click()
            await popup.getByRole('button', { name: label, exact: true }).click()
        }
        await expect(page).toHaveURL(url)
        await expect(page.locator('#sidebar-drawer')).not.toBeChecked()
    }
    for (const [label, url] of [
        ['Hooks', /\/ext\/hooks\/hooks$/],
        ['Schedules', /\/ext\/scheduler\/cron$/],
        ['Agents', /\/agents$/],
        ['Models', /\/models$/],
        ['Extensions', /\/extensions$/],
        ['Prompt Templates', /\/prompts$/],
        ['MCP Servers', /\/mcp$/],
    ] as const) await openDestination(label, url)
    await expect(hamburger).toHaveCount(1)
    await hamburger.click()
    await page.getByRole('button', { name: 'All Spaces', exact: true }).click()
    await expect(page).toHaveURL(/\/ext\/spaces\/home$/)
    await expect(hamburger).toHaveCount(1)
    await expect(back).toHaveCount(0)
    await hamburger.click()
    await page.locator('[data-seed-ext-host="spaces:sidebar"]').getByText('Peer Space', { exact: true }).click()
    await expect(page).toHaveURL(/\/ext\/spaces\/app\?id=nav-peer$/)
    await expect(page.frameLocator('iframe[title="Peer Space"]').getByText('Peer application')).toBeVisible()
    await openDestination('Agents', /\/agents$/)
    await page.locator('[data-seed-content-area="main"] li:visible').first().click()
    await expect(page).toHaveURL(/\/agents\?agentId=/)
    await expect(hamburger).toHaveCount(0)
    await expect(back).toBeVisible()
    await back.click()
    await expect(page).toHaveURL(/\/agents$/)
    await expect(hamburger).toBeVisible()
    // Deep-linked top-level settings use the same shared ViewHeader.
    await page.goto(stack.baseUrl + '/settings')
    await expect(hamburger).toHaveCount(1)
    await expect(back).toHaveCount(0)
})
