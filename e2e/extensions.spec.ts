import { createServer } from 'node:http'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import type { Page } from '@playwright/test'
import { test, expect } from './fixtures'

const TAB_TERMINAL = /^(Terminal|终端)$/
const TAB_PORTS = /^(Ports|端口)$/
const TAB_AGENT = /^(Agent|智能体)$/
const MORE_TABS = /^(More tabs|更多标签页)$/
const OPEN_WORKSPACE = /^(Workspace|工作区) \(Ctrl\+B\)$/
const FAMILIAR = /^(Familiar|陪伴精灵)$/

async function openWorkspace(page: Page) {
    const tabs = page.getByRole('tablist', { name: /^(Workspace|工作区)$/ })
    const mobile = (page.viewportSize()?.width ?? 0) < 1024
    const open = mobile ? await page.locator('#workspace-drawer').isChecked() : await tabs.isVisible()
    if (!open) {
        await page.getByTitle(OPEN_WORKSPACE).click()
        await expect(tabs).toBeVisible()
    }
    return tabs
}

async function selectWorkspaceTab(page: Page, name: RegExp) {
    const tabs = await openWorkspace(page)
    const tab = tabs.getByRole('tab', { name })
    const menu = page.getByRole('region', { name: MORE_TABS })
    const menuItem = menu.getByRole('button', { name })
    const more = page.getByRole('button', { name: MORE_TABS })
    if (await tab.isVisible()) {
        await tab.click()
        await expect(tab).toHaveAttribute('aria-selected', 'true')
    } else {
        await more.click()
        await menuItem.click()
        // An unpinned active tab remains unpinned and is marked active in the menu.
        await more.click()
        await expect(menuItem).toHaveAttribute('aria-current','page')
        await page.keyboard.press('Escape')
    }
    return tabs
}

