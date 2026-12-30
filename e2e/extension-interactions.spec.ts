import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Locator, Page, Response } from '@playwright/test'
import { test, expect, selectFamiliarChatModel } from './fixtures'
import type { E2EStack } from './stack'

test.use({stackOptions:{interactionFixture:true}})
const composer=(page:Page)=>page.locator('textarea:visible:not([readonly])')
const session=(page:Page)=>decodeURIComponent(new URL(page.url()).pathname.split('/chat/')[1]||'')
const apiPath=(response:Response)=>{const u=new URL(response.url());return u.pathname+u.search}
const panelId=(response:Response)=>new URL(response.url()).pathname.split('/panels/')[1]||''
const messageText=(content:unknown)=>typeof content==='string'?content:Array.isArray(content)?content.filter(p=>p?.type==='text').map(p=>p.text).join('\n'):''
type HistoryMessage={role:string;content:unknown;entryId:string;customType?:string;meta?:{replyTo?:{entryId?:unknown;quote?:unknown}}}
type Submission={panelId:string;title:string;questions:Array<{id:string;text:string}>;answers:Record<string,unknown>}
async function history(stack:E2EStack,sid:string){
    const response=await stack.request('/api/chat/'+encodeURIComponent(sid)+'/messages')
    expect(response.ok).toBeTruthy()
    return (await response.json()).payload as {messages:HistoryMessage[];isStreaming:boolean;branchId:number}
}
const settled=(stack:E2EStack,sid:string)=>expect.poll(async()=>(await history(stack,sid)).isStreaming,{timeout:30_000}).toBe(false)
async function send(page:Page,text:string,mobile:boolean){
    const input=composer(page)
    await expect(input).toBeEditable()
    await input.fill(text)
    if(mobile){
        const button=input.locator('..').getByRole('button',{name:'',exact:true})
        await expect(button).toHaveCount(1);await button.click()
    }else await input.press('Control+Enter')
    await expect(page).toHaveURL(/\/chat\/[^/?]+/)
}
// The busy composer offers an explicit steer button on both layouts; the idle composer does not.
async function steer(page:Page,text:string){
    const input=composer(page)
    await expect(input).toBeEditable()
    await input.fill(text)
    const posted=page.waitForResponse(r=>r.request().method()==='POST'&&r.url().endsWith('/steer'))
    await input.locator('..').getByRole('button',{name:'Steer: inject into the current reply immediately',exact:true}).click()
    expect((await posted).ok()).toBeTruthy()
}
async function begin(page:Page,stack:E2EStack,mobile:boolean){
    await stack.open(page,'/new')
    await send(page,'E2E interaction baseline',mobile)
    await expect(page.getByText('E2E reply: E2E interaction baseline',{exact:true})).toBeVisible({timeout:30_000})
}
const postFor=(page:Page,fragment:string)=>page.waitForResponse(r=>r.request().method()==='POST'&&r.url().includes(fragment))
// Measure without scrolling: intersect the page with the button's overflow ancestors,
// including the chat scrollport. Disabled answer buttons still have visible bounds.
const expectFullyInChatViewport=async(button:Locator)=>{
    await expect.poll(()=>button.evaluateAll(([el])=>{
        if(!el)return 'target button is not mounted'
        const scrollport=el.closest('.virtual-message-list')?.closest('.overflow-y-auto')
        if(!scrollport)return 'chat scrollport is missing'
        const {top,right,bottom,left,width,height}=el.getBoundingClientRect()
        const clip={top:0,right:document.documentElement.clientWidth,bottom:document.documentElement.clientHeight,left:0}
        for(let ancestor=el.parentElement;ancestor;ancestor=ancestor.parentElement){
            const {overflowX,overflowY}=getComputedStyle(ancestor)
            if(overflowX==='visible'&&overflowY==='visible')continue
            const bounds=ancestor.getBoundingClientRect()
            const x=bounds.left+ancestor.clientLeft,y=bounds.top+ancestor.clientTop
            if(overflowX!=='visible'){
                clip.left=Math.max(clip.left,x)
                clip.right=Math.min(clip.right,x+ancestor.clientWidth)
            }
            if(overflowY!=='visible'){
                clip.top=Math.max(clip.top,y)
                clip.bottom=Math.min(clip.bottom,y+ancestor.clientHeight)
            }
        }
        if(width<=0||height<=0||top<clip.top||right>clip.right||bottom>clip.bottom||left<clip.left){
            return {button:{top,right,bottom,left},clip}
        }
        return 'fully visible'
    }),{message:'target button must be fully visible inside the chat scrollport'}).toBe('fully visible')
}
const expectOnlyCardFlashes=async(card:Locator)=>{
    // Read both classes in one snapshot: waiting for the outer class to disappear
    // separately would pass even if both flashed and then timed out together.
    const outerFlashes=await card.and(card.page().locator('.bubble-flash'))
        .evaluate(el=>el.closest('.chat')?.classList.contains('bubble-flash'))
    expect(outerFlashes,'only the located card should flash').toBe(false)
}

