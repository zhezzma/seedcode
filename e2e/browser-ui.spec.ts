import { createServer } from 'node:http'
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { Page } from '@playwright/test'
import { test, expect } from './fixtures'
import type { E2EStack } from './stack'

const ROOT='/api/extensions/browser'
type Task={id:string;generation:string;state:string;control:string;startStage?:string;canControl:boolean;viewport:{width:number;height:number;epoch:number}}
async function payload<T>(stack:E2EStack,path:string,method='GET',body?:unknown):Promise<T>{
    const r=await stack.request(ROOT+path,method,body)
    expect(r.ok,method+' '+path+' status '+r.status).toBeTruthy()
    return (await r.json()).payload as T
}
async function setupBrowser(stack:E2EStack){
    const source=resolve(process.cwd(),'node_modules/playwright-core')
    expect(JSON.parse(readFileSync(join(source,'package.json'),'utf8')).version).toBe('1.61.0')
    const runtime=join(stack.dataDir,'vendor','browser','runtime')
    mkdirSync(join(runtime,'node_modules'),{recursive:true})
    cpSync(source,join(runtime,'node_modules','playwright-core'),{recursive:true,errorOnExist:true,force:false})
    writeFileSync(join(runtime,'manifest.json'),JSON.stringify({version:'1.61.0',platform:process.platform,arch:process.arch}))
    const executablePath=process.platform==='win32'
        ? [join(process.env['ProgramFiles(x86)']||'C:\\Program Files (x86)','Microsoft/Edge/Application/msedge.exe'),join(process.env.ProgramFiles||'C:\\Program Files','Microsoft/Edge/Application/msedge.exe')].find(existsSync)
        : ['/usr/bin/microsoft-edge','/usr/bin/google-chrome','/usr/bin/chromium'].find(existsSync)
    expect(executablePath,'existing system browser required').toBeTruthy()
    await payload(stack,'/settings','PUT',{driver:'system',executablePath,modelEnabled:true})
    const p=await payload<{profile?:{id:string};id?:string}>(stack,'/profiles','POST',{name:'Browser E2E'})
    const profileId=p.profile?.id??p.id
    expect(profileId).toBeTruthy()
    return profileId!
}
async function allowOrigin(stack:E2EStack,origin:string){
    const preview=await payload<{origin:string;addresses:string[]}>(stack,'/internal-origin-grants/preview','POST',{origin})
    expect(preview.addresses).toContain('127.0.0.1')
    await payload(stack,'/internal-origin-grants','POST',{origin:preview.origin,expectedAddresses:preview.addresses,scope:{all:true},expiresAt:Date.now()+300000})
}
async function openSettings(page:Page){
    const title=page.getByRole('heading',{name:/^(Browser|浏览器)$/i})
    await expect(title).toBeVisible()
    const card=page.locator('.card').filter({has:title})
    await card.getByTitle('Settings',{exact:true}).click()
    const panel=page.getByTestId('browser-settings')
    await expect(panel).toBeVisible()
    return panel
}
function fixtureServer(restrictLogin=false){
    let clicks=0,text='',scroll=0,loginSeen=false,enters=0,iframesAttached=0,submissions=0,password=''
    const server=createServer((req,res)=>{
        const u=new URL(req.url||'/','http://fixture')
        if(u.pathname==='/clicked'){clicks++;res.end('ok');return}
        if(u.pathname==='/text'){text=u.searchParams.get('v')??'';res.end('ok');return}
        if(u.pathname==='/enter'){enters++;res.end('ok');return}
        if(u.pathname==='/iframe-attached'){iframesAttached++;res.end('ok');return}
        if(u.pathname==='/scroll'){scroll=Number(u.searchParams.get('v'));res.end('ok');return}
        if(u.pathname==='/login-seen'){loginSeen=u.searchParams.get('ok')==='true';res.end('ok');return}
        if(u.pathname==='/password'){password=u.searchParams.get('v')??'';res.end('ok');return}
        if(u.pathname==='/login'){if(restrictLogin)res.setHeader('Content-Security-Policy',"script-src 'none'; frame-src 'none'; object-src 'none'; form-action 'self'");res.setHeader('Content-Type','text/html');res.end('<!doctype html><form method="post" action="/submit"><input name="username" autocomplete="username"><input name="password" type="password" autocomplete="current-password" oninput="fetch(\'/login-seen?ok=\'+(this.value===\'synthetic-fixture-password\'))"><input type="submit" value="Sign in"></form>');return}
        if(u.pathname==='/submit'&&req.method==='POST'){
            submissions++
            let body='';req.on('data',chunk=>{body+=chunk});req.on('end',()=>{
                const data=new URLSearchParams(body)
                const valid=data.get('username')==='synthetic-fixture-user'&&data.get('password')==='synthetic-fixture-password'
                res.setHeader('Content-Type','text/html');res.end(valid?'<h1>Synthetic account signed in</h1>':'<h1>Rejected</h1>')
            });return
        }
        res.setHeader('Content-Type','text/html; charset=utf-8')
        res.end('<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="margin:0;height:3000px;background:#edf5fb"><h1 style="position:absolute;left:40px;top:10px" onclick="getSelection().selectAllChildren(this)">Browser E2E fixture</h1><button style="position:absolute;left:100px;top:100px;width:200px;height:100px;font-size:24px" onclick="fetch(\'/clicked\')">REAL BUTTON</button><input id="remote-text" aria-label="remote text" style="position:absolute;left:100px;top:250px;width:470px;height:75px;font-size:24px"><label for="remote-text" style="position:absolute;left:100px;top:218px;font:24px system-ui">REMOTE TEXT INPUT</label><output id="echo" style="position:absolute;left:100px;top:350px;font:26px system-ui;color:#163d69"></output><script>const field=document.getElementById("remote-text"),echo=document.getElementById("echo");field.addEventListener("input",()=>{echo.textContent="网页收到："+field.value;fetch("/text?v="+encodeURIComponent(field.value))});field.addEventListener("keydown",e=>{if(e.key==="Enter")fetch("/enter")});</script><input type="password" style="position:absolute;left:100px;top:410px;width:200px;height:60px" oninput="fetch(&quot;/password?v=&quot;+encodeURIComponent(this.value))"><script>addEventListener("scroll",()=>fetch("/scroll?v="+scrollY));field.addEventListener("keydown",e=>{if(e.key==="Enter")setTimeout(()=>{const f=document.createElement("iframe");f.hidden=true;f.addEventListener("load",()=>fetch("/iframe-attached"),{once:true});document.body.appendChild(f)},150)})</script></body></html>')
    })
    return {server,get clicks(){return clicks},get text(){return text},get scroll(){return scroll},get loginSeen(){return loginSeen},get submissions(){return submissions},get password(){return password},get enters(){return enters},get iframesAttached(){return iframesAttached}}
}
async function position(page:Page,task:Task,x:number,y:number){
    const el=page.getByLabel('实际网页画面',{exact:true})
    await expect(el).toHaveAttribute('data-input-ready','true'); const r=await el.boundingBox();expect(r).toBeTruthy()
    const scale=Math.min(r!.width/task.viewport.width,r!.height/task.viewport.height)
    return {x:r!.x+(r!.width-task.viewport.width*scale)/2+x*scale,y:r!.y+(r!.height-task.viewport.height*scale)/2+y*scale}
}
test('one browser profile hosts two tasks with independent tabs until the last stops',async({stack})=>{
    test.setTimeout(150000)
    const profileId=await setupBrowser(stack)
    const f=fixtureServer();await new Promise<void>(resolve=>f.server.listen(0,'127.0.0.1',resolve))
    const origin='http://127.0.0.1:'+(f.server.address() as {port:number}).port
    try{
        await allowOrigin(stack,origin)
        const create=async(url:string)=>payload<{task:{id:string;profileId:string;state:string;tabId:string}}>(stack,'/tasks','POST',{profileId,url,requestId:randomUUID()})
        const a=await create(origin+'/one')
        const b=await create(origin+'/two')
        expect(a.task.id).not.toBe(b.task.id)
        expect(a.task).toMatchObject({profileId,state:'running'})
        expect(b.task).toMatchObject({profileId,state:'running'})
        expect(a.task.tabId).not.toBe(b.task.tabId)
        expect((await stack.request(ROOT+'/tasks/'+a.task.id+'/frame')).ok).toBe(true)
        const stopped=await stack.request(ROOT+'/tasks/'+a.task.id+'/stop','POST',{})
        expect(stopped.ok).toBe(true)
        const tasks=(await payload<{tasks:{id:string;state:string}[]}>(stack,'/tasks')).tasks
        expect(tasks.find(t=>t.id===b.task.id)?.state).toBe('running')
        expect((await stack.request(ROOT+'/tasks/'+b.task.id+'/frame')).ok).toBe(true)
        expect((await stack.request(ROOT+'/tasks/'+b.task.id+'/stop','POST',{})).ok).toBe(true)
    }finally{await new Promise<void>(resolve=>{f.server.close(()=>resolve());f.server.closeAllConnections()})}
})
test('sensitive input dialog closes for every completed request outcome without a result dialog',async({page,stack})=>{
    test.setTimeout(150000)
    await payload(stack,'/profiles','POST',{name:'Synthetic form profile'})
    const enable=await stack.request('/api/credential-protection/operation','POST',{action:'enable',confirmed:true,password:'synthetic-encryption-only-test'})
    expect(enable.status).toBe(202)
    await expect.poll(async()=>{try{const r=await stack.request('/api/credential-protection/status');return r.ok&&(await r.json()).payload.state==='enabled'}catch{return false}},{timeout:90000}).toBe(true)
    await payload(stack,'/settings','PUT',{trust:'trusted-host',acknowledgeRisk:true,modelEnabled:false})
    await stack.open(page,'/extensions?tab=installed')
    await page.getByPlaceholder(/Search installed extensions/).fill('browser')
    const panel=await openSettings(page)
    await panel.getByRole('button',{name:'网站账号',exact:true}).click()
    const submitUrl=/\/sensitive-forms\/account(?:%3A|:)new\/submit(?:\?|$)/i
    for(const outcome of ['success','keep-open','http-error','disconnect'] as const){
        let submissions=0
        await page.route(submitUrl,async route=>{
            submissions++
            if(outcome==='disconnect')return route.abort()
            if(outcome==='http-error')return route.fulfill({status:409,json:{ok:false}})
            return route.fulfill({status:200,json:{ok:true,payload:{close:outcome==='success',message:'Synthetic result'}}})
        })
        try{
            await panel.getByRole('button',{name:'添加账号'}).click()
            const modal=page.getByTestId('sensitive-form')
            await expect(modal.locator('input[name=password]')).toBeVisible()
            await modal.locator('input[name=origin]').fill('https://fixture.invalid')
            await modal.locator('input[name=label]').fill('Synthetic only')
            await modal.locator('input[name=username]').fill('synthetic-user')
            await modal.locator('input[name=password]').fill('synthetic-password')
            await modal.locator('input[name=auto]').uncheck()
            await modal.getByRole('button',{name:'保存',exact:true}).click()
            await expect(modal).toHaveCount(0)
            expect(submissions).toBe(1)
            await expect(page.getByText('Synthetic result',{exact:true})).toHaveCount(0)
            if(outcome==='http-error'||outcome==='disconnect')await expect(page.getByText('操作未确认，输入已清空。请检查当前状态，不能自动重试。',{exact:true}).first()).toBeVisible()
        }finally{await page.unroute(submitUrl)}
    }
})

