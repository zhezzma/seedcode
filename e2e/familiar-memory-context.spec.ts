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