test('permission decisions allow exactly the approved write, deny/cancel protect data, duplicates remain settled and a message while waiting keeps the approval valid',async({stack,page,isMobile})=>{
    await begin(page,stack,isMobile)
    const sid=session(page)
    expect((await stack.request('/api/extensions/permission-gate/'+encodeURIComponent(sid)+'/mode','POST',{mode:'careful'})).ok).toBeTruthy()
    for(const [mode,label] of [['allow','允许一次'],['deny','拒绝'],['cancel','取消'],['session','本会话始终允许']] as const){
        const file=join(stack.workspaceDir,'interaction-'+mode+'.txt')
        expect(existsSync(file)).toBe(false)
        await send(page,'E2E PERMISSION WRITE '+mode,isMobile)
        const card=page.getByTestId('permission-panel').last()
        await expect(card).toContainText('interaction-'+mode+'.txt',{timeout:30_000})
        expect(existsSync(file)).toBe(false)
        if(mode==='allow'){
            // While the write is blocked, its card is the merged bubble's tail entry.
            const approval=page.getByTestId('ext-block').filter({has:page.getByTestId('permission-panel').filter({hasText:'interaction-allow.txt'})})
            const entryId=await approval.getAttribute('data-entry-id')
            expect(entryId).toBeTruthy()
            const bar=page.getByTestId('pending-interactions-bar')
            await bar.getByTestId('pending-interactions-toggle').click()
            await bar.getByTestId('pending-interaction-item').and(page.locator(`[data-entry-id=${JSON.stringify(entryId)}]`)).click()
            await expectOnlyCardFlashes(approval)
        }
        const response=postFor(page,'/permissions/')
        await card.getByRole('button',{name:label,exact:true}).click()
        const result=await response
        expect(result.ok()).toBeTruthy()
        const saved=await result.json()
        expect(saved.payload.pending).toBe(false)
        // An opposite replay must not re-run or change a decision.
        const duplicate=await stack.request(apiPath(result),'POST',{decision:mode==='allow'?'deny':'allow-once'})
        expect(duplicate.ok).toBeTruthy()
        expect((await duplicate.json()).payload.result).toBe(saved.payload.result)
        await expect(page.getByText('E2E permission completed '+mode,{exact:true})).toBeVisible({timeout:30_000})
        if(mode==='allow'||mode==='session')expect(readFileSync(file,'utf8')).toBe('synthetic approved '+mode)
        else expect(existsSync(file)).toBe(false)
    }
    // A remembered decision must complete without another user action; old cards may virtualize out.
    await send(page,'E2E PERMISSION WRITE repeat',isMobile)
    await expect(page.getByText('E2E permission completed repeat',{exact:true})).toBeVisible({timeout:30_000})
    expect(readFileSync(join(stack.workspaceDir,'interaction-session.txt'),'utf8')).toBe('synthetic approved repeat')
    // A user message while an approval waits neither settles nor invalidates it: the
    // write still needs the explicit decision and the steer is answered after the tool.
    // Runs before the gate is disabled below.
    const chatFile=join(stack.workspaceDir,'interaction-chat.txt')
    await send(page,'E2E PERMISSION WRITE chat',isMobile)
    const chatCard=page.getByTestId('permission-panel').last()
    await expect(chatCard).toContainText('interaction-chat.txt',{timeout:30_000})
    await steer(page,'E2E PERMISSION CHAT')
    expect(existsSync(chatFile)).toBe(false)
    await expect(chatCard.getByRole('button',{name:'允许一次',exact:true})).toBeEnabled()
    const chatResponse=postFor(page,'/permissions/')
    await chatCard.getByRole('button',{name:'允许一次',exact:true}).click()
    const chatResult=await chatResponse
    expect(chatResult.ok()).toBeTruthy()
    const chatSaved=await chatResult.json()
    expect(chatSaved.payload.pending).toBe(false)
    expect((await (await stack.request(apiPath(chatResult),'POST',{decision:'deny'})).json()).payload.result).toBe(chatSaved.payload.result)
    await expect(page.getByText('E2E reply: E2E PERMISSION CHAT',{exact:true})).toBeVisible({timeout:30_000})
    expect(readFileSync(chatFile,'utf8')).toBe('synthetic approved chat')
    const waitingState=page.waitForResponse(r=>r.request().method()==='GET'&&r.url().includes('/permissions/'))
    await send(page,'E2E PERMISSION WRITE abort',isMobile)
    await expect(page.getByTestId('permission-panel').last()).toContainText('interaction-abort.txt',{timeout:30_000})
    const waiting=await waitingState
    expect(existsSync(join(stack.workspaceDir,'interaction-abort.txt'))).toBe(false)
    const disabled=await stack.request('/api/extensions/permission-gate/disable','POST',{})
    expect(disabled.ok).toBeTruthy()
    const stale=await stack.request(apiPath(waiting),'POST',{decision:'allow-once'})
    expect([403,404]).toContain(stale.status)
    await expect(page.getByText('E2E permission completed abort',{exact:true})).toBeVisible({timeout:30_000})
    expect(existsSync(join(stack.workspaceDir,'interaction-abort.txt'))).toBe(false)
})

