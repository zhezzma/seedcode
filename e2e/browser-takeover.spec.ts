import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { Page } from '@playwright/test'
import { test, expect } from './fixtures'
import type { E2EStack } from './stack'

const ROOT='/api/extensions/browser'
type Task={id:string;profileId:string;generation:string;state:string;control:string;holdsControl:boolean;hasControlLease:boolean}
type Profiles={profiles:{id:string;name:string;path:string}[];defaultProfileId?:string}

async function payload<T>(stack:E2EStack,path:string,method='GET',body?:unknown):Promise<T>{
    const r=await stack.request(ROOT+path,method,body)
    expect(r.ok,method+' '+path+' HTTP '+r.status).toBe(true)
    return (await r.json()).payload as T
}
async function setupVendorAndDefault(stack:E2EStack){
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
    await payload(stack,'/settings','PUT',{driver:'system',executablePath,modelEnabled:false,trust:'manual-only'})
    await payload(stack,'/vendor/install','POST')
    const profiles=await payload<Profiles>(stack,'/profiles')
    expect(profiles.defaultProfileId).toBeTruthy()
    return profiles.profiles.find(p=>p.id===profiles.defaultProfileId)!
}
async function openBrowserSettings(page:Page){
    await page.getByPlaceholder(/Search installed extensions/).fill('browser')
    const card=page.locator('.card').filter({has:page.getByRole('heading',{name:/^(Browser|浏览器)$/i})})
    await card.getByTitle('Settings',{exact:true}).click()
    const panel=page.getByTestId('browser-settings')
    await expect(panel).toBeVisible()
    return panel
}

