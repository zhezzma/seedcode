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
    // The automation harness may report a sandbox service-worker error at startup; wait for the actual user-triggered error.
    await expect(page.getByText(/E2E space runtime failure/)).toBeVisible()
    const fix = page.getByRole('button', { name: 'Fix with AI', exact: true })
    await assertNeutralIcon(fix, 'Fix with AI')
    await fix.click()
    await expect(page).toHaveURL(/\/new(?:\?|$)/)
    await expect(input).toHaveValue(/^Fix runtime error in space "E2E AI Controls" \(id: sidebar-ai-controls\): .*E2E space runtime failure/)
})


test('retained space pages keep live iframe state across real navigation and isolate app instances', async ({ page, stack, isMobile }) => {
    const ids = ['retained-a', 'retained-b']
    for (const id of ids) {
        const response = await stack.request(appsPath, 'POST', {
            id, name: id,
            html: '<!doctype html><html><body><input id="draft" aria-label="Draft"><output id="events">0</output><script>SeedApp.onDataChange(() => {const o = document.getElementById("events"); o.textContent = String(Number(o.textContent) + 1);});</script></body></html>',
        })
        expect(response.status).toBe(201)
    }
    await stack.open(page)
    const detailGets: string[] = []
    page.on('request', req => {
        const path = new URL(req.url()).pathname
        if (req.method() === 'GET' && ids.some(id => path === appsPath + '/' + id)) detailGets.push(path)
    })
    async function open(id: string) {
        if (isMobile) await page.locator('[aria-label="Open sidebar"]:visible').click()
        await page.locator('[data-seed-ext-host="spaces:sidebar"]').getByText(id, { exact: true }).click()
        await expect(page).toHaveURL(new RegExp('id=' + id + '$'))
        await expect(page.frameLocator('iframe[title="' + id + '"]').getByRole('textbox', { name: 'Draft' })).toBeVisible()
    }
    async function newChat() {
        if (isMobile) await page.locator('[aria-label="Open sidebar"]:visible').click()
        await page.getByRole('button', { name: 'New Chat', exact: true }).click()
        await expect(page).toHaveURL(/\/new(?:[/?]|$)/)
    }
    await open(ids[0])
    const draftA = page.frameLocator('iframe[title="' + ids[0] + '"]').getByRole('textbox', { name: 'Draft' })
    await draftA.fill('unsaved first draft')
    await open(ids[1])
    const draftB = page.frameLocator('iframe[title="' + ids[1] + '"]').getByRole('textbox', { name: 'Draft' })
    await draftB.fill('second draft')
    // Hidden frames still receive their own live data events, but cannot open foreground UI.
    const update = await stack.request(appsPath + '/' + ids[0] + '/kv/test', 'PUT', { value: 'changed' })
    expect(update.ok).toBeTruthy()
    await expect(page.frameLocator('iframe[title="' + ids[0] + '"]').locator('#events')).toHaveText('1')
    const hiddenConfirm = await page.frameLocator('iframe[title="' + ids[0] + '"]').locator('#draft').evaluate(async el => {
        const win = el.ownerDocument.defaultView as unknown as { SeedApp: { ui: { confirm: (message: string) => Promise<boolean> } } }
        return await win.SeedApp.ui.confirm('Hidden app should not interrupt')
    })
    expect(hiddenConfirm).toBe(false)
    await expect(page).toHaveURL(/id=retained-b$/)
    await newChat()
    await open(ids[0])
    await expect(draftA).toHaveValue('unsaved first draft')
    await expect(page.locator('iframe[title="' + ids[1] + '"]')).not.toBeVisible()
    await expect(page.getByRole('button', { name: 'Edit with AI', exact: true })).toHaveCount(1)
    expect(detailGets.filter(path => path.endsWith('/' + ids[0]))).toHaveLength(1)
    await open(ids[1])
    await expect(draftB).toHaveValue('second draft')
    expect(detailGets.filter(path => path.endsWith('/' + ids[1]))).toHaveLength(1)
    await page.getByRole('button', { name: 'Reload', exact: true }).click()
    await expect(draftB).toHaveValue('')
    expect(detailGets.filter(path => path.endsWith('/' + ids[1]))).toHaveLength(2)

    // A deleted cached app must not keep stale UI when the same ID is recreated.
    const removed = await stack.request(appsPath + '/' + ids[0], 'DELETE')
    expect(removed.ok).toBeTruthy()
    await expect(page.locator('iframe[title="' + ids[0] + '"]')).toHaveCount(0)
    const recreated = await stack.request(appsPath, 'POST', {
        id: ids[0], name: ids[0], html: '<!doctype html><html><body><input id="draft" aria-label="Draft" value="recreated"></body></html>',
    })
    expect(recreated.status).toBe(201)
    await expect(page.locator('iframe[title="' + ids[0] + '"]')).toHaveCount(1)
    await expect(page).toHaveURL(/id=retained-b$/)
    await open(ids[0])
    await expect(draftA).toHaveValue('recreated')
})