test('question steering answers an older panel after chat, newer questions and restart, quotes it once, and a closed panel stays closed',async({stack,page,isMobile},testInfo)=>{
    await begin(page,stack,isMobile)
    const sid=session(page),panels=page.getByTestId('question-panel')
    const panelState=()=>page.waitForResponse(r=>r.request().method()==='GET'&&r.url().includes('/question/panels/'))
    const firstState=panelState()
    await send(page,'E2E ASK QUESTION',isMobile)
    await expect(panels).toHaveCount(1)
    await expect(panels.first()).toContainText('Select a fixture option',{timeout:30_000})
    const firstPanel=await firstState,firstId=panelId(firstPanel)
    const firstEntryId=(await history(stack,sid)).messages.find(m=>m.customType==='question:panel'&&(m.content as {id?:string})?.id===firstId)?.entryId
    if(!firstEntryId)throw new Error('first question has no transcript entry ID')
    const firstEntry=page.getByTestId('ext-block').and(page.locator(`[data-entry-id=${JSON.stringify(firstEntryId)}]`))
    const firstChoice=firstEntry.getByRole('button',{name:'Alpha',exact:true})
    expect((await stack.request(apiPath(firstPanel),'POST',{value:'invalid-fixture-choice'})).status).toBe(400)
    // The older panel must stay answerable after ordinary chat and a newer question in the same session.
    await send(page,'E2E QUESTION CHAT',isMobile)
    await expect(page.getByText('E2E reply: E2E QUESTION CHAT',{exact:true})).toBeVisible({timeout:30_000})
    await send(page,'E2E SPAWN BACKGROUND',isMobile)
    await expect(page.getByText(/^(Subagent Report|子代理回报)$/)).toHaveCount(1,{timeout:40_000})
    await settled(stack,sid)
    await expect(panels.first().getByRole('button',{name:'Alpha',exact:true})).toBeEnabled()
    const newerState=page.waitForResponse(r=>r.request().method()==='GET'&&r.url().includes('/question/panels/')&&panelId(r)!==firstId)
    await send(page,'E2E ASK QUESTION',isMobile)
    await expect(panels).toHaveCount(2)
    await expect(panels.last()).toContainText('Select a fixture option',{timeout:30_000})
    const newerPanel=await newerState,newerId=panelId(newerPanel)
    expect(newerId).not.toBe(firstId)
    // Both pending panels are recovered from the transcript after a host restart, not from memory.
    await stack.restart()
    await page.reload()
    await expect(panels).toHaveCount(2)
    await expect(firstChoice).toBeEnabled()
    await expect(panels.last().getByRole('button',{name:'Alpha',exact:true})).toBeEnabled()
    await page.screenshot({path:testInfo.outputPath('multiple-cards.png'),animations:'disabled'})
    // The composer bar lists every visible pending card; clicking one scrolls to the older card.
    const bar=page.getByTestId('pending-interactions-bar')
    await expect(bar).toBeVisible()
    await bar.getByTestId('pending-interactions-toggle').click()
    const items=bar.getByTestId('pending-interaction-item')
    await expect(items).toHaveCount(2)
    await page.screenshot({path:testInfo.outputPath('pending-navigation-expanded.png'),animations:'disabled'})
    const firstItem=items.and(page.locator(`[data-entry-id=${JSON.stringify(firstEntryId)}]`))
    await firstItem.click()
    await expectOnlyCardFlashes(firstEntry)
    await expectFullyInChatViewport(firstChoice)
    await page.screenshot({path:testInfo.outputPath('pending-navigation.png'),animations:'disabled'})
    const questionResponse=postFor(page,'/question/panels/')
    await firstChoice.click()
    const questionPost=await questionResponse
    expect(questionPost.ok()).toBeTruthy()
    expect((await questionPost.json()).payload.answer).toBe('Alpha')
    await expect(page.getByText('E2E question answer received '+firstId,{exact:true})).toBeVisible({timeout:30_000})
    // The older card was explicitly located, so the reader stays there rather than being forced
    // to the latest turn. Scroll down using the chat's own control to mount the virtualized reply.
    await page.getByTitle('Scroll to bottom',{exact:true}).click()
    // The actual user bubble and its quote must be in the viewport, not merely a rail item
    // or an offscreen virtual row. Clicking the quote must then bring the original card back.
    const quote=page.getByTestId('reply-quote').filter({hasText:'Select a fixture option'})
    await expect(quote).toHaveAttribute('data-reply-to-entry-id',firstEntryId)
    const answer=page.locator('.chat-end').filter({has:quote}).getByText('Alpha',{exact:true})
    await expectFullyInChatViewport(answer)
    await expectFullyInChatViewport(quote)
    await page.screenshot({path:testInfo.outputPath('quoted-reply.png'),animations:'disabled'})
    await quote.click()
    await expectFullyInChatViewport(firstChoice)
    await expect(page.getByTestId('pending-interactions-toggle')).toContainText('1')
    await page.screenshot({path:testInfo.outputPath('quote-located.png'),animations:'disabled'})
    const delivered=stack.modelCalls.filter(c=>c.stream&&c.prompt.startsWith('Question answered:'))
    expect(delivered).toHaveLength(1)
    expect(JSON.parse(delivered[0].prompt.slice('Question answered: '.length))).toMatchObject({panelId:firstId,question:'Select a fixture option',answer:'Alpha',value:'alpha'})
    // The visible reply is a user message quoting the panel entry; the model-facing text stays out of history.
    await expect.poll(async()=>{
        const {messages}=await history(stack,sid)
        const panel=messages.find(m=>m.customType==='question:panel'&&(m.content as {id?:string}|null)?.id===firstId)
        const reply=messages.find(m=>m.role==='user'&&m.content==='Alpha')
        return !!panel&&reply?.meta?.replyTo?.entryId===panel.entryId&&String(reply?.meta?.replyTo?.quote).includes('Select a fixture option')
    }).toBe(true)
    expect((await history(stack,sid)).messages.some(m=>m.role==='user'&&messageText(m.content).startsWith('Question answered:'))).toBe(false)
    // A user-closed panel stays closed after reload, refuses direct submissions and never reaches the model.
    const close=panels.last().getByRole('button',{name:'关闭问题',exact:true})
    await close.click()
    await page.getByRole('button',{name:'不关闭',exact:true}).last().click()
    await expect(close).toBeEnabled()
    await close.click()
    await page.getByRole('button',{name:'关闭问题',exact:true}).last().click()
    await expect(panels.last().getByText('问题已关闭',{exact:true})).toBeVisible()
    expect((await stack.request(apiPath(newerPanel),'POST',{value:'alpha'})).status).toBe(410)
    await page.reload()
    await expect(panels).toHaveCount(2)
    await expect(panels.first()).toContainText('已回答：Alpha')
    await expect(panels.first().getByRole('button',{name:'Alpha',exact:true})).toBeDisabled()
    await expect(panels.last().getByText('问题已关闭',{exact:true})).toBeVisible()
    await expect(panels.last().getByRole('button',{name:'Alpha',exact:true})).toBeDisabled()
    expect((await (await stack.request(apiPath(newerPanel))).json()).payload.state).toBe('closed')
    // An opposite replay must not re-deliver or change the settled answer.
    const replay=await stack.request(apiPath(questionPost),'POST',{value:'beta'})
    expect(replay.ok).toBeTruthy()
    expect((await replay.json()).payload.answer).toBe('Alpha')
    expect(stack.modelCalls.filter(c=>c.stream&&c.prompt.startsWith('Question answered:')).length).toBe(1)
})