test('browser settings, real viewport input, lease release and mobile rotation',async({page,stack},info)=>{
    test.setTimeout(150000)
    await setupBrowser(stack)
    const f=fixtureServer()
    await new Promise<void>(resolve=>f.server.listen(0,'127.0.0.1',resolve))
    const port=(f.server.address() as {port:number}).port;const url='http://127.0.0.1:'+port
    try{
        await allowOrigin(stack,url)
        // Isolate only the system clipboard boundary; both remote clipboard commands use the real host and Chromium.
        await page.addInitScript(()=>{let value='';Object.defineProperty(navigator,'clipboard',{get:()=>({readText:async()=>value,writeText:async(text:string)=>{value=text},write:async(items:ClipboardItem[])=>{value=await (await items[0]!.getType('text/plain')).text()}})})})
        await stack.open(page,'/extensions?tab=installed')
        await page.getByPlaceholder(/Search installed extensions/).fill('browser')
        const panel=await openSettings(page)
        await expect(panel.getByRole('button',{name:'新建浏览器'})).toBeEnabled()
        await panel.getByRole('button',{name:'新建浏览器'}).click()
        await panel.getByPlaceholder('网页地址（可选）').fill(url)
        const created=page.waitForResponse(r=>new URL(r.url()).pathname===ROOT+'/tasks'&&r.request().method()==='POST',{timeout:65000})
        await panel.getByRole('button',{name:'新建',exact:true}).click()
        const createReply=await created
        const diagnostics=(await payload<{tasks:Task[]}>(stack,'/tasks')).tasks.map(t=>({state:t.state,startStage:t.startStage}))
        expect(createReply.ok(),'launch stage '+JSON.stringify(diagnostics)+' HTTP '+createReply.status()).toBe(true)
        let task:Task|undefined
        await expect.poll(async()=>{task=(await payload<{tasks:Task[]}>(stack,'/tasks')).tasks.find(t=>t.state==='running'||t.state==='idle');return !!task},{timeout:15000}).toBe(true)
        expect(task).toBeTruthy()
        await expect(panel.getByRole('button',{name:'打开浏览器'})).toBeEnabled()
        await expect(panel.locator('img')).toBeVisible({timeout:15000});await page.screenshot({path:info.outputPath('browser-tasks.png'),fullPage:true})
        await panel.getByRole('button',{name:'打开浏览器'}).click()
        const viewer=page.getByTestId('browser-viewer');await expect(viewer).toBeVisible()
        await page.evaluate(()=>{const observed:{type:string;ready:string|null;inSurface:boolean;point?:number[];rect?:number[];pointerType?:string;touchCount?:number}[]=[];(window as unknown as {browserInputEvents:typeof observed}).browserInputEvents=observed;for(const type of ['pointerdown','pointerup','pointercancel','touchstart','touchend','touchcancel','wheel'])document.addEventListener(type,e=>{const target=e.target instanceof Element?e.target.closest('[data-input-ready]'):null;const evt=e as PointerEvent|TouchEvent;const touch='changedTouches' in evt?evt.changedTouches[0]:undefined;const point=touch?[touch.clientX,touch.clientY]:evt instanceof PointerEvent?[evt.clientX,evt.clientY]:undefined;const r=target?.getBoundingClientRect();observed.push({type:e.type,ready:target?.getAttribute('data-input-ready')??null,inSurface:!!target,point,rect:r?[r.x,r.y,r.width,r.height]:undefined,pointerType:evt instanceof PointerEvent?evt.pointerType:undefined,touchCount:'touches' in evt?evt.touches.length:undefined})},{capture:true})})
        await expect(viewer.getByTestId('browser-viewer-status')).toHaveText('正在观看')
        await expect(viewer.locator('.browser-viewer-header')).toBeVisible()
        await expect(page.locator('.full-viewport-modal > .modal-heading')).toBeHidden()
        // Only simulate the rendering readiness marker. The actual installed
        // extension, host close action, underlying browser and reopen are real.
        const fullHost=page.locator('.full-viewport-modal > .modal-content > [data-seed-ext-host]')
        const hostHeading=page.locator('.full-viewport-modal > .modal-heading')
        await expect(fullHost).toHaveAttribute('data-seed-ext-ready','true')
        await fullHost.evaluate(el=>el.removeAttribute('data-seed-ext-ready'))
        await expect(hostHeading).toBeVisible()
        await hostHeading.getByRole('button').click()
        await expect(viewer).toHaveCount(0)
        await panel.getByRole('button',{name:'打开浏览器'}).click()
        await expect(viewer).toBeVisible()
        await expect(fullHost).toHaveAttribute('data-seed-ext-ready','true')
        await expect(hostHeading).toBeHidden()
        await page.screenshot({path:info.outputPath('browser-watching.png'),fullPage:true})
        await expect(viewer.getByRole('button',{name:'键盘',exact:true})).toHaveCount(0)
        await expect(viewer.getByLabel('地址',{exact:true})).toBeDisabled()
        await viewer.getByRole('button',{name:'获取控制权',exact:true}).click()
        await expect(viewer.getByRole('button',{name:'交还控制权',exact:true})).toBeVisible()
        await expect(viewer.getByRole('button',{name:'复制选中文字'})).toHaveCount(0)
        await expect(viewer.locator('img')).toBeVisible({timeout:35000})
        const tabs=viewer.getByLabel('浏览器标签页',{exact:true})
        // Tab title and close button must be visible by default, without clicking.
        await expect(tabs.locator('.tab-label')).toBeVisible()
        await expect(tabs.locator('.tab-label')).not.toBeEmpty()
        await expect(tabs.getByRole('button',{name:'关闭标签页'})).toBeVisible()
        await viewer.getByRole('button',{name:'新建标签页'}).click()
        await expect(viewer.getByTestId('browser-start-page')).toContainText('Browser E2E')
        // Typed without a scheme, like a real address bar.
        await viewer.getByLabel('地址',{exact:true}).fill(url.replace('http://','')+'/second')
        await viewer.getByRole('button',{name:'前往'}).click()
        await expect(viewer.getByTestId('browser-start-page')).toHaveCount(0)
        await expect(viewer.getByLabel('地址',{exact:true})).toHaveValue(url+'/second')
        await tabs.getByRole('button',{name:'关闭标签页'}).last().click()
        await expect(tabs.getByRole('button',{name:'关闭标签页'})).toHaveCount(1)
        // A phone-sized controller renders the page for a phone; the desktop keeps 1280×800. The tab strip stays a single row.
        await expect.poll(async()=>(await payload<{tasks:Task[]}>(stack,'/tasks')).tasks.find(t=>t.id===task!.id)?.viewport.width).toBe(info.project.name==='mobile'?412:1280)
        expect((await viewer.locator('.tab').first().boundingBox())!.height).toBeLessThan(40)
        task=(await payload<{tasks:Task[]}>(stack,'/tasks')).tasks.find(t=>t.id===task!.id)!
        const mobile=info.project.name==='mobile'
        const surface=viewer.getByLabel('实际网页画面',{exact:true})
        await expect(surface).toHaveAttribute('data-input-ready','true')
        if(mobile)await surface.evaluate(el=>{
            const img=el.querySelector('img')!
            el.setAttribute('data-frames','0')
            img.addEventListener('load',()=>el.setAttribute('data-frames',String(Number(el.getAttribute('data-frames'))+1)))
            img.addEventListener('error',()=>el.setAttribute('data-frame-gap','image-error'))
            const observer=new MutationObserver(records=>{
                for(const row of records)for(const node of Array.from(row.removedNodes))if(node===img||node.contains(img))el.setAttribute('data-frame-gap','removed')
                if(el.textContent?.includes('等待页面画面'))el.setAttribute('data-frame-gap','placeholder')
            })
            observer.observe(el,{childList:true,subtree:true})
        })
        const point=await position(page,task,180,150)
        if(info.project.name==='mobile')await page.touchscreen.tap(point.x,point.y)
        else await page.mouse.click(point.x,point.y)
        await expect.poll(()=>f.clicks).toBe(1).catch(async err=>{console.error(JSON.stringify({events:await page.evaluate(()=> (window as unknown as {browserInputEvents:unknown}).browserInputEvents),stage:await page.getByLabel('实际网页画面').getAttribute('data-touch-stage')}));throw err})
        const input=await position(page,task,180,280)
        if(info.project.name==='mobile')await page.touchscreen.tap(input.x,input.y)
        else await page.mouse.click(input.x,input.y)
        const textField=viewer.getByLabel('网页直输',{exact:true})
        await expect(textField).toBeFocused()
        await expect(viewer.getByRole('button',{name:'发送',exact:true})).toHaveCount(0)
        await expect(viewer.getByRole('button',{name:'粘贴',exact:true})).toHaveCount(0)
        if(mobile){
            await textField.evaluate(el=>el.addEventListener('blur',()=>el.setAttribute('data-lost-focus','yes')))
            // The soft keyboard can leave less height than width without a physical rotation.
            const stable=task.viewport
            for(const height of [550,370,465]){
                await page.setViewportSize({width:390,height})
                await expect.poll(()=>surface.evaluate(el=>el.clientHeight)).toBeLessThan(height-120)
                const tap=await position(page,task,180,280)
                const done=page.waitForResponse(r=>r.url().endsWith('/input')&&r.request().postDataJSON()?.type==='click')
                await page.touchscreen.tap(tap.x,tap.y);expect((await done).ok()).toBe(true)
                await expect(textField).toBeFocused()
            }
            // Drop one JPEG between real frames. The next good frame must replace it in place.
            const frames=async()=>Number(await surface.getAttribute('data-frames'))
            const failed=page.waitForResponse(r=>r.url().endsWith('/frame')&&r.status()===503)
            await page.route('**/tasks/'+task.id+'/frame',route=>route.fulfill({status:503}),{times:1})
            await failed
            const before=await frames(),start=Date.now()
            await expect.poll(frames,{intervals:[80,100],timeout:5000}).toBeGreaterThanOrEqual(before+6)
            console.log('Mobile: 6 decoded replacements in '+(Date.now()-start)+'ms after dropped JPEG')
            await expect(textField).toBeFocused()
            expect(await textField.getAttribute('data-lost-focus')).toBeNull()
            expect(await surface.getAttribute('data-frame-gap')).toBeNull()
            expect((await payload<{tasks:Task[]}>(stack,'/tasks')).tasks.find(t=>t.id===task!.id)?.viewport).toEqual(stable)
            // A long frame outage keeps the last decoded page and only shows a top notice.
            // The current BrowserFrame deadline is 12.5s, plus the expiry tick and decode margin.
            await page.route('**/tasks/'+task.id+'/frame',route=>route.fulfill({status:503}))
            await expect(surface.getByRole('status')).toContainText('画面更新中断',{timeout:16000})
            await expect(surface.locator('img')).toBeVisible()
            expect(await surface.locator('img').getAttribute('src')).toMatch(/^blob:/)
            await expect(surface).not.toContainText('画面连接中断，正在重试')
            await page.unroute('**/tasks/'+task.id+'/frame')
            await expect(surface.getByRole('status')).toHaveCount(0,{timeout:16000})
            await page.screenshot({path:info.outputPath('browser-keyboard-resized.png')})
        }
        await page.keyboard.type('ab')
        await expect.poll(()=>f.text).toBe('ab')
        await page.keyboard.press('Backspace')
        await expect.poll(()=>f.text).toBe('a')
        const ime=await page.context().newCDPSession(page)
        try{
            let committed=0
            const countText=(request:import('@playwright/test').Request)=>{if(new URL(request.url()).pathname.endsWith('/input')&&request.postDataJSON()?.type==='text')committed++}
            page.on('request',countText)
            try{
                await ime.send('Input.imeSetComposition',{text:'nihao',selectionStart:5,selectionEnd:5})
                await expect(textField).toHaveValue('nihao')
                expect(committed).toBe(0)
                expect(f.text).toBe('a')
                await ime.send('Input.insertText',{text:'你好'})
                await expect.poll(()=>f.text).toBe('a你好')
                await expect(textField).toHaveValue('')
                expect(committed).toBe(1)
            }finally{page.off('request',countText)}
        }finally{await ime.detach()}
        if(mobile){
            await page.setViewportSize({width:390,height:844})
            await expect(textField).toBeFocused()
            expect(await textField.getAttribute('data-lost-focus')).toBeNull()
        }
        // Attaching an unrelated sibling iframe must leave the main document and its focus intact.
        const beforeIframe=(await payload<{tasks:Task[]}>(stack,'/tasks')).tasks.find(t=>t.id===task!.id)!.viewport.epoch
        await page.keyboard.press('Enter')
        await expect.poll(()=>f.enters).toBe(1)
        await expect.poll(()=>f.iframesAttached).toBe(1)
        const nextFrame=await page.waitForResponse(r=>r.url().endsWith('/tasks/'+task!.id+'/frame')&&r.ok())
        expect(Number(nextFrame.headers()['x-browser-viewport-epoch'])).toBe(beforeIframe)
        expect((await payload<{tasks:Task[]}>(stack,'/tasks')).tasks.find(t=>t.id===task!.id)?.viewport.epoch).toBe(beforeIframe)
        await expect(surface).toHaveAttribute('data-input-ready','true')
        await expect(textField).toBeFocused()
        if(mobile)expect(await textField.getAttribute('data-lost-focus')).toBeNull()
        await page.keyboard.press('Control+s')
        await page.keyboard.press('F12')
        await expect(viewer.getByRole('button',{name:'交还控制权',exact:true})).toBeVisible()
        await expect(viewer.getByRole('alert')).toHaveCount(0)
        await viewer.getByRole('button',{name:'键盘',exact:true}).click()
        await expect(textField).toBeFocused()
        await expect(viewer.getByRole('button',{name:'粘贴',exact:true})).toBeVisible()
        await page.evaluate(()=>navigator.clipboard.writeText('剪贴板粘贴'))
        await viewer.getByRole('button',{name:'粘贴',exact:true}).click()
        await expect.poll(()=>f.text).toBe('a你好剪贴板粘贴')
        const address=viewer.getByLabel('地址',{exact:true}),beforeAddress=await address.inputValue()
        await address.focus()
        await page.keyboard.press('End')
        await page.keyboard.type('x')
        await expect(address).toHaveValue(beforeAddress+'x')
        expect(f.text).toBe('a你好剪贴板粘贴')
        await address.fill(beforeAddress)
        const image=viewer.locator('img'),beforeFrame=await image.getAttribute('src')
        await expect.poll(()=>image.evaluate(el=>el instanceof HTMLImageElement&&el.complete&&el.naturalWidth>0?el.src:null)).not.toBe(beforeFrame)
        await page.screenshot({path:info.outputPath('browser-direct-input.png'),fullPage:true})
        const selectionPoint=await position(page,task,150,45)
        if(info.project.name==='mobile')await page.touchscreen.tap(selectionPoint.x,selectionPoint.y)
        else await page.mouse.click(selectionPoint.x,selectionPoint.y)
        await viewer.getByRole('button',{name:'复制选中文字'}).click()
        await expect.poll(()=>page.evaluate(()=>navigator.clipboard.readText())).toBe('Browser E2E fixture')
        await expect(textField).not.toBeFocused()
        if(info.project.name==='mobile'){
            const password=await position(page,task,160,435)
            await page.touchscreen.tap(password.x,password.y)
            await expect(textField).toBeFocused()
            await expect(textField).toHaveAttribute('type','password')
            await expect(viewer.getByText('输入保护中 · 已暂停截图')).toHaveCount(0)
            const beforePasswordFrame=await image.getAttribute('src')
            await expect.poll(()=>image.getAttribute('src')).not.toBe(beforePasswordFrame)
            await expect(textField).toBeFocused()
            await page.keyboard.type('pw')
            await expect.poll(()=>f.password).toBe('pw')
            await expect(textField).toBeFocused()
            await page.keyboard.press('Tab')
            await page.setViewportSize({width:844,height:390})
            await expect(viewer.getByRole('button',{name:'交还控制权',exact:true})).toBeVisible()
            // Rotating re-renders the page for a landscape phone before the next tap.
            await expect.poll(async()=>(await payload<{tasks:Task[]}>(stack,'/tasks')).tasks.find(t=>t.id===task!.id)?.viewport.width).toBe(915)
            task=(await payload<{tasks:Task[]}>(stack,'/tasks')).tasks.find(t=>t.id===task!.id)!
            const rotated=await position(page,task,180,150);await page.touchscreen.tap(rotated.x,rotated.y)
            await expect.poll(()=>f.clicks).toBe(2)
            expect(await surface.getAttribute('data-frame-gap')).toBeNull()
            await page.screenshot({path:info.outputPath('browser-landscape.png'),fullPage:true})
            const swipe=await page.context().newCDPSession(page)
            try{
                const from=await position(page,task,320,300),to=await position(page,task,320,80)
                await swipe.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[from]})
                for(let i=1;i<=12;i++)await swipe.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x:from.x,y:from.y+(to.y-from.y)*i/12}]})
                await swipe.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]})
                await expect.poll(()=>f.scroll).toBeGreaterThan(80)
                await expect(surface).toHaveAttribute('data-input-ready','true')
                expect(await surface.getAttribute('data-frame-gap')).toBeNull()
            }finally{await swipe.detach()}
        }else{
            const scroll=await position(page,task,400,380);await page.mouse.move(scroll.x,scroll.y);await expect(page.getByLabel('实际网页画面')).toHaveAttribute('data-input-ready','true');await page.mouse.wheel(0,450)
            await expect.poll(()=>f.scroll).toBeGreaterThan(0).catch(async err=>{console.error(JSON.stringify({events:await page.evaluate(()=> (window as unknown as {browserInputEvents:unknown}).browserInputEvents),stage:await page.getByLabel('实际网页画面').getAttribute('data-touch-stage')}));throw err})
        }
        await page.screenshot({path:info.outputPath('browser-controlled.png'),fullPage:true})
        await viewer.getByRole('button',{name:'交还控制权',exact:true}).click()
        await expect.poll(async()=>(await payload<{tasks:Task[]}>(stack,'/tasks')).tasks.find(t=>t.id===task!.id)?.control).toBe('human')
        await expect(viewer.getByTestId('browser-viewer-status')).toHaveText('正在观看')
        await expect(viewer.getByRole('button',{name:'获取控制权',exact:true})).toBeVisible()
        await expect(viewer.getByRole('button',{name:'键盘',exact:true})).toHaveCount(0)
        await payload(stack,'/tasks/'+task.id+'/stop','POST',{requestId:randomUUID(),generation:task.generation})
        await expect(viewer).not.toBeVisible({timeout:25000})
    }finally{await new Promise<void>(resolve=>{f.server.close(()=>resolve());f.server.closeAllConnections()})}
})