test('sidebar action icons share a vertical line with and without scrolling', async ({ page, stack, isMobile }, testInfo) => {
    const createSpace = async (n: number) => {
        expect((await stack.request(appsPath, 'POST', { id: 'aligned-space-' + n, name: 'Aligned Space ' + n, html })).status).toBe(201)
    }
    const createSession = async (n: number) => {
        const response = await stack.request('/api/sessions/' + stack.agentId, 'POST', { firstMessage: 'Aligned session ' + n })
        expect(response.ok).toBe(true)
        return (await response.json()).payload.id as string
    }
    await createSpace(1)
    const archived = await createSession(0)
    expect((await stack.request('/api/sessions/' + encodeURIComponent(archived) + '/archive', 'POST')).ok).toBe(true)
    await createSession(1)
    await stack.open(page)
    if (isMobile) await page.getByLabel('Open sidebar', { exact: true }).click()
    const nav = page.getByRole('navigation', { name: 'Navigation', exact: true })
    const group = page.getByRole('button', { name: 'Group', exact: true })
    if (await group.getAttribute('aria-pressed') !== 'true') await group.click()
    const sidebar = group.locator('../..')
    const pin = nav.getByRole('button', { name: /^Unpin / }).first()
    const allSpaces = sidebar.getByRole('button', { name: 'All Spaces', exact: true })
    const spaceMenu = sidebar.getByText(/^Aligned Space [1-5]$/, { exact: true }).first().locator('..').getByRole('button', { name: 'More', exact: true })
    const add = sidebar.getByRole('button', { name: 'New chat with this agent', exact: true }).first()
    const sessionMenu = sidebar.locator('a button[aria-haspopup="menu"]').first()
    const conversationScroll = sidebar.locator('.sidebar-scroll').last()
    const check = async (width: number, stage: string, viewMore = false) => {
        const controls = [pin, allSpaces, spaceMenu, group, add, sessionMenu, ...(viewMore ? [sidebar.getByRole('button', { name: moreLabel, exact: true })] : [])]
        for (const control of controls) await expect(control).toBeAttached()
        const centers = await Promise.all(controls.map(control => control.locator('svg').evaluate(svg => {
            const r = svg.getBoundingClientRect()
            return r.x + r.width / 2
        })))
        expect(Math.max(...centers) - Math.min(...centers)).toBeLessThanOrEqual(1)
        console.log('Sidebar icon centers', width, stage, centers, 'scroll', await conversationScroll.evaluate(el => ({ client: el.clientHeight, content: el.scrollHeight })))
        await page.screenshot({ path: testInfo.outputPath('sidebar-' + stage + '-' + width + '.png') })
    }
    const widths = isMobile ? [390, 320] : [1440]
    for (const width of widths) {
        await page.setViewportSize({ width, height: isMobile ? 844 : 900 })
        await expect.poll(() => conversationScroll.evaluate(el => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(1)
        await check(width, 'short')
    }
    for (let n = 2; n <= 5; n++) await createSpace(n)
    for (let n = 2; n <= 16; n++) await createSession(n)
    await page.reload()
    if (isMobile && !await page.locator('#sidebar-drawer').isChecked()) await page.getByLabel('Open sidebar', { exact: true }).click()
    await expect(sidebar.getByRole('button', { name: moreLabel, exact: true })).toBeAttached()
    for (const width of widths) {
        await page.setViewportSize({ width, height: isMobile ? 844 : 900 })
        await expect.poll(() => conversationScroll.evaluate(el => el.scrollHeight - el.clientHeight)).toBeGreaterThan(0)
        await check(width, 'long', true)
    }
    // Same icon column in archive, and both folders and menus remain usable.
    await sidebar.getByRole('tab', { name: 'Archived', exact: true }).click()
    await check(widths.at(-1)!, 'archived', true)
    await sessionMenu.click()
    await expect(page.getByRole('menuitem', { name: 'Unarchive', exact: true })).toBeVisible()
    await page.keyboard.press('Escape')
    await add.locator('..').click({ position: { x: 8, y: 8 } })
    await expect(sessionMenu).toHaveCount(0)
    await add.locator('..').click({ position: { x: 8, y: 8 } })
    await expect(sessionMenu).toBeAttached()
    expect(stack.modelRequests).toBe(0)
})