test('two same-title questionnaires answered in reverse submit once each, grade in place by panel id and survive restart',async({stack,page,isMobile})=>{
    await begin(page,stack,isMobile)
    const sid=session(page),forms=page.getByTestId('questionnaire-panel')
    const formState=()=>page.waitForResponse(r=>r.request().method()==='GET'&&r.url().includes('/questionnaire/panels/'))
    const firstState=formState()
    await send(page,'E2E QUESTIONNAIRE',isMobile)
    await expect(forms).toHaveCount(1)
    await expect(forms.first()).toContainText('Fixture questionnaire',{timeout:30_000})
    const firstForm=await firstState,firstId=panelId(firstForm)
    expect((await stack.request(apiPath(firstForm),'POST',{answers:{choice:'invalid-fixture-choice',text:'fixture value'}})).status).toBe(400)
    const newerState=page.waitForResponse(r=>r.request().method()==='GET'&&r.url().includes('/questionnaire/panels/')&&panelId(r)!==firstId)
    await send(page,'E2E QUESTIONNAIRE',isMobile)
    await expect(forms).toHaveCount(2)
    await expect(forms.last()).toContainText('Fixture questionnaire',{timeout:30_000})
    const newerId=panelId(await newerState)
    expect(newerId).not.toBe(firstId)
    const answer=async(form:Locator,choice:string,value:string)=>{
        await form.getByRole('button',{name:choice,exact:true}).click()
        await form.getByLabel('Enter fixture text').fill(value)
        const response=postFor(page,'/questionnaire/panels/')
        await form.getByRole('button',{name:'提交问卷',exact:true}).click()
        const posted=await response
        expect(posted.ok()).toBeTruthy()
        return posted
    }
    const graded=async(form:Locator,choice:string,value:string)=>{
        await expect(form.getByText('Fixture score: 2/2',{exact:true})).toBeVisible({timeout:30_000})
        await expect(form.getByText('Correct fixture choice '+choice,{exact:true})).toBeVisible()
        await expect(form.getByText('Correct fixture text '+value,{exact:true})).toBeVisible()
        await expect(form.getByRole('button',{name:choice==='blue'?'Blue':'Red',exact:true})).toBeDisabled()
        await expect(form.getByLabel('Enter fixture text')).toHaveValue(value)
    }
    // Answer the newer same-title form first: each grade must land on the panel whose id was submitted.
    const newerPost=await answer(forms.last(),'Blue','fixture value newer')
    await graded(forms.last(),'blue','fixture value newer')
    await expect(page.getByText('E2E questionnaire graded',{exact:true})).toBeVisible({timeout:30_000})
    await settled(stack,sid)
    const firstPost=await answer(forms.first(),'Red','fixture value first')
    await graded(forms.first(),'red','fixture value first')
    await expect(page.getByText('E2E questionnaire graded',{exact:true})).toHaveCount(2)
    const submissions=stack.modelCalls.filter(c=>c.stream&&c.prompt.startsWith('Questionnaire submitted:')).map(c=>JSON.parse(c.prompt.slice('Questionnaire submitted: '.length)) as Submission)
    expect([...new Set(submissions.map(s=>s.panelId))].sort()).toEqual([firstId,newerId].sort())
    for(const s of submissions){
        expect(s.title).toBe('Fixture questionnaire')
        expect(s.questions).toMatchObject([{id:'choice',text:'Select fixture color'},{id:'text',text:'Enter fixture text'}])
    }
    expect(submissions.find(s=>s.panelId===newerId)?.answers).toMatchObject({choice:['blue'],text:'fixture value newer'})
    expect(submissions.find(s=>s.panelId===firstId)?.answers).toMatchObject({choice:['red'],text:'fixture value first'})
    expect(stack.modelCalls.some(c=>c.prompt.includes('not accepted'))).toBe(false)
    // Opposite replays settle on the original answers of their own panel.
    for(const [posted,choice,value] of [[newerPost,'blue','fixture value newer'],[firstPost,'red','fixture value first']] as const){
        const repeat=await stack.request(apiPath(posted),'POST',{answers:{choice:choice==='blue'?'red':'blue',text:'not accepted'}})
        expect(repeat.ok).toBeTruthy()
        expect((await repeat.json()).payload).toMatchObject({state:'graded',answers:{choice:[choice],text:value}})
    }
    // Graded states are read back from the transcript after a host restart, each on its own panel.
    await stack.restart()
    await page.reload()
    // 虚拟列表只挂载视口附近的行：先把第一张面板滚入视口，再等第二张出现
    await forms.first().scrollIntoViewIfNeeded()
    await expect(forms).toHaveCount(2)
    await graded(forms.last(),'blue','fixture value newer')
    await graded(forms.first(),'red','fixture value first')
})

