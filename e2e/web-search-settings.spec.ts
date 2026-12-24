import type { Page } from '@playwright/test'
import { expect, test } from './fixtures'
import type { E2EStack } from './stack'

const SETTINGS_ROUTE = '/api/extensions/web-search/settings'
const MARKET_CONFIG_ROUTE = '/api/extensions/market/config'
const key1 = 'synthetic-T-1'
const key2 = 'synthetic-T-2'
const key3 = 'synthetic-K-1'
type Settings = {
    mode: 'tavily' | 'keenable' | 'mixed'
    keenableMode: 'pro' | 'realtime'
    keyCounts: { tavily: number; keenable: number }
    canEdit: boolean
}
const defaultSettings: Settings = { mode: 'tavily', keenableMode: 'pro', keyCounts: { tavily: 0, keenable: 0 }, canEdit: true }
const mixedSettings: Settings = { mode: 'mixed', keenableMode: 'realtime', keyCounts: { tavily: 2, keenable: 1 }, canEdit: true }
const keenableSettings: Settings = { mode: 'keenable', keenableMode: 'realtime', keyCounts: { tavily: 0, keenable: 1 }, canEdit: true }

async function settings(stack: E2EStack) {
    const response = await stack.request(SETTINGS_ROUTE)
    expect(response.ok).toBe(true)
    expect(response.headers.get('cache-control')).toContain('no-store')
    const data = await response.json() as { ok: boolean; payload: Settings }
    expect(data.ok).toBe(true)
    // Response must expose counts, not key strings or even an apiKeys field.
    expect(Object.keys(data.payload).sort()).toEqual(['canEdit', 'keenableMode', 'keyCounts', 'mode'])
    for (const secret of [key1, key2, key3]) expect(JSON.stringify(data)).not.toContain(secret)
    return data.payload
}

async function openSettings(page: Page) {
    const title = page.getByRole('heading', { name: /^(Web Search|网页搜索)$/i })
    const card = page.locator('.card').filter({ has: title })
    await expect(card).toBeVisible()
    await card.getByTitle('Settings', { exact: true }).click()
    const modal = page.locator('.modal-box').filter({ has: page.getByLabel('Search mode', { exact: true }) })
    await expect(modal).toBeVisible()
    return modal
}

