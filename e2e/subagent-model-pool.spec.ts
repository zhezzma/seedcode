import type { Locator, Page, TestInfo } from '@playwright/test'
import { expect, test } from './fixtures'
import type { E2EStack } from './stack'

const SETTINGS_ROUTE = '/api/extensions/subagents/settings'
const MODEL_POOL_ROUTE = '/api/extensions/subagents/model-pool'
const MARKET_CONFIG_ROUTE = '/api/extensions/market/config'
const MAIN_REF = 'e2e-provider/e2e-model'
const WORKER_REF = 'e2e-provider/e2e-worker-model'

async function capture(page: Page, info: TestInfo, name: string) {
    const fileName = `${info.project.name}-${name}.png`
    const path = info.outputPath(fileName)
    await page.screenshot({ path, animations: 'disabled' })
    await info.attach(`${info.project.name}-${name}`, { path, contentType: 'image/png' })
}

async function settleNextPaint(page: Page) {
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
}

async function openNewChat(page: Page, stack: E2EStack, isMobile: boolean) {
    await stack.open(page)
    if (isMobile) await page.getByLabel(/^(Open sidebar|打开侧栏)$/).click()
    await page.getByRole('button', { name: /^(New Chat|新对话)$/ }).click()
    await expect(page).toHaveURL(/\/new(?:\?|$)/)
}

async function sendChatMessage(page: Page, text: string, isMobile: boolean) {
    const input = page.locator('textarea:visible:not([readonly])')
    await expect(input).toBeEditable()
    const sendButton = input.locator('..').getByRole('button', { name: '', exact: true })
    await expect(sendButton).toBeDisabled({ timeout: 30_000 })
    await input.fill(text)
    if (isMobile) {
        await expect(sendButton).toBeEnabled()
        await sendButton.click()
    } else {
        await input.press('Control+Enter')
    }
}

async function waitForChatIdle(page: Page) {
    const input = page.locator('textarea:visible:not([readonly])')
    const sendButton = input.locator('..').getByRole('button', { name: '', exact: true })
    await expect(input).toHaveValue('')
    await expect(sendButton).toBeDisabled({ timeout: 40_000 })
}

async function expectWithinViewport(locator: Locator, page: Page) {
    const box = await locator.boundingBox()
    const viewport = page.viewportSize()
    expect(box).not.toBeNull()
    expect(viewport).not.toBeNull()
    expect(box!.x).toBeGreaterThanOrEqual(-1)
    expect(box!.y).toBeGreaterThanOrEqual(-1)
    expect(box!.x + box!.width).toBeLessThanOrEqual(viewport!.width + 1)
    expect(box!.y + box!.height).toBeLessThanOrEqual(viewport!.height + 1)
}