test('Familiar lets an older card steer a busy conversation without duplicating the answer',async({stack,page},testInfo)=>{
    await stack.open(page)
    const sidebar=page.getByLabel('Open sidebar',{exact:true})
    if(await sidebar.isVisible())await sidebar.click()
    await page.getByRole('button',{name:'Familiar',exact:true}).click()
    await selectFamiliarChatModel(page)
    await page.getByRole('button',{name:'Start Talking',exact:true}).click()
    await expect(page.getByRole('button',{name:'Open Familiar panel'})).toBeVisible()
    const sendFamiliar=async(text:string)=>{
        const input=composer(page)
        await input.fill(text)
        await input.locator('..').locator('button.btn-primary').click()
    }
    await sendFamiliar('E2E ASK QUESTION')
    const panel=page.getByTestId('question-panel')
    const familiarPanelEntryId=await panel.evaluate(el=>el.closest('[data-entry-id]')?.getAttribute('data-entry-id'))
    const choice=panel.getByRole('button',{name:'Beta',exact:true})
    await expect(choice).toBeEnabled({timeout:30_000})
    const hold='E2E MEDIA QUEUE HOLD while answering'
    await sendFamiliar(hold)
    await expect.poll(()=>stack.modelCalls.some(c=>c.stream&&c.prompt.startsWith(hold))).toBe(true)
    await expect(page.getByTestId('stop-reply')).toBeVisible()
    const post=postFor(page,'/question/panels/')
    await choice.click()
    const response=await post
    expect((await response.json()).payload.state).toBe('queued')
    await expect(choice).toBeDisabled()
    await expect(page.getByText('E2E question answer received '+panelId(response),{exact:true})).toBeVisible({timeout:30_000})
    await expect(panel).toContainText('已回答：Beta')
    expect(stack.modelCalls.filter(c=>c.stream&&c.prompt.startsWith('Question answered:'))).toHaveLength(1)
    // Bring the quoted reply into view before capturing: the mobile layout must not overflow horizontally.
    const familiarQuote=page.getByTestId('reply-quote').filter({hasText:'Select a fixture option'})
    await expect(familiarQuote).toHaveAttribute('data-reply-to-entry-id',String(familiarPanelEntryId))
    await familiarQuote.scrollIntoViewIfNeeded()
    const overflow=await page.evaluate(()=>document.documentElement.scrollWidth-document.documentElement.clientWidth)
    expect(overflow,'mobile layout must not scroll horizontally').toBeLessThanOrEqual(0)
    await page.screenshot({path:testInfo.outputPath('familiar-quoted-reply.png'),animations:'disabled'})
})