test('web-search official settings persist mixed and realtime modes, masks keys, clears one provider and rejects unauthorized access', async ({ page, stack }) => {
    // The installed-extension page also quietly fetches its market index.
    // Configure a deliberately blocked local IP literal through the real
    // owner API so safe-download denies it before DNS or socket activity.
    // Do not contact the public marketplace or either search provider.
    const config = await stack.request(MARKET_CONFIG_ROUTE, 'PUT', {
        extensionHubIndexUrl: 'https://127.0.0.1:1/e2e-index.json',
    })
    expect(config.ok).toBe(true)
    for (const method of ['GET', 'PUT']) {
        const denied = await fetch(stack.baseUrl + SETTINGS_ROUTE, {
            method, redirect: 'error',
            ...(method === 'PUT' ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(mixedSettings) } : {}),
            signal: AbortSignal.timeout(5000),
        })
        expect([401, 403]).toContain(denied.status)
    }
    expect(await settings(stack)).toEqual(defaultSettings)
    const pairing=await stack.request('/api/devices/pairing','POST')
    expect(pairing.ok).toBe(true)
    const {code}=(await pairing.json()).payload
    const redeemed=await stack.request('/api/devices/redeem','POST',{code,label:'E2E web-search device'})
    expect(redeemed.ok).toBe(true)
    const deviceToken=(await redeemed.json()).payload.token as string
    const device=(method:string,body?:unknown)=>fetch(stack.baseUrl+SETTINGS_ROUTE,{
        method,redirect:'error',
        headers:{Authorization:'Bearer '+deviceToken,...(body===undefined?{}:{'Content-Type':'application/json'})},
        ...(body===undefined?{}:{body:JSON.stringify(body)}),signal:AbortSignal.timeout(5000),
    })
    expect((await (await device('GET')).json()).payload).toEqual({...defaultSettings,canEdit:false})
    expect((await device('PUT',{mode:'mixed',keenableMode:'realtime',apiKeys:{tavily:'device-key'}})).status).toBe(403)
    expect(await settings(stack)).toEqual(defaultSettings)

    await stack.open(page, '/extensions?tab=installed')
    await page.getByPlaceholder(/Search installed extensions/).fill('web-search')
    let modal = await openSettings(page)
    let mode = modal.getByLabel('Search mode', { exact: true })
    let keenableMode = modal.getByLabel('Keenable search mode', { exact: true })
    let tavily = modal.locator('#web-search-key-tavily')
    let keenable = modal.locator('#web-search-key-keenable')
    await expect(mode).toHaveValue('tavily')
    await expect(tavily).toHaveAttribute('type', 'password')
    await expect(keenable).toHaveAttribute('type', 'password')
    await mode.selectOption('mixed')
    await keenableMode.selectOption('realtime')
    await tavily.fill(key1 + ':' + key2)
    await keenable.fill(key3)
    const saved = page.waitForResponse(r => new URL(r.url()).pathname === SETTINGS_ROUTE && r.request().method() === 'PUT')
    await modal.getByRole('button', { name: 'Save', exact: true }).click()
    const response = await saved
    expect(response.ok()).toBe(true)
    expect((await response.json()).payload).toEqual(mixedSettings)
    await expect(modal.getByText('Settings saved', { exact: true })).toBeVisible()
    await expect(modal.getByText('2 saved key(s)', { exact: true })).toBeVisible()
    await expect(modal.getByText('1 saved key(s)', { exact: true })).toBeVisible()
    await expect(tavily).toHaveValue('')
    await expect(keenable).toHaveValue('')
    expect(await settings(stack)).toEqual(mixedSettings)

    await modal.getByRole('button', { name: 'Close', exact: true }).click()
    await expect(modal).not.toBeVisible()
    modal = await openSettings(page)
    mode = modal.getByLabel('Search mode', { exact: true })
    keenableMode = modal.getByLabel('Keenable search mode', { exact: true })
    tavily = modal.locator('#web-search-key-tavily')
    keenable = modal.locator('#web-search-key-keenable')
    await expect(mode).toHaveValue('mixed')
    await expect(keenableMode).toHaveValue('realtime')
    await expect(modal.getByText('2 saved key(s)', { exact: true })).toBeVisible()
    await expect(modal.getByText('1 saved key(s)', { exact: true })).toBeVisible()
    await expect(tavily).toHaveValue('')
    await expect(keenable).toHaveValue('')
    await mode.selectOption('keenable')
    await tavily.locator('..').getByRole('button', { name: 'Clear', exact: true }).click()
    await expect(modal.getByText('Will clear on save', { exact: true })).toBeVisible()
    const cleared = page.waitForResponse(r => new URL(r.url()).pathname === SETTINGS_ROUTE && r.request().method() === 'PUT')
    await modal.getByRole('button', { name: 'Save', exact: true }).click()
    const clearedResponse = await cleared
    expect(clearedResponse.ok()).toBe(true)
    expect((await clearedResponse.json()).payload).toEqual(keenableSettings)
    await expect(modal.getByText('Settings saved', { exact: true })).toBeVisible()
    await modal.getByRole('button', { name: 'Close', exact: true }).click()
    await expect(modal).not.toBeVisible()

    modal = await openSettings(page)
    await expect(modal.getByLabel('Search mode', { exact: true })).toHaveValue('keenable')
    await expect(modal.getByLabel('Keenable search mode', { exact: true })).toHaveValue('realtime')
    await expect(modal.getByText('Not configured', { exact: true })).toBeVisible()
    await expect(modal.getByText('1 saved key(s)', { exact: true })).toBeVisible()
    await expect(modal.locator('#web-search-key-tavily')).toHaveValue('')
    await expect(modal.locator('#web-search-key-keenable')).toHaveValue('')
    for (const secret of [key1, key2, key3]) await expect(modal).not.toContainText(secret)
    expect(await settings(stack)).toEqual(keenableSettings)
    // A settings-only workflow must never invoke a model or paid search.
    expect(stack.modelRequests).toBe(0)
    await modal.getByRole('button', { name: 'Close', exact: true }).click()
    const paired=await device('GET')
    expect(paired.ok).toBe(true)
    const pairedData=await paired.json()
    expect(pairedData.payload).toEqual({...keenableSettings,canEdit:false})
    for(const secret of [key1,key2,key3])expect(JSON.stringify(pairedData)).not.toContain(secret)
    expect((await device('PUT',{mode:'tavily',keenableMode:'pro',apiKeys:{keenable:null}})).status).toBe(403)
    // Open the actual settings as the paired device in the same browser profile.
    // The server is isolated; no production gateway or token is modified.
    await page.evaluate(token=>{
        const config=JSON.parse(localStorage.getItem('openclaw_config')!)
        const gateway=config.gateways.find((g:{id:string})=>g.id===config.activeGatewayId)
        if(!gateway)throw Error('Fixture gateway unavailable')
        gateway.token=token
        config.token=token
        localStorage.setItem('openclaw_config',JSON.stringify(config))
    },deviceToken)
    await page.reload()
    await page.getByPlaceholder(/Search installed extensions/).fill('web-search')
    modal=await openSettings(page)
    await expect(modal.getByText('Only the server owner can change search providers and API keys.')).toBeVisible()
    await expect(modal.getByLabel('Search mode',{exact:true})).toBeDisabled()
    await expect(modal.getByLabel('Keenable search mode',{exact:true})).toBeDisabled()
    await expect(modal.locator('#web-search-key-tavily')).toBeDisabled()
    await expect(modal.locator('#web-search-key-keenable')).toBeDisabled()
    await expect(modal.getByRole('button',{name:'Save',exact:true})).toHaveCount(0)
    await expect(modal.getByRole('button',{name:'Clear',exact:true})).toHaveCount(0)
    expect(await settings(stack)).toEqual(keenableSettings)
})
