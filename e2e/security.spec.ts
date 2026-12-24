import type { Page } from '@playwright/test'
import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { test, expect } from './fixtures'

const DEVICE_TITLE = /^(设备|Devices)$/
const CREDENTIAL_TITLE = /^(凭据加密|Credential encryption)$/
const GENERATE = /^(生成配对码|生成邀请码|生成代码|Generate code)$/
const ENABLE = /^(启用加密|Enable encryption)$/
const CHANGE = /^(修改加密密码|Change encryption password)$/
const CLOSE = /^(关闭|Close)$/
const REFRESH = /^(刷新|Refresh)$/
const OLD_PASSWORD = 'e2e synthetic password one'
const NEW_PASSWORD = 'e2e synthetic password two'

async function openSettings(page:Page,baseUrl:string) {
    await page.goto(baseUrl+'/settings')
    await expect(page.getByRole('button',{name:CREDENTIAL_TITLE})).toBeVisible({timeout:30_000})
}
async function openCredentials(page:Page) {
    await page.getByRole('button',{name:CREDENTIAL_TITLE}).click()
    return page.locator('dialog[open]').filter({has:page.getByRole('heading',{name:CREDENTIAL_TITLE})})
}
async function openDevices(page:Page) {
    await page.getByRole('button',{name:DEVICE_TITLE}).click()
    return page.locator('dialog[open]').filter({has:page.getByRole('heading',{name:DEVICE_TITLE})})
}
async function fillEnable(dialog:ReturnType<Page['locator']>, password:string) {
    await dialog.getByRole('button',{name:ENABLE}).click()
    const inputs=dialog.locator('input[type=password]')
    await expect(inputs).toHaveCount(2)
    await inputs.nth(0).fill(password)
    await inputs.nth(1).fill(password)
    await dialog.locator('input[type=checkbox]').check()
}
async function fillChange(dialog:ReturnType<Page['locator']>,oldPassword:string,newPassword:string) {
    await dialog.getByRole('button',{name:CHANGE}).click()
    const inputs=dialog.locator('input[type=password]')
    await expect(inputs).toHaveCount(3)
    await inputs.nth(0).fill(oldPassword)
    await inputs.nth(1).fill(newPassword)
    await inputs.nth(2).fill(newPassword)
    await dialog.locator('input[type=checkbox]').check()
}

test('owner pairs a real isolated browser device, observes consumption and revokes it',async({page,browser,stack})=>{
    await stack.open(page)
    await openSettings(page,stack.baseUrl)
    const owner=await openDevices(page)
    // The generate button is the only primary action before a code exists.
    const generate=owner.locator('button.btn-primary')
    await expect(generate).toBeEnabled({timeout:20_000})
    await generate.click()
    const codeNode=owner.locator('code')
    await expect(codeNode).toHaveText(/^[A-Za-z0-9_-]{43}$/)
    const code=(await codeNode.textContent())!
    const viewport=page.viewportSize()??{width:900,height:800}
    const second=await browser.newContext({viewport,isMobile:viewport.width<500,hasTouch:viewport.width<500,serviceWorkers:'block'})
    await stack.guardContext(second)
    try {
        const devicePage=await second.newPage()
        const redeemed=devicePage.waitForResponse(response=>new URL(response.url()).pathname==='/api/devices/redeem' && response.request().method()==='POST')
        await devicePage.goto(stack.baseUrl+'/#pair='+encodeURIComponent(code))
        const response=await redeemed
        expect(response.ok()).toBeTruthy()
        const result=await response.json() as {ok:boolean;payload:{token:string;device:{id:string;label:string}}}
        expect(result.ok).toBeTruthy()
        expect(result.payload.device.id).toBeTruthy()
        await expect(codeNode).toHaveCount(0,{timeout:15_000})
        const deviceRow=owner.locator('div.divide-y > div').filter({hasText:result.payload.device.label})
        await expect(deviceRow).toBeVisible()
        // Actual API rejects use of the consumed one-time code.
        const reuse=await stack.request('/api/devices/redeem','POST',{code,label:'repeat browser'})
        expect(reuse.status).toBe(401)

        await openSettings(devicePage,stack.baseUrl)
        const pairedPanel=await openCredentials(devicePage)
        await expect(pairedPanel).toContainText(/需要服务器所有者身份|Only the server owner/)
        await expect(pairedPanel.getByRole('button',{name:ENABLE})).toHaveCount(0)
        await expect(pairedPanel.locator('[aria-controls=credential-protection-files]')).toHaveCount(0)
        const forbidden=await devicePage.evaluate(async({base,token,password})=>{
            const r=await fetch(base+'/api/credential-protection/operation',{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify({action:'enable',confirmed:true,password})})
            return r.status
        },{base:stack.baseUrl,token:result.payload.token,password:OLD_PASSWORD})
        expect(forbidden).toBe(403)
        await pairedPanel.getByRole('button',{name:CLOSE}).click()

        // Revoke through the actual owner settings confirmation.
        await deviceRow.locator('button.btn-error').click()
        const confirm=page.locator('dialog[open]').filter({has:page.locator('h3',{hasText:/^(撤销|撤销授权|Revoke)$/})})
        await confirm.locator('.modal-action button.btn-error').click()
        await expect(deviceRow.locator('span.badge')).toContainText(/已撤销|已撤销授权|Revoked/,{timeout:15_000})
        await expect.poll(()=>devicePage.evaluate(async({base,token})=>{
            return (await fetch(base+'/api/auth/session',{headers:{Authorization:'Bearer '+token}})).status
        },{base:stack.baseUrl,token:result.payload.token}),{timeout:15_000}).toBe(401)
    }finally{await second.close()}
})