test('real stdio MCP elicitation accepts, declines and cancels only the explicit user decision',async({stack,page,isMobile})=>{
    await begin(page,stack,isMobile)
    for(const [mode,label] of [['accept','提交'],['decline','拒绝'],['cancel','取消']] as const){
        const mcpState=page.waitForResponse(async r=>r.request().method()==='GET'&&r.url().includes('/api/mcp/elicitation/')&&(await r.json()).payload?.pending===true)
        await send(page,'E2E MCP ELICIT '+mode,isMobile)
        const card=page.getByTestId('mcp-elicitation-card').filter({hasText:'MCP fixture asks for a color '+mode})
        await expect(card).toContainText('MCP fixture asks for a color '+mode,{timeout:30_000})
        if(mode==='accept'){
            const invalid=await stack.request(apiPath(await mcpState),'POST',{decision:'accept',values:{f0:''}})
            expect(invalid.ok).toBeTruthy()
            expect((await invalid.json()).payload.pending).toBe(true)
            await card.getByLabel('Fixture color').fill('blue')
        }
        // Hold a real old pending response across the decline, then release it.
        let releaseOldPoll:undefined|(()=>void)
        let pollDelivered:undefined|Promise<Response>
        let oldPollUrl:undefined|string
        if(mode==='decline'){
            oldPollUrl=(await mcpState).url()
            let captured!:()=>void
            const oldPollCaptured=new Promise<void>(resolve=>{captured=resolve})
            const hold=new Promise<void>(resolve=>{releaseOldPoll=resolve})
            let holding=false
            await page.route(oldPollUrl,async route=>{
                if(route.request().method()!=='GET'||holding)return route.continue()
                holding=true
                const old=await route.fetch()
                expect((await old.json()).payload.pending).toBe(true)
                captured()
                await hold
                await route.fulfill({response:old})
            })
            pollDelivered=page.waitForResponse(r=>r.url()===oldPollUrl&&r.request().method()==='GET')
            await oldPollCaptured
        }
        const response=postFor(page,'/api/mcp/elicitation/')
        let result:Response
        try{
            await card.getByRole('button',{name:label,exact:true}).click()
            result=await response
            await expect(card.getByRole('button',{name:label,exact:true})).toHaveCount(0)
        }finally{
            releaseOldPoll?.()
            if(pollDelivered){
                await (await pollDelivered).finished()
                // Let the released response reach Vue before checking it could not reopen the form.
                await page.waitForTimeout(250)
            }
            if(oldPollUrl)await page.unroute(oldPollUrl)
        }
        // A delayed pending GET cannot reopen the settled card.
        await expect(card.getByRole('button',{name:label,exact:true})).toHaveCount(0)
        expect(result.ok()).toBeTruthy()
        const settled=(await result.json()).payload
        expect(settled.pending).toBe(false)
        const repeated=await stack.request(apiPath(result),'POST',{decision:'accept',values:{f0:'ignored replay'}})
        expect(repeated.ok).toBeTruthy()
        expect((await repeated.json()).payload).toEqual(settled)
        await expect(page.getByText(new RegExp('E2E MCP completed '+mode+' MCP fixture action.*'+mode))).toBeVisible({timeout:30_000})
        if(mode==='accept')await expect(page.getByText(/E2E MCP completed accept.*blue/)).toBeVisible()
    }
    // Disable after a newly created card is actually pending: cancel that request.
    const pendingState=page.waitForResponse(async r=>r.request().method()==='GET'&&r.url().includes('/api/mcp/elicitation/')&&(await r.json()).payload?.pending===true)
    await send(page,'E2E MCP ELICIT disable-pending',isMobile)
    await expect(page.getByTestId('mcp-elicitation-card').filter({hasText:'MCP fixture asks for a color disable-pending'}).getByRole('button',{name:'拒绝',exact:true})).toBeEnabled({timeout:30_000})
    const pending=await pendingState
    expect((await pending.json()).payload.pending).toBe(true)
    expect((await stack.request('/api/extensions/mcp-elicitation/disable','POST',{})).ok).toBeTruthy()
    await expect(page.getByText(/E2E MCP completed disable-pending MCP fixture action.*cancel/)).toBeVisible({timeout:30_000})
    // No view at request start: decline immediately rather than creating a hidden pending request.
    await send(page,'E2E MCP ELICIT disabled',isMobile)
    await expect(page.getByText(/E2E MCP completed disabled MCP fixture action.*decline/)).toBeVisible({timeout:30_000})
})

