import { test, expect } from './fixtures'

test('start page picker launches sidebar pages, Spaces, last standalone page and Home only at the root', async ({ page, stack }, testInfo) => {
    await stack.open(page, '/settings')
    const picker = page.getByRole('button', { name: 'Start page' })
    const menu = page.getByRole('listbox', { name: 'Start page' })
    const choose = async (label: string) => {
        await picker.click()
        await expect(menu).toBeVisible()
        // Every option must render on a single line inside the viewport. The native
        // Android popup sized itself to the narrow trigger and wrapped long labels.
        const boxes = await menu.getByRole('option').evaluateAll(nodes => nodes.map(node => {
            const r = node.getBoundingClientRect()
            return { text: node.textContent?.trim() ?? '', width: r.width, right: r.right, height: r.height }
        }))
        for (const box of boxes) {
            expect(box.right, `"${box.text}" overflows the viewport`).toBeLessThanOrEqual(page.viewportSize()!.width)
        }
        const heights = boxes.map(box => box.height)
        expect(Math.max(...heights) - Math.min(...heights), 'an option wrapped onto a second line').toBeLessThan(2)
        await menu.getByRole('option', { name: label, exact: true }).click()
        await expect(menu).toHaveCount(0)
    }
    await expect(picker).toHaveText('Home')
    await picker.click()
    await expect(menu).toBeVisible()
    // The first two are fixed; extension entries follow the live manifest order.
    const labels = (await menu.getByRole('option').allTextContents()).map(text => text.trim())
    expect(labels.slice(0, 2)).toEqual(['Last used page', 'Home'])
    expect(labels.slice(2).sort()).toEqual(['Familiar', 'Hooks', 'Schedules', 'Spaces'])
    await expect(menu.getByRole('option', { name: 'Home', exact: true })).toHaveAttribute('aria-selected', 'true')
    await page.screenshot({ path: testInfo.outputPath('start-page-menu.png') })
    // Clicking outside dismisses without changing the value.
    await page.mouse.click(4, 4)
    await expect(menu).toHaveCount(0)
    await expect(picker).toHaveText('Home')

    await choose('Spaces')
    await expect(picker).toHaveText('Spaces')
    await page.reload()
    await expect(picker).toHaveText('Spaces')
    await expect(page).toHaveURL(stack.baseUrl + '/settings')
    await page.screenshot({ path: testInfo.outputPath('start-page.png') })
    expect(await picker.evaluate(el => { const r = el.getBoundingClientRect(); return r.right <= innerWidth && r.width > 0 })).toBe(true)
    await page.goto(stack.baseUrl + '/')
    await expect(page).toHaveURL(stack.baseUrl + '/ext/spaces/home')
    await expect(page.getByRole('heading', { name: 'My Spaces', exact: true })).toBeVisible()

    await page.goto(stack.baseUrl + '/settings')
    await choose('Hooks')
    await page.goto(stack.baseUrl + '/')
    await expect(page).toHaveURL(stack.baseUrl + '/ext/hooks/hooks')
    await expect(page.locator('[data-seed-content-area="main"] [data-seed-ext-scope="hooks"]').first()).toBeVisible()
    await page.goto(stack.baseUrl + '/settings')
    await choose('Last used page')
    await expect(picker).toHaveText('Last used page')
    await page.goto(stack.baseUrl + '/')
    await expect(page).toHaveURL(stack.baseUrl + '/settings')
    await expect(picker).toHaveText('Last used page')

    const logSearch = page.getByPlaceholder('Search log content...')
    await page.goto(stack.baseUrl + '/logs')
    await expect(logSearch).toBeVisible()
    await page.goto(stack.baseUrl + '/')
    await expect(page).toHaveURL(stack.baseUrl + '/logs')
    await expect(logSearch).toBeVisible()

    await page.goto(stack.baseUrl + '/ext/hooks/hooks')
    await expect(page.locator('[data-seed-content-area="main"] [data-seed-ext-scope="hooks"]').first()).toBeVisible()
    await page.goto(stack.baseUrl + '/')
    await expect(page).toHaveURL(stack.baseUrl + '/ext/hooks/hooks')

    const create = await stack.request('/api/sessions/' + stack.agentId, 'POST', { firstMessage: 'Startup test' })
    expect(create.ok).toBe(true)
    const id = (await create.json()).payload.id as string
    const chat = stack.baseUrl + '/chat/' + encodeURIComponent(id)
    await page.goto(chat + '?entry=123')
    await expect(page.locator('[data-seed-content-area="chat"]')).toBeVisible()
    // Drop just the startup lookup. The chat view can retry against the real
    // server and must not replace the saved session with the welcome page.
    const info = '**/api/sessions/' + encodeURIComponent(id) + '/info'
    let dropped = false
    await page.route(info, route => {
        dropped = true
        return route.abort('connectionreset')
    }, { times: 1 })
    await page.goto(stack.baseUrl + '/')
    await expect(page).toHaveURL(chat)
    await expect(page.locator('[data-seed-content-area="chat"]')).toBeVisible()
    expect(dropped).toBe(true)
    expect((await stack.request('/api/sessions/' + encodeURIComponent(id), 'DELETE')).ok).toBe(true)
    await page.goto(stack.baseUrl + '/')
    await expect(page).toHaveURL(stack.baseUrl + '/new')

    await page.goto(stack.baseUrl + '/ext/spaces/home')
    await expect(page.getByRole('heading', { name: 'My Spaces', exact: true })).toBeVisible()
    await page.goto(stack.baseUrl + '/settings')
    await choose('Home')
    await expect(picker).toHaveText('Home')
    await page.goto(stack.baseUrl + '/')
    await expect(page).toHaveURL(stack.baseUrl + '/new')
    await expect(page.locator('.welcome-scene')).toBeVisible()

    // Simulate a persisted selection from an earlier installation; the live
    // manifest must reject the missing view and leave the preference editable.
    await page.evaluate(() => {
        const config = JSON.parse(localStorage.getItem('openclaw_config')!)
        config.startPage = '/ext/removed/home'
        localStorage.setItem('openclaw_config', JSON.stringify(config))
    })
    await page.goto(stack.baseUrl + '/')
    await expect(page).toHaveURL(stack.baseUrl + '/new')
    await expect(page.locator('.welcome-scene')).toBeVisible()
    await page.goto(stack.baseUrl + '/settings')
    await expect(picker).toHaveText('Extension unavailable (Home)')
    expect(await picker.evaluate(el => el.getBoundingClientRect().right <= innerWidth)).toBe(true)
    await choose('Last used page')
    await expect(picker).toHaveText('Last used page')
})