test('credential settings inventory, server restart, wrong password and real password change',async({page,stack})=>{
    test.setTimeout(180_000)
    await stack.open(page)
    await openSettings(page,stack.baseUrl)
    async function status(){
        const r=await stack.request('/api/credential-protection/status')
        if(!r.ok)throw Error('Credential status unavailable')
        return (await r.json()).payload as {state:string;busy:boolean;canManage:boolean;bootId:string;revision:string;files?:Array<{path:string;scope:string}>}
    }
    await expect.poll(async()=>{const s=await status();return s.state==='plaintext'&&s.canManage&&!s.busy},{timeout:20_000}).toBe(true)
    const initial=await status()
    const dialog=await openCredentials(page)
    await expect(dialog.getByRole('button',{name:ENABLE})).toBeEnabled({timeout:15_000})
    await dialog.locator('[aria-controls=credential-protection-files]').click()
    const inventory=dialog.locator('#credential-protection-files')
    await expect(inventory).toBeVisible()
    await expect(inventory.locator('code',{hasText:'auth.json'})).toBeVisible()
    await expect(inventory.locator('code',{hasText:'models.json'})).toBeVisible()
    const paths=await inventory.locator('li code').allTextContents()
    expect(paths).not.toContain('desktop.json')
    expect(paths.every(p=>!p.includes('workspace')&&!p.includes('sessions')&&!p.includes('credential-seal.json'))).toBe(true)
    await fillEnable(dialog,OLD_PASSWORD)
    const accepted=page.waitForResponse(r=>new URL(r.url()).pathname==='/api/credential-protection/operation'&&r.request().method()==='POST')
    await dialog.getByRole('button',{name:ENABLE}).click()
    expect((await accepted).status()).toBe(202)
    // The fixture's supervisor starts the replacement server; UI must verify a new boot.
    await expect(dialog).toContainText(/加密设置已生效|Encryption settings verified/,{timeout:90_000})
    const enabled=await status()
    expect(enabled.state).toBe('enabled')
    expect(enabled.bootId).not.toBe(initial.bootId)
    expect(enabled.revision).not.toBe(initial.revision)
    const markerPath=join(stack.dataDir,'credential-seal.json')
    expect(existsSync(markerPath)).toBe(true)
    const encryptedAuth=JSON.parse(readFileSync(join(stack.dataDir,'auth.json'),'utf8'))
    expect(encryptedAuth.format).toBe('seedagent-credential-v1')
    // A wrong old password must not restart or modify the wrapper.
    const wrapperBefore=readFileSync(markerPath,'utf8')
    await fillChange(dialog,'e2e incorrect password',NEW_PASSWORD)
    const wrong=page.waitForResponse(r=>new URL(r.url()).pathname==='/api/credential-protection/operation'&&r.request().method()==='POST')
    await dialog.getByRole('button',{name:/^(确认修改|Confirm change)$/}).click()
    expect((await wrong).status()).toBe(400)
    await expect(dialog.locator('[role=alert]')).toBeVisible()
    expect(readFileSync(markerPath,'utf8')).toBe(wrapperBefore)
    expect((await status()).bootId).toBe(enabled.bootId)

    await dialog.getByRole('button',{name:REFRESH}).click()
    await expect(dialog.getByRole('button',{name:CHANGE})).toBeEnabled({timeout:15_000})
    await fillChange(dialog,OLD_PASSWORD,NEW_PASSWORD)
    const changed=page.waitForResponse(r=>new URL(r.url()).pathname==='/api/credential-protection/operation'&&r.request().method()==='POST')
    await dialog.getByRole('button',{name:/^(确认修改|Confirm change)$/}).click()
    expect((await changed).status()).toBe(202)
    await expect(dialog).toContainText(/加密设置已生效|Encryption settings verified/,{timeout:90_000})
    const final=await status()
    expect(final.state).toBe('enabled')
    expect(final.bootId).not.toBe(enabled.bootId)
    expect(final.revision).not.toBe(enabled.revision)
    expect(JSON.parse(readFileSync(markerPath,'utf8')).keyFingerprint).toBe(JSON.parse(wrapperBefore).keyFingerprint)
    expect(JSON.parse(readFileSync(join(stack.dataDir,'auth.json'),'utf8')).format).toBe('seedagent-credential-v1')
    await dialog.getByRole('button',{name:CLOSE}).click()
})
