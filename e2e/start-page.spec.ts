import { test, expect } from './fixtures'

test('start page picker launches sidebar pages, Spaces, last standalone page and Home only at the root', async ({ page, stack }, testInfo) => {
    await stack.open(page, '/settings')
    const picker = page.getByRole('combobox', { name: 'Start page' })
    await expect(picker).toHaveValue('home')
    await expect(picker.locator('option')).toHaveCount(6)
    const options = await picker.locator('option').allTextContents()
    expect(options.slice(0, 2)).toEqual(['Last used page', 'Home'])
    expect(options.slice(2).sort()).toEqual(['Familiar', 'Hooks', 'Schedules', 'Spaces'])
    await picker.selectOption({ label: 'Spaces' })
    await page.reload()
    await expect(picker).toHaveValue('/ext/spaces/home')
    await expect(page).toHaveURL(stack.baseUrl + '/settings')
    await page.screenshot({ path: testInfo.outputPath('start-page.png') })
    expect(await picker.evaluate(el => el.getBoundingClientRect().right <= innerWidth)).toBe(true)
    await page.goto(stack.baseUrl + '/')
    await expect(page).toHaveURL(stack.baseUrl + '/ext/spaces/home')
    await expect(page.getByRole('heading', { name: 'My Spaces', exact: true })).toBeVisible()

    await page.goto(stack.baseUrl + '/settings')
    await picker.selectOption({ label: 'Hooks' })
    await page.goto(stack.baseUrl + '/')
    await expect(page).toHaveURL(stack.baseUrl + '/ext/hooks/hooks')
    await expect(page.locator('[data-seed-content-area="main"] [data-seed-ext-scope="hooks"]').first()).toBeVisible()
    await page.goto(stack.baseUrl + '/settings')
    await picker.selectOption('last')
    await page.goto(stack.baseUrl + '/')
    await expect(page).toHaveURL(stack.baseUrl + '/settings')
    await expect(picker).toHaveValue('last')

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
    await page.goto(stack.baseUrl + '/')
    await expect(page).toHaveURL(chat)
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
    await picker.selectOption('home')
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
    await expect(picker.locator('option:checked')).toHaveText('Extension unavailable (Home)')
    await picker.selectOption('last')
    await expect(picker).toHaveValue('last')
})
