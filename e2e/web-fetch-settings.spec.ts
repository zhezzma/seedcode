import type { Page } from '@playwright/test'
import { expect, test } from './fixtures'
import type { E2EStack } from './stack'

const SETTINGS_ROUTE = '/api/extensions/web-fetch/settings'
const MARKET_CONFIG_ROUTE = '/api/extensions/market/config'
const proxyUser = 'synthetic-proxy-user'
const proxyPassword = 'synthetic-proxy-password'
const proxyAddress = 'http://127.0.0.1:1'
const proxyUrl = 'http://' + proxyUser + ':' + proxyPassword + '@127.0.0.1:1'
type Settings = {
    mode: 'direct' | 'proxy'
    allowPrivateNetwork: boolean
    hasProxy: boolean
    proxyAddress: string
    canEdit: boolean
}
const defaultSettings: Settings = { mode: 'direct', allowPrivateNetwork: false, hasProxy: false, proxyAddress: '', canEdit: true }
const proxySettings: Settings = { mode: 'proxy', allowPrivateNetwork: false, hasProxy: true, proxyAddress, canEdit: true }
const directSettings: Settings = { ...proxySettings, mode: 'direct', allowPrivateNetwork: true }
const clearedSettings: Settings = { ...defaultSettings, allowPrivateNetwork: true }

function assertSafeResponse(data: unknown) {
    const wire = JSON.stringify(data)
    for (const secret of [proxyUser, proxyPassword, proxyUrl]) expect(wire).not.toContain(secret)
}

async function settings(stack: E2EStack) {
    const response = await stack.request(SETTINGS_ROUTE)
    expect(response.ok).toBe(true)
    expect(response.headers.get('cache-control')).toContain('no-store')
    const data = await response.json() as { ok: boolean; payload: Settings }
    expect(data.ok).toBe(true)
    expect(Object.keys(data.payload).sort()).toEqual(['allowPrivateNetwork', 'canEdit', 'hasProxy', 'mode', 'proxyAddress'])
    assertSafeResponse(data)
    return data.payload
}

async function openSettings(page: Page) {
    const title = page.getByRole('heading', { name: /^(Web Fetch|网页读取)$/i })
    const card = page.locator('.card').filter({ has: title })
    await expect(card).toBeVisible()
    await card.getByTitle('Settings', { exact: true }).click()
    const modal = page.locator('.modal-box').filter({ has: page.getByLabel('Connection mode', { exact: true }) })
    await expect(modal).toBeVisible()
    return modal
}

