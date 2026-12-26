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
async function waitForListReply(page:Page,id:string,after:number){
    await page.waitForResponse(async response=>{
        if(!response.url().endsWith('/api/sessions')||!response.ok())return false
        const body=await response.json()
        return body.payload?.sessions?.some((row:{id:string;replyEntryId?:number;unread?:boolean})=>row.id===id&&row.unread===true&&(row.replyEntryId??0)>after)??false
    })
    // Wait for application of the actual response and the Vue render turn.
    await page.evaluate(()=>new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))))
}
test('a sidebar tap during a queued follow-up reads only the previous completed answer', async ({ page, stack, isMobile }) => {
    const create = await stack.request('/api/sessions/' + stack.agentId, 'POST', { firstMessage: 'Queued unread reply' })
    expect(create.ok).toBe(true)
    const id = (await create.json()).payload.id as string
    const chat = '/api/chat/' + encodeURIComponent(id)
    const path = '/chat/' + encodeURIComponent(id)
    const history = async () => (await (await stack.request(chat + '/messages')).json()).payload
    // Cover reselecting the active session and opening it from another screen.
    await stack.open(page, isMobile ? '/new' : path)
    await expect(page.locator('textarea:visible:not([readonly])')).toBeEditable()
    await page.evaluate(() => Object.defineProperty(document, 'hasFocus', { configurable: true, value: () => false }))
    await sidebar(page)
    const marker = page.getByRole('img', { name: 'Unread reply' })
    // The local SSE provider streams one chunk per line. Queue B before A settles.
    const running = reply(stack, id, 'First answer\n' + 'line A\n'.repeat(110))
    await expect.poll(async () => (await history()).isStreaming).toBe(true)
    const queued = await stack.request(chat + '/follow-up', 'POST', {
        text: 'Queued answer\n' + 'line B\n'.repeat(240), requestId: 'queued-unread-reply',
    })
    expect(queued.ok).toBe(true)
    expect((await queued.json()).payload.id).toBeTruthy()
    await expect(marker).toBeVisible()
    const first = (await sessionInfo(stack, id)).replyEntryId!
    const during = await history()
    expect(during.isStreaming).toBe(true)
    expect(during.messages.some((m: { entryId: string }) => m.entryId === String(first))).toBe(true)
    await marker.click()
    await expect(page).toHaveURL(stack.baseUrl + path)
    await expect.poll(async () => sessionInfo(stack, id)).toMatchObject({ unread: false, readEntryId: first })
    expect((await history()).isStreaming).toBe(true)
    const stream = page.getByText(/^E2E reply: Queued answer/).last()
    await expect(stream).toBeVisible()
    const length = (await stream.innerText()).length
    await expect.poll(async () => (await stream.innerText()).length).toBeGreaterThan(length)
    await sidebar(page)
    await expect(marker).toHaveCount(0)
    await running
    await expect.poll(async () => (await history()).isStreaming).toBe(false)
    await expect(marker).toBeVisible()
    const second = await sessionInfo(stack, id)
    expect(second.replyEntryId).toBeGreaterThan(first)
    expect(second).toMatchObject({ unread: true, readEntryId: first })
    const stale = await stack.request('/api/sessions/' + encodeURIComponent(id) + '/read', 'POST', {
        entryId: first, branchId: during.branchId,
    })
    expect(stale.status).toBe(409)
    await marker.click()
    await expect.poll(async () => sessionInfo(stack, id)).toMatchObject({ unread: false, readEntryId: second.replyEntryId })
})

test('completed background reply is unread on both clients and deliberate sidebar taps acknowledge it across devices',async({page,browser,stack,isMobile})=>{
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
        const longText='E2E unread background marker two\n\n'+Array.from({length:45},(_,i)=>`Long line ${i+1} for Android viewport.`).join('\n\n')
        const updatedList=waitForListReply(page,id,first)
        await reply(stack,id,longText)
        await updatedList
        const second=(await sessionInfo(stack,id)).replyEntryId!
        expect(second).toBeGreaterThan(first)
        const stale=await stack.request('/api/sessions/'+encodeURIComponent(id)+'/read','POST',{entryId:first,branchId})
        expect(stale.status).toBe(409)
        expect((await sessionInfo(stack,id)).unread).toBe(true)
        // Emulate Android WebView reporting no document focus even after a real tap.
        await page.bringToFront()
        await page.evaluate(()=>Object.defineProperty(document,'hasFocus',{configurable:true,value:()=>false}))
        const label=await title()
        await page.getByText(label,{exact:true}).first().click()
        await expect(page).toHaveURL(/\/chat\//)
        await expect(page.getByText('E2E reply: E2E unread background marker two',{exact:true})).toBeVisible()
        expect(await page.evaluate(()=>document.hasFocus())).toBe(false)
        await expect.poll(async()=>sessionInfo(stack,id),{timeout:20_000}).toMatchObject({unread:false,readEntryId:second})
        await expect(peer.getByRole('img',{name:'Unread reply'})).toHaveCount(0)
        // No persistent intent: another completed answer while unfocused must remain unread.
        const updatedThird=waitForListReply(page,id,second)
        await reply(stack,id,'E2E unread subsequent reply')
        await updatedThird
        const third=(await sessionInfo(stack,id)).replyEntryId!
        expect(third).toBeGreaterThan(second)
        await expect(peer.getByRole('img',{name:'Unread reply'})).toBeVisible()
        await expect.poll(async()=>sessionInfo(stack,id)).toMatchObject({unread:true,replyEntryId:third})
        await sidebar(page)
        await expect(page.getByRole('img',{name:'Unread reply'})).toBeVisible()
        // Delay only transport of the real server's list refresh, leaving the row's
        // third-reply cursor stale while a fourth response actually completes.
        let release!:()=>void
        const delay=new Promise<void>(resolve=>{release=resolve})
        await page.route('**/api/sessions',async route=>{await delay;await route.continue()})
        try{
            await reply(stack,id,'E2E unread final short reply')
            const fourth=(await sessionInfo(stack,id)).replyEntryId!
            expect(fourth).toBeGreaterThan(third)
            await page.getByText(await title(),{exact:true}).first().click() // stale same-session tap
            await expect(page.getByText('E2E reply: E2E unread final short reply',{exact:true})).toBeVisible()
            expect((await sessionInfo(stack,id)).unread).toBe(true)
            const updatedFourth=waitForListReply(page,id,third)
            release()
            await updatedFourth
            await sidebar(page)
            await page.getByText(await title(),{exact:true}).first().click() // current same-session tap
            await expect.poll(async()=>sessionInfo(stack,id),{timeout:20_000}).toMatchObject({unread:false,readEntryId:fourth})
        }finally{release();await page.unroute('**/api/sessions')}
        await expect(peer.getByRole('img',{name:'Unread reply'})).toHaveCount(0)
        await page.reload()
        expect((await sessionInfo(stack,id)).unread).toBe(false)
        await expect(peer.getByRole('img',{name:'Unread reply'})).toHaveCount(0)
        await peer.reload()
        await sidebar(peer)
        await expect(peer.getByRole('img',{name:'Unread reply'})).toHaveCount(0)
    }finally{await other.close()}
})
