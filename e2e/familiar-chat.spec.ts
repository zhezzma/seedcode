import type { Page } from '@playwright/test'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, expect, selectFamiliarChatModel } from './fixtures'
import type { E2EStack } from './stack'

type Envelope<T> = { ok: boolean; payload: T; error?: string }
type MessagesPayload = { messages: Array<{ role: string; content: unknown; entryId?: string }>; isStreaming: boolean }
const composer = (page: Page) => page.locator('textarea:visible:not([readonly])')
const sendButton = (page: Page) => composer(page).locator('..').locator('button.btn-primary')
const userBubbles = (page: Page) => page.locator('.chat-end')
const sessionIdFromPage = (page: Page) => decodeURIComponent(new URL(page.url()).pathname.split('/chat/')[1] || '')
const messagesPath = (sessionId: string) => '/api/chat/' + encodeURIComponent(sessionId) + '/messages'

function messageText(content: unknown): string {
    if (typeof content === 'string') return content
    if (Array.isArray(content)) return content.filter(block => block?.type === 'text').map(block => block.text ?? '').join('\n')
    return ''
}
async function api<T>(stack: E2EStack, path: string, method = 'GET', body?: unknown): Promise<T> {
    const response = await stack.request(path, method, body)
    expect(response.ok, method + ' ' + path).toBe(true)
    const envelope = await response.json() as Envelope<T>
    expect(envelope.ok, method + ' ' + path + ' ' + (envelope.error ?? '')).toBe(true)
    return envelope.payload
}
const readMessages = (stack: E2EStack, sessionId: string) => api<MessagesPayload>(stack, messagesPath(sessionId))

async function openFamiliar(page: Page, stack: E2EStack): Promise<string> {
    await stack.open(page)
    const sidebar = page.getByLabel('Open sidebar', { exact: true })
    if (await sidebar.isVisible()) await sidebar.click()
    await page.getByRole('button', { name: 'Familiar', exact: true }).click()
    await selectFamiliarChatModel(page)
    await page.getByRole('button', { name: 'Start Talking', exact: true }).click()
    await expect(page.getByRole('button', { name: 'Open Familiar panel' })).toBeVisible()
    await expect(page).toHaveURL(/\/chat\/[^/?]+/)
    return sessionIdFromPage(page)
}
async function fillComposer(page: Page, text: string): Promise<void> {
    const input = composer(page)
    await expect(input).toBeEditable()
    await input.fill(text)
}
async function clickSend(page: Page): Promise<void> {
    const button = sendButton(page)
    await expect(button).toBeEnabled()
    await button.click()
}
async function sendByClick(page: Page, text: string): Promise<void> {
    await fillComposer(page, text)
    await clickSend(page)
}
async function sendByShortcut(page: Page, text: string, isMobile: boolean): Promise<void> {
    await fillComposer(page, text)
    if (isMobile) await clickSend(page)
    else await composer(page).press('Control+Enter')
}
async function waitForModelCall(stack: E2EStack, prefix: string, timeout = 30_000): Promise<void> {
    await expect.poll(() => stack.modelCalls.some(call => call.stream && call.prompt.startsWith(prefix)), { timeout }).toBe(true)
}
async function waitForSettle(stack: E2EStack, sessionId: string, timeout = 30_000): Promise<void> {
    await expect.poll(async () => !(await readMessages(stack, sessionId)).isStreaming, { timeout }).toBe(true)
}