test('web-fetch official settings mask proxy credentials, persist transport and private-network permissions, reject invalid and unauthorized changes', async ({ page, stack }) => {
    // Prevent the installed extensions page from making an external marketplace
    // request; the host safe downloader rejects this IP literal before dialing.
    expect((await stack.request(MARKET_CONFIG_ROUTE, 'PUT', {
        extensionHubIndexUrl: 'https://127.0.0.1:1/e2e-index.json',
    })).ok).toBe(true)
    for (const method of ['GET', 'PUT']) {
        const denied = await fetch(stack.baseUrl + SETTINGS_ROUTE, {
            method, redirect: 'error',
            ...(method === 'PUT' ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mode: 'proxy', allowPrivateNetwork: false, proxyUrl }) } : {}),
            signal: AbortSignal.timeout(5000),
        })
        expect([401, 403]).toContain(denied.status)
    }
    expect(await settings(stack)).toEqual(defaultSettings)
    const pairing = await stack.request('/api/devices/pairing', 'POST')
    expect(pairing.ok).toBe(true)
    const { code } = (await pairing.json()).payload as { code: string }
    const redeemed = await stack.request('/api/devices/redeem', 'POST', { code, label: 'E2E web-fetch device' })
    expect(redeemed.ok).toBe(true)
    const deviceToken = (await redeemed.json()).payload.token as string
    const device = (method: string, body?: unknown) => fetch(stack.baseUrl + SETTINGS_ROUTE, {
        method, redirect: 'error',
        headers: { Authorization: 'Bearer ' + deviceToken, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(5000),
    })
    const deviceSettings = await device('GET')
    expect(deviceSettings.ok).toBe(true)
    expect((await deviceSettings.json()).payload).toEqual({ ...defaultSettings, canEdit: false })
    expect((await device('PUT', { mode: 'proxy', allowPrivateNetwork: false, proxyUrl })).status).toBe(403)
    expect(await settings(stack)).toEqual(defaultSettings)

    await stack.open(page, '/extensions?tab=installed')
    await page.getByPlaceholder(/Search installed extensions/).fill('web-fetch')
    let modal = await openSettings(page)
    const mode = () => modal.getByLabel('Connection mode', { exact: true })
    const proxy = () => modal.getByLabel('Proxy URL', { exact: true })
    const allowPrivate = () => modal.getByLabel('Allow private network (development)', { exact: true })
    const save = async (expected: Settings) => {
        const saved = page.waitForResponse(r => new URL(r.url()).pathname === SETTINGS_ROUTE && r.request().method() === 'PUT')
        await modal.getByRole('button', { name: 'Save', exact: true }).click()
        const response = await saved
        expect(response.ok()).toBe(true)
        const data = await response.json()
        assertSafeResponse(data)
        expect(data.payload).toEqual(expected)
        await expect(modal.getByText('Settings saved', { exact: true })).toBeVisible()
        expect(await settings(stack)).toEqual(expected)
    }
    const reopen = async () => {
        await modal.getByRole('button', { name: 'Close', exact: true }).click()
        await expect(modal).not.toBeVisible()
        modal = await openSettings(page)
    }
    await expect(mode()).toHaveValue('direct')
    await expect(allowPrivate()).not.toBeChecked()
    await expect(proxy()).toHaveCount(0)
    await mode().selectOption('proxy')
    await expect(proxy()).toHaveAttribute('type', 'password')
    await proxy().fill(proxyUrl)
    await save(proxySettings)
    await expect(proxy()).toHaveValue('')
    await expect(modal).toContainText(proxyAddress)
    await reopen()
    await expect(mode()).toHaveValue('proxy')
    await expect(proxy()).toHaveValue('')
    await expect(modal).toContainText(proxyAddress)
    for (const secret of [proxyUser, proxyPassword]) await expect(modal).not.toContainText(secret)

    const deviceConfigured = await device('GET')
    expect(deviceConfigured.ok).toBe(true)
    const deviceConfiguredData = await deviceConfigured.json()
    assertSafeResponse(deviceConfiguredData)
    expect(deviceConfiguredData.payload).toEqual({ ...proxySettings, canEdit: false })

    // Submit an invalid authenticated update through the real UI. The server
    // rejects it, the UI shows a safe error, and saved settings remain intact.
    await proxy().fill('ftp://' + proxyUser + ':' + proxyPassword + '@127.0.0.1:1')
    const invalidPromise = page.waitForResponse(r => new URL(r.url()).pathname === SETTINGS_ROUTE && r.request().method() === 'PUT')
    await modal.getByRole('button', { name: 'Save', exact: true }).click()
    const invalid = await invalidPromise
    expect(invalid.status()).toBe(400)
    assertSafeResponse(await invalid.text())
    await expect(modal.getByText(/Save failed\. Check the HTTP\/HTTPS proxy URL/)).toBeVisible()
    for (const secret of [proxyUser, proxyPassword]) await expect(modal).not.toContainText(secret)
    expect(await settings(stack)).toEqual(proxySettings)
    // An unsaved proxy draft must not be sent by an ordinary direct-mode Save.
    await proxy().fill('http://127.0.0.1:2')
    await mode().selectOption('direct')
    await expect(proxy()).toHaveCount(0)
    await expect(modal).not.toContainText(proxyAddress)
    await expect(modal.getByRole('button', { name: 'Clear proxy and switch to direct' })).toHaveCount(0)
    await allowPrivate().check()
    await save(directSettings)
    await reopen()
    await expect(mode()).toHaveValue('direct')
    await expect(allowPrivate()).toBeChecked()
    await expect(proxy()).toHaveCount(0)
    await expect(modal).not.toContainText(proxyAddress)

    // Selecting proxy again exposes the saved masked address, not the discarded draft.
    await mode().selectOption('proxy')
    await expect(proxy()).toHaveValue('')
    await expect(modal).toContainText(proxyAddress)
    await expect(allowPrivate()).toHaveCount(0)
    const clear = () => modal.getByRole('button', { name: 'Clear proxy and switch to direct', exact: true })
    await clear().click()
    await page.getByRole('button', { name: 'Cancel', exact: true }).click()
    expect(await settings(stack)).toEqual(directSettings)
    await expect(mode()).toHaveValue('proxy')
    await expect(modal).toContainText(proxyAddress)
    await clear().click()
    const clearing = page.waitForResponse(r => new URL(r.url()).pathname === SETTINGS_ROUTE && r.request().method() === 'PUT')
    await page.getByRole('button', { name: 'Clear and switch', exact: true }).click()
    const cleared = await clearing
    expect(cleared.ok()).toBe(true)
    const clearedData = await cleared.json()
    assertSafeResponse(clearedData)
    expect(clearedData.payload).toEqual(clearedSettings)
    await expect(mode()).toHaveValue('direct')
    await expect(proxy()).toHaveCount(0)
    await reopen()
    await expect(mode()).toHaveValue('direct')
    await expect(allowPrivate()).toBeChecked()
    await expect(proxy()).toHaveCount(0)
    await mode().selectOption('proxy')
    await expect(proxy()).toHaveValue('')
    await expect(modal).not.toContainText(proxyAddress)
    await expect(modal.getByText('Proxy mode requires a proxy URL', { exact: true })).toBeVisible()
    await expect(clear()).toHaveCount(0)
    await mode().selectOption('direct')
    await expect(proxy()).toHaveCount(0)
    for (const secret of [proxyUser, proxyPassword]) await expect(modal).not.toContainText(secret)
    expect(await settings(stack)).toEqual(clearedSettings)
    expect(stack.modelRequests).toBe(0)
    await modal.getByRole('button', { name: 'Close', exact: true }).click()
})
