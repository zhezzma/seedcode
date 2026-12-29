import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, expect } from './fixtures'

test.use({ stackOptions: { sessionPromptFixture: true, headerActionsFixture: true } })

test('session Markdown instructions save immediately and apply to the next model request', async ({ page, stack, isMobile }, testInfo) => {
    const create = async (prompt: string) => {
        const response = await stack.request('/api/sessions/' + stack.agentId, 'POST', { firstMessage: prompt })
        expect(response.ok).toBe(true)
        return (await response.json()).payload.id as string
    }
    const id = await create('Original session prompt fixture')
    const other = await create('Separate session prompt fixture')
    const path = (session: string) => '/api/extensions/session-prompt/sessions/' + encodeURIComponent(session)
    const read = async (session: string) => {
        const response = await stack.request(path(session))
        expect(response.ok).toBe(true)
        return (await response.json()).payload.content
    }
    const send = async (session: string, message: string) => {
        const before = stack.modelContexts.length
        const response = await stack.request('/api/chat/' + encodeURIComponent(session) + '/chat', 'POST', { prompt: message })
        expect(response.ok).toBe(true)
        expect(await response.text()).toContain('event: done')
        return stack.modelContexts.slice(before).join('\n')
    }
    await stack.open(page, '/chat/' + encodeURIComponent(id))
    const tabs = page.getByRole('tablist', { name: 'Workspace' })
    if (isMobile ? !await page.locator('#workspace-drawer').isChecked() : !await tabs.isVisible()) {
        await page.getByTitle('Workspace (Ctrl+B)').click()
    }
    await expect(tabs).toBeVisible()
    await tabs.getByRole('tab', { name: 'Session', exact: true }).click()
    const row = page.getByTestId('session-prompt-open')
    await expect(row).toBeVisible()
    const notification = page.getByRole('checkbox', { name: 'Notifications', exact: true })
    await expect(notification).toBeVisible()
    // The host owns the setting rows, including the separator between independent extensions.
    const hasSeparator = await page.getByText('Notifications', { exact: true }).evaluate(label => {
        const wrapper = label.closest('[data-seed-ext-host]')?.parentElement
        return !!wrapper && ['borderBlockStartWidth', 'borderBlockEndWidth'].some(k => parseFloat(getComputedStyle(wrapper)[k as 'borderBlockStartWidth']) > 0)
    })
    expect(hasSeparator).toBe(true)
    await page.screenshot({ path: testInfo.outputPath('session-settings.png'), animations: 'disabled' })
    await row.click()
    const dialog = page.getByRole('dialog', { name: 'PROMPT.md' })
    const editor = page.getByTestId('session-prompt-editor')
    await expect(editor).toBeEditable()
    await expect(editor).toHaveValue('')
    await editor.fill('# Session fixture\nSESSION-PROMPT-ALPHA')
    await expect.poll(() => read(id)).toBe('# Session fixture\nSESSION-PROMPT-ALPHA')
    await page.screenshot({ path: testInfo.outputPath('session-prompt-editor.png'), animations: 'disabled' })
    await dialog.getByRole('button', { name: 'Done', exact: true }).click()
    await expect(dialog).not.toBeVisible()
    expect(await send(id, 'Observe first instruction')).toContain('SESSION-PROMPT-ALPHA')
    expect(await read(other)).toBe('')
    expect(await send(other, 'Observe other session')).not.toContain('SESSION-PROMPT-ALPHA')
    await row.click()
    await expect(editor).toHaveValue('# Session fixture\nSESSION-PROMPT-ALPHA')
    await editor.fill('SESSION-PROMPT-BETA')
    // Closing immediately must flush the last edit without waiting for the autosave timer.
    await dialog.getByRole('button', { name: 'Done', exact: true }).click()
    await expect(dialog).not.toBeVisible()
    expect(await read(id)).toBe('SESSION-PROMPT-BETA')
    const revised = await send(id, 'Observe revised instruction')
    expect(revised).toContain('SESSION-PROMPT-BETA')
    expect(revised).not.toContain('SESSION-PROMPT-ALPHA')
    await row.click()
    await expect(editor).toHaveValue('SESSION-PROMPT-BETA')
    await editor.fill('')
    await dialog.getByRole('button', { name: 'Done', exact: true }).click()
    await expect(dialog).not.toBeVisible()
    expect(await read(id)).toBe('')
    expect(await send(id, 'Observe cleared instruction')).not.toContain('SESSION-PROMPT-BETA')
    const longChinese = '会'.repeat(100000)
    expect((await stack.request(path(id), 'PUT', { content: longChinese })).ok).toBe(true)
    expect(await read(id)).toBe(longChinese)
    // Verify the real session cleanup lifecycle, not a standalone extension cleanup.
    expect((await stack.request(path(id), 'PUT', { content: 'Retained until purge' })).ok).toBe(true)
    const file = join(stack.dataDir, 'agents', stack.agentId, 'sessions', id, 'session-prompt', 'PROMPT.md')
    expect(readFileSync(file, 'utf8')).toBe('Retained until purge')
    await page.goto(stack.baseUrl + '/new')
    const session = '/api/sessions/' + encodeURIComponent(id)
    expect((await stack.request(session, 'DELETE')).ok).toBe(true)
    expect(existsSync(file)).toBe(true)
    expect((await stack.request(session + '/restore', 'POST')).ok).toBe(true)
    expect(await read(id)).toBe('Retained until purge')
    expect((await stack.request(session, 'DELETE')).ok).toBe(true)
    expect((await stack.request('/api/sessions/purge', 'POST', { agentId: stack.agentId })).ok).toBe(true)
    await expect.poll(() => existsSync(file)).toBe(false)
})

