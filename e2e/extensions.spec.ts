import { createServer } from 'node:http'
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
    const menuItem = page.getByRole('menuitem', { name })
    const more = tabs.getByRole('button', { name: MORE_TABS })
    // Extension registration and the measured tab strip both update after the
    // panel opens. The overflow menu can close as its contents change. Wait
    // for the actual target in either current location, not a stale first read.
    const menu = page.getByRole('menu')
    await expect.poll(async () => {
        if (await menuItem.isVisible()) {
            await menuItem.click()
            return true
        }
        if (await tab.isVisible()) {
            if (await menu.isVisible()) {
                // The real context-menu overlay intercepts direct tab clicks.
                await page.keyboard.press('Escape')
                await expect(menu).not.toBeVisible()
                return false
            }
            await tab.click()
            return true
        }
        if (await more.isVisible() && await more.getAttribute('aria-expanded') === 'false') {
            await more.click()
        }
        return false
    }).toBe(true)
    await expect(tab).toHaveAttribute('aria-selected', 'true')
    return tabs
}

test('official workspace tabs overflow, real PTY input/output, stop and delete', async ({ page, stack }) => {
    test.setTimeout(120_000)
    await stack.open(page)
    const tabs = await openWorkspace(page)
    // The agent/settings tab deliberately lives in the overflow by default.
    await expect(tabs.getByRole('button', { name: MORE_TABS })).toBeVisible()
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

test('Familiar binds an agent, records an activity, shows the empty file ledger and persists customization', async ({ page, stack }) => {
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
        return (await response.json()).payload as { config: { name: string; boundAgentId: string; sessionId: string }; activities: { title: string }[] }
    }
    await expect.poll(async () => (await readState()).activities.map(activity => activity.title)).toContain(title)
    expect((await readState()).config).toMatchObject({ boundAgentId: stack.agentId, name })
    expect((await readState()).config.sessionId).toBeTruthy()
    await page.getByTitle(/^(Back|返回活动列表)$/).click()
    await page.getByRole('button', { name: /^(Files|文件)$/ }).last().click()
    await expect(page.getByText(/Documents, images and demos explicitly delivered by Familiar appear here|暂无交付成果/)).toBeVisible()
    await page.getByRole('button', { name: /^(Customize|自定义)$/ }).click()
    const updated = 'E2E Updated Companion'
    await page.getByRole('textbox', { name: /^(Name|名称)$/ }).fill(updated)
    await page.getByRole('button', { name: /^(Save changes|保存修改)$/ }).click()
    await expect.poll(async () => (await readState()).config.name).toBe(updated)
    await page.reload()
    await page.getByRole('button', { name: /^(Open Familiar panel|打开陪伴精灵面板)/ }).click()
    await expect(page.getByText(title, { exact: true }).first()).toBeVisible()
    expect((await readState()).config.name).toBe(updated)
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