test('independent dynamic model rows, shared tags and saved settings', async ({ page, stack }, info) => {
    expect((await stack.request(MARKET_CONFIG_ROUTE, 'PUT', {
        extensionHubIndexUrl: 'https://127.0.0.1:1/e2e-index.json',
    })).ok).toBe(true)

    const openSettings = async () => {
        await stack.open(page, '/extensions?tab=installed')
        const title = page.getByRole('heading', { name: /^(Subagents|子代理)$/i })
        const card = page.locator('.card').filter({ has: title })
        await expect(card).toBeVisible()
        await card.getByTitle('Settings', { exact: true }).click()
    }

    await openSettings()
    const add = page.getByRole('button', { name: /^(添加模型|Add model)$/ })
    const modal = page.locator('.modal-box').filter({ has: add })
    await expect(modal).toBeVisible()
    const save = modal.getByRole('button', { name: 'Save', exact: true })
    const rows = modal.getByTestId('subagent-model-row')
    const first = rows.nth(0)
    const second = rows.nth(1)
    const choose = /^(请选择模型|Select model)$/
    const menuSearch = page.getByPlaceholder('Search model name or ID...')
    const mainOption = page.getByRole('button', { name: 'e2e-model', exact: true })
    const workerOption = page.getByRole('button', { name: 'e2e-worker-model', exact: true })

    // Add two independent empty rows and confirm incomplete rows cannot be saved.
    await add.click()
    await add.click()
    await expect(rows).toHaveCount(2)
    await expect(second.getByRole('button', { name: choose })).toBeVisible()
    await save.click()
    await expect(modal.getByText(/Select a model for row 1/)).toBeVisible()

    // Open row 2 picker first (opens downward, leaving row 1 trigger unobstructed), then click row 1 trigger
    // directly to verify the two row menus are mutually exclusive.
    await second.getByRole('button', { name: choose }).click()
    await expect(menuSearch).toHaveCount(1)
    await expect(mainOption).toBeVisible()
    await expect(workerOption).toBeVisible()
    const floatingMenu = menuSearch.locator('xpath=ancestor::div[contains(@style,"position: fixed")]')
    await expectWithinViewport(floatingMenu, page)
    await capture(page, info, 'picker')

    // Directly opening row 1 picker must dismiss row 2 picker (only one floating menu open).
    await first.getByRole('button', { name: choose }).click()
    await expect(menuSearch).toHaveCount(1)
    await expect(mainOption).toBeVisible()
    await expect(workerOption).toBeVisible()
    await expectWithinViewport(floatingMenu, page)
    // Pressing Escape dismisses the open menu without closing the settings modal.
    await page.keyboard.press('Escape')
    await expect(menuSearch).toHaveCount(0)
    await expect(modal).toBeVisible()

    // Select E2E Model on row 1, then confirm row 2 excludes it.
    await first.getByRole('button', { name: choose }).click()
    await expect(menuSearch).toHaveCount(1)
    await mainOption.click()
    await expect(menuSearch).toHaveCount(0)
    await expect(first.getByRole('button', { name: /e2e-provider\s*\/\s*e2e-model/ })).toBeVisible()

    await second.getByRole('button', { name: choose }).click()
    await expect(menuSearch).toHaveCount(1)
    await expect(mainOption).toHaveCount(0)
    await expect(workerOption).toBeVisible()
    await workerOption.click()
    await expect(menuSearch).toHaveCount(0)

    // Configure row 2 before removing row 1 to verify independent row identity.
    await second.getByPlaceholder('dev').fill('builder')
    await second.getByLabel('编程开发', { exact: true }).check()
    await second.getByLabel('深度推理', { exact: true }).check()
    await second.getByLabel('Enabled', { exact: true }).uncheck()

    await first.getByRole('button', { name: 'Remove', exact: true }).click()
    await expect(rows).toHaveCount(1)
    await expect(first.getByRole('button', { name: /e2e-provider\s*\/\s*e2e-worker-model/ })).toBeVisible()
    await expect(first.getByPlaceholder('dev')).toHaveValue('builder')
    await expect(first.getByLabel('编程开发', { exact: true })).toBeChecked()
    await expect(first.getByLabel('深度推理', { exact: true })).toBeChecked()
    await expect(first.getByLabel('Enabled', { exact: true })).not.toBeChecked()

    // Switching the selected model preserves alias, tags, and enabled state.
    await first.getByRole('button', { name: /e2e-provider\s*\/\s*e2e-worker-model/ }).click()
    await mainOption.click()
    await expect(first.getByRole('button', { name: /e2e-provider\s*\/\s*e2e-model/ })).toBeVisible()
    await expect(first.getByLabel('Enabled', { exact: true })).not.toBeChecked()
    await expect(first.getByPlaceholder('dev')).toHaveValue('builder')
    await expect(first.getByLabel('编程开发', { exact: true })).toBeChecked()
    await expect(first.getByLabel('深度推理', { exact: true })).toBeChecked()

    await first.getByRole('button', { name: /e2e-provider\s*\/\s*e2e-model/ }).click()
    await workerOption.click()
    await first.getByLabel('Enabled', { exact: true }).check()

    // Add a temporary second row so custom tag deletion verifies cleanup across all rows.
    await add.click()
    await expect(rows).toHaveCount(2)

    const details = modal.locator('details').filter({ hasText: 'Manage task descriptions and custom tags' })
    await details.locator('summary').click()
    const codingDescription = details.getByRole('textbox', { name: '编程开发' })
    const originalDescription = await codingDescription.inputValue()
    await codingDescription.fill('temporary override')
    await details.getByRole('button', { name: 'Reset', exact: true }).nth(1).click()
    await expect(codingDescription).toHaveValue(originalDescription)

    await details.getByRole('button', { name: 'Add custom tag', exact: true }).click()
    await details.getByPlaceholder('Tag name').fill('Docs')
    await first.getByLabel('Docs', { exact: true }).check()
    await second.getByLabel('Docs', { exact: true }).check()
    await details.getByRole('button', { name: 'Delete', exact: true }).click()
    const confirmDialog = page.getByRole('dialog').filter({ hasText: 'Remove “Docs” from all models and delete it?' })
    await confirmDialog.getByRole('button', { name: 'Delete', exact: true }).click()
    await expect(first.getByText('Docs', { exact: true })).toHaveCount(0)
    await expect(second.getByText('Docs', { exact: true })).toHaveCount(0)

    // Remove the extra empty row, save, close, and reopen to verify persistence without row mix-up.
    await second.getByRole('button', { name: 'Remove', exact: true }).click()
    await expect(rows).toHaveCount(1)

    const saveRespPromise = page.waitForResponse(
        r => new URL(r.url()).pathname === SETTINGS_ROUTE && r.request().method() === 'PUT',
    )
    await save.click()
    expect((await saveRespPromise).ok()).toBe(true)
    await expect(modal.getByText('Settings saved', { exact: true })).toBeVisible()

    await modal.getByRole('button', { name: 'Close', exact: true }).click()
    await expect(modal).not.toBeVisible()

    await openSettings()
    await expect(modal).toBeVisible()
    await expect(rows).toHaveCount(1)
    await expect(first.getByRole('button', { name: /e2e-provider\s*\/\s*e2e-worker-model/ })).toBeVisible()
    await expect(first.getByPlaceholder('dev')).toHaveValue('builder')
    await expect(first.getByLabel('Enabled', { exact: true })).toBeChecked()
    await expect(first.getByLabel('编程开发', { exact: true })).toBeChecked()
    await expect(first.getByLabel('深度推理', { exact: true })).toBeChecked()
    expect(await first.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
    await capture(page, info, 'saved-pool')

    const savedSettings = (await (await stack.request(SETTINGS_ROUTE)).json()).payload
    expect(savedSettings.modelPool).toEqual([{
        provider: 'e2e-provider',
        model: 'e2e-worker-model',
        enabled: true,
        alias: 'builder',
        tags: ['coding', 'reasoning'],
    }])
    const poolRes = (await (await stack.request(MODEL_POOL_ROUTE)).json()).payload
    expect(poolRes.models).toEqual([{
        provider: 'e2e-provider',
        model: 'e2e-worker-model',
        alias: 'builder',
    }])
    expect(stack.modelRequests).toBe(0)
})

test('# model completion inserts full ref and preserves @ path completion', async ({ page, stack, isMobile }, info) => {
    expect((await stack.request(SETTINGS_ROUTE, 'PUT', {
        autoSelectModel: true,
        modelPool: [{
            provider: 'e2e-provider',
            model: 'e2e-worker-model',
            enabled: true,
            alias: 'builder',
            tags: ['coding', 'reasoning'],
        }],
    })).ok).toBe(true)

    await openNewChat(page, stack, isMobile)

    // The new-chat page mounts no chat-dock views: # must already work on the very first message.
    // The provider lives in a headless view that the host activates once its manifest has loaded,
    // so retry until the completion panel shows instead of relying on a fixed wait.
    const newInput = page.locator('textarea:visible:not([readonly])')
    const newPagePanel = page.locator('.trigger-completion-panel')
    await expect(async () => {
        await newInput.fill('')
        await newInput.pressSequentially('#buil')
        await expect(newPagePanel).toBeVisible({ timeout: 1500 })
    }).toPass({ timeout: 15_000 })
    await expect(newPagePanel).toContainText('builder')
    await expectWithinViewport(newPagePanel, page)
    await capture(page, info, 'new-page-model-mention')
    await newPagePanel.getByRole('button', { name: /builder/ }).click()
    await expect(newPagePanel).not.toBeVisible()
    await expect(newInput).toHaveValue(`model:${WORKER_REF}`)
    await newInput.fill('')
    await sendChatMessage(page, 'E2E CHAT READY', isMobile)
    await expect(page).toHaveURL(/\/chat\/[^/?]+/)
    await expect(page.getByText('E2E reply: E2E CHAT READY', { exact: true })).toBeVisible({ timeout: 25_000 })
    await waitForChatIdle(page)

    const input = page.locator('textarea:visible:not([readonly])')
    await input.click()
    await input.pressSequentially('#buil')

    const triggerPanel = page.locator('.trigger-completion-panel')
    await expect(triggerPanel).toBeVisible()
    await expect(triggerPanel).toContainText('Subagent models')
    await expect(triggerPanel).toContainText('builder')
    await expect(triggerPanel).toContainText(WORKER_REF)
    await expectWithinViewport(triggerPanel, page)
    await capture(page, info, 'model-mention')

    await triggerPanel.getByRole('button', { name: /builder/ }).click()
    await expect(triggerPanel).not.toBeVisible()
    await expect(input).toHaveValue(`model:${WORKER_REF}`)

    // Confirm @ workspace path completion still works alongside # completion.
    await input.pressSequentially(' @docs')
    const pathPanel = page.locator('.path-mention-panel')
    await expect(pathPanel).toBeVisible()
    await expectWithinViewport(pathPanel, page)
    await pathPanel.getByRole('button', { name: /docs/ }).first().click()
    await expect(input).toHaveValue(`model:${WORKER_REF} @docs/`)
    await expect(pathPanel).toBeVisible()
    await pathPanel.getByRole('button', { name: /guide\.md/ }).click()
    await expect(input).toHaveValue(`model:${WORKER_REF} @docs/guide.md `)
    await expect(pathPanel).not.toBeVisible()

    // A # query with no candidate must leave the input alone. Wait for the lookup that the keystroke
    // triggers, otherwise the panel is merely not visible yet and the assertion would pass vacuously.
    await input.fill('')
    const poolLookup = page.waitForResponse(r =>
        new URL(r.url()).pathname === MODEL_POOL_ROUTE && r.request().method() === 'GET')
    await input.fill('#nomatch')
    await poolLookup
    await settleNextPaint(page)
    await expect(triggerPanel).not.toBeVisible()
})

test.describe('native background subagent compaction', () => {
    test.use({ stackOptions: { subagentStallPollMs: 100 } })

    test('retries blocking compaction and still replies in the trace', async ({ page, stack, isMobile }) => {
        expect((await stack.request(`/api/agents/${stack.agentId}`, 'PATCH', {
            compaction: { enabled: true, keepRecentTokens: 1 },
            retry: { enabled: true, maxRetries: 2, baseDelayMs: 3000 },
        })).ok).toBe(true)
        // The native retry delay is longer than this watchdog budget.
        expect((await stack.request(SETTINGS_ROUTE, 'PUT', { stallTimeoutMinutes: 0.02 })).ok).toBe(true)
        await openNewChat(page, stack, isMobile)
        await sendChatMessage(page, 'E2E SPAWN COMPACTABLE WORKER', isMobile)
        const reports = page.getByText(/^(Subagent Report|子代理回报)$/, { exact: true })
        await expect(reports).toHaveCount(1, { timeout: 30_000 })
        await waitForChatIdle(page)
        await page.getByTitle(/^(View subagent trace|查看子代理轨迹)$/).first().click()
        await expect(page.getByText('E2E reply: Task: E2E compactable background task', { exact: true })).toBeVisible()

        const input = page.getByRole('textbox', { name: /^(Message this subagent|给子代理发送消息)$/ })
        await input.fill('E2E CHILD TRIGGER COMPACTION')
        await input.locator('..').getByRole('button', { name: /^(Continue|Send|Resume|继续|发送|恢复)$/ }).click()
        await expect(page.getByText('E2E reply: E2E CHILD TRIGGER COMPACTION', { exact: true })).toBeVisible({ timeout: 25_000 })
        await expect(page.getByText(/^(Subagent replied|子代理已回复)$/)).toBeVisible()
        await expect(reports).toHaveCount(2)
        const summaryCalls = stack.modelCalls.filter(call => call.prompt.startsWith('<conversation>\n[User]: Task: E2E compactable background task\n'))
        expect(summaryCalls).toHaveLength(2)
        expect(stack.modelCalls.filter(call => call.prompt === 'E2E CHILD TRIGGER COMPACTION')).toHaveLength(2)
    })
})

test('foreground and background model pool execution, error handling, cards and trace header', async ({ page, stack, isMobile }, info) => {
    test.setTimeout(120_000)

    // Verify isolated provider lists both models and echoes requested model IDs for non-streaming and streaming calls.
    const modelsRes = await fetch(`${stack.modelBaseUrl}/models`)
    expect(modelsRes.ok).toBe(true)
    const listedIds = ((await modelsRes.json()) as { data: Array<{ id: string }> }).data.map(m => m.id)
    expect(listedIds).toEqual(expect.arrayContaining(['e2e-model', 'e2e-worker-model']))

    for (const id of ['e2e-model', 'e2e-worker-model']) {
        const nonStream = await fetch(`${stack.modelBaseUrl}/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ model: id, stream: false, messages: [{ role: 'user', content: 'E2E PROBE NONSTREAM' }] }),
        })
        expect(nonStream.ok).toBe(true)
        expect(((await nonStream.json()) as { model: string }).model).toBe(id)

        const streamRes = await fetch(`${stack.modelBaseUrl}/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ model: id, stream: true, messages: [{ role: 'user', content: 'E2E PROBE STREAM' }] }),
        })
        expect(streamRes.ok).toBe(true)
        const sse = await streamRes.text()
        const chunkModels = sse
            .split('\n')
            .filter(line => line.startsWith('data: {'))
            .map(line => (JSON.parse(line.slice(6)) as { model: string }).model)
        expect(chunkModels.length).toBeGreaterThan(0)
        expect(new Set(chunkModels)).toEqual(new Set([id]))
    }

    expect((await stack.request(SETTINGS_ROUTE, 'PUT', {
        autoSelectModel: true,
        modelPool: [{
            provider: 'e2e-provider',
            model: 'e2e-worker-model',
            enabled: true,
            alias: 'builder',
            tags: ['coding', 'reasoning'],
        }],
    })).ok).toBe(true)

    await openNewChat(page, stack, isMobile)

    // 1. Foreground explicit alias -> worker model selected & actual shown on card and trace header.
    await sendChatMessage(page, 'E2E MODEL POOL FG ALIAS', isMobile)
    await expect(page).toHaveURL(/\/chat\/[^/?]+/)
    await expect(page.getByText('E2E reply: E2E MODEL POOL FG ALIAS', { exact: true })).toBeVisible({ timeout: 30_000 })
    await waitForChatIdle(page)

    const fgAliasCard = page.locator('.card').filter({ hasText: 'E2E foreground alias task' }).first()
    await expect(fgAliasCard).toBeVisible()
    await expect(fgAliasCard).toContainText(`Selected: ${WORKER_REF}`)
    await expect(fgAliasCard).toContainText(`Actual: ${WORKER_REF}`)
    await capture(page, info, 'foreground-card')

    expect(stack.modelCalls.some(c => c.prompt.includes('E2E foreground alias task') && c.model === 'e2e-worker-model')).toBe(true)
    expect(stack.modelCalls.filter(c => c.prompt.trim() === 'E2E MODEL POOL FG ALIAS').every(c => c.model === 'e2e-model')).toBe(true)

    // Open foreground trace drawer and verify header displays actual response model.
    await fgAliasCard.getByTitle(/^(View trace|查看执行轨迹)$/).click()
    const traceDrawer = page.locator('div.fixed.inset-0.z-\\[125\\]').filter({ has: page.getByRole('heading', { name: /^(Subagent Trace|子代理执行轨迹)$/ }) })
    await expect(traceDrawer).toBeVisible()
    await expect(traceDrawer).toContainText('E2E reply: Task: E2E foreground alias task', { timeout: 20_000 })
    await expect(traceDrawer).toContainText(`Actual: ${WORKER_REF}`)
    await capture(page, info, 'trace-header')
    await page.keyboard.press('Escape')
    await expect(traceDrawer).not.toBeVisible()

    // 2. Foreground without model -> inherits parent session model (e2e-model).
    await sendChatMessage(page, 'E2E MODEL POOL FG INHERIT', isMobile)
    await expect(page.getByText('E2E reply: E2E MODEL POOL FG INHERIT', { exact: true })).toBeVisible({ timeout: 30_000 })
    await waitForChatIdle(page)

    const fgInheritCard = page.locator('.card').filter({ hasText: 'E2E foreground inherit task' }).first()
    await expect(fgInheritCard).toBeVisible()
    await expect(fgInheritCard).toContainText(`Selected: ${MAIN_REF}`)
    await expect(fgInheritCard).toContainText(`Actual: ${MAIN_REF}`)
    expect(stack.modelCalls.some(c => c.prompt.includes('E2E foreground inherit task') && c.model === 'e2e-model')).toBe(true)

    // 3. Explicit nonexistent model -> rejected without creating or running a child session.
    await sendChatMessage(page, 'E2E MODEL POOL INVALID', isMobile)
    await expect(page.getByText('E2E reply: E2E MODEL POOL INVALID', { exact: true })).toBeVisible({ timeout: 30_000 })
    await waitForChatIdle(page)

    await expect(page.getByText(/未创建子代理/).first()).toBeVisible()
    expect(stack.modelCalls.some(c => c.prompt.includes('E2E invalid model task'))).toBe(false)

    // 4. Background explicit alias -> submission card shows Selected snapshot only; trace header shows Actual model.
    await sendChatMessage(page, 'E2E MODEL POOL BG ALIAS', isMobile)
    const reportTitles = page.getByText(/^(Subagent Report|子代理回报)$/, { exact: true })
    await expect(reportTitles).toHaveCount(1, { timeout: 40_000 })
    await waitForChatIdle(page)

    const bgCard = page.locator('.card').filter({ hasText: 'E2E background alias task' }).first()
    await expect(bgCard).toBeVisible()
    await expect(bgCard).toContainText(`Selected: ${WORKER_REF}`)
    await expect(bgCard).not.toContainText('Actual:')
    await capture(page, info, 'background-card')

    expect(stack.modelCalls.some(c => c.prompt.includes('E2E background alias task') && c.model === 'e2e-worker-model')).toBe(true)

    await page.getByTitle(/^(View subagent trace|查看子代理轨迹)$/).first().click()
    await expect(traceDrawer).toBeVisible()
    await expect(traceDrawer).toContainText('E2E reply: Task: E2E background alias task', { timeout: 20_000 })
    await expect(traceDrawer).toContainText(`Actual: ${WORKER_REF}`)
    await capture(page, info, 'background-trace-header')
    await page.keyboard.press('Escape')
    await expect(traceDrawer).not.toBeVisible()
})
