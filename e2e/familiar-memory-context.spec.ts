import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, expect } from './fixtures'

test('Familiar provider receives bounded relevant context, one open checkpoint and no completed activity replay', async ({ page, stack, isMobile }) => {
    await stack.open(page)
    const sidebar = page.getByLabel('Open sidebar', { exact: true })
    if (await sidebar.isVisible()) await sidebar.click()
    await page.getByRole('button', { name: 'Familiar', exact: true }).click()
    await page.getByRole('combobox', { name: 'Bind Host Agent' }).selectOption(stack.agentId)
    await page.getByRole('button', { name: 'Start Talking', exact: true }).click()
    await expect(page.getByRole('button', { name: 'Open Familiar panel' })).toBeVisible()
    const dir = join(stack.dataDir, 'extension-data', 'familiar')
    const mem = join(dir, 'memory')
    mkdirSync(join(mem, 'scene_blocks'), { recursive: true })
    const now = Date.now()
    const record = (topic: string, key: string, content: string) => ({
        id: createHash('sha256').update(topic + key).digest('hex').slice(0, 24),
        kind: 'project', topic, key, content, createdAt: now, updatedAt: now, source: { kind: 'manual', ts: now },
    })
    const records = [
        record('矿洞', '地形', '矿洞地形：RELEVANT_TERRAIN_FACT'),
        ...Array.from({ length: 15 }, (_, i) => record('无关厨房', '饮食' + i, 'UNRELATED_RECIPE_' + i + ' details '.repeat(60))),
    ]
    const recordsPath = join(mem, 'records.json')
    writeFileSync(recordsPath, JSON.stringify(records))
    const activity = (i: number, status: string, title: string, summary: string) => ({
        id: 'act_' + i, status, title, summary, steps: [], createdAt: now, updatedAt: now,
    })
    const activities = [
        ...Array.from({ length: 8 }, (_, i) => activity(i + 1, 'completed', '矿洞旧验收' + i, 'COMPLETED_HISTORY_' + i)),
        { ...activity(9, 'paused', '矿洞地形验收', 'OPEN_ACTIVITY_SUMMARY'), tasks: [
            { id: 'open-task', title: '矿洞地形', status: 'paused', checkpoint: 'OPEN_CHECKPOINT_TOKEN', nextStep: 'OPEN_NEXT_TOKEN', createdAt: now, updatedAt: now },
        ] },
    ]
    const activitiesPath = join(dir, 'activities.json')
    writeFileSync(activitiesPath, JSON.stringify({ activities, nextSeq: 10, rev: 1 }))
    writeFileSync(join(mem, 'scene_blocks', 'mine-scene.md'), '# 矿洞地形验收\n完整场景：RELEVANT_SCENE_CONTEXT')
    const before = [readFileSync(recordsPath, 'utf8'), readFileSync(activitiesPath, 'utf8')]
    const query = '继续矿洞地形验收'
    const composer = page.locator('textarea:visible:not([readonly])')
    await expect(composer).toBeEditable()
    await composer.fill(query)
    if (isMobile) await composer.locator('..').locator('button.btn-primary').click()
    else await composer.press('Control+Enter')
    await expect.poll(() => stack.modelCalls.some(call => call.stream && call.prompt.startsWith(query) &&
        call.prompt.includes('<familiar_runtime_context>')), { timeout: 30_000 }).toBe(true)
    const call = stack.modelCalls.find(call => call.stream && call.prompt.startsWith(query) && call.prompt.includes('<familiar_runtime_context>'))!
    const runtime = call.prompt.split('<familiar_runtime_context>')[1]!.split('</familiar_runtime_context>')[0]!
    expect(runtime).toContain('RELEVANT_TERRAIN_FACT')
    expect(runtime).toContain('RELEVANT_SCENE_CONTEXT')
    expect(runtime).toContain('OPEN_CHECKPOINT_TOKEN')
    expect(runtime.match(/OPEN_ACTIVITY_SUMMARY/g)).toHaveLength(1)
    expect(runtime.match(/OPEN_NEXT_TOKEN/g)).toHaveLength(1)
    expect(runtime).not.toContain('COMPLETED_HISTORY_')
    expect(runtime).not.toContain('UNRELATED_RECIPE_')
    expect(runtime.match(/mine-scene\.md/g)).toHaveLength(1)
    const automatic = runtime.slice(runtime.indexOf('陪伴精灵独立持久记忆：')).trim()
    expect(automatic.length).toBeLessThanOrEqual(6000)
    // The request path is read-only for existing records and activities.
    expect([readFileSync(recordsPath, 'utf8'), readFileSync(activitiesPath, 'utf8')]).toEqual(before)
})