test('takeover survives viewer close/reopen on same device, rotates after reload, and reports 409 to another device',async({page,stack,browser})=>{
    test.setTimeout(180000)
    const def=await setupVendorAndDefault(stack)
    const started=await payload<{task:Task}>(stack,'/tasks','POST',{profileId:def.id,requestId:randomUUID()})
    const task=started.task
    expect(task.state).toBe('running')

    await stack.open(page,'/extensions?tab=installed')
    const panel=await openBrowserSettings(page)
    const row=panel.getByTestId('browser-task-row-'+task.id)
    await expect(row.getByRole('button',{name:'打开浏览器'})).toBeEnabled()

    // 1. Open viewer -> take over -> verify active control state
    await row.getByRole('button',{name:'打开浏览器'}).click()
    const viewer=page.getByTestId('browser-viewer')
    await expect(viewer).toBeVisible()
    await viewer.getByRole('button',{name:'获取控制权',exact:true}).click()
    await expect(viewer.getByRole('button',{name:'交还控制权',exact:true})).toBeVisible()
    await expect(viewer.getByTestId('browser-viewer-status')).toHaveText('你已接管')
    await expect.poll(async()=>(await payload<{tasks:Task[]}>(stack,'/tasks')).tasks.find(t=>t.id===task.id)).toMatchObject({holdsControl:true,hasControlLease:true})

    // 2. Close viewer modal without releasing -> re-enter within 30s -> should directly restore 交还 / 已接管
    await viewer.getByRole('button',{name:'关闭浏览器查看'}).click()
    await expect(viewer).not.toBeVisible()
    await row.getByRole('button',{name:'打开浏览器'}).click()
    await expect(viewer).toBeVisible()
    await expect(viewer.getByRole('button',{name:'交还控制权',exact:true})).toBeVisible({timeout:15000})
    await expect(viewer.getByTestId('browser-viewer-status')).toHaveText('你已接管')
    await expect(viewer.getByRole('alert')).toHaveCount(0)

    // 3. Explicitly release -> close -> re-enter -> must NOT auto-takeover
    await viewer.getByRole('button',{name:'交还控制权',exact:true}).click()
    await expect(viewer.getByRole('button',{name:'获取控制权',exact:true})).toBeVisible()
    await expect.poll(async()=>(await payload<{tasks:Task[]}>(stack,'/tasks')).tasks.find(t=>t.id===task.id)).toMatchObject({control:'human',holdsControl:false,hasControlLease:false})
    await viewer.getByRole('button',{name:'关闭浏览器查看'}).click()
    await expect(viewer).not.toBeVisible()
    await row.getByRole('button',{name:'打开浏览器'}).click()
    await expect(viewer).toBeVisible()
    await expect(viewer.getByRole('button',{name:'获取控制权',exact:true})).toBeVisible()

    // 4. Take over again and close viewer so owner holds server lease within 30s
    await viewer.getByRole('button',{name:'获取控制权',exact:true}).click()
    await expect(viewer.getByRole('button',{name:'交还控制权',exact:true})).toBeVisible()
    await viewer.getByRole('button',{name:'关闭浏览器查看'}).click()
    await expect(viewer).not.toBeVisible()

    // 5. Another paired device enters -> must NOT auto-takeover, clicking 接管 shows explicit 409 message
    const made=await stack.request('/api/devices/pairing','POST',{})
    expect(made.ok).toBe(true)
    const code=(await made.json()).payload.code as string
    const redeemed=await stack.request('/api/devices/redeem','POST',{code,label:'Second browser device'})
    expect(redeemed.ok).toBe(true)
    const pair=(await redeemed.json()).payload as {token:string;device:{id:string}}
    await payload(stack,'/device-grants','POST',{deviceId:pair.device.id,scope:{taskId:task.id},permissions:['viewer','control'],expiresAt:Date.now()+300000})

    const peerContext=await browser.newContext({viewport:{width:390,height:844}})
    try{
        await stack.guardContext(peerContext)
        const peer=await peerContext.newPage()
        await peer.addInitScript(({base,token,agentId})=>{
            if(location.origin===base){
                const profile={id:'paired-takeover',type:'remote',name:'Paired device',apiBaseUrl:base,token,lastNewSessionAgentId:agentId}
                localStorage.setItem('openclaw_config',JSON.stringify({gateways:[profile],activeGatewayId:profile.id,apiBaseUrl:base,token,language:'en'}))
            }
        },{base:stack.baseUrl,token:pair.token,agentId:stack.agentId})
        await peer.goto(stack.baseUrl+'/extensions?tab=installed')
        const peerPanel=await openBrowserSettings(peer)
        const peerRow=peerPanel.getByTestId('browser-task-row-'+task.id)
        await expect(peerRow.getByRole('button',{name:'打开浏览器'})).toBeEnabled({timeout:15000})
        await peerRow.getByRole('button',{name:'打开浏览器'}).click()
        const peerViewer=peer.getByTestId('browser-viewer')
        await expect(peerViewer).toBeVisible()
        await expect(peerViewer.getByRole('button',{name:'获取控制权',exact:true})).toBeVisible()
        await expect(peerViewer.getByRole('button',{name:'交还控制权',exact:true})).toHaveCount(0)
        await expect(peerViewer.getByTestId('browser-viewer-status')).toHaveText('已被其他设备接管')

        const denied=peer.waitForResponse(r=>new URL(r.url()).pathname===ROOT+'/tasks/'+encodeURIComponent(task.id)+'/takeover'&&r.request().method()==='POST')
        await peerViewer.getByRole('button',{name:'获取控制权',exact:true}).click()
        expect((await denied).status()).toBe(409)
        await expect(peerViewer.getByRole('alert')).toContainText('该浏览器已被其他设备接管')
    }finally{await peerContext.close()}

    // 6. Owner reloads page (ctx.shared cleared) within 30s -> manual click 接管 succeeds via same-principal lease rotation
    await page.reload()
    const reloadedPanel=await openBrowserSettings(page)
    const reloadedRow=reloadedPanel.getByTestId('browser-task-row-'+task.id)
    await expect(reloadedRow.getByRole('button',{name:'打开浏览器'})).toBeEnabled()
    await reloadedRow.getByRole('button',{name:'打开浏览器'}).click()
    await expect(viewer).toBeVisible()
    await expect(viewer.getByRole('button',{name:'获取控制权',exact:true})).toBeVisible()
    const reacquired=page.waitForResponse(r=>new URL(r.url()).pathname===ROOT+'/tasks/'+encodeURIComponent(task.id)+'/takeover'&&r.request().method()==='POST')
    await viewer.getByRole('button',{name:'获取控制权',exact:true}).click()
    expect((await reacquired).status()).toBe(200)
    await expect(viewer.getByRole('button',{name:'交还控制权',exact:true})).toBeVisible()
    await expect(viewer.getByTestId('browser-viewer-status')).toHaveText('你已接管')

    await payload(stack,'/tasks/'+encodeURIComponent(task.id)+'/stop','POST',{})
})