// The real extension declares single-send capability. It uses exactly the same
// native chat/steer/queue routes as ordinary sessions, with the Agent's all-mode.
test('Familiar uses single send, native busy steer and exact withdrawal', async ({ page, stack, isMobile }, testInfo) => {
    const sessionId = await openFamiliar(page, stack)
    const detail = await api<{ capabilities?: { sendAsSteer?: boolean } }>(stack, '/api/sessions/' + encodeURIComponent(sessionId) + '/info')
    expect(detail.capabilities?.sendAsSteer).toBe(true)
    const first = 'E2E MEDIA QUEUE HOLD familiar native chat'
    const withdrawn = 'E2E FAMILIAR NATIVE WITHDRAW'
    const delivered = 'E2E FAMILIAR NATIVE DELIVERY'
    const idle = page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith('/steer'))
    await sendByClick(page, first)
    expect((await idle).ok()).toBe(true)
    await waitForModelCall(stack, first)
    await expect(page.getByTestId('stop-reply')).toBeVisible()
    await expect(page.getByRole('button', { name: /Steer: inject/ })).toHaveCount(0)
    await expect(page.getByRole('button', { name: /Follow-up: queue/ })).toHaveCount(0)
    const post = async (text: string) => {
        const receipt = page.waitForResponse(r=>r.request().method()==='POST'&&r.url().endsWith('/steer'))
        await sendByShortcut(page, text, isMobile)
        const response = await receipt
        expect(response.ok()).toBe(true)
        expect(response.request().postDataJSON().text).toBe(text)
    }
    await post(withdrawn)
    await post(delivered)
    await post(delivered)
    const bubble = userBubbles(page).filter({hasText:withdrawn})
    const arrow = bubble.locator('.chat-footer').getByTestId('queue-withdraw')
    await expect(arrow).toBeVisible()
    await expect(userBubbles(page).filter({hasText:delivered}).getByTestId('queue-withdraw')).toHaveCount(2)
    await page.screenshot({path:testInfo.outputPath('familiar-native-queue.png'), animations:'disabled'})
    const response = page.waitForResponse(r=>r.request().method()==='DELETE'&&new URL(r.url()).pathname.startsWith('/api/chat/'+encodeURIComponent(sessionId)+'/queue/'))
    await arrow.click()
    const deleted = await response
    expect(deleted.ok()).toBe(true)
    expect((await deleted.json() as Envelope<{deleted:boolean}>).payload.deleted).toBe(true)
    await expect(bubble).toHaveCount(0)
    await expect.poll(async() => (await readMessages(stack,sessionId)).messages.filter(message=>message.role==='user'&&messageText(message.content).includes(delivered)).length).toBe(2)
    await waitForSettle(stack,sessionId)
    const payload = await readMessages(stack,sessionId)
    expect(payload.messages.filter(message=>message.role==='user'&&messageText(message.content).includes(delivered))).toHaveLength(2)
    expect(stack.modelCalls.filter(call=>call.stream&&call.prompt.includes(delivered))).toHaveLength(1)
    expect(payload.messages.some(message=>message.role==='user'&&messageText(message.content).includes(withdrawn))).toBe(false)
    await expect(userBubbles(page).filter({hasText:delivered}).getByTestId('queue-withdraw')).toHaveCount(0)
    await page.reload()
    await expect(userBubbles(page).filter({hasText:delivered})).toHaveCount(2)
    await expect(bubble).toHaveCount(0)
})