test('workspace pins keep text, all tabs in the menu, and active content across unpin and reload', async ({ page, stack, isMobile }, testInfo) => {
    const created = await stack.request('/api/sessions/' + stack.agentId, 'POST', { firstMessage: 'Pinned workspace fixture' })
    expect(created.ok).toBe(true)
    const route = '/chat/' + encodeURIComponent((await created.json()).payload.id)
    await stack.open(page, route)
    const tabs = await openWorkspace(page)
    const more = page.getByRole('button', { name: MORE_TABS })
    const menu = page.getByRole('region', { name: MORE_TABS })
    const settings = page.getByTestId('session-settings')
    const settingsTab = tabs.getByRole('tab', { name: 'Session' })
    await expect(tabs.getByRole('tab')).toHaveCount(3)
    await settingsTab.click()
    await expect(settings).toBeVisible()
    const strategy = settings.getByRole('combobox', { name: 'Strategy' })
    await strategy.selectOption('override')
    await more.click()
    await expect(menu.getByRole('button', { name: 'Session', exact: true })).toHaveAttribute('aria-current', 'page')
    await menu.getByRole('button', { name: 'Unpin Session', exact: true }).click()
    await expect(settingsTab).toHaveCount(0)
    await expect(strategy).toHaveValue('override')
    await expect(menu.getByRole('button', { name: 'Session', exact: true })).toHaveAttribute('aria-current', 'page')
    // Every entry, including already pinned and dynamic extension tabs, stays in the open menu.
    await expect(menu.getByRole('button', { name: 'Unpin Files', exact: true })).toBeVisible()
    await expect(menu.getByRole('button', { name: 'Pin Terminal', exact: true })).toBeVisible()
    await expect(menu.getByRole('button', { name: 'Pin Ports', exact: true })).toBeVisible()
    const pinButtons = menu.locator('button[aria-pressed]')
    const count = await pinButtons.count()
    expect(count).toBeGreaterThanOrEqual(6)
    for (let i=0;i<count;i++) {
        const pin = pinButtons.nth(i)
        if (await pin.getAttribute('aria-pressed') === 'false') await pin.click()
    }
    await expect(tabs.getByRole('tab')).toHaveCount(count)
    expect(await pinButtons.count()).toBe(count)
    await page.keyboard.press('Escape')
    await expect(menu).not.toBeVisible()
    for (const width of isMobile ? [390,360,320] : [1440]) {
        await page.setViewportSize({width,height:isMobile?844:900})
        const measure=()=>tabs.evaluate(el=>{
            const header=el.parentElement!,buttons=Array.from(header.querySelectorAll<HTMLButtonElement>(':scope > button, :scope > div:not([role=tablist]) > button'))
            const rect=el.getBoundingClientRect()
            const controls=buttons.filter(b=>b.getClientRects().length>0).map(b=>{const r=b.getBoundingClientRect();return {left:r.left,right:r.right,clickable:b.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))}})
            const labels=Array.from(el.querySelectorAll('[role=tab]')).map(b=>b.textContent?.trim())
            el.scrollLeft=el.scrollWidth
            return {width:el.clientWidth,scroll:el.scrollWidth,left:el.scrollLeft,right:rect.right,controls,labels,scrollbarWidth:getComputedStyle(el).scrollbarWidth}
        })
        // The mobile drawer animates after reopen; measure the settled clickable geometry rather than a transient frame.
        await expect.poll(async()=>{const g=await measure();return g.controls.length>0&&g.controls.every(c=>c.clickable&&c.left>=g.right-1&&c.right<=width+1)}).toBe(true)
        const geometry = await measure()
        expect(geometry.labels.every(Boolean)).toBe(true)
        expect(geometry.scroll).toBeGreaterThan(geometry.width)
        expect(geometry.left).toBeGreaterThan(0)
        expect(geometry.scrollbarWidth).toBe('none')
        expect(geometry.controls.every(c=>c.clickable&&c.left>=geometry.right-1&&c.right<=width+1)).toBe(true)
        const fieldWidths = await settings.locator('select, input[type=number]').evaluateAll(els => els.map(el => el.getBoundingClientRect().width))
        expect(fieldWidths).toHaveLength(5)
        expect(Math.max(...fieldWidths)-Math.min(...fieldWidths)).toBeLessThanOrEqual(1)
        await more.click();await expect(menu).toBeVisible();await expect(pinButtons).toHaveCount(count)
        await page.screenshot({path:testInfo.outputPath(`workspace-pins-menu-${width}.png`),animations:'disabled'})
        await page.keyboard.press('Escape')
        await expect(settings).toBeVisible()
        await page.screenshot({path:testInfo.outputPath(`workspace-settings-${width}.png`),animations:'disabled'})
        if(isMobile){
            await tabs.locator('..').getByTitle('Close',{exact:true}).click()
            await expect(page.locator('#workspace-drawer')).not.toBeChecked()
            await openWorkspace(page)
            await expect(settings).toBeVisible()
        }
    }
    // The hidden scrollbar does not prevent keyboard focus from exposing a clipped tab.
    await tabs.evaluate(el => { el.scrollLeft = 0 })
    const lastTab = tabs.getByRole('tab').last()
    await lastTab.focus()
    await expect.poll(() => tabs.evaluate(el => el.scrollLeft)).toBeGreaterThan(0)
    await lastTab.press('Enter')
    await expect(lastTab).toHaveAttribute('aria-selected','true')
    await settingsTab.focus()
    await settingsTab.press('Enter')
    await expect(settings).toBeVisible()
    await page.reload();await openWorkspace(page)
    await expect(tabs.getByRole('tab')).toHaveCount(count)
    await expect(settings).toBeVisible()
    await stack.open(page, '/new')
    await openWorkspace(page)
    await expect(tabs.getByRole('tab')).toHaveCount(count-1)
    await stack.open(page, route)
    await openWorkspace(page)
    await expect(tabs.getByRole('tab')).toHaveCount(count)
})
test('session compaction queued writes stay with the original session when navigating', async ({ page, stack, isMobile }) => {
    const create = async (name: string) => {
        const res = await stack.request('/api/sessions/' + stack.agentId, 'POST', { firstMessage: name })
        expect(res.ok).toBe(true)
        return (await res.json()).payload.id as string
    }
    const originalName = 'Original compaction fixture'
    const otherName = 'Other compaction fixture'
    const originalId = await create(originalName)
    const otherId = await create(otherName)
    const path = (id: string) => '/api/chat/' + encodeURIComponent(id) + '/compaction'
    const read = async (id: string) => (await (await stack.request(path(id))).json()).payload.compaction
    await stack.open(page, '/chat/' + encodeURIComponent(originalId))
    const settings = page.getByTestId('session-settings')
    const strategy = settings.getByRole('combobox', { name: 'Strategy' })
    const openSettings = async () => {
        await openWorkspace(page)
        if (!await settings.isVisible()) await page.getByRole('tab', { name: 'Session', exact: true }).click()
        await expect(settings).toBeVisible()
    }
    const switchSession = async (name: string, id: string) => {
        if (isMobile) await page.getByRole('tablist', { name: 'Workspace' }).locator('..').getByTitle('Close', { exact: true }).click()
        const sidebar = page.getByLabel('Open sidebar', { exact: true })
        if (await sidebar.isVisible()) await sidebar.click()
        await page.locator('a').getByText(name, { exact: true }).click()
        await expect(page).toHaveURL(new RegExp('/chat/' + encodeURIComponent(id) + '$'))
        await openSettings()
        await expect(settings.getByText('Session ID', { exact: true }).locator('..').locator('dd')).toHaveText(id)
    }
    await openSettings()
    await strategy.selectOption('override')
    await expect.poll(() => read(originalId)).not.toBeNull()
    let release!: () => void
    const delayed = new Promise<void>(resolve => { release = resolve })
    let arrive!: () => void
    const arrived = new Promise<void>(resolve => { arrive = resolve })
    let held = false
    await page.route('**' + path(originalId), async route => {
        if (!held && route.request().method() === 'POST') {
            held = true
            arrive()
            await delayed
        }
        await route.continue()
    })
    try {
        const reserve = settings.getByRole('spinbutton', { name: 'Reserve tokens' })
        await reserve.fill('1000')
        await reserve.press('Enter')
        await arrived
        const keep = settings.getByRole('spinbutton', { name: 'Keep recent tokens' })
        await keep.fill('2000')
        await keep.press('Enter')
        await switchSession(otherName, otherId)
        await expect(strategy).toHaveValue('follow')
        expect(await read(otherId)).toBeNull()
        release()
        await expect.poll(() => read(originalId)).toMatchObject({reserveTokens:1000,keepRecentTokens:2000})
        await expect(strategy).toHaveValue('follow')
        expect(await read(otherId)).toBeNull()
        await switchSession(originalName, originalId)
        await expect(strategy).toHaveValue('override')
        await expect(reserve).toHaveValue('1000')
        await expect(keep).toHaveValue('2000')
    } finally { release() }
})
test('official workspace tabs overflow, real PTY input/output, stop and delete', async ({ page, stack }) => {
    test.setTimeout(120_000)
    await stack.open(page)
    const tabs = await openWorkspace(page)
    // The agent/settings tab deliberately lives in the overflow by default.
    await expect(page.getByRole('button', { name: MORE_TABS })).toBeVisible()
    await expect(tabs.getByRole('tab', { name: TAB_AGENT })).not.toBeVisible()
    await selectWorkspaceTab(page, TAB_AGENT)
    await selectWorkspaceTab(page, TAB_TERMINAL)

    const route = `/api/extensions/project-runtime/agents/${stack.agentId}/terminals`
    const readTerminals = async () => {
        const response = await stack.request(route)
        expect(response.ok).toBeTruthy()
        return (await response.json()).payload as { available: boolean; terminals: { id: string; name: string; status: string }[] }
    }
    expect((await readTerminals()).available).toBeTruthy()
    await page.getByRole('button', { name: /^(New terminal|新建终端)$/ }).first().click()
    await expect.poll(async () => (await readTerminals()).terminals[0]?.status, { timeout: 25_000 }).toBe('running')
    const terminal = (await readTerminals()).terminals[0]
    expect(terminal.id).toBeTruthy()
    const keyboard = page.locator('.xterm-helper-textarea')
    await expect(page.locator('.xterm')).toBeVisible()
    await expect(keyboard).toBeAttached()
    await keyboard.focus()
    // The expected contiguous marker is absent from the typed command itself,
    // so observing it proves shell output, not merely keyboard local echo.
    const marker = 'E2E-PTY-OUTPUT'
    const command = process.platform === 'win32'
        ? "Write-Output ('E2E-' + 'PTY-OUTPUT')"
        : "printf '%s%s\\n' E2E- PTY-OUTPUT"
    await page.keyboard.type(command)
    await page.keyboard.press('Enter')
    await expect.poll(async () => {
        const response = await stack.request(`${route}/${terminal.id}/output?from=0`)
        expect(response.ok).toBeTruthy()
        const json = await response.json()
        return Buffer.from(json.payload.dataBase64, 'base64').toString('utf8')
    }, { timeout: 25_000 }).toContain(marker)
    await expect(page.locator('.xterm-rows')).toContainText(marker, { timeout: 15_000 })

    // Expanded into the host drawer, the view must receive a definite height and fill it (desktop only).
    if ((page.viewportSize()?.width ?? 0) >= 1024) {
        await page.getByRole('button', { name: 'Expand terminal panel' }).click()
        const drawer = page.locator('[data-seed-ext-host="project-runtime"]')
        const mount = drawer.locator('[data-seed-ext-scope]')
        const drawerBody = drawer.locator('xpath=..')
        const drawerXterm = drawer.locator('.xterm')
        await expect(drawerXterm).toBeVisible()
        const bodyBox = await drawerBody.boundingBox()
        const rootBox = await mount.locator(':scope > div').boundingBox()
        expect(bodyBox, 'drawer body must be laid out').not.toBeNull()
        expect(rootBox, 'terminal view root must be laid out').not.toBeNull()
        expect(rootBox!.x).toBe(bodyBox!.x)
        expect(rootBox!.width).toBe(bodyBox!.width)
        expect(Math.abs(rootBox!.height - bodyBox!.height)).toBeLessThanOrEqual(1)
        const [scrollHeight, clientHeight, scrollTop] = await drawerBody.evaluate(el => [el.scrollHeight, el.clientHeight, el.scrollTop])
        expect(scrollHeight, 'host drawer body must not overflow').toBe(clientHeight)
        expect(scrollTop).toBe(0)
        // FitAddon sizes the terminal asynchronously once the container has a definite height.
        await expect.poll(async () => {
            const rect = await drawerXterm.boundingBox()
            return !!rect && rect.height > bodyBox!.height / 2 && rect.y + rect.height <= bodyBox!.y + bodyBox!.height + 1
        }).toBe(true)
        // The drawer covers the sidebar; the host Escape handler closes it and unmounts the view,
        // which hands the terminal back to the sidebar pane.
        await page.keyboard.press('Escape')
        await expect(drawer).toHaveCount(0)
        await expect(page.locator('.xterm')).toBeVisible()
    }

    // Closing/reopening the panel must preserve the managed PTY and its output.
    if ((page.viewportSize()?.width ?? 0) < 1024) {
        await tabs.locator('..').getByTitle(/^(Close|关闭)$/).click()
        await expect(page.locator('#workspace-drawer')).not.toBeChecked()
    } else {
        await page.getByTitle(OPEN_WORKSPACE).click()
        await expect(tabs).not.toBeVisible()
    }
    await selectWorkspaceTab(page, TAB_TERMINAL)
    await expect(page.locator('.xterm-rows')).toContainText(marker, { timeout: 15_000 })
    expect((await readTerminals()).terminals[0]).toMatchObject({ id: terminal.id, status: 'running' })

    await page.getByRole('button', { name: /^(Stop terminal|停止终端)$/ }).click()
    await page.locator('dialog[open]').getByRole('button', { name: /^(Stop terminal|停止终端)$/ }).click()
    await expect.poll(async () => (await readTerminals()).terminals[0]?.status, { timeout: 25_000 }).toBe('stopped')
    await page.getByRole('button', { name: /^(Close terminal |关闭终端 )/ }).first().click()
    await expect.poll(async () => (await readTerminals()).terminals.length).toBe(0)
    await expect(page.getByText(/^(No terminals|暂无终端)$/)).toBeVisible()
})