test('queued interaction answer previews a short quote, lands while streaming, hides rewrite actions and keeps the located card pinned',async({stack,page,isMobile})=>{
    await begin(page,stack,isMobile)
    const sid=session(page),panels=page.getByTestId('question-panel')
    const panelState=()=>page.waitForResponse(r=>r.request().method()==='GET'&&r.url().includes('/question/panels/'))
    const state=panelState()
    await send(page,'E2E ASK QUESTION',isMobile)
    await expect(panels).toHaveCount(1)
    await expect(panels.first()).toContainText('Select a fixture option',{timeout:30_000})
    const panelResponse=await state,pid=panelId(panelResponse)
    const panelEntryId=(await history(stack,sid)).messages.find(m=>m.customType==='question:panel'&&(m.content as {id?:string})?.id===pid)?.entryId
    if(!panelEntryId)throw new Error('question has no transcript entry ID')
    const card=page.getByTestId('ext-block').and(page.locator(`[data-entry-id=${JSON.stringify(panelEntryId)}]`))
    const choice=card.getByRole('button',{name:'Alpha',exact:true})
    await expect(choice).toBeEnabled({timeout:30_000})
    // The assistant is still answering the previous turn (the fixture holds the real
    // SSE stream open) while the user answers the card.
    const hold='E2E MEDIA QUEUE HOLD while answering'
    await send(page,hold,isMobile)
    await expect.poll(()=>stack.modelCalls.some(c=>c.stream&&c.prompt.startsWith(hold))).toBe(true)
    const post=postFor(page,'/question/panels/')
    await choice.click()
    const response=await post
    expect((await response.json()).payload.state).toBe('queued')
    await expect(choice).toBeDisabled()
    // (a) Queued short preview: the pending bubble and the bottom queue bar show the
    // short answer with the quote, never the raw model JSON.
    const pendingBubble=page.locator('.chat-end').filter({has:page.getByTestId('reply-quote')})
    await expect(pendingBubble).toHaveCount(1)
    await expect(pendingBubble.getByTestId('reply-quote')).toHaveAttribute('data-reply-to-entry-id',panelEntryId)
    await expect(pendingBubble).toContainText('Alpha')
    await expect(pendingBubble).not.toContainText('Question answered:')
    await expect(pendingBubble).not.toContainText('{')
    const queueToggle=page.getByRole('button',{name:/1 queued/})
    await expect(queueToggle).toBeVisible()
    await queueToggle.click()
    const queueBar=page.locator('div.border-t.border-base-300').filter({hasText:'1 queued'})
    await expect(queueBar).toContainText('Alpha')
    await expect(queueBar).not.toContainText('Question answered:')
    await expect(queueBar).not.toContainText('{')
    await queueToggle.click()
    // (b) Immediate placement: the answer run starts only after the held turn finishes.
    // Its model call is logged after the user entry is placed, while the run is still
    // streaming; assert the real entry id + quote before done, not after.
    await expect.poll(()=>stack.modelCalls.some(c=>c.stream&&c.prompt.startsWith('Question answered:')),{timeout:30_000,intervals:[10]}).toBe(true)
    const landing=await history(stack,sid)
    expect(landing.isStreaming,'the assistant must still be streaming when the answer lands').toBe(true)
    const placedMessage=landing.messages.find(m=>m.role==='user'&&m.meta?.replyTo?.entryId===panelEntryId)
    expect(placedMessage,'the answer must be placed as a real user entry').toBeTruthy()
    expect(placedMessage!.entryId).toBeTruthy()
    const placedBubble=page.locator('.chat-end').filter({has:page.getByTestId('reply-quote')})
    await expect(placedBubble).toHaveCount(1)
    await expect(placedBubble.getByTestId('reply-quote')).toHaveAttribute('data-reply-to-entry-id',panelEntryId)
    // The pending bubble carries the steer badge; the placed bubble must not.
    await expect(placedBubble.getByText('Injecting',{exact:true})).toHaveCount(0)
    await expect(placedBubble.getByText('Queued',{exact:true})).toHaveCount(0)
    // Let the answer run settle before checking the rewrite actions.
    await settled(stack,sid)
    // (c) Rewrite actions: the answer bubble has no edit/retry and its assistant reply
    // has no retry; a normal user message still has both.
    await expect(placedBubble.getByTitle('Edit',{exact:true})).toHaveCount(0)
    await expect(placedBubble.getByTitle('Retry',{exact:true})).toHaveCount(0)
    const assistantReply=page.locator('.chat-start').filter({hasText:'E2E question answer received '+pid})
    await expect(assistantReply.getByTitle('Retry',{exact:true})).toHaveCount(0)
    const normalBubble=page.locator('.chat-end').filter({hasText:hold})
    await expect(normalBubble.getByTitle('Edit',{exact:true})).toHaveCount(1)
    await expect(normalBubble.getByTitle('Retry',{exact:true})).toHaveCount(1)
    // (d) Locate persistence: clicking the quote locates the card; after the existing
    // 300/500ms delayed auto-scroll timers the card is still in the viewport and the
    // view was not pulled back to the bottom.
    await placedBubble.getByTestId('reply-quote').click()
    await expectFullyInChatViewport(choice)
    await page.waitForTimeout(700)
    await expectFullyInChatViewport(choice)
    const atBottom=await page.locator('.virtual-message-list').evaluate(el=>{
        const scroller=el.closest('.overflow-y-auto')
        return scroller?scroller.scrollTop+scroller.clientHeight>=scroller.scrollHeight-1:null
    })
    expect(atBottom,'the located card must not be pulled back to the bottom').toBe(false)
})