// Simulate reordered requests at the real transport only; both remain native submissions.
test('Familiar rapid idle sends are accepted even if the first request arrives late', async ({page,stack})=>{
    const sessionId = await openFamiliar(page,stack)
    const first = 'E2E FAMILIAR RAPID FIRST'
    const second = 'E2E MEDIA QUEUE HOLD familiar rapid second'
    let release!:()=>void
    let arrived!:()=>void
    const delayed = new Promise<void>(resolve=>{release=resolve})
    const ready = new Promise<void>(resolve=>{arrived=resolve})
    const endpoint = '**/api/chat/*/steer'
    const delayFirst = async(route:import('@playwright/test').Route)=>{
        if(route.request().method()==='POST'&&route.request().postDataJSON()?.text===first){arrived();await delayed}
        await route.continue()
    }
    await page.route(endpoint,delayFirst)
    try {
        const postedFirst=page.waitForResponse(r=>r.request().method()==='POST'&&r.url().endsWith('/steer')&&r.request().postDataJSON()?.text===first)
        await sendByClick(page,first)
        await ready
        const postedSecond=page.waitForResponse(r=>r.request().method()==='POST'&&r.url().endsWith('/steer')&&r.request().postDataJSON()?.text===second)
        await sendByClick(page,second)
        expect((await postedSecond).ok()).toBe(true)
        await waitForModelCall(stack,second)
        release()
        expect((await postedFirst).ok()).toBe(true)
        await expect.poll(async()=> {
            const users=(await readMessages(stack,sessionId)).messages.filter(m=>m.role==='user').map(m=>messageText(m.content))
            return users.filter(text=>text.includes(first)||text.includes(second))
        }).toEqual([second,first])
        await waitForSettle(stack,sessionId)
        await expect(userBubbles(page).filter({hasText:first})).toHaveCount(1)
        // The first delivered message can be outside the mobile virtual window
        // after the provider's long response. Scroll to check its rendered row.
        await page.locator('.virtual-message-list').locator('..').locator('..').evaluate(el=>{el.scrollTop=0})
        await expect(userBubbles(page).filter({hasText:second})).toHaveCount(1)
    } finally {release();await page.unroute(endpoint,delayFirst)}
})
test('Familiar native stop keeps composer draft and native media upload works', async ({page,stack},testInfo)=>{
    const sessionId=await openFamiliar(page,stack)
    const hold='E2E MEDIA QUEUE HOLD familiar stop'
    await sendByClick(page,hold)
    await waitForModelCall(stack,hold)
    await fillComposer(page,'Draft retained')
    const stopped=page.waitForResponse(response=>response.request().method()==='POST'&&response.url().endsWith('/abort'))
    await page.getByTestId('stop-reply').click()
    expect((await stopped).ok()).toBe(true)
    await waitForSettle(stack,sessionId)
    await expect(composer(page)).toHaveValue('Draft retained')
    await expect(page.getByTestId('stop-reply')).toHaveCount(0)
    const png=readFileSync(join(stack.workspaceDir,'docs','tiny.png'))
    await page.locator('input[type=file][multiple]').setInputFiles({name:'native-chat-image.png',mimeType:'image/png',buffer:png})
    const text='E2E FAMILIAR NATIVE IMAGE'
    const posted=page.waitForResponse(response=>response.request().method()==='POST'&&response.url().endsWith('/steer'))
    await sendByClick(page,text)
    const request=await posted
    expect(request.ok()).toBe(true)
    expect(request.request().postDataJSON().images).toHaveLength(1)
    await expect.poll(async()=> (await readMessages(stack,sessionId)).messages.some(m=>m.role==='user'&&messageText(m.content).includes(text)&&Array.isArray(m.content)&&m.content.some(block=>block?.type==='image'))).toBe(true)
    await waitForSettle(stack,sessionId)
    await expect(userBubbles(page).filter({hasText:text})).toHaveCount(1)
    await page.screenshot({path:testInfo.outputPath('familiar-native-media.png'),animations:'disabled'})
})

    test('ordinary task steer and follow-up use the same footer withdraw icon and native exact queue deletion',async({page,stack,isMobile},testInfo)=>{
        await stack.open(page,'/new')
        const first='E2E MEDIA QUEUE HOLD task withdraw'
        const follow='E2E TASK WITHDRAW FOLLOW'
        const steer='E2E TASK WITHDRAW STEER'
        await sendByShortcut(page,first,isMobile)
        await expect(page).toHaveURL(/\/chat\/[^/?]+/)
        const sessionId=sessionIdFromPage(page)
        await waitForModelCall(stack,first)
        const post=async(text:string,lane:'follow-up'|'steer')=>{
            await fillComposer(page,text)
            const response=page.waitForResponse(r=>r.request().method()==='POST'&&r.url().endsWith('/'+lane))
            await page.getByRole('button',{name:lane==='steer'?'Steer: inject into the current reply immediately':'Follow-up: queue and send after the current reply finishes',exact:true}).click()
            const posted=await response
            expect(posted.ok()).toBe(true)
            const id=(await posted.json() as Envelope<{id?:string}>).payload.id
            expect(id).toBeTruthy()
            return id!
        }
        await post(follow,'follow-up')
        await post(steer,'steer')
        const followBubble=userBubbles(page).filter({hasText:follow})
        const steerBubble=userBubbles(page).filter({hasText:steer})
        for(const bubble of [followBubble,steerBubble]){
            await expect(bubble).toHaveCount(1)
            await expect(bubble.locator('xpath=ancestor::*[contains(@class,"virtual-row")][1]')).toHaveAttribute('data-key',/^idx-pending-/)
            const footer=bubble.locator('.chat-footer')
            const button=footer.getByTestId('queue-withdraw')
            await expect(button).toBeVisible()
            await expect(button).toHaveAttribute('aria-label','Withdraw')
            await expect(footer.getByTitle('Copy',{exact:true})).toBeVisible()
            await expect(bubble.locator('.chat-header').getByTestId('queue-withdraw')).toHaveCount(0)
        }
        await page.screenshot({path:testInfo.outputPath('task-queue-withdraw.png'),animations:'disabled'})
        const remove=async(bubble:ReturnType<typeof userBubbles>)=>{
            // A POST receipt can be replaced by the current held ID in the native
            // queue snapshot. The real DELETE therefore uses the displayed identity.
            const response=page.waitForResponse(r=>r.request().method()==='DELETE'&&new URL(r.url()).pathname.startsWith('/api/chat/'+encodeURIComponent(sessionId)+'/queue/'))
            await bubble.getByTestId('queue-withdraw').click()
            const deleted=await response
            expect(deleted.ok()).toBe(true)
            const result=await deleted.json() as Envelope<{deleted:boolean;entries:Array<{id:string;text:string;mode:string}>}>
            expect(result.payload.deleted).toBe(true)
            await expect(bubble).toHaveCount(0)
            return result.payload.entries
        }
        const remaining=await remove(followBubble)
        expect(remaining.some(item=>item.text===steer&&item.mode==='steer')).toBe(true)
        expect(remaining.some(item=>item.text===follow)).toBe(false)
        await expect(steerBubble.getByTestId('queue-withdraw')).toBeVisible()
        expect((await remove(steerBubble)).some(item=>[follow,steer].includes(item.text))).toBe(false)
        await waitForSettle(stack,sessionId)
        expect(stack.modelCalls.some(call=>call.stream&&[follow,steer].some(text=>call.prompt.includes(text)))).toBe(false)
        const next='E2E TASK NORMAL AFTER WITHDRAW'
        await sendByShortcut(page,next,isMobile)
        await expect(page.getByText('E2E reply: '+next,{exact:true})).toBeVisible({timeout:30_000})
        await expect(userBubbles(page).filter({hasText:next}).getByTestId('queue-withdraw')).toHaveCount(0)
        const history=await readMessages(stack,sessionId)
        expect(history.messages.some(item=>item.role==='user'&&[follow,steer].some(text=>messageText(item.content).includes(text)))).toBe(false)
        await page.reload()
        await expect(userBubbles(page).filter({hasText:next})).toBeVisible()
        await expect(followBubble).toHaveCount(0)
        await expect(steerBubble).toHaveCount(0)
    })
    test('ordinary conversations keep the native send path', async ({ page, stack, isMobile }, testInfo) => {
        await stack.open(page, '/new')
        await expect(page).toHaveURL(/\/new/)
        const text = 'E2E ORDINARY CONVERSATION UNCHANGED'
        await sendByShortcut(page, text, isMobile)
        await expect(page).toHaveURL(/\/chat\/[^/?]+/)
        const sessionId = sessionIdFromPage(page)
        await expect(page.getByText('E2E reply: ' + text, { exact: true })).toBeVisible({ timeout: 30_000 })
        const payload = await readMessages(stack, sessionId)
        expect(payload.messages.filter(item => item.role === 'user' && messageText(item.content).includes(text))).toHaveLength(1)
        expect(payload.messages.filter(item => item.role === 'assistant')).toHaveLength(1)
        await expect(userBubbles(page).filter({ hasText: text })).toHaveCount(1)
        await page.screenshot({ path: testInfo.outputPath('ordinary-conversation.png'), animations: 'disabled' })
    })


