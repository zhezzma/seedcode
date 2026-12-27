import { createServer } from 'node:http'
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { Page } from '@playwright/test'
import { test, expect } from './fixtures'
import type { E2EStack } from './stack'

const ROOT='/api/extensions/browser'
type Task={id:string;profileId:string;generation:string;state:string;control:string;tabs:{id:string;url?:string;title?:string}[]}
type Profile={id:string;name:string;path:string}
type Profiles={profiles:Profile[];defaultProfileId?:string}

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
async function allowOrigin(stack:E2EStack,origin:string){
    const preview=await payload<{origin:string;addresses:string[]}>(stack,'/internal-origin-grants/preview','POST',{origin})
    await payload(stack,'/internal-origin-grants','POST',{origin:preview.origin,expectedAddresses:preview.addresses,scope:{all:true},expiresAt:Date.now()+300000})
}
async function openBrowserSettings(page:Page,stack:E2EStack){
    await stack.open(page,'/extensions?tab=installed')
    await page.getByPlaceholder(/Search installed extensions/).fill('browser')
    const card=page.locator('.card').filter({has:page.getByRole('heading',{name:/^(Browser|浏览器)$/i})})
    await card.getByTitle('Settings',{exact:true}).click()
    const panel=page.getByTestId('browser-settings')
    await expect(panel).toBeVisible()
    return panel
}

test('non-default profile can be deleted after stopping active task while default profile stays protected',async({page,stack})=>{
    test.setTimeout(180000)
    const def=await setupVendorAndDefault(stack)
    const created=await payload<{profile:Profile}>(stack,'/profiles','POST',{name:'Temp Work'})
    const extra=created.profile
    expect(existsSync(join(extra.path,'.seed-browser-profile.json'))).toBe(true)

    // Default profile is refused by backend
    const delDef=await stack.request(ROOT+'/profiles/'+encodeURIComponent(def.id),'DELETE')
    expect(delDef.status).toBe(409)

    // Active task blocks deletion of extra profile
    const started=await payload<{task:Task}>(stack,'/tasks','POST',{profileId:extra.id,requestId:randomUUID()})
    expect(started.task.state).toBe('running')
    const delBusy=await stack.request(ROOT+'/profiles/'+encodeURIComponent(extra.id),'DELETE')
    expect(delBusy.status).toBe(409)

    // Stop task then delete through settings UI
    await payload(stack,'/tasks/'+encodeURIComponent(started.task.id)+'/stop','POST',{})
    const panel=await openBrowserSettings(page,stack)
    await panel.getByRole('button',{name:'设置',exact:true}).click()
    const defRow=panel.getByTestId('browser-profile-row-'+def.id)
    await expect(defRow.getByRole('button',{name:'删除'})).toBeDisabled()
    const extraRow=panel.getByTestId('browser-profile-row-'+extra.id)
    await expect(extraRow.getByRole('button',{name:'删除'})).toBeEnabled()
    await extraRow.getByRole('button',{name:'删除'}).click()
    await page.locator('.modal-action button.btn-error').click()
    await expect(extraRow).not.toBeVisible()
    expect(existsSync(extra.path)).toBe(false)

    // Opening deleted profile returns 404
    const openDeleted=await stack.request(ROOT+'/tasks','POST',{profileId:extra.id,requestId:randomUUID()})
    expect(openDeleted.status).toBe(404)
})

test('login cookie persists across close/reopen and host restart and remains isolated across profiles',async({stack})=>{
    test.setTimeout(210000)
    const profileA=await setupVendorAndDefault(stack)
    const profileB=(await payload<{profile:Profile}>(stack,'/profiles','POST',{name:'Isolated B'})).profile
    const seenCookies:string[]=[]
    const fixture=createServer((req,res)=>{
        const cookie=req.headers.cookie||''
        if(req.url==='/login'){
            res.setHeader('Set-Cookie','seed_auth=e2e-logged-in; Path=/; Max-Age=3600; HttpOnly')
            res.setHeader('Content-Type','text/html; charset=utf-8')
            res.end('<!doctype html><title>LOGIN_SET</title><h1>Login Cookie Set</h1>')
            return
        }
        seenCookies.push(cookie)
        const loggedIn=cookie.includes('seed_auth=e2e-logged-in')
        res.setHeader('Content-Type','text/html; charset=utf-8')
        res.end(`<!doctype html><title>${loggedIn?'AUTH_OK':'AUTH_NONE'}</title><h1>${loggedIn?'AUTH_OK':'AUTH_NONE'}</h1>`)
    })
    await new Promise<void>(r=>fixture.listen(0,'127.0.0.1',r))
    const origin='http://127.0.0.1:'+(fixture.address() as {port:number}).port
    try{
        await allowOrigin(stack,origin)

        // 1. Login in Profile A (sets persistent cookie)
        const t1=(await payload<{task:Task}>(stack,'/tasks','POST',{profileId:profileA.id,url:origin+'/login',requestId:randomUUID()})).task
        expect(t1.tabs.some(t=>t.title==='LOGIN_SET')).toBe(true)
        await payload(stack,'/tasks/'+encodeURIComponent(t1.id)+'/stop','POST',{})

        // 2. Reopen Profile A after close -> cookie persists
        const t2=(await payload<{task:Task}>(stack,'/tasks','POST',{profileId:profileA.id,url:origin+'/status',requestId:randomUUID()})).task
        expect(t2.tabs.some(t=>t.title==='AUTH_OK')).toBe(true)
        await payload(stack,'/tasks/'+encodeURIComponent(t2.id)+'/stop','POST',{})

        // 3. Restart host service -> reopen Profile A -> cookie still persists
        await stack.restart()
        const t3=(await payload<{task:Task}>(stack,'/tasks','POST',{profileId:profileA.id,url:origin+'/status',requestId:randomUUID()})).task
        expect(t3.tabs.some(t=>t.title==='AUTH_OK')).toBe(true)
        await payload(stack,'/tasks/'+encodeURIComponent(t3.id)+'/stop','POST',{})

        // 4. Open Profile B -> strictly isolated (no cookie from Profile A)
        const t4=(await payload<{task:Task}>(stack,'/tasks','POST',{profileId:profileB.id,url:origin+'/status',requestId:randomUUID()})).task
        expect(t4.tabs.some(t=>t.title==='AUTH_NONE')).toBe(true)
        await payload(stack,'/tasks/'+encodeURIComponent(t4.id)+'/stop','POST',{})
        expect(seenCookies.some(c=>c.includes('seed_auth=e2e-logged-in'))).toBe(true)
    }finally{
        await new Promise<void>(r=>{fixture.close(()=>r());fixture.closeAllConnections()})
    }
})