for(const auto of [false,true])test(auto?'real saved automatic login resumes the model and submits once':'real native parked login card opens fixed trusted host prompt and submits once after confirmation',async({page,stack,isMobile},info)=>{
    test.setTimeout(180000)
    const profileId=await setupBrowser(stack)
    const f=fixtureServer(auto);await new Promise<void>(resolve=>f.server.listen(0,'127.0.0.1',resolve))
    const origin='http://127.0.0.1:'+(f.server.address() as {port:number}).port
    try{
        const enable=await stack.request('/api/credential-protection/operation','POST',{action:'enable',confirmed:true,password:'synthetic-encryption-only-test'})
        expect(enable.status).toBe(202)
        await expect.poll(async()=>{try{const r=await stack.request('/api/credential-protection/status');return r.ok&&(await r.json()).payload.state==='enabled'}catch{return false}},{timeout:90000}).toBe(true)
        await payload(stack,'/settings','PUT',{trust:'trusted-host',acknowledgeRisk:true,modelEnabled:true,modelCredentials:true})
        await allowOrigin(stack,origin)
        if(auto)await payload(stack,'/accounts','POST',{profileId,origin,username:'synthetic-fixture-user',password:'synthetic-fixture-password',auto:true})
        await stack.open(page)
        const sidebar=page.locator('[aria-label="Open sidebar"]:visible')
        if(await sidebar.count())await sidebar.click()
        await page.getByRole('button',{name:'New Chat',exact:true}).click()
        const composer=page.locator('textarea:visible:not([readonly])')
        await expect(composer).toBeEditable()
        // Real pre-existing session attachment. Browser tool marks this very session sensitive.
        const png=readFileSync(join(stack.workspaceDir,'docs','tiny.png'))
        await page.locator('input[type=file][multiple]').setInputFiles({name:'browser-sensitive-fixture.png',mimeType:'image/png',buffer:png})
        await composer.fill('E2E prior attached image')
        if(isMobile)await composer.locator('..').locator('button.btn-primary').click()
        else await composer.press('Control+Enter')
        await expect(page).toHaveURL(/\/chat\/[^/?]+/)
        const sessionId=decodeURIComponent(new URL(page.url()).pathname.split('/chat/')[1]!)
        await expect(page.locator('p').filter({hasText:/^E2E reply: E2E prior attached image/})).toBeVisible()
        // Ordinary chat may use a direct asset URL. Check the actual attachment decoded.
        const priorAttachment=page.locator('.chat-end [class~="group/att"] img')
        await expect(priorAttachment).toBeVisible()
        await expect.poll(()=>priorAttachment.evaluate(el=>el instanceof HTMLImageElement&&el.complete&&el.naturalWidth>0)).toBe(true)
        const before=await stack.request('/api/chat/'+encodeURIComponent(sessionId)+'/messages')
        expect(before.ok).toBe(true)
        const history=(await before.json()).payload.messages as {role:string;content:unknown}[]
        const imageUrl=history.flatMap(m=>Array.isArray(m.content)?m.content:[]).find(b=>b?.type==='image')?.url as string
        expect(imageUrl).toMatch(/^\/assets\//)
        await composer.fill('E2E BROWSER LOGIN '+profileId+' '+origin+'/login')
        if(isMobile)await composer.locator('..').getByRole('button',{name:'',exact:true}).click()
        else await composer.press('Control+Enter')
        const verify=async()=>{
            await expect(page.getByText('E2E browser login verified',{exact:true})).toBeVisible({timeout:60000})
            if(auto)await expect(page.getByTestId('browser-login-card')).toHaveCount(0)
            else await expect(page.getByTestId('browser-login-card')).toContainText('已填入账号和密码')
            expect(f.submissions).toBe(1)
            const history=await stack.request('/api/chat/'+encodeURIComponent(sessionId)+'/messages');expect(history.ok).toBe(true)
            expect(await history.text()).not.toMatch(/synthetic-fixture-(password|user)/)
        }
        if(auto){await verify();return}
        const login=page.getByTestId('browser-login-card')
        await expect(login).toContainText(origin,{timeout:60000})
        await expect(page.getByTestId('browser-task-card')).toHaveCount(1)
        // Durable native pending must recover on a real page reload without inventing a second card.
        await page.reload()
        await expect(login).toContainText(origin,{timeout:30000})
        await expect(page.getByTestId('browser-task-card')).toHaveCount(1)
        // Browser no longer owns chat attachment policy. The ordinary attachment
        // must still display after reload while the login request remains pending.
        await expect(priorAttachment).toBeVisible()
        await expect.poll(()=>priorAttachment.evaluate(el=>el instanceof HTMLImageElement&&el.complete&&el.naturalWidth>0)).toBe(true)
        await page.screenshot({path:info.outputPath('browser-login-card.png'),fullPage:true})
        await login.getByRole('button',{name:'继续',exact:true}).click()
        const modal=page.getByTestId('sensitive-form')
        await expect(modal).toContainText(origin)
        await expect(modal.locator('input[type=password]')).toBeVisible()
        await page.screenshot({path:info.outputPath('browser-trusted-host-form-empty.png'),fullPage:true})
        const autoUse=modal.getByLabel(/自动使用此登录信息/)
        await expect(autoUse).toBeChecked()
        const mode=modal.locator('select[name=mode]')
        const secret=modal.locator('input[name=password]')
        await secret.fill('synthetic-discarded-mode-input')
        await mode.selectOption('once')
        await expect(secret).toHaveValue('synthetic-discarded-mode-input')
        await mode.selectOption('save')
        await expect(secret).toHaveValue('synthetic-discarded-mode-input')
        await modal.getByRole('button',{name:'显示密码'}).click()
        await expect(secret).toHaveAttribute('type','text')
        await modal.getByRole('button',{name:'隐藏密码'}).click()
        await expect(secret).toHaveAttribute('type','password')
        await expect(autoUse).toBeChecked()
        await modal.getByLabel('用户名').fill('synthetic-fixture-user')
        await modal.getByLabel('密码',{exact:true}).fill('synthetic-fixture-password')
        await modal.getByRole('button',{name:'确认填写'}).click()
        await expect.poll(()=>f.loginSeen,{timeout:30000}).toBe(true)
        await expect(modal).toHaveCount(0)
        const accounts=await payload<{accounts:{origin:string;auto:boolean}[]}>(stack,'/accounts')
        expect(accounts.accounts.some(a=>a.origin===origin&&a.auto===true)).toBe(true)
        const requests=await payload<{requests:unknown[]}>(stack,'/login-requests')
        expect(JSON.stringify(requests)).not.toContain('synthetic-fixture-password')
        await expect(page.getByTestId('browser-task-card')).toHaveCount(1)
        await expect(page.locator('body')).not.toContainText('synthetic-fixture-password')
        await verify()
    }finally{await new Promise<void>(resolve=>{f.server.close(()=>resolve());f.server.closeAllConnections()})}
})
