import { createHash, randomUUID } from 'node:crypto'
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

test.describe('Familiar responsive header with complete navigation', () => {
    test.use({ stackOptions: { headerActionsFixture: true } })
    test('Familiar responsive avatar stays independent of mobile navigation and preserves the desktop header', async ({ page, stack, isMobile }, testInfo) => {
    await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'no-preference' })
    await page.route('**/*', route => {
        const url = new URL(route.request().url())
        return ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ? route.continue() : route.abort()
    })
    await stack.open(page)
    const sidebar = page.getByLabel('Open sidebar', { exact: true })
    if (await sidebar.isVisible()) await sidebar.click()
    await page.getByRole('button', { name: 'Familiar', exact: true }).click()
    await page.getByRole('combobox', { name: 'Bind Host Agent' }).selectOption(stack.agentId)
    await page.getByRole('button', { name: 'Start Talking', exact: true }).click()
    const avatar = page.getByRole('button', { name: 'Open Familiar panel' })
    await expect(avatar).toBeVisible()
    const route = new URL(page.url()).pathname
    const sessionId=decodeURIComponent(route.split('/chat/')[1]!)
    // Synthetic code history exercises real scrolling beneath the host-agnostic overlay.
    for(let i=1;i<=3;i++){
        const lines=Array.from({length:28},(_,j)=>'const fixtureRow'+(i*100+j)+' = '+(i*100+j)+';').join('\n')
        const prompt='Synthetic scroll fixture '+i+'\n\n'+String.fromCharCode(96,96,96)+'js\n'+lines+'\n'+String.fromCharCode(96,96,96)
        const base='/api/chat/'+encodeURIComponent(sessionId)+'/messages'
        const response=await stack.request(base,'POST',{prompt,requestId:randomUUID()})
        expect(response.ok).toBe(true)
        await expect.poll(async()=>{
            const history=(await (await stack.request(base)).json()).payload
            return !history.isStreaming && history.messages.some((message:{role:string;content:unknown})=>message.role==='assistant'&&JSON.stringify(message.content).includes('Synthetic scroll fixture '+i))
        }).toBe(true)
    }
    const ordinary = await stack.request('/api/sessions/' + stack.agentId, 'POST', { firstMessage: 'Synthetic ordinary header test' })
    expect(ordinary.ok).toBe(true)
    const ordinaryRoute = '/chat/' + encodeURIComponent((await ordinary.json()).payload.id)
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
    const chat = page.locator('[data-seed-content-area="chat"]')
    const nav = chat.locator('.navbar').first()
    const composer = chat.locator('textarea:visible:not([readonly])')
    for (const width of isMobile ? [390, 375, 360, 320] : [1440]) {
        await page.setViewportSize({ width, height: isMobile ? 844 : 900 })
        await stack.open(page, ordinaryRoute)
        await expect(nav).toBeVisible()
        await expect(nav).toHaveCSS('border-bottom-width','1px')
        await expect(avatar).toHaveCount(0)
        const ordinaryHeight = (await nav.boundingBox())!.height
        await stack.open(page, route)
        await expect(avatar).toHaveCount(1)
        await expect(nav).toHaveCSS('border-bottom-width',isMobile?'0px':'1px')
        await expect(nav).toHaveCSS('background-color','rgba(0, 0, 0, 0)')
        await expect(composer).toBeVisible()
        const scroll=chat.locator('.virtual-message-list').locator('..').locator('..')
        await expect(scroll).toBeVisible()
        await expect.poll(()=>scroll.evaluate(el=>el.scrollHeight-el.clientHeight)).toBeGreaterThan(300)
        if(!isMobile){
            const viewport=await scroll.boundingBox(), header=await nav.boundingBox()
            expect(Math.abs(viewport!.y-(header!.y+header!.height))).toBeLessThanOrEqual(1)
        }
        if(isMobile){
            const mobileHost=chat.locator('[data-seed-ext-host="familiar:mobile-header"] [data-seed-ext-scope="familiar"]')
            await expect.poll(()=>mobileHost.evaluate(el=>el.getBoundingClientRect().height)).toBe(0)
            const namePill=mobileHost.locator('.familiar-mobile-heading > span')
            await expect(namePill).toBeVisible()
            const pill=await namePill.evaluate(el=>{
                const style=getComputedStyle(el)
                return {background:style.backgroundColor,radius:parseFloat(style.borderTopLeftRadius),pointer:style.pointerEvents}
            })
            expect(pill.background).not.toBe('rgba(0, 0, 0, 0)')
            expect(pill.radius).toBeGreaterThan(10)
            expect(pill.pointer).toBe('none')
            const nameGap=await mobileHost.evaluate(el=>{
                const body=el.querySelector('.familiar-figure')!.getBoundingClientRect()
                const name=el.querySelector('.familiar-mobile-heading > span')!.getBoundingClientRect()
                return name.top-body.bottom
            })
            expect(nameGap).toBeGreaterThanOrEqual(2)
            expect(nameGap).toBeLessThanOrEqual(12)
            const viewport=await scroll.boundingBox(), header=await nav.boundingBox()
            expect(Math.abs(viewport!.y-header!.y)).toBeLessThanOrEqual(1)
            expect(await scroll.evaluate(el=>parseFloat(getComputedStyle(el).paddingTop))).toBe(56)
            // Place an actual copy control within the noninteractive overlay.
            // Verify hit testing without writing the user's system clipboard.
            await scroll.evaluate(el=>{el.scrollTop=0})
            await expect.poll(()=>scroll.evaluate(el=>el.querySelectorAll('.code-copy-button').length)).toBeGreaterThan(0)
            await scroll.evaluate(el=>{
                const copy=el.querySelector<HTMLElement>('.code-copy-button')!
                el.scrollTop+=copy.getBoundingClientRect().top-el.getBoundingClientRect().top-58
            })
            await expect.poll(()=>scroll.evaluate(el=>{
                const top=el.getBoundingClientRect().top
                return Array.from(el.querySelectorAll<HTMLElement>('.code-copy-button')).some(copy=>{
                    const r=copy.getBoundingClientRect(), hit=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)
                    return r.top>=top+48&&r.top<top+128&&!!hit&&copy.contains(hit)
                })
            })).toBe(true)
            // Scroll a rendered code block so its text is behind the avatar.
            await scroll.evaluate(el=>{
                const pre=Array.from(el.querySelectorAll('.chat-end pre')).find(n=>n.getBoundingClientRect().height>100)
                if(!pre) throw Error('missing synthetic code block')
                el.scrollTop+=pre.getBoundingClientRect().top-el.getBoundingClientRect().top+18
            })
            await expect.poll(()=>scroll.evaluate(el=>{
                const y=el.getBoundingClientRect().top+20
                return Array.from(el.querySelectorAll('.chat-end pre')).some(pre=>{const r=pre.getBoundingClientRect();return r.top<=y&&r.bottom>y+50})
            })).toBe(true)
            expect(await scroll.evaluate(el=>{const r=el.getBoundingClientRect();const hit=document.elementFromPoint(r.left+80,r.top+20);return hit!==null&&el.contains(hit)})).toBe(true)
            await page.screenshot({path:testInfo.outputPath('familiar-scroll-code-'+width+'.png'),animations:'disabled'})
            const before=await scroll.evaluate(el=>el.scrollTop)
            await page.mouse.move(80,viewport!.y+20)
            await page.mouse.wheel(0,80)
            await expect.poll(()=>scroll.evaluate(el=>el.scrollTop)).toBeGreaterThan(before)
            // Return to the code-block intersection for the final screenshot.
            await scroll.evaluate((el,y)=>{el.scrollTop=y},before)
        }
        await expect(page.getByTitle('Start voice call', { exact: true })).toBeVisible()
        await expect(page.getByTitle('Notifications: Disabled', { exact: true })).toHaveCount(0)
        const geometry = await avatar.evaluate(button => {
            const bar = button.closest('[data-seed-content-area="chat"]')!.querySelector('.navbar')!
            const image = button.firstElementChild!.getBoundingClientRect()
            const rect = button.getBoundingClientRect()
            const n = bar.getBoundingClientRect()
            const actions = bar.lastElementChild!
            const visibleControls = (root: Element) => Array.from(root.querySelectorAll<HTMLElement>('button,[role=button]'))
                .filter(el => el.getBoundingClientRect().width > 0)
            const nodes = visibleControls(actions), leftNodes = visibleControls(bar.firstElementChild!)
            const controls = nodes.map(el => el.getBoundingClientRect()).sort((a,b) => a.left-b.left)
            const leftControls = leftNodes.map(el => el.getBoundingClientRect()).sort((a,b) => a.left-b.left)
            const overlap = [...controls,...leftControls].some(c => rect.left < c.right && rect.right > c.left && rect.top < c.bottom && rect.bottom > c.top)
            const allClickable = [...nodes,...leftNodes].every(el => { const c = el.getBoundingClientRect(); return el.contains(document.elementFromPoint(c.x+c.width/2,c.y+c.height/2)) })
            const avatarClickable = button.contains(document.elementFromPoint(rect.x+rect.width/2,rect.y+rect.height/2))
            return { inside: bar.contains(button), image: image.width, button: rect.width, top: rect.top, bottom: rect.bottom,
                left: rect.left, right: rect.right, navTop: n.top, navBottom: n.bottom, navHeight: n.height,
                overlap, allClickable, avatarClickable, controls: controls.length, leftControls: leftControls.length,
                leftGaps: leftControls.slice(1).map((c,i)=>c.left-leftControls[i]!.right), actionBottom: Math.max(...[...controls,...leftControls].map(c=>c.bottom)),
                gap: getComputedStyle(actions).columnGap, actionGaps: controls.slice(1).map((c,i) => c.left-controls[i]!.right),
                controlRight: controls.at(-1)?.right ?? n.right, navRight: n.right,
                overflow: document.documentElement.scrollWidth-innerWidth,
                name: button.nextElementSibling?.textContent?.trim() }
        })
        expect(geometry.inside).toBe(!isMobile)
        expect(geometry.image).toBe(isMobile ? 72 : 28)
        expect(geometry.gap).toBe('10px')
        expect(geometry.controls).toBe(isMobile ? 4 : 3)
        if(isMobile) expect(geometry.leftControls).toBe(1)
        expect(geometry.overlap).toBe(false)
        expect(geometry.allClickable).toBe(true)
        expect(geometry.avatarClickable).toBe(true)
        for (const gap of geometry.actionGaps) expect(Math.abs(gap-10)).toBeLessThanOrEqual(1)
        expect(geometry.controlRight).toBeLessThanOrEqual(geometry.navRight+1)
        expect(geometry.right).toBeLessThanOrEqual(width)
        expect(geometry.overflow).toBeLessThanOrEqual(1)
        expect(Math.abs(geometry.navHeight-ordinaryHeight)).toBeLessThanOrEqual(1)
        if (isMobile) {
            expect(geometry.name).toBeTruthy()
            expect(geometry.top-geometry.navTop).toBeLessThanOrEqual(width<384?42:10)
            if(width<384) expect(geometry.top).toBeGreaterThanOrEqual(geometry.actionBottom)
            expect(geometry.navBottom).toBeLessThan(geometry.bottom)
            await expect(chat.locator('[data-seed-ext-host="familiar:header"] button')).toHaveCount(0)
            await expect(chat.locator('[data-seed-ext-host="familiar:header"] span[aria-hidden="true"]').first()).toHaveCSS('width','72px')
            await expect(chat.locator('[data-seed-ext-host="familiar:mobile-header"] button')).toHaveCount(1)
            expect(geometry.bottom).toBeLessThan((await composer.boundingBox())!.y)
            expect(Math.abs((geometry.left+geometry.right)/2-width/2)).toBeLessThanOrEqual(1)
        }
        console.log('Familiar header geometry', width, JSON.stringify({ ordinaryHeight, ...geometry }))
        if(!isMobile){
            await expect(chat.locator('[data-seed-ext-host="familiar:mobile-header"]')).toHaveCount(0)
            await expect(chat.locator('[data-seed-ext-host="familiar:header"] button')).toHaveCount(1)
        }
        await testInfo.attach('familiar-avatar-'+width, { body: JSON.stringify(geometry), contentType: 'application/json' })
        await page.screenshot({ path: testInfo.outputPath('familiar-avatar-'+width+'.png'), animations: 'disabled' })
        await avatar.click()
        await expect(page.getByRole('button', { name: 'Customize', exact: true })).toBeVisible()
        await stack.open(page, '/new')
        await expect(avatar).toHaveCount(0)
    }
    await stack.open(page, route)
    await expect(avatar).toHaveCount(1)
    if(isMobile){
        // Keep the same rendered chat while crossing the breakpoint repeatedly.
        const indicator=page.getByRole('button',{name:'Connected',exact:true})
        const refresh=page.getByTitle('Refresh',{exact:true})
        const tooltip=page.locator('#chat-status-tooltip')
        await indicator.tap()
        await expect(tooltip).toHaveAttribute('aria-hidden','false')
        for(const width of [390,375,320,390,360,390,320]){
            await page.setViewportSize({width,height:844})
            await expect(avatar).toHaveCount(1)
            await expect.poll(async()=>indicator.evaluate(el=>el.closest('.navbar')!.lastElementChild!.contains(el))).toBe(true)
            await expect.poll(async()=>refresh.evaluate(el=>el.closest('.navbar')!.lastElementChild!.contains(el))).toBe(true)
            await expect(tooltip).toHaveAttribute('aria-hidden','false')
            await expect.poll(async()=>tooltip.evaluate(el=>{const r=el.getBoundingClientRect();return getComputedStyle(el).visibility==='visible'&&r.left>=0&&r.right<=innerWidth+1})).toBe(true)
        }
        await indicator.tap();await expect(tooltip).toHaveAttribute('aria-hidden','true')
        await refresh.click();await page.waitForLoadState('domcontentloaded')
        await expect(avatar).toHaveCount(1);await expect.poll(()=>new URL(page.url()).pathname).toBe(route)
        await page.setViewportSize({width:1440,height:900})
        await expect(chat.locator('[data-seed-ext-host="familiar:mobile-header"]')).toHaveCount(0)
        await expect(chat.locator('[data-seed-ext-host="familiar:header"] button')).toHaveCount(1)
        await expect(avatar).toHaveCount(1)
        await expect(nav).toHaveCSS('border-bottom-width','1px')
        await page.setViewportSize({width:390,height:844})
        await expect(chat.locator('[data-seed-ext-host="familiar:header"] button')).toHaveCount(0)
        await expect(chat.locator('[data-seed-ext-host="familiar:mobile-header"] button')).toHaveCount(1)
        await expect(avatar).toHaveCount(1)
        await expect(nav).toHaveCSS('border-bottom-width','0px')
        // Simulate the same generic contribution with no optional style declaration.
        const manifestPattern='**/api/extensions/ui-manifest**'
        let omitOverlay=false
        await page.route(manifestPattern, async interception=>{
            const url=new URL(interception.request().url())
            if(url.origin!==stack.baseUrl) return interception.abort()
            const response=await interception.fetch()
            const json=await response.json()
            for(const view of json.payload?.views??[]) if(view.slot==='chat-mobile-top'){delete view.hideHeaderBorder;if(omitOverlay)delete view.overlayHeader}
            await interception.fulfill({response,json})
        })
        await page.reload()
        await expect(avatar).toHaveCount(1)
        await expect(nav).toHaveCSS('border-bottom-width','1px')
        const scroll=chat.locator('.virtual-message-list').locator('..').locator('..')
        await expect.poll(async()=>Math.abs((await scroll.boundingBox())!.y-(await nav.boundingBox())!.y)).toBeLessThanOrEqual(1)
        omitOverlay=true
        await page.reload()
        await expect(avatar).toHaveCount(1)
        await expect(nav).toHaveCSS('border-bottom-width','1px')
        await expect.poll(async()=>Math.abs((await scroll.boundingBox())!.y-((await nav.boundingBox())!.y+(await nav.boundingBox())!.height))).toBeLessThanOrEqual(1)
        await page.unroute(manifestPattern)
        await page.reload()
        await expect(avatar).toHaveCount(1)
        await expect(nav).toHaveCSS('border-bottom-width','0px')
    }
    // Real animations and avatar editing on the actual mounted extension view.
    const figure=avatar.locator('.familiar-figure'), eyes=avatar.locator('.familiar-eyes')
    await expect(figure).toHaveCount(1);await expect(eyes).toHaveCount(1)
    await expect.poll(()=>figure.evaluate(el=>el.getAnimations().some(a=>a.playState==='running'))).toBe(true)
    await expect.poll(()=>eyes.evaluate(el=>el.getAnimations().some(a=>a.playState==='running'))).toBe(true)
    const motion=await figure.evaluate(async el=>{
        const animation=el.getAnimations()[0]!, t=Number(animation.currentTime), transform=getComputedStyle(el).transform
        await new Promise(resolve=>setTimeout(resolve,250))
        return {elapsed:Number(animation.currentTime)-t, changed:getComputedStyle(el).transform!==transform}
    })
    expect(motion.elapsed).toBeGreaterThan(0);expect(motion.changed).toBe(true)
    await expect.poll(()=>eyes.evaluate(el=>new DOMMatrix(getComputedStyle(el).transform).d),{timeout:6000,intervals:[75]}).toBeLessThan(.8)
    await page.emulateMedia({reducedMotion:'reduce'})
    await expect.poll(()=>figure.evaluate(el=>el.getAnimations().length)).toBe(0)
    await page.emulateMedia({reducedMotion:'no-preference'})
    await expect.poll(()=>figure.evaluate(el=>el.getAnimations().some(a=>a.playState==='running'))).toBe(true)
    await avatar.click()
    await page.getByRole('button',{name:'Customize',exact:true}).click()
    const openAvatar=()=>page.getByRole('button',{name:'Change avatar',exact:true}).click()
    await openAvatar()
    const dialog=page.getByRole('dialog',{name:'Avatar',exact:true})
    await expect(dialog).toBeVisible()
    const options=['Owl','Flame','Sprout','Blue Bot','Pebble','Night Cat','Starlight','NULL']
    await expect(dialog.locator('fieldset button')).toHaveCount(8)
    for(const name of options){
        const option=dialog.getByRole('button',{name,exact:true})
        await expect(option).toBeVisible()
        await expect.poll(()=>option.locator('.familiar-figure').evaluate(el=>el.getAnimations().some(a=>a.playState==='running'))).toBe(true)
        await expect.poll(()=>option.locator('.familiar-eyes').evaluate(el=>el.getAnimations().some(a=>a.playState==='running'))).toBe(true)
        await option.click();await expect(option).toHaveAttribute('aria-pressed','true')
    }
    const gradientStats=await page.evaluate(()=>{
        const svgs=Array.from(document.querySelectorAll('svg')).filter(svg=>svg.querySelector('.familiar-figure'))
        const ids=svgs.flatMap(svg=>Array.from(svg.querySelectorAll('linearGradient[id^="familiar-"]')).map(el=>el.id))
        return {ids,avatars:svgs.length,oneEach:svgs.every(svg=>svg.querySelectorAll('linearGradient[id^="familiar-"]').length===1)}
    })
    expect(gradientStats.avatars).toBeGreaterThanOrEqual(8)
    expect(gradientStats.oneEach).toBe(true)
    const gradientIds=gradientStats.ids
    expect(new Set(gradientIds).size).toBe(gradientIds.length)
    await dialog.getByRole('button',{name:'Night Cat',exact:true}).click()
    await dialog.getByRole('button',{name:'Save',exact:true}).click()
    await expect(dialog).not.toBeVisible()
    const config=async()=>{const response=await stack.request('/api/extensions/familiar/state');expect(response.ok).toBe(true);return (await response.json()).payload.config}
    await expect.poll(async()=>(await config()).avatarId).toBe('cat')
    await openAvatar()
    await expect(dialog.getByRole('button',{name:'Night Cat',exact:true})).toHaveAttribute('aria-pressed','true')
    const png=await page.evaluate(()=>{const canvas=document.createElement('canvas');canvas.width=16;canvas.height=16;const ctx=canvas.getContext('2d')!;ctx.fillStyle='#2866dc';ctx.fillRect(0,0,16,16);return canvas.toDataURL('image/png').split(',')[1]!})
    await dialog.locator('input[type=file]').setInputFiles({name:'synthetic-avatar.png',mimeType:'image/png',buffer:Buffer.from(png,'base64')})
    await expect(dialog.getByRole('button',{name:/Uploaded avatar/})).toBeVisible()
    await dialog.getByRole('button',{name:'Save',exact:true}).click()
    await expect(dialog).not.toBeVisible()
    await expect.poll(async()=>(await config()).avatarId).toBe('custom')
    await expect(avatar.getByAltText('Familiar Avatar')).toHaveAttribute('src',/^data:image\/png;base64,/)
    await expect.poll(()=>avatar.getByAltText('Familiar Avatar').evaluate(el=>(el as HTMLImageElement).naturalWidth)).toBe(160)
    expect((await config()).customAvatar).toMatch(/^data:image\/png;base64,/)
    console.log('Familiar animated presets and synthetic PNG verified', JSON.stringify({motion,gradientCount:gradientIds.length}))
    })
})