test('unfinished session instruction drafts survive route disposal and are restored without overwriting newer server content', async ({ page, stack, isMobile }) => {
    const response = await stack.request('/api/sessions/' + stack.agentId, 'POST', { firstMessage: 'Draft recovery fixture' })
    expect(response.ok).toBe(true)
    const id = (await response.json()).payload.id as string
    const path = '/api/extensions/session-prompt/sessions/' + encodeURIComponent(id)
    const read = async () => (await (await stack.request(path)).json()).payload.content
    const dialog = page.getByRole('dialog', { name: 'PROMPT.md' })
    const editor = page.getByTestId('session-prompt-editor')
    const openEditor = async () => {
        const tabs = page.getByRole('tablist', { name: 'Workspace' })
        if (isMobile ? !await page.locator('#workspace-drawer').isChecked() : !await tabs.isVisible()) {
            await page.getByTitle('Workspace (Ctrl+B)').click()
        }
        await tabs.getByRole('tab', { name: 'Session', exact: true }).click()
        await page.getByTestId('session-prompt-open').click()
        await expect(editor).toBeEditable()
    }
    await stack.open(page, '/chat/' + encodeURIComponent(id))
    // Create a real history entry, then use browser back/forward to leave/reopen the session
    // while a native modal is open (no full page reload or test-only view injection).
    const sidebar = page.locator('[aria-label="Open sidebar"]:visible')
    if (await sidebar.count()) await sidebar.click()
    await page.getByRole('button', { name: 'New Chat', exact: true }).click()
    await expect(page).toHaveURL(/\/new(?:\?|$)/)
    await page.goBack()
    await expect(page).toHaveURL(stack.baseUrl + '/chat/' + encodeURIComponent(id))
    await openEditor()

    let releaseFirst!: () => void
    let firstPutStarted!: () => void
    const firstPut = new Promise<void>(resolve => { firstPutStarted = resolve })
    const release = new Promise<void>(resolve => { releaseFirst = resolve })
    let hold = true
    let offline = false
    await page.route(stack.baseUrl + path, async route => {
        if (route.request().method() !== 'PUT') return route.fallback()
        if (offline) return route.abort('internetdisconnected')
        if (hold) {
            hold = false
            firstPutStarted()
            await release
        }
        await route.fallback()
    })
    await editor.fill('First edit in flight')
    await firstPut
    await editor.fill('Latest unsaved edit')
    await page.goForward()
    await expect(page).toHaveURL(/\/new(?:\?|$)/)
    await expect(dialog).not.toBeVisible()
    releaseFirst()
    await expect.poll(read).toBe('First edit in flight')
    // A separate client changes the file before this one returns. The recovered draft
    // must require a deliberate save instead of silently replacing that version.
    expect((await stack.request(path, 'PUT', { content: 'Newer server version' })).ok).toBe(true)
    await page.goBack()
    await expect(page).toHaveURL(stack.baseUrl + '/chat/' + encodeURIComponent(id))
    await openEditor()
    await expect(editor).toHaveValue('Latest unsaved edit')
    await expect(dialog.getByRole('alert')).toContainText('Recovered unsaved draft')
    expect(await read()).toBe('Newer server version')
    // X and the footer close both retain the draft without saving over the server version.
    await dialog.getByRole('button', { name: 'Close', exact: true }).click()
    await expect(dialog).not.toBeVisible()
    expect(await read()).toBe('Newer server version')
    await openEditor()
    await expect(editor).toHaveValue('Latest unsaved edit')
    await dialog.getByRole('button', { name: 'Close (keep draft)', exact: true }).click()
    await expect(dialog).not.toBeVisible()
    expect(await read()).toBe('Newer server version')
    await openEditor()
    await expect(editor).toHaveValue('Latest unsaved edit')
    await dialog.getByRole('button', { name: 'Save recovered draft' }).click()
    await expect.poll(read).toBe('Latest unsaved edit')
    await dialog.getByRole('button', { name: 'Done', exact: true }).click()
    await expect(dialog).not.toBeVisible()

    // Simulate a network failure during an edit, navigate away, then recover it.
    await openEditor()
    offline = true
    await editor.fill('Offline unsaved edit')
    await expect(dialog.getByRole('button', { name: 'Retry save', exact: true })).toBeVisible()
    await page.goForward()
    await expect(page).toHaveURL(/\/new(?:\?|$)/)
    await expect(dialog).not.toBeVisible()
    offline = false
    await page.goBack()
    await expect(page).toHaveURL(stack.baseUrl + '/chat/' + encodeURIComponent(id))
    await openEditor()
    await expect(editor).toHaveValue('Offline unsaved edit')
    await expect(dialog.getByRole('alert')).toContainText('Recovered unsaved draft')
    expect(await read()).toBe('Latest unsaved edit')
    await dialog.getByRole('button', { name: 'Discard unsaved', exact: true }).click()
    await expect(dialog).not.toBeVisible()
    await openEditor()
    await expect(editor).toHaveValue('Latest unsaved edit')
    await dialog.getByRole('button', { name: 'Done', exact: true }).click()
})