test('Familiar rewrites messages without exposing branches and clears the fixed session in place', async ({ page, stack, isMobile }) => {
    await stack.open(page)
    const sidebar = page.getByLabel('Open sidebar', { exact: true })
    if (await sidebar.isVisible()) await sidebar.click()
    await page.getByRole('button', { name: 'Familiar', exact: true }).click()
    await page.getByRole('combobox', { name: 'Bind Host Agent' }).selectOption(stack.agentId)
    await page.getByRole('button', { name: 'Start Talking', exact: true }).click()
    await expect(page.getByRole('button', { name: 'Open Familiar panel' })).toBeVisible()
    await expect(page).toHaveURL(/\/chat\/[^/?]+/)
    const sessionId = decodeURIComponent(new URL(page.url()).pathname.split('/chat/')[1]!)
    const route = '/api/chat/' + encodeURIComponent(sessionId)
    const composer = page.locator('textarea:visible:not([readonly])')
    const user = page.locator('.chat-end')
    const assistant = page.locator('.chat-start')
    async function requestPayload(path: string) {
        const res = await stack.request(path)
        expect(res.ok, path).toBe(true)
        return (await res.json()).payload
    }
    const config = async () => (await requestPayload('/api/extensions/familiar/state')).config
    const text = (message: { content: unknown }) => typeof message.content === 'string' ? message.content :
        Array.isArray(message.content) ? message.content.filter(block => block?.type === 'text').map(block => block.text).join('\n') : ''
    const history = async () => await requestPayload(route + '/messages') as { messages: Array<{ role: string; content: unknown }>; isStreaming: boolean; branchId: number; leafId?: string | null }
    const sameSession = async () => {
        await expect(page).toHaveURL(new RegExp('/chat/' + encodeURIComponent(sessionId) + '(?:[/?#]|$)'))
        const current = await config()
        expect(current.sessionId).toBe(sessionId)
        expect(current.boundAgentId).toBe(stack.agentId)
    }
    const sessions = async () => (await requestPayload('/api/sessions')).sessions.map((row: { id: string }) => row.id).sort()
    const send = async (value: string) => {
        await expect(composer).toBeEditable()
        await composer.fill(value)
        if (isMobile) await composer.locator('..').locator('button.btn-primary').click()
        else await composer.press('Control+Enter')
    }
    const settle = async (value: string) => {
        await expect.poll(async () => {
            const h = await history()
            return !h.isStreaming && h.messages.some(m => m.role === 'user' && text(m).includes(value)) && h.messages.some(m => m.role === 'assistant')
        }, { timeout: 30_000 }).toBe(true)
        await expect(user.filter({ hasText: value })).toBeVisible()
        await expect(assistant.getByTitle('Retry', { exact: true })).toBeVisible()
    }
    const assertNoBranchUi = async () => {
        await expect(page.getByTitle('Fork from here', { exact: true })).toHaveCount(0)
        await expect(page.getByTitle('Open Session Tree', { exact: true })).toHaveCount(0)
        await expect(page.getByRole('button', { name: 'Previous branch', exact: true })).toHaveCount(0)
        await expect(page.getByRole('button', { name: 'Next branch', exact: true })).toHaveCount(0)
    }
    const memoryDir = join(stack.dataDir, 'extension-data', 'familiar', 'memory')
    mkdirSync(memoryDir, { recursive: true })
    const recordPath = join(memoryDir, 'records.json'), now = Date.now()
    const record = { id: createHash('sha256').update('familiar-rewrite-fixture').digest('hex').slice(0, 24), kind: 'project', topic: 'Rewrite fixture', key: 'preserved', content: 'FAMILIAR_KEEP_MEMORY', createdAt: now, updatedAt: now, source: { kind: 'manual', ts: now } }
    writeFileSync(recordPath, JSON.stringify([record]))
    const originalSessions = await sessions()
    await sameSession()
    await send('FAMILIAR_ORIGINAL_TURN')
    await settle('FAMILIAR_ORIGINAL_TURN')
    await assertNoBranchUi()
    const edit = user.getByTitle('Edit', { exact: true })
    await expect(edit).toBeVisible()
    await edit.click()
    const draft = page.getByTestId('message-edit-draft')
    await expect(draft).toBeVisible()
    await draft.getByRole('textbox', { name: 'Edit message' }).fill('FAMILIAR_EDITED_TURN')
    const editResponse = page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith('/edit'))
    await page.getByTestId('edit-submit').click()
    expect((await editResponse).ok()).toBe(true)
    await expect(draft).toHaveCount(0)
    await settle('FAMILIAR_EDITED_TURN')
    await expect(user).not.toContainText('FAMILIAR_ORIGINAL_TURN')
    for (const bubble of [user, assistant]) {
        const before = (await history()).branchId
        const retry = page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith('/retry'))
        await bubble.getByTitle('Retry', { exact: true }).click()
        expect((await retry).ok()).toBe(true)
        await expect.poll(async () => (await history()).branchId).not.toBe(before)
        await settle('FAMILIAR_EDITED_TURN')
        await assertNoBranchUi()
        await sameSession()
    }
    const identity = await requestPayload(route + '/entries')
    expect(identity.entries).toEqual([])
    expect(identity.branchId).toEqual((await history()).branchId)
    expect(identity.leafId).toEqual((await history()).leafId)
    for (const command of ['/new', '/fork', '/tree']) {
        await send(command)
        await expect(page.getByText(/Command not supported in this session/).last()).toBeVisible()
        await sameSession()
        await assertNoBranchUi()
    }
    await composer.fill('')
    // Exercise the same server command admission independently of the UI menu.
    for (const prompt of ['/new', '/fork']) {
        const response = await stack.request(route + '/chat', 'POST', { prompt })
        await response.text()
        expect(await sessions()).toEqual(originalSessions)
        await sameSession()
    }
    const resetResponse = page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith('/chat'))
    await send('/reset')
    expect((await resetResponse).ok()).toBe(true)
    await expect.poll(async () => (await history()).messages.some(m => text(m).includes('FAMILIAR_EDITED_TURN'))).toBe(false)
    await expect(page.getByText('FAMILIAR_EDITED_TURN', { exact: true })).toHaveCount(0)
    await sameSession()
    await send('FAMILIAR_CLEAR_THIS_TURN')
    await settle('FAMILIAR_CLEAR_THIS_TURN')
    await page.getByRole('button', { name: 'Open Familiar panel' }).click()
    await page.getByRole('button', { name: 'Customize', exact: true }).click()
    await page.getByRole('button', { name: 'Clear chat history', exact: true }).click()
    const clearResponse = page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith('/clear'))
    await page.getByRole('button', { name: 'Clear Chat', exact: true }).click()
    const cleared = await clearResponse
    expect(cleared.ok()).toBe(true)
    expect((await cleared.json()).payload.sessionId).toBe(sessionId)
    await expect.poll(async () => (await history()).messages.some(m => text(m).includes('FAMILIAR_CLEAR_THIS_TURN'))).toBe(false)
    // Same route, no manual reload: existing extension refresh signal must clear the UI.
    await expect(page.getByText('FAMILIAR_CLEAR_THIS_TURN', { exact: true })).toHaveCount(0)
    await sameSession()
    expect(await sessions()).toEqual(originalSessions)
    expect(JSON.parse(readFileSync(recordPath, 'utf8'))).toContainEqual(record)
})
