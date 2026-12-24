import { expect,test } from './fixtures'
import type { Page } from '@playwright/test'
import type { E2EStack } from './stack'

async function sessionInfo(stack:E2EStack,id:string){
    const result=await stack.request('/api/sessions/'+encodeURIComponent(id)+'/info')
    expect(result.ok).toBe(true)
    return (await result.json()).payload as { unread?:boolean;replyEntryId?:number;readEntryId?:number }
}
async function reply(stack:E2EStack,id:string,text:string){
    const response=await stack.request('/api/chat/'+encodeURIComponent(id)+'/chat','POST',{prompt:text})
    expect(response.ok).toBe(true)
    expect(await response.text()).toContain('event: done')
}
async function sidebar(page:Page){
    const open=page.locator('[aria-label="Open sidebar"]:visible')
    if(await open.count())await open.click()
}
test('completed background reply is unread on both clients, only visible completed response acknowledges it across devices',async({page,browser,stack,isMobile})=>{
    const create=await stack.request('/api/sessions/'+stack.agentId,'POST',{firstMessage:'E2E unread marker session'})
    expect(create.ok).toBe(true)
    const id=(await create.json()).payload.id as string
    const title=async()=>{
        const info=await stack.request('/api/sessions/'+encodeURIComponent(id)+'/info')
        return (await info.json()).payload.name as string
    }
    const other=await browser.newContext({viewport:isMobile?{width:1440,height:900}:{width:390,height:844},serviceWorkers:'block'})
    try{
        const peer=await other.newPage()
        await stack.open(page,'/new');await stack.open(peer,'/new')
        await sidebar(page);await sidebar(peer)
        expect((await sessionInfo(stack,id)).unread).not.toBe(true)
        await expect(page.getByRole('img',{name:'Unread reply'})).toHaveCount(0)
        await reply(stack,id,'E2E unread background marker one')
        await expect.poll(async()=>sessionInfo(stack,id)).toMatchObject({unread:true,replyEntryId:expect.any(Number)})
        const first=(await sessionInfo(stack,id)).replyEntryId!
        await expect(page.getByRole('img',{name:'Unread reply'})).toBeVisible()
        await expect(peer.getByRole('img',{name:'Unread reply'})).toBeVisible()
        expect((await sessionInfo(stack,id)).readEntryId??0).toBeLessThan(first)
        const messages=await stack.request('/api/chat/'+encodeURIComponent(id)+'/messages')
        const branchId=(await messages.json()).payload.branchId
        expect(Number.isSafeInteger(branchId)).toBe(true)
        await reply(stack,id,'E2E unread background marker two')
        const second=(await sessionInfo(stack,id)).replyEntryId!
        expect(second).toBeGreaterThan(first)
        const stale=await stack.request('/api/sessions/'+encodeURIComponent(id)+'/read','POST',{entryId:first,branchId})
        expect(stale.status).toBe(409)
        expect((await sessionInfo(stack,id)).unread).toBe(true)
        // Clicking the conversation is not the acknowledgment; real rendered history is.
        await page.bringToFront()
        const label=await title()
        await page.getByText(label,{exact:true}).first().click()
        await expect(page).toHaveURL(/\/chat\//)
        await expect(page.getByText('E2E reply: E2E unread background marker two',{exact:true})).toBeVisible()
        await expect.poll(()=>page.evaluate(()=>({focused:document.hasFocus(),visibility:document.visibilityState}))).toEqual({focused:true,visibility:'visible'})
        await expect.poll(async()=>sessionInfo(stack,id),{timeout:20_000}).toMatchObject({unread:false,readEntryId:second})
        await expect(peer.getByRole('img',{name:'Unread reply'})).toHaveCount(0)
        await page.reload()
        expect((await sessionInfo(stack,id)).unread).toBe(false)
        await expect(peer.getByRole('img',{name:'Unread reply'})).toHaveCount(0)
        await peer.reload()
        await sidebar(peer)
        await expect(peer.getByRole('img',{name:'Unread reply'})).toHaveCount(0)
    }finally{await other.close()}
})