for(const busy of [false,true]) test('Familiar clears current chat without WS, no reload ('+(busy?'busy image':'settled')+')', async ({page,stack})=>{
    let disconnected=0
    await page.routeWebSocket(`ws://${new URL(stack.baseUrl).host}/**`, socket=>{
        disconnected++
        socket.close({code:1001,reason:'Isolated offline websocket fixture'})
    })
    const id=await openFamiliar(page,stack)
    const old=busy?'E2E MEDIA QUEUE HOLD clear busy image':'E2E CLEAR WITHOUT WS'
    if(busy){
        const png=readFileSync(join(stack.workspaceDir,'docs','tiny.png'))
        await page.locator('input[type=file][multiple]').setInputFiles({name:'clear-old-image.png',mimeType:'image/png',buffer:png})
    }
    await sendByClick(page,old)
    await waitForModelCall(stack,old)
    await expect(userBubbles(page).filter({hasText:old})).toBeVisible()
    if(busy) await expect(page.getByTestId('stop-reply')).toBeVisible()
    else {
        await waitForSettle(stack,id)
        await expect(page.getByTestId('stop-reply')).toHaveCount(0)
        await expect(page.locator('.chat-start')).toHaveCount(1)
        await page.waitForLoadState('networkidle')
    }
    await page.getByRole('button',{name:'Open Familiar panel'}).click()
    await page.getByRole('button',{name:'Customize',exact:true}).click()
    await page.getByRole('button',{name:'Clear chat history',exact:true}).click()
    await expect(page.getByRole('button',{name:/^Clearing/})).toBeDisabled()
    await expect(page.getByRole('button',{name:'Rebuild session',exact:true})).toBeDisabled()
    if(busy) expect((await readMessages(stack,id)).isStreaming).toBe(true)
    const response=page.waitForResponse(r=>r.request().method()==='POST'&&r.url().endsWith('/clear'))
    await page.getByRole('button',{name:'Clear Chat',exact:true}).click()
    const cleared=await response
    expect(cleared.ok()).toBe(true)
    expect(cleared.request().postDataJSON()).toEqual({confirmClear:true,expectedSessionId:id})
    expect((await cleared.json() as Envelope<{sessionId:string}>).payload.sessionId).toBe(id)
    expect((await readMessages(stack,id)).messages).toHaveLength(0)
    await expect.poll(()=>disconnected).toBeGreaterThan(0)
    // Host chat should reconcile even when the notification is lost.
    await expect(userBubbles(page).filter({hasText:old})).toHaveCount(0)
    await expect(page.locator('.chat-start')).toHaveCount(0)
    await expect(page.getByRole('button',{name:'Clear chat history',exact:true})).toBeEnabled()
    await expect(page.getByRole('button',{name:'Rebuild session',exact:true})).toBeEnabled()
    await page.getByRole('button',{name:'Close panel',exact:true}).click()
    await expect(userBubbles(page).filter({hasText:old})).toHaveCount(0)
    await expect(page.locator('.chat-start')).toHaveCount(0)
    await expect(page).toHaveURL(new RegExp('/chat/'+encodeURIComponent(id)+'(?:[/?#]|$)'))
    const next='E2E CLEAR NEXT TURN'
    await sendByClick(page,next)
    await waitForModelCall(stack,next)
    await waitForSettle(stack,id)
    const messages=(await readMessages(stack,id)).messages
    expect(messages.some(m=>m.role==='user'&&messageText(m.content).includes(next))).toBe(true)
    expect(messages.some(m=>messageText(m.content).includes(old)&&!messageText(m.content).includes(next))).toBe(false)
    await expect(userBubbles(page).filter({hasText:next})).toBeVisible()
})
test('Familiar rebuild preserves extension data, moves only the old chat to trash and opens a working new root', async ({ page, stack, isMobile }, testInfo) => {
    await stack.open(page, '/new')
    const ordinaryText = 'E2E ORDINARY KEEP DURING REBUILD'
    await sendByShortcut(page, ordinaryText, isMobile)
    await expect(page).toHaveURL(/\/chat\/[^/?]+/)
    const ordinaryId = sessionIdFromPage(page)
    await expect(page.getByText('E2E reply: ' + ordinaryText, { exact: true })).toBeVisible({ timeout: 30_000 })
    await waitForSettle(stack, ordinaryId)
    const oldId = await openFamiliar(page, stack)
    const ext = '/api/extensions/familiar'
    const info = (id: string) => api<{model: string; modelProvider: string; agentId: string; sessionCategory: string; deleted: boolean; capabilities: {sendAsSteer: boolean}}>(stack, `/api/sessions/${encodeURIComponent(id)}/info`)
    const state = () => api<{config: Record<string, unknown>; activities: Array<{id: string}>}>(stack, ext + '/state')
    const oldInfo = await info(oldId)
    expect(oldInfo).toMatchObject({model: 'e2e-model', modelProvider:'e2e-provider',agentId:'familiar',sessionCategory:'familiar',capabilities:{sendAsSteer:true}})
    const activity = (await api<{activity:{id:string}}>(stack, ext + '/activities', 'POST', {title:'Rebuild keeps activity',summary:'No history reset for activity'})).activity
    const plan = (await api<{plans:Array<{id:string;title:string;nextRunAt:number;status:string}>}>(stack, ext + '/wakes', 'POST', {action:'create',title:'Rebuild keeps plan',prompt:'Future wake',runAt:new Date(Date.now()+3600000).toISOString()})).plans.find(p=>p.title==='Rebuild keeps plan')!
    expect(plan).toBeTruthy()
    const dir=join(stack.dataDir,'extension-data','familiar','memory')
    mkdirSync(dir,{recursive:true})
    const records=join(dir,'records.json'), now=Date.now()
    const memory=[{id:'rebuild-keeps-memory',kind:'project',topic:'Rebuild fixture',key:'keep',content:'REBUILD_KEEP_MEMORY',createdAt:now,updatedAt:now,source:{kind:'manual',ts:now}}]
    writeFileSync(records,JSON.stringify(memory))
    const oldText='E2E FAMILIAR OLD REBUILD HISTORY'
    await sendByClick(page,oldText)
    await waitForModelCall(stack,oldText)
    await waitForSettle(stack,oldId)
    const { config }=await state()
    await page.getByRole('button',{name:'Open Familiar panel'}).click()
    await page.getByRole('button',{name:'Customize',exact:true}).click()
    await expect(page.getByRole('button',{name:'Clear chat history',exact:true})).toBeVisible()
    const rebuild=page.getByRole('button',{name:'Rebuild session',exact:true})
    await rebuild.click()
    await expect(page.getByRole('button',{name:'Rebuild',exact:true})).toBeVisible()
    await page.getByRole('button',{name:'Cancel',exact:true}).click()
    expect((await state()).config.sessionId).toBe(oldId)
    expect((await info(oldId)).deleted).toBe(false)
    await expect(page).toHaveURL(new RegExp('/chat/'+encodeURIComponent(oldId)+'(?:[/?#]|$)'))
    await rebuild.click()
    await page.screenshot({path:testInfo.outputPath('familiar-rebuild-confirm.png'),animations:'disabled'})
    const posted=page.waitForResponse(r=>r.request().method()==='POST'&&r.url().endsWith('/rebuild'))
    await page.getByRole('button',{name:'Rebuild',exact:true}).click()
    const response=await posted
    expect(response.ok()).toBe(true)
    expect(response.request().postDataJSON()).toEqual({confirmRebuild:true,expectedSessionId:oldId})
    const result=(await response.json() as Envelope<{sessionId:string;previousSessionDeleted:boolean}>).payload
    expect(result.sessionId).not.toBe(oldId)
    expect(result.previousSessionDeleted).toBe(true)
    const newId=result.sessionId
    await expect(page).toHaveURL(new RegExp('/chat/'+encodeURIComponent(newId)+'(?:[/?#]|$)'))
    await expect(page.getByRole('button',{name:'Open Familiar panel'})).toBeVisible()
    expect(await info(newId)).toMatchObject({model:oldInfo.model,modelProvider:oldInfo.modelProvider,agentId:'familiar',sessionCategory:'familiar',capabilities:{sendAsSteer:true}})
    const current=await state()
    expect(current.config).toEqual({...config,sessionId:newId,updatedAt:expect.any(Number)})
    expect(current.activities.some(a=>a.id===activity.id)).toBe(true)
    expect(JSON.parse(readFileSync(records,'utf8'))).toEqual(memory)
    const plans=(await api<{plans:Array<{id:string;title:string;nextRunAt:number;status:string}>}>(stack,ext+'/wakes')).plans
    expect(plans).toContainEqual(expect.objectContaining({id:plan.id,title:plan.title,nextRunAt:plan.nextRunAt,status:'active'}))
    const trash=(await api<{sessions:Array<{id:string;deleted:boolean}>}>(stack,'/api/sessions/deleted?page=1&pageSize=50')).sessions
    expect(trash).toContainEqual(expect.objectContaining({id:oldId,deleted:true}))
    expect(trash.some(row=>row.id===ordinaryId||row.id===newId)).toBe(false)
    expect((await readMessages(stack,ordinaryId)).messages.some(m=>m.role==='user'&&messageText(m.content).includes(ordinaryText))).toBe(true)
    expect((await readMessages(stack,newId)).messages).toHaveLength(0)
    const newText='E2E FAMILIAR REBUILT NEW HISTORY'
    await sendByClick(page,newText)
    await waitForModelCall(stack,newText)
    await waitForSettle(stack,newId)
    expect((await readMessages(stack,newId)).messages.some(m=>m.role==='user'&&messageText(m.content).includes(newText))).toBe(true)
    await expect(userBubbles(page).filter({hasText:newText})).toBeVisible()
    await expect(userBubbles(page).filter({hasText:oldText})).toHaveCount(0)
    await page.screenshot({path:testInfo.outputPath('familiar-rebuild-new-chat.png'),animations:'disabled'})
})
test.describe('session settings', () => {
    test.use({ stackOptions: { headerActionsFixture: true } })
    test('session settings keeps notification and compaction independently', async ({ page, stack, isMobile }, testInfo) => {
        await stack.open(page, '/new')
        const initial = 'E2E SESSION SETTINGS START'
        await sendByShortcut(page, initial, isMobile)
        await expect(page).toHaveURL(/\/chat\/[^/?]+/)
        const id = sessionIdFromPage(page)
        await waitForSettle(stack, id)
        const compactionPath = `/api/chat/${id}/compaction`
        const notifyPath = `/api/extensions/notify/settings/sessions/${id}?agentId=${encodeURIComponent(stack.agentId)}`
        const modelOverrides = { 'e2e-provider/e2e-model': { reserveTokens: 123 } }
        await api(stack, compactionPath, 'POST', { compaction: { enabled: true, modelOverrides } })
        const openSettings = async () => {
            const panel = page.getByTestId('session-settings')
            if (!await panel.isVisible()) {
                const workspace = page.getByTitle('Workspace (Ctrl+B)', { exact: true })
                const tab = page.getByRole('tab', { name: 'Session' })
                if (!await tab.isVisible() && !await page.getByTitle('More tabs', { exact: true }).isVisible()) await workspace.click()
                await expect(tab).toBeVisible()
                await tab.click()
            }
            await expect(panel).toBeVisible()
            return panel
        }
        const panel = await openSettings()
        await expect(panel.getByRole('combobox', { name: 'Interaction mode' })).toHaveCount(0)
        await expect(page.getByTitle('Notifications: Disabled', { exact: true })).toHaveCount(0)
        const notify = panel.getByRole('checkbox', { name: 'Notifications' })
        await expect(notify).toBeEnabled()
        await notify.check()
        await expect.poll(async () => (await api<{enabled:boolean}>(stack,notifyPath)).enabled).toBe(true)
        await notify.uncheck()
        await expect.poll(async () => (await api<{enabled:boolean}>(stack,notifyPath)).enabled).toBe(false)
        await expect(panel.getByText('Session Compaction', { exact: true })).toBeVisible()
        await expect(panel.getByText('Session ID', { exact: true }).locator('..').locator('dd')).toHaveText(id)
        await expect(panel.getByRole('button', { name: 'Save', exact: true })).toHaveCount(0)
        const strategy = panel.getByRole('combobox', { name: 'Strategy' })
        const compaction = () => api<{compaction: {enabled?: boolean; reserveTokens?: number; keepRecentTokens?: number; modelOverrides?: Record<string, unknown>} | null}>(stack, compactionPath)
        await strategy.selectOption('override')
        await expect.poll(async () => (await compaction()).compaction).not.toBeNull()
        const reserve = panel.getByRole('spinbutton', { name: 'Reserve tokens' })
        const keep = panel.getByRole('spinbutton', { name: 'Keep recent tokens' })
        const enabled = panel.getByRole('checkbox', { name: 'Enable compaction' })
        await reserve.fill('1024')
        expect((await compaction()).compaction?.reserveTokens).toBeUndefined()
        await reserve.press('Enter')
        await expect.poll(async () => (await compaction()).compaction?.reserveTokens).toBe(1024)
        // A slow first write must not override the newer fields. All requests still use the real server.
        let releaseWrite!: () => void
        const delayed = new Promise<void>(resolve => { releaseWrite = resolve })
        let requestArrived!: () => void
        const arrived = new Promise<void>(resolve => { requestArrived = resolve })
        const path = '**' + compactionPath
        let held = false
        const delayFirst = async (route: import('@playwright/test').Route) => {
            if (!held && route.request().method() === 'POST') {
                held = true
                requestArrived()
                await delayed
            }
            await route.continue()
        }
        await page.route(path, delayFirst)
        await keep.fill('2048')
        await keep.press('Enter')
        await arrived
        await enabled.uncheck()
        releaseWrite()
        await expect.poll(async () => (await compaction()).compaction).toMatchObject({enabled:false, reserveTokens:1024, keepRecentTokens:2048, modelOverrides})
        await page.unroute(path, delayFirst)
        // Reject one write as the actual API would: user sees why, and visible state reverts.
        const failWrite = async (route: import('@playwright/test').Route) => {
            if (route.request().method() === 'POST') await route.fulfill({status:409,contentType:'application/json',body:JSON.stringify({ok:false,error:'Compaction fixture rejected'})})
            else await route.continue()
        }
        await page.route(path, failWrite)
        await reserve.fill('4096')
        await reserve.press('Enter')
        await expect(page.getByText('Compaction fixture rejected',{exact:true})).toBeVisible()
        await expect(reserve).toHaveValue('1024')
        await page.unroute(path,failWrite)
        // Keep a newer uncommitted numeric draft if an earlier write fails late.
        let releaseFailure!:()=>void
        let failureArrived!:()=>void
        const failureWait=new Promise<void>(resolve=>{releaseFailure=resolve})
        const failureReady=new Promise<void>(resolve=>{failureArrived=resolve})
        const delayedFailure=async(route:import('@playwright/test').Route)=>{
            if(route.request().method()!=='POST'){await route.continue();return}
            failureArrived();await failureWait
            await route.fulfill({status:409,contentType:'application/json',body:JSON.stringify({ok:false,error:'Earlier write rejected'})})
        }
        await page.route(path,delayedFailure)
        try {
            await reserve.fill('4096');await reserve.press('Enter');await failureReady
            await keep.fill('3072')
            releaseFailure()
            await expect(page.getByText('Earlier write rejected',{exact:true})).toBeVisible()
            await expect(keep).toHaveValue('3072')
        } finally {releaseFailure()}
        await page.unroute(path,delayedFailure)
        await keep.press('Enter')
        await expect.poll(async()=>(await compaction()).compaction).toMatchObject({keepRecentTokens:3072,modelOverrides})
        await reserve.fill('')
        await reserve.press('Enter')
        await expect.poll(async () => (await compaction()).compaction?.reserveTokens).toBeUndefined()
        await page.reload()
        await openSettings()
        await expect(strategy).toHaveValue('override')
        await expect(keep).toHaveValue('3072')
        await expect(enabled).not.toBeChecked()
        await expect(reserve).toHaveValue('')
        await strategy.selectOption('follow')
        await expect.poll(async () => (await compaction()).compaction).toBeNull()
        await page.screenshot({ path: testInfo.outputPath('session-settings.png'), animations: 'disabled' })
    })
})
