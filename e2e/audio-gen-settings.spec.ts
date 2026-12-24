import type { Page } from '@playwright/test'
import { expect, test } from './fixtures'
import type { E2EStack } from './stack'

const route = '/api/extensions/audio-gen/settings'
const fishKey = 'synthetic-fish-e2e'
const dgKey = 'synthetic-deepgram-e2e'
async function getSettings(stack: E2EStack) {
    const response = await stack.request(route)
    expect(response.ok).toBe(true)
    expect(response.headers.get('cache-control')).toContain('no-store')
    const data = await response.json()
    expect(JSON.stringify(data)).not.toContain(fishKey)
    expect(JSON.stringify(data)).not.toContain(dgKey)
    return data.payload
}
async function openSettings(page: Page) {
    const title = page.getByRole('heading', { name: /^(Audio Gen|Audio Generation|\u58f0\u97f3\u751f\u6210)$/i })
    const card = page.locator('.card').filter({ has: title })
    await expect(card).toBeVisible()
    await card.getByTitle('Settings', { exact: true }).click()
    const modal = page.locator('.modal-box').filter({ has: page.getByRole('tab', { name: 'TTS', exact: true }) })
    await expect(modal).toBeVisible()
    return modal
}
test('audio-gen role tabs preserve independent provider drafts and masked credentials',async({page,stack},testInfo)=>{
    expect((await stack.request('/api/extensions/market/config','PUT',{
        extensionHubIndexUrl:'https://127.0.0.1:1/e2e-index.json',
    })).ok).toBe(true)
    await stack.open(page,'/extensions?tab=installed')
    await page.getByPlaceholder(/Search installed extensions/).fill('audio-gen')
    let modal=await openSettings(page)
    await expect(modal.getByRole('tab')).toHaveCount(3)
    await expect(modal.getByRole('tab',{name:'Sound effects'})).toHaveAttribute('aria-selected','true')
    await expect(modal.getByLabel('Default sound provider')).toHaveValue('')
    await modal.getByRole('tab',{name:'Music',exact:true}).click()
    await expect(modal.getByLabel('Default music provider')).toHaveValue('')
    await expect(modal.getByRole('group',{name:'Sound engine settings'})).toContainText('StepMusic')
    await modal.getByRole('tab',{name:'TTS',exact:true}).click()
    const engine=()=>modal.getByRole('group',{name:'Sound engine settings'})
    const edit=()=>engine().getByLabel('Sound engine')
    const defaultSpeech=()=>modal.getByLabel('Default speech provider')
    const fish=()=>engine().locator('input[type=password]:visible')
    await edit().selectOption('fishaudio')
    await fish().fill(fishKey)
    await edit().selectOption('deepgram')
    const deepgram=()=>engine().getByLabel('Deepgram API Key')
    await deepgram().fill(dgKey)
    await modal.getByRole('combobox',{name:'Endpoint',exact:true}).selectOption('api.eu.deepgram.com')
    await modal.getByRole('combobox',{name:'Default voice',exact:true}).selectOption('flux-haoran-zh')
    await defaultSpeech().selectOption('deepgram')
    await edit().selectOption('fishaudio')
    await expect(fish()).toHaveValue(fishKey)
    await edit().selectOption('deepgram')
    await expect(deepgram()).toHaveValue(dgKey)
    await modal.getByRole('tab',{name:'Music',exact:true}).click()
    await modal.getByRole('tab',{name:'TTS',exact:true}).click()
    await expect(deepgram()).toHaveValue(dgKey)
    const saving=page.waitForResponse(r=>new URL(r.url()).pathname===route&&r.request().method()==='PUT')
    await modal.getByRole('button',{name:'Save',exact:true}).click()
    expect((await saving).ok()).toBe(true)
    await expect(modal.getByText('Settings saved',{exact:true})).toBeVisible()
    const saved=await getSettings(stack)
    expect(saved.defaultSpeechProvider).toBe('deepgram')
    expect(saved.providers.deepgram).toMatchObject({endpoint:'api.eu.deepgram.com',defaultVoice:'flux-haoran-zh'})
    expect(saved.providers.deepgram.apiKey).toBeTruthy()
    expect(saved.providers.fishaudio.apiKey).toBeTruthy()
    await expect(deepgram()).not.toHaveValue(dgKey)
    await page.screenshot({path:testInfo.outputPath('audio-gen-tts.png')})
    await modal.getByRole('button',{name:'Close',exact:true}).click()
    modal=await openSettings(page)
    await modal.getByRole('tab',{name:'TTS',exact:true}).click()
    await expect(defaultSpeech()).toHaveValue('deepgram')
    await edit().selectOption('deepgram')
    await expect(modal.getByRole('combobox',{name:'Endpoint',exact:true})).toHaveValue('api.eu.deepgram.com')
    await expect(modal.getByRole('combobox',{name:'Default voice',exact:true})).toHaveValue('flux-haoran-zh')
    await expect(deepgram()).not.toHaveValue(dgKey)
    // Paired devices see masked settings but cannot overwrite global credentials.
    const pairing=await stack.request('/api/devices/pairing','POST')
    const { code }=(await pairing.json()).payload
    const redeemed=await stack.request('/api/devices/redeem','POST',{code,label:'Audio settings QA device'})
    const token=(await redeemed.json()).payload.token
    const headers={Authorization:'Bearer '+token,'Content-Type':'application/json'}
    const read=await fetch(stack.baseUrl+route,{headers})
    expect(read.ok).toBe(true)
    const deviceData=await read.json()
    expect(deviceData.payload.canEdit).toBe(false)
    expect(JSON.stringify(deviceData)).not.toContain(dgKey)
    expect((await fetch(stack.baseUrl+route,{method:'PUT',headers,body:JSON.stringify(saved)})).status).toBe(403)
    expect(stack.modelRequests).toBe(0)
    await modal.getByRole('button',{name:'Close',exact:true}).click()
    // Reopen the actual isolated browser as a paired device, not a mocked response.
    await page.evaluate(deviceToken => {
        const config=JSON.parse(localStorage.getItem('openclaw_config')!)
        const gateway=config.gateways.find((g:{id:string})=>g.id===config.activeGatewayId)
        if(!gateway)throw Error('Fixture gateway unavailable')
        gateway.token=deviceToken
        config.token=deviceToken
        localStorage.setItem('openclaw_config',JSON.stringify(config))
    },token)
    await page.reload()
    await page.getByPlaceholder(/Search installed extensions/).fill('audio-gen')
    modal=await openSettings(page)
    await expect(modal.getByText('Only the owner can change settings.',{exact:true})).toBeVisible()
    await modal.getByRole('tab',{name:'TTS',exact:true}).click()
    await edit().selectOption('deepgram')
    await expect(defaultSpeech()).toBeDisabled()
    await expect(deepgram()).toBeDisabled()
    await expect(modal.getByRole('combobox',{name:'Endpoint',exact:true})).toBeDisabled()
    await expect(modal.getByRole('button',{name:'Save',exact:true})).toHaveCount(0)
    expect(await getSettings(stack)).toEqual(saved)
})
