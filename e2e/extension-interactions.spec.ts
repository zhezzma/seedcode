import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Page, Response } from '@playwright/test'
import { test, expect } from './fixtures'
import type { E2EStack } from './stack'

test.use({stackOptions:{interactionFixture:true}})
const composer=(page:Page)=>page.locator('textarea:visible:not([readonly])')
const session=(page:Page)=>decodeURIComponent(new URL(page.url()).pathname.split('/chat/')[1]||'')
const apiPath=(response:Response)=>{const u=new URL(response.url());return u.pathname+u.search}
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
async function begin(page:Page,stack:E2EStack,mobile:boolean){
    await stack.open(page,'/new')
    await send(page,'E2E interaction baseline',mobile)
    await expect(page.getByText('E2E reply: E2E interaction baseline',{exact:true})).toBeVisible({timeout:30_000})
}
const postFor=(page:Page,fragment:string)=>page.waitForResponse(r=>r.request().method()==='POST'&&r.url().includes(fragment))

test('permission decisions allow exactly the approved write, deny/cancel protect data, duplicates remain settled',async({stack,page,isMobile})=>{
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

test('question steering uses the selected answer only once and questionnaire submits and grades the original block',async({stack,page,isMobile})=>{
    await begin(page,stack,isMobile)
    const questionState=page.waitForResponse(r=>r.request().method()==='GET'&&r.url().includes('/question/panels/'))
    await send(page,'E2E ASK QUESTION',isMobile)
    const question=page.getByTestId('question-panel')
    await expect(question).toContainText('Select a fixture option',{timeout:30_000})
    expect((await stack.request(apiPath(await questionState),'POST',{value:'invalid-fixture-choice'})).status).toBe(400)
    const questionResponse=postFor(page,'/question/panels/')
    await question.getByRole('button',{name:'Alpha',exact:true}).click()
    const questionPost=await questionResponse
    expect(questionPost.ok()).toBeTruthy()
    expect((await questionPost.json()).payload.answer).toBe('Alpha')
    await expect(page.getByText(/E2E question answer received Question answered: Selected: Alpha/)).toBeVisible({timeout:30_000})
    const replay=await stack.request(apiPath(questionPost),'POST',{value:'beta'})
    expect(replay.ok).toBeTruthy()
    expect((await replay.json()).payload.answer).toBe('Alpha')
    expect(stack.modelCalls.filter(c=>c.stream&&c.prompt.startsWith('Question answered:')).length).toBe(1)
    const questionnaireState=page.waitForResponse(r=>r.request().method()==='GET'&&r.url().includes('/questionnaire/panels/'))
    await send(page,'E2E QUESTIONNAIRE',isMobile)
    const form=page.getByTestId('questionnaire-panel')
    await expect(form).toContainText('Fixture questionnaire',{timeout:30_000})
    expect((await stack.request(apiPath(await questionnaireState),'POST',{answers:{choice:'invalid-fixture-choice',text:'fixture value'}})).status).toBe(400)
    await form.getByRole('button',{name:'Blue',exact:true}).click()
    await form.getByLabel('Enter fixture text').fill('fixture value')
    const questionnaireResponse=postFor(page,'/questionnaire/panels/')
    await form.getByRole('button',{name:'提交问卷',exact:true}).click()
    const questionnairePost=await questionnaireResponse
    expect(questionnairePost.ok()).toBeTruthy()
    await expect(form.getByText('Fixture score: 2/2',{exact:true})).toBeVisible({timeout:30_000})
    await expect(form.getByText('Correct fixture choice',{exact:true})).toBeVisible()
    await expect(form.getByRole('button',{name:'Blue',exact:true})).toBeDisabled()
    await expect(form.getByLabel('Enter fixture text')).toHaveValue('fixture value')
    const repeat=await stack.request(apiPath(questionnairePost),'POST',{answers:{choice:'red',text:'not accepted'}})
    expect(repeat.ok).toBeTruthy()
    expect((await repeat.json()).payload.state).toBe('graded')
    expect(stack.modelCalls.filter(c=>c.stream&&c.prompt.startsWith('Questionnaire submitted:')&&!c.prompt.includes('not accepted')).length).toBeGreaterThanOrEqual(1)
    await page.reload()
    await expect(page.getByTestId('questionnaire-panel').getByText('Fixture score: 2/2',{exact:true})).toBeVisible({timeout:30_000})
    await expect(page.getByTestId('questionnaire-panel').getByLabel('Enter fixture text')).toHaveValue('fixture value')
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