test('port panel opens loopback preview directly on desktop and via private relay on mobile', async ({ page, stack }) => {
    test.setTimeout(90_000)
    const marker = 'E2E-PRIVATE-LOOPBACK'
    const listener = createServer((_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
        res.end(`<!doctype html><html><body><h1>${marker}</h1></body></html>`)
    })
    await new Promise<void>((resolve, reject) => {
        listener.once('error', reject)
        listener.listen(0, '127.0.0.1', resolve)
    })
    try {
        const port = (listener.address() as AddressInfo).port
        const mobile = (page.viewportSize()?.width ?? 0) < 1024
        if (!mobile) stack.allowPreviewServer(listener)
        await stack.open(page)
        await selectWorkspaceTab(page, TAB_PORTS)
        const address = page.getByRole('textbox', { name: /^(Web address|网页地址)$/ })
        await address.fill(`http://127.0.0.1:${port}/`)
        await page.getByRole('button', { name: /^(Go|前往)$/ }).click()
        const frame = page.locator('iframe[title="Web preview"], iframe[title="网页预览"]')
        await expect(frame).toBeVisible({ timeout: 20_000 })
        const external = page.getByRole('button', { name: /^(Open in browser|在浏览器打开)$/ })
        if (mobile) {
            await expect(frame).toHaveAttribute('src', /\/extension-private\/project-runtime\/[A-Za-z0-9_-]{43}\//)
            await expect(external).toBeDisabled()
            await expect(page.getByText(/Private preview · through current gateway|私有预览 · 通过当前连接/)).toBeVisible()
        } else {
            await expect(frame).toHaveAttribute('src', `http://127.0.0.1:${port}/`)
            await expect(external).toBeEnabled()
        }
        await expect(frame.contentFrame().getByRole('heading', { name: marker })).toBeVisible({ timeout: 20_000 })
        await page.getByRole('button', { name: /^(Ports|端口列表)$/ }).click()
        await expect(frame).toHaveCount(0)
    } finally {
        listener.closeAllConnections()
        await new Promise<void>((resolve, reject) => listener.close(err => err ? reject(err) : resolve()))
    }
})

test('current session directory is in model context and a managed PTY serves a detected private preview there', async ({ page, stack, isMobile }) => {
    test.setTimeout(120_000)
    await stack.open(page)
    const sidebar = page.locator('[aria-label="Open sidebar"]:visible')
    if (await sidebar.count()) await sidebar.click()
    await page.getByRole('button', { name: 'New Chat', exact: true }).click()
    const composer = page.locator('textarea:visible:not([readonly])')
    await expect(composer).toBeEditable()
    const prompt = 'E2E session directory preview'
    await composer.fill(prompt)
    if (isMobile) {
        const send = composer.locator('..').getByRole('button', { name: '', exact: true })
        await expect(send).toHaveCount(1)
        await send.click()
    } else await composer.press('Control+Enter')
    await expect(page).toHaveURL(/\/chat\/[^/?]+/)
    await expect(page.getByText('E2E reply: ' + prompt, { exact: true })).toBeVisible()
    const sessionId = decodeURIComponent(new URL(page.url()).pathname.split('/chat/')[1]!)
    const sessionRoot = join(stack.dataDir, 'agents', stack.agentId, 'sessions', sessionId)
    expect(stack.modelContexts.some(context => context.includes(sessionRoot))).toBe(true)

    const terminals = '/api/extensions/project-runtime/agents/' + stack.agentId + '/terminals'
    const ports = '/api/extensions/project-runtime/agents/' + stack.agentId + '/ports'
    const response = await stack.request(terminals, 'POST', { sessionId, cwdScope: 'session', requestId: 'e2e-session-preview', name: 'Session preview' })
    expect(response.status).toBe(201)
    const terminal = (await response.json()).payload as { id: string; cwd: string; sessionId: string }
    expect(terminal.sessionId).toBe(sessionId)
    const normalized = (path: string) => process.platform === 'win32' ? path.replaceAll('\\', '/').toLowerCase() : path
    expect(normalized(terminal.cwd)).toBe(normalized(sessionRoot))
    const marker = 'E2E-SESSION-PREVIEW-CONTENT'
    try {
        // Files are written only inside this isolated session. The server child
        // is launched through the real PTY, not through a mock port scanner.
        writeFileSync(join(sessionRoot, 'index.html'), '<!doctype html><h1>' + marker + '</h1>')
        writeFileSync(join(sessionRoot, 'preview-fixture.mjs'), [
            "import { createServer } from 'node:http';",
            "import { readFileSync } from 'node:fs';",
            "const server = createServer((_req,res) => { res.setHeader('content-type','text/html'); res.end(readFileSync('index.html')); });",
            "server.listen(0,'127.0.0.1',()=>console.log('E2E-SESSION-PORT='+server.address().port));",
        ].join('\n'))
        const command = process.platform === 'win32'
            ? "& '" + process.execPath.replaceAll("'", "''") + "' './preview-fixture.mjs'\r"
            : "'" + process.execPath.replaceAll("'", "'\\''") + "' './preview-fixture.mjs'\r"
        const sent = await stack.request(terminals + '/' + terminal.id + '/input', 'POST', { data: command })
        expect(sent.ok).toBe(true)
        let port = 0
        await expect.poll(async () => {
            const r = await stack.request(terminals + '/' + terminal.id + '/output?from=0')
            if (!r.ok) return false
            const payload = (await r.json()).payload
            const output = Buffer.from(payload.dataBase64, 'base64').toString('utf8')
            port = Number(/E2E-SESSION-PORT=(\d+)/.exec(output)?.[1] ?? 0)
            return port > 1024 && port <= 65535
        }, { timeout: 25_000 }).toBe(true)
        const managed = async () => {
            const r = await stack.request(ports)
            if (!r.ok) return false
            const p = (await r.json()).payload
            return p.available && p.ports.some((item: { terminalId: string; sessionId?: string; port: number }) =>
                item.terminalId === terminal.id && item.sessionId === sessionId && item.port === port)
        }
        await expect.poll(managed, { timeout: 30_000 }).toBe(true)
        const direct = await fetch('http://127.0.0.1:' + port + '/')
        expect(await direct.text()).toContain(marker)
        await selectWorkspaceTab(page, TAB_PORTS)
        const preview = page.getByRole('button', { name: 'Preview port ' + port, exact: true })
        await expect(preview).toBeVisible({ timeout: 20_000 })
        if (isMobile) {
            await preview.click()
            const frame = page.locator('iframe[title="Web preview"]')
            await expect(frame).toHaveAttribute('src', /\/extension-private\/project-runtime\/[A-Za-z0-9_-]{43}\//)
            await expect(frame.contentFrame().getByRole('heading', { name: marker })).toBeVisible()
        }
    } finally {
        const stopped = await stack.request(terminals + '/' + terminal.id + '/stop', 'POST')
        expect(stopped.ok).toBe(true)
        const removed = await stack.request(terminals + '/' + terminal.id, 'DELETE')
        expect(removed.ok).toBe(true)
    }
})

test('Familiar binds an agent, records an activity, independently saves four documents and avatar, and reads automatic memory', async ({ page, stack, isMobile }, testInfo) => {
    test.setTimeout(90_000)
    await stack.open(page)
    if ((page.viewportSize()?.width ?? 0) < 1024) {
        await page.getByLabel(/^(Open sidebar|打开侧栏)$/).click()
    }
    await page.getByRole('button', { name: FAMILIAR }).click()
    await page.getByRole('combobox', { name: /Bind Host Agent|绑定宿主智能体/ }).selectOption(stack.agentId)
    const name = 'E2E Companion'
    await page.getByRole('textbox', { name: /^(Name|陪伴精灵名字)$/ }).fill(name)
    await page.getByRole('button', { name: /^(Start Talking|开启陪伴精灵对话)$/ }).click()
    await page.getByRole('button', { name: /^(Open Familiar panel|打开陪伴精灵面板)/ }).click()
    await page.getByRole('button', { name: /^(New|记录事项)$/ }).click()
    const title = 'E2E actual activity'
    await page.getByRole('textbox', { name: /^(Activity title|活动标题)$/ }).fill(title)
    await page.getByRole('textbox', { name: /^(Summary \(optional\)|当前摘要（可选）)$/ }).fill('Persisted by official Familiar UI')
    await page.getByRole('button', { name: /^(Create activity|创建活动)$/ }).click()
    await expect(page.getByText(title, { exact: true }).first()).toBeVisible()

    const readState = async () => {
        const response = await stack.request('/api/extensions/familiar/state')
        expect(response.ok).toBeTruthy()
        return (await response.json()).payload as { config: { name: string; boundAgentId: string; sessionId: string; memorySyncEnabled: boolean; memoryModel?: { provider: string; modelId: string } }; activities: { title: string }[] }
    }
    await expect.poll(async () => (await readState()).activities.map(activity => activity.title)).toContain(title)
    expect((await readState()).config).toMatchObject({ boundAgentId: stack.agentId, name })
    expect((await readState()).config.sessionId).toBeTruthy()
    const statusSelect = page.getByRole('combobox', { name: /^(Activity status|活动状态)$/ })
    await expect(statusSelect).toBeVisible()
    const statusSelectBox = await statusSelect.boundingBox()
    expect(statusSelectBox).not.toBeNull()
    expect(statusSelectBox!.height).toBeLessThanOrEqual(36)
    expect(statusSelectBox!.height).toBeGreaterThanOrEqual(28)
    await expect(page.getByText('Activity created', { exact: true })).not.toBeVisible({ timeout: 10000 })
    await page.screenshot({ path: testInfo.outputPath('activity-detail.png') })
    await page.getByTitle(/^(Back|返回活动列表)$/).click()
    const customizeTab = page.getByRole('button', { name: /^(Customize|自定义)$/ })
    await expect(customizeTab).toBeVisible()
    const tabBox = await customizeTab.boundingBox()
    expect(tabBox).not.toBeNull()
    expect(tabBox!.height).toBeLessThanOrEqual(40)
    expect(tabBox!.height).toBeGreaterThanOrEqual(32)
    // Verify all 5 capsule tabs fit without truncation on desktop & mobile (390px)
    const tabOverflow = await customizeTab.locator('..').evaluate((bar) =>
        Array.from(bar.querySelectorAll('button')).map((btn) => ({
            text: btn.textContent?.trim() ?? '',
            scrollWidth: btn.scrollWidth,
            clientWidth: btn.clientWidth,
        })),
    )
    expect(tabOverflow).toHaveLength(5)
    for (const item of tabOverflow) {
        expect(item.scrollWidth, `tab "${item.text}" should not truncate`).toBeLessThanOrEqual(item.clientWidth + 1)
    }
    await page.getByRole('button', { name: /^(Files|文件)$/ }).last().click()
    await expect(page.getByText(/Documents, images and demos explicitly delivered by Familiar appear here|暂无交付成果/)).toBeVisible()
    await customizeTab.click()
    const avatarEntry = page.getByRole('button', { name: 'Change avatar', exact: true })
    await expect(page.getByRole('button', { name: 'Avatar', exact: true })).toHaveCount(0)
    const scenesEntry = page.getByRole('button', { name: /Scene memories/ })
    const memoryEntriesEntry = page.getByRole('button', { name: /Memory entries/ })
    const documentEntry = (filename: string) => page.getByRole('button', { name: new RegExp(filename.replace('.', '\\.')) })
    await expect(page.getByRole('searchbox', { name: 'Search memory' })).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Quick note', exact: true })).toHaveCount(0)
    await expect(scenesEntry.locator('..').getByRole('checkbox')).toHaveCount(0)
    await expect(page.getByRole('checkbox', { name: /Auto-memory|自动记忆/ })).toHaveCount(0)
    await expect(avatarEntry).toBeVisible()
    await expect(scenesEntry).toBeVisible()
    await expect(scenesEntry).toContainText('Automatically gathered and hand-maintained topic memories')
    await expect(memoryEntriesEntry).toBeVisible()
    await expect(memoryEntriesEntry).toContainText('Remembered facts, preferences and decisions')
    await page.screenshot({ path: testInfo.outputPath('customization.png') })
    await scenesEntry.click()
    const emptyScenes = page.getByRole('dialog', { name: 'Scene memories', exact: true })
    await expect(emptyScenes).toBeVisible()
    await expect(emptyScenes.getByText('No scene memories', { exact: true })).toBeVisible()
    await emptyScenes.getByRole('button', { name: 'Close', exact: true }).click()
    await expect(emptyScenes).not.toBeVisible()
    const discardDraft = async () => {
        const discard = page.locator('dialog[open]').filter({ has: page.getByRole('heading', { name: 'Discard unsaved changes?' }) })
        await expect(discard).toBeVisible()
        await discard.getByRole('button', { name: 'Discard', exact: true }).click()
    }
    await avatarEntry.click()
    let avatar = page.getByRole('dialog', { name: 'Avatar', exact: true })
    await expect(avatar).toBeVisible()
    if (isMobile) await avatar.screenshot({ path: testInfo.outputPath('avatar.png') })
    await avatar.getByRole('button', { name: 'Flame', exact: true }).click()
    await page.keyboard.press('Escape')
    await discardDraft()
    await expect(avatar).not.toBeVisible()
    expect((await readState()).config).toMatchObject({ name, avatarId: 'owl' })
    await avatarEntry.click()
    avatar = page.getByRole('dialog', { name: 'Avatar', exact: true })
    await expect(avatar.getByRole('button', { name: 'Flame', exact: true })).toHaveAttribute('aria-pressed', 'false')
    await avatar.getByRole('button', { name: 'Flame', exact: true }).click()
    await avatar.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(avatar).not.toBeVisible()
    expect((await readState()).config).toMatchObject({ name, avatarId: 'flame' })

    const documentsRoute = '/api/extensions/familiar/documents/'
    const readDocument = async (id: string) => {
        const response = await stack.request(documentsRoute + id)
        expect(response.ok).toBeTruthy()
        return (await response.json()).payload as { id: string; content: string; revision: string }
    }
    const openDocument = async (filename: string) => {
        await documentEntry(filename).click()
        const dialog = page.getByRole('dialog', { name: filename, exact: true })
        await expect(dialog).toBeVisible()
        await expect(dialog.getByRole('textbox', { name: 'Markdown document' })).toBeEditable()
        await expect(dialog.getByRole('button', { name: 'Edit', exact: true })).toHaveCount(0)
        return dialog
    }
    const identityBefore = await readDocument('identity')
    expect(identityBefore.content).toContain('Name: ' + name)
    let identity = await openDocument('IDENTITY.md')
    if (isMobile) await identity.screenshot({ path: testInfo.outputPath('identity.png') })
    await identity.getByRole('textbox', { name: 'Markdown document' }).fill('Name: Discarded Companion')
    await identity.getByRole('button', { name: 'Cancel', exact: true }).click()
    await discardDraft()
    expect(await readDocument('identity')).toEqual(identityBefore)
    await expect(identity).not.toBeVisible()
    identity = await openDocument('IDENTITY.md')
    const updated = 'E2E Updated Companion'
    const identityText = 'Name: ' + updated + '\n\n# Role\nE2E companion identity'
    await identity.getByRole('textbox', { name: 'Markdown document' }).fill(identityText)
    await identity.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(identity.getByRole('textbox', { name: 'Markdown document' })).toHaveValue(identityText)
    await expect(identity.getByRole('button', { name: 'Save', exact: true })).toBeDisabled()
    await expect.poll(async () => (await readState()).config).toMatchObject({ name: updated, avatarId: 'flame' })
    expect((await readDocument('identity')).content).toBe(identityText)
    await identity.getByRole('button', { name: 'Close', exact: true }).click()
    await expect(identity).not.toBeVisible()

    // Template layout: a note and a heading come first; the name is a list field, not the first line.
    const templateName = 'E2E Template Companion'
    const templateText = [
        '> **About this file.** This is how the companion describes itself.',
        '',
        '# IDENTITY.md',
        '',
        '*Fill this in as you figure out who you are.*',
        '',
        '- **Name:** ' + templateName,
        '- **Character:** a familiar',
    ].join('\n')
    identity = await openDocument('IDENTITY.md')
    await identity.getByRole('textbox', { name: 'Markdown document' }).fill(templateText)
    await identity.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(identity.getByRole('button', { name: 'Save', exact: true })).toBeDisabled()
    await expect.poll(async () => (await readState()).config).toMatchObject({ name: templateName, avatarId: 'flame' })
    expect((await readDocument('identity')).content).toBe(templateText)
    // Rename inside the same layout, back to the name the rest of this scenario expects to survive a reload.
    const restoredText = templateText.replace('- **Name:** ' + templateName, '- **Name:** ' + updated)
    await identity.getByRole('textbox', { name: 'Markdown document' }).fill(restoredText)
    await identity.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(identity.getByRole('button', { name: 'Save', exact: true })).toBeDisabled()
    await expect.poll(async () => (await readState()).config).toMatchObject({ name: updated, avatarId: 'flame' })
    expect((await readDocument('identity')).content).toBe(restoredText)
    await identity.getByRole('button', { name: 'Close', exact: true }).click()
    await expect(identity).not.toBeVisible()

    for (const [id, filename, content] of [
        ['soul', 'SOUL.md', '# Behavior\nE2E behavior content'],
        ['user', 'USER.md', '# User\nE2E user profile'],
    ]) {
        const dialog = await openDocument(filename)
        await dialog.getByRole('textbox', { name: 'Markdown document' }).fill(content)
        await dialog.getByRole('button', { name: 'Save', exact: true }).click()
        await expect(dialog.getByRole('button', { name: 'Save', exact: true })).toBeDisabled()
        expect((await readDocument(id)).content).toBe(content)
        await dialog.getByRole('button', { name: 'Close', exact: true }).click()
    }

    // Real concurrent write leaves the old editor draft intact (CAS conflict).
    // Reload is explicit and confirms discarding the unsaved content.
    const memory = await openDocument('MEMORY.md')
    const memoryDraft = memory.getByRole('textbox', { name: 'Markdown document' })
    await memoryDraft.fill('Uncommitted E2E memory draft')
    const memoryBefore = await readDocument('memory')
    const concurrentText = '# Memory\nNewer saved memory'
    const concurrent = await stack.request(documentsRoute + 'memory', 'PUT', { content: concurrentText, revision: memoryBefore.revision })
    expect(concurrent.ok).toBeTruthy()
    const rejected = page.waitForResponse(r => new URL(r.url()).pathname === documentsRoute + 'memory' && r.request().method() === 'PUT')
    await memory.getByRole('button', { name: 'Save', exact: true }).click()
    expect((await rejected).status()).toBe(409)
    await expect(memory.getByRole('alert')).toBeVisible()
    await expect(memoryDraft).toHaveValue('Uncommitted E2E memory draft')
    expect((await readDocument('memory')).content).toBe(concurrentText)
    await memory.getByRole('button', { name: 'Reload', exact: true }).click()
    await discardDraft()
    await expect(memoryDraft).toHaveValue(concurrentText)
    const manualContent = '# Memory\nE2E memorable fact\n\n' + Array.from({ length: 50 }, (_, i) => '- Saved item ' + i).join('\n')
    await memoryDraft.fill(manualContent)
    await memory.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(memory.getByRole('button', { name: 'Save', exact: true })).toBeDisabled()
    expect((await readDocument('memory')).content).toBe(manualContent)
    await memory.getByRole('button', { name: 'Close', exact: true }).click()

    // Seed auto scene (with META), legacy manual scene (no META), records & episodes inside private temp DATA_DIR.
    const automaticDir = join(stack.dataDir, 'extension-data', 'familiar', 'memory')
    const scenes = join(automaticDir, 'scene_blocks')
    mkdirSync(scenes, { recursive: true })
    const storedScene = '# E2E scene\nFull captured scene content'
    const storedAutoScene = [
        '-----META-START-----',
        'title: E2E Auto Scene',
        'topic: project/e2e',
        'keywords: alpha, beta',
        'summary: Auto gathered summary for E2E verification',
        'origin: auto',
        'heat: 3',
        'version: 1',
        'created: 2026-12-20T08:00:00.000Z',
        'updated: 2026-12-26T05:00:00.000Z',
        'source_records: r1, r2',
        'source_activities: act_1',
        '-----META-END-----',
        '',
        '# E2E Auto Scene',
        '',
        'Auto scene narrative body',
    ].join('\n') + '\n'
    const now = Date.now()
    const storedRecord = JSON.stringify([{ id: 'e2e-record', kind: 'fact', topic: 'e2e topic', key: 'e2e key',
        content: 'Original organized memory', createdAt: now, updatedAt: now, source: { kind: 'manual', ts: now } }])
    const storedEpisode = JSON.stringify({ id: 'e2e-episode', ts: now, agentId: stack.agentId,
        sessionId: (await readState()).config.sessionId, user: 'E2E captured question', assistant: 'E2E full captured reply' }) + '\n'
    writeFileSync(join(scenes, 'e2e-scene.md'), storedScene)
    writeFileSync(join(scenes, 'e2e-auto-scene.md'), storedAutoScene)
    writeFileSync(join(automaticDir, 'records.json'), storedRecord)
    writeFileSync(join(automaticDir, 'episodes.jsonl'), storedEpisode)

    const assertNoHorizontalOverflow = async (locator: ReturnType<typeof page.getByRole>) => {
        const overflow = await locator.evaluate((el) => {
            const box = el.querySelector('.modal-box') ?? el
            return { scrollWidth: box.scrollWidth, clientWidth: box.clientWidth }
        })
        expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.clientWidth + 2)
    }

    // 1. Memory entries dialog: flat layout (no <details>), no Captured turns, no toggle, no Scene memories section.
    await memoryEntriesEntry.click()
    const entriesDialog = page.getByRole('dialog', { name: 'Memory entries', exact: true })
    await expect(entriesDialog).toBeVisible()
    await expect(entriesDialog.getByRole('checkbox')).toHaveCount(0)
    await expect(entriesDialog.locator('details')).toHaveCount(0)
    await expect(entriesDialog.getByText('Scene memories', { exact: true })).toHaveCount(0)
    await expect(entriesDialog.getByText(/Captured turns|原始对话记录/)).toHaveCount(0)
    await expect(entriesDialog.getByText('E2E captured question')).toHaveCount(0)
    // Records are flat & immediately visible without clicking to expand.
    await expect(entriesDialog.getByText('Fact', { exact: true })).toBeVisible()
    await expect(entriesDialog.getByText(/e2e topic/)).toBeVisible()
    await expect(entriesDialog.getByText('Original organized memory', { exact: true })).toBeVisible()
    await expect(entriesDialog.getByRole('button', { name: /Add organized memory|Delete memory|Save memory/ })).toHaveCount(0)
    await expect(entriesDialog.getByRole('searchbox')).toHaveCount(0)
    await assertNoHorizontalOverflow(entriesDialog)
    await entriesDialog.screenshot({ path: testInfo.outputPath('memory-entries.png') })
    await entriesDialog.getByRole('button', { name: 'Close', exact: true }).click()
    await expect(entriesDialog).not.toBeVisible()

    // 2. Scene memories dialog: flat (no <details>), Auto/Manual badges, filter, detail metadata bar, pin, edit + 409 conflict, create, archive & restore.
    await scenesEntry.click()
    const sceneDialog = page.getByRole('dialog', { name: 'Scene memories', exact: true })
    await expect(sceneDialog).toBeVisible()
    await expect(sceneDialog.locator('details')).toHaveCount(0)
    const autoItem = sceneDialog.getByRole('button', { name: /E2E Auto Scene/ })
    const manualItem = sceneDialog.getByRole('button', { name: /E2E scene/ })
    await expect(autoItem).toBeVisible()
    await expect(manualItem).toBeVisible()
    await expect(autoItem).toContainText('Auto')
    await expect(manualItem).toContainText('Manual')
    await assertNoHorizontalOverflow(sceneDialog)
    await sceneDialog.screenshot({ path: testInfo.outputPath('scene-list.png') })

    // Manual "Organize" button triggers real POST /memory/scenes/organize and gives clear feedback
    const organizeResp = page.waitForResponse(r =>
        new URL(r.url()).pathname === '/api/extensions/familiar/memory/scenes/organize' && r.request().method() === 'POST')
    await sceneDialog.getByRole('button', { name: 'Organize', exact: true }).click()
    const orgStatus = (await organizeResp).status()
    expect([202, 400, 409, 429]).toContain(orgStatus)

    // Filter tabs: Auto / Manual / All
    await sceneDialog.getByRole('tab', { name: /^Auto \(1\)$/ }).click()
    await expect(autoItem).toBeVisible()
    await expect(manualItem).toHaveCount(0)
    await sceneDialog.getByRole('tab', { name: /^Manual \(1\)$/ }).click()
    await expect(manualItem).toBeVisible()
    await expect(autoItem).toHaveCount(0)
    await sceneDialog.getByRole('tab', { name: /^All \(2\)$/ }).click()
    await expect(autoItem).toBeVisible()
    await expect(manualItem).toBeVisible()

    // Open auto scene detail: verify stripped META & metadata bar (singular/plural)
    await autoItem.click()
    await expect(sceneDialog.getByText('Auto scene narrative body', { exact: true })).toBeVisible()
    await expect(sceneDialog.getByText('project/e2e', { exact: true })).toBeVisible()
    await expect(sceneDialog.getByText('alpha', { exact: true })).toBeVisible()
    await expect(sceneDialog.getByText('beta', { exact: true })).toBeVisible()
    await expect(sceneDialog.getByText('2 records · 1 activity', { exact: true })).toBeVisible()
    await expect(sceneDialog.getByText(/-----META-START-----/)).toHaveCount(0)
    await assertNoHorizontalOverflow(sceneDialog)
    await sceneDialog.screenshot({ path: testInfo.outputPath('scene-detail.png') })

    // Pin auto scene as manual
    await sceneDialog.getByRole('button', { name: 'Pin as manual', exact: true }).click()
    await expect(sceneDialog.getByRole('button', { name: 'Return to auto', exact: true })).toBeVisible()

    // Edit form dirty-close confirmation: modify draft → Cancel → Discard → returns to read view intact
    await sceneDialog.getByRole('button', { name: 'Edit', exact: true }).click()
    const contentField = sceneDialog.getByRole('textbox', { name: 'Content (Markdown)' })
    await expect(contentField).toBeEditable()
    await contentField.fill('Dirty draft to be discarded')
    await sceneDialog.getByRole('button', { name: 'Cancel', exact: true }).click()
    await discardDraft()
    await expect(sceneDialog.getByText('Auto scene narrative body', { exact: true })).toBeVisible()

    // Edit + real 409 conflict + English localized alert + Reload recovery
    await sceneDialog.getByRole('button', { name: 'Edit', exact: true }).click()
    await expect(contentField).toBeEditable()
    await contentField.fill('Uncommitted E2E scene draft')
    const sceneDocResp = await stack.request('/api/extensions/familiar/memory/doc?target=scene&filename=e2e-auto-scene.md')
    expect(sceneDocResp.ok).toBeTruthy()
    const currentSceneRev = (await sceneDocResp.json()).payload.revision as string
    const concurrentSceneBody = '# E2E Auto Scene\n\nConcurrent newer scene body'
    const concurrentPut = await stack.request('/api/extensions/familiar/memory/scenes/e2e-auto-scene.md', 'PUT', {
        revision: currentSceneRev,
        title: 'E2E Auto Scene',
        body: concurrentSceneBody,
    })
    expect(concurrentPut.ok).toBeTruthy()

    const rejectedPut = page.waitForResponse(r =>
        new URL(r.url()).pathname === '/api/extensions/familiar/memory/scenes/e2e-auto-scene.md' && r.request().method() === 'PUT')
    await sceneDialog.getByRole('button', { name: 'Save', exact: true }).click()
    expect((await rejectedPut).status()).toBe(409)
    await expect(sceneDialog.getByRole('alert')).toContainText('Scene changed; reload the current revision before saving.')
    await expect(contentField).toHaveValue('Uncommitted E2E scene draft')
    await assertNoHorizontalOverflow(sceneDialog)
    await sceneDialog.screenshot({ path: testInfo.outputPath('scene-edit-form.png') })

    await sceneDialog.getByRole('button', { name: 'Reload', exact: true }).click()
    await discardDraft()
    await expect(contentField).toHaveValue(concurrentSceneBody)
    await contentField.fill('# E2E Auto Scene\n\nE2E saved scene body')
    await sceneDialog.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(sceneDialog.getByText('E2E saved scene body', { exact: true })).toBeVisible()

    // Delete into archive
    await sceneDialog.getByRole('button', { name: 'Delete', exact: true }).click()
    const archiveConfirm = page.locator('dialog[open]').filter({ has: page.getByRole('heading', { name: 'Delete scene memory' }) })
    await expect(archiveConfirm).toBeVisible()
    await archiveConfirm.getByRole('button', { name: 'Archive', exact: true }).click()
    await expect(autoItem).toHaveCount(0)
    await expect(manualItem).toBeVisible()

    // Create new manual scene
    await sceneDialog.getByRole('button', { name: 'New scene', exact: true }).click()
    await sceneDialog.getByRole('textbox', { name: 'Title' }).fill('E2E Created Manual Scene')
    await sceneDialog.getByRole('textbox', { name: 'Topic (optional)' }).fill('workflow/created')
    await sceneDialog.getByRole('textbox', { name: 'Keywords (comma-separated)' }).fill('manual, created')
    await sceneDialog.getByRole('textbox', { name: 'Summary (optional)' }).fill('Created manually in E2E')
    await sceneDialog.getByRole('textbox', { name: 'Content (Markdown)' }).fill('# E2E Created Manual Scene\n\nManual scene body from form')
    await assertNoHorizontalOverflow(sceneDialog)
    await sceneDialog.screenshot({ path: testInfo.outputPath('scene-create-form.png') })
    await sceneDialog.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(sceneDialog.getByText('Manual scene body from form', { exact: true })).toBeVisible()
    await sceneDialog.getByRole('button', { name: 'Back', exact: true }).click()
    await expect(sceneDialog.getByRole('button', { name: /E2E Created Manual Scene/ })).toBeVisible()

    // Archive list & restore
    await sceneDialog.getByRole('button', { name: /Archive/ }).click()
    await expect(sceneDialog.getByText('E2E Auto Scene', { exact: true })).toBeVisible()
    await assertNoHorizontalOverflow(sceneDialog)
    await sceneDialog.screenshot({ path: testInfo.outputPath('scene-archive.png') })
    await sceneDialog.getByRole('button', { name: 'Restore', exact: true }).click()
    await expect(sceneDialog.getByText('No archived scenes', { exact: true })).toBeVisible()
    await sceneDialog.getByRole('button', { name: 'Back', exact: true }).click()
    await expect(sceneDialog.getByRole('button', { name: /E2E Auto Scene/ })).toBeVisible()

    await sceneDialog.getByRole('button', { name: 'Close', exact: true }).click()
    await expect(sceneDialog).not.toBeVisible()
    expect(readFileSync(join(scenes, 'e2e-scene.md'), 'utf8')).toBe(storedScene)
    expect(readFileSync(join(automaticDir, 'records.json'), 'utf8')).toBe(storedRecord)
    expect(readFileSync(join(automaticDir, 'episodes.jsonl'), 'utf8')).toBe(storedEpisode)
    await page.reload()
    await page.getByRole('button', { name: /^(Open Familiar panel|打开陪伴精灵面板)/ }).click()
    await expect(page.getByText(title, { exact: true }).first()).toBeVisible()
    expect((await readState()).config.name).toBe(updated)
    expect((await readDocument('identity')).content).toBe(restoredText)

    // 3. Extension Settings modal: Memory model picker defaults to session model, persists selection & resets to default.
    await stack.open(page, '/extensions?tab=installed')
    await page.getByPlaceholder(/Search installed extensions/).fill('familiar')
    const familiarCard = page.locator('.card').filter({ has: page.getByRole('heading', { name: /^(Familiar|陪伴精灵)$/i }) })
    await expect(familiarCard).toBeVisible()
    const defaultModelLabel = /^(Use current session model \(default\)|使用当前 session 模型（默认）)$/
    const openFamiliarSettings = async () => {
        await familiarCard.getByTitle('Settings', { exact: true }).click()
        const modal = page.locator('.modal-box').filter({ has: page.locator('label', { hasText: /^(Memory model|记忆模型)$/ }) })
        await expect(modal).toBeVisible()
        return modal
    }
    let settingsModal = await openFamiliarSettings()
    const memoryModelTrigger = () =>
        settingsModal.locator('label', { hasText: /^(Memory model|记忆模型)$/ }).locator('..').locator('button').first()
    await expect(memoryModelTrigger()).toBeVisible()
    await expect(memoryModelTrigger()).toHaveText(defaultModelLabel)
    await assertNoHorizontalOverflow(settingsModal)
    await settingsModal.screenshot({ path: testInfo.outputPath('settings-panel.png') })

    await memoryModelTrigger().click()
    const modelOption = page.getByRole('button', { name: 'e2e-model', exact: true })
    await expect(modelOption).toBeVisible()
    await modelOption.click()
    await expect(memoryModelTrigger()).toContainText('e2e-provider / e2e-model')

    const savePut = page.waitForResponse(r =>
        new URL(r.url()).pathname === '/api/extensions/familiar/settings' && r.request().method() === 'PUT')
    await settingsModal.getByRole('button', { name: /^(Save|保存设置|保存)$/ }).click()
    expect((await savePut).status()).toBe(200)
    await expect(settingsModal.getByText(/Settings saved|设置已保存/)).toBeVisible()
    await settingsModal.getByRole('button', { name: /^(Close|关闭)$/ }).first().click()
    await expect(settingsModal).not.toBeVisible()

    // Reopen settings and verify selected model persisted
    settingsModal = await openFamiliarSettings()
    await expect(memoryModelTrigger()).toContainText('e2e-provider / e2e-model')
    expect((await readState()).config.memoryModel).toEqual({ provider: 'e2e-provider', modelId: 'e2e-model' })

    // Reset back to Use current session model (default) and save
    await memoryModelTrigger().click()
    const defaultOption = page.getByRole('button', { name: defaultModelLabel })
    await expect(defaultOption).toBeVisible()
    await defaultOption.click()
    await expect(memoryModelTrigger()).toHaveText(defaultModelLabel)

    const resetPut = page.waitForResponse(r =>
        new URL(r.url()).pathname === '/api/extensions/familiar/settings' && r.request().method() === 'PUT')
    await settingsModal.getByRole('button', { name: /^(Save|保存设置|保存)$/ }).click()
    expect((await resetPut).status()).toBe(200)
    await expect(settingsModal.getByText(/Settings saved|设置已保存/)).toBeVisible()
    expect((await readState()).config).not.toHaveProperty('memoryModel')
})

test('real background subagent report, scoped trace continuation and second native report', async ({ page, stack, isMobile }) => {
    test.setTimeout(120_000)
    await stack.open(page)
    if (isMobile) await page.getByLabel(/^(Open sidebar|打开侧栏)$/).click()
    await page.getByRole('button', { name: /^(New Chat|新对话)$/ }).click()
    await expect(page).toHaveURL(/\/new(?:\?|$)/)
    const input = page.locator('textarea:visible:not([readonly])')
    await expect(input).toBeEditable()
    await input.fill('E2E SPAWN BACKGROUND')
    if (isMobile) {
        const send = input.locator('..').getByRole('button', { name: '', exact: true })
        await expect(send).toHaveCount(1)
        await send.click()
    } else await input.press('Control+Enter')
    await expect(page).toHaveURL(/\/chat\/[^/?]+/)
    // The deterministic provider emits a real tool call; the actual extension
    // starts its native child and commits a parent report through the runtime.
    const reportTitles = page.getByText(/^(Subagent Report|子代理回报)$/, { exact: true })
    await expect(reportTitles).toHaveCount(1, { timeout: 40_000 })
    await page.getByTitle(/^(View subagent trace|查看子代理轨迹)$/).first().click()
    await expect(page.getByText('E2E reply: Task: E2E isolated background task', { exact: true })).toBeVisible({ timeout: 20_000 })
    const child = page.getByRole('textbox', { name: /^(Message this subagent|给子代理发送消息)$/ })
    await expect(child).toBeEditable()
    await child.fill('E2E CHILD SECOND')
    await child.locator('..').getByRole('button', { name: /^(Continue|Send|Resume|继续|发送|恢复)$/ }).click()
    await expect(page.getByText('E2E reply: E2E CHILD SECOND', { exact: true })).toBeVisible({ timeout: 40_000 })
    await expect(page.getByText(/^(Subagent replied|子代理已回复)$/)).toBeVisible({ timeout: 20_000 })
    await expect(reportTitles).toHaveCount(2, { timeout: 40_000 })
})


test('Familiar revisits the existing hidden session without re-entering its setup route', async ({ page, stack, isMobile }) => {
    await stack.open(page)
    const openSidebar = async () => {
        if (isMobile) await page.getByLabel(/^(Open sidebar|打开侧栏)$/).click()
    }
    await openSidebar()
    await page.getByRole('button', { name: FAMILIAR }).click()
    await page.getByRole('combobox', { name: /Bind Host Agent|绑定宿主智能体/ }).selectOption(stack.agentId)
    await page.getByRole('button', { name: /^(Start Talking|开启陪伴精灵对话)$/ }).click()
    await expect(page.getByRole('button', { name: /^(Open Familiar panel|打开陪伴精灵面板)/ })).toBeVisible()
    const chatUrl = page.url()
    await openSidebar()
    await page.getByRole('button', { name: /^(New Chat|新建对话)$/i }).click()
    await expect(page).toHaveURL(/\/new(?:[/?]|$)/)
    const entryRequests: string[] = []
    const visited: string[] = []
    page.on('request', req => {
        const path = new URL(req.url()).pathname
        if (path === '/api/extensions/familiar/ensure' || path === '/api/extensions/familiar/state') entryRequests.push(path)
    })
    page.on('framenavigated', frame => { if (frame === page.mainFrame()) visited.push(frame.url()) })
    await openSidebar()
    await page.getByRole('button', { name: FAMILIAR }).click()
    await expect(page).toHaveURL(chatUrl)
    await expect(page.getByRole('button', { name: /^(Open Familiar panel|打开陪伴精灵面板)/ })).toBeVisible()
    expect(visited.every(url => !url.includes('/ext/familiar/home'))).toBeTruthy()
    expect(entryRequests).not.toContain('/api/extensions/familiar/ensure')
    expect(entryRequests).not.toContain('/api/extensions/familiar/state')
})