test('session settings retain original cards and use matching row layout in dark mode', async ({ page, stack, isMobile }, testInfo) => {
    const response = await stack.request('/api/sessions/' + stack.agentId, 'POST', { firstMessage: 'Session layout preview' })
    expect(response.ok).toBe(true)
    const id = (await response.json()).payload.id as string
    await stack.open(page, '/chat/' + encodeURIComponent(id))
    await page.evaluate(() => {
        const config = JSON.parse(localStorage.getItem('openclaw_config')!)
        localStorage.setItem('openclaw_config', JSON.stringify({ ...config, language: 'zh', theme: 'dark' }))
    })
    await page.reload()
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
    const tabs = page.getByTestId('workspace-pinned-tabs')
    if (isMobile ? !await page.locator('#workspace-drawer').isChecked() : !await tabs.isVisible()) {
        await page.getByTitle(/Ctrl\+B/).click()
    }
    await tabs.getByRole('tab', { name: '会话', exact: true }).click()
    const panel = page.getByTestId('session-settings')
    await expect(panel.getByText('会话 ID', { exact: true })).toBeVisible()
    await expect(panel.getByRole('checkbox', { name: '通知', exact: true })).toBeVisible()
    await expect(panel.getByTestId('session-prompt-open')).toBeVisible()
    const compaction = panel.locator('select').first()
    await expect(compaction).toBeEnabled()
    const cards = panel.locator('section > .rounded-lg.bg-base-100')
    await expect(cards).toHaveCount(3)
    const rows = panel.locator('dl > div')
    expect(await rows.count()).toBeGreaterThanOrEqual(4)
    for (const row of await rows.all()) {
        await expect(row.locator('svg')).toBeVisible()
        const bounds = await row.evaluate(el => {
            const title = el.querySelector('dt')!.getBoundingClientRect()
            const value = el.querySelector('dd')!.getBoundingClientRect()
            return { titleX: title.x, valueX: value.x, titleBottom: title.bottom, valueTop: value.top }
        })
        expect(Math.abs(bounds.titleX - bounds.valueX)).toBeLessThan(1)
        expect(bounds.valueTop).toBeGreaterThanOrEqual(bounds.titleBottom)
    }
    const overflow = await panel.evaluate(el => el.scrollWidth - el.clientWidth)
    expect(overflow).toBeLessThanOrEqual(1)
    await page.screenshot({ path: testInfo.outputPath('session-settings-dark-zh.png'), animations: 'disabled' })
    await compaction.selectOption('override')
    await expect(panel.getByText('启用压缩', { exact: true })).toBeVisible()
    await page.screenshot({ path: testInfo.outputPath('session-settings-override-dark-zh.png'), animations: 'disabled' })
    await compaction.selectOption('follow')
})