test('a pending card becomes read-only on an inherited branch and restores its draft on returning',async({stack,page,isMobile})=>{
    await begin(page,stack,isMobile)
    const sid=session(page),panel=page.getByTestId('question-panel')
    await send(page,'E2E ASK QUESTION',isMobile)
    const choice=panel.getByRole('button',{name:'Alpha',exact:true})
    await expect(choice).toBeEnabled({timeout:30_000})
    await settled(stack,sid)
    await panel.locator('input').fill('draft on the original branch')
    await send(page,'E2E QUESTION CHAT',isMobile)
    await expect(page.getByText('E2E reply: E2E QUESTION CHAT',{exact:true})).toBeVisible({timeout:30_000})
    await settled(stack,sid)
    const original=(await history(stack,sid)).branchId
    const retry=page.locator('.chat-start').filter({hasText:'E2E reply: E2E QUESTION CHAT'}).getByTitle('Retry',{exact:true})
    await retry.click()
    await expect.poll(async()=>(await history(stack,sid)).branchId).not.toBe(original)
    await settled(stack,sid)
    await expect(panel).toHaveCount(1)
    await expect(choice).toBeDisabled()
    await expect(panel).toContainText('当前环境无法回答此问题')
    await expect(panel.locator('input')).toHaveValue('')
    const previous=page.getByRole('button',{name:'Previous branch',exact:true}).last()
    await expect(previous).toBeVisible()
    await previous.click()
    await expect.poll(async()=>(await history(stack,sid)).branchId).toBe(original)
    await expect(choice).toBeEnabled()
    await expect(panel.locator('input')).toHaveValue('draft on the original branch')
})

test('a queue withdrawal from another client refreshes the mounted card without a page reload',async({stack,page,isMobile})=>{
    await begin(page,stack,isMobile)
    const sid=session(page),panel=page.getByTestId('question-panel')
    await send(page,'E2E ASK QUESTION',isMobile)
    const choice=panel.getByRole('button',{name:'Alpha',exact:true})
    await expect(choice).toBeEnabled({timeout:30_000})
    const hold='E2E MEDIA QUEUE HOLD while withdrawing'
    await send(page,hold,isMobile)
    await expect.poll(()=>stack.modelCalls.some(c=>c.stream&&c.prompt.startsWith(hold))).toBe(true)
    const post=postFor(page,'/question/panels/')
    await choice.click()
    expect((await (await post).json()).payload.state).toBe('queued')
    await expect(choice).toBeDisabled()
    // The history endpoint contains only committed messages. Use the real attach SSE
    // snapshot for native queued item IDs, then cancel that read without interrupting chat.
    const attached=await stack.request('/api/chat/'+encodeURIComponent(sid)+'/attach')
    expect(attached.ok).toBeTruthy()
    if(!attached.body)throw new Error('attach response has no stream')
    const reader=attached.body.getReader(), decoder=new TextDecoder()
    let buffer='', queued:Array<{id:string}>|undefined
    try {
        while(queued===undefined){
            const {done,value}=await reader.read()
            if(done)break
            buffer+=decoder.decode(value,{stream:true})
            const events=buffer.split(/\r?\n\r?\n/)
            buffer=events.pop()??''
            for(const event of events){
                if(!/^event: message_state\r?$/m.test(event))continue
                const data=event.split(/\r?\n/).filter(line=>line.startsWith('data:')).map(line=>line.slice(5).trimStart()).join('\n')
                queued=JSON.parse(data).pendingQueue??[]
                break
            }
        }
    }finally{await reader.cancel()}
    expect(queued).toHaveLength(1)
    if(!queued?.[0])throw new Error('no pending item in attach snapshot')
    // Independent HTTP client, not the mounted page's local queue handler.
    const removed=await stack.request('/api/chat/'+encodeURIComponent(sid)+'/queue/'+encodeURIComponent(queued[0].id),'DELETE')
    expect(removed.ok).toBeTruthy()
    expect((await removed.json()).payload.deleted).toBe(true)
    await expect(choice).toBeEnabled({timeout:10_000})
    await expect(panel).not.toContainText('等待助手接收')
    await settled(stack,sid)
    expect(stack.modelCalls.filter(c=>c.stream&&c.prompt.startsWith('Question answered:'))).toHaveLength(0)
})
