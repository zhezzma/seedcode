import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { test, expect } from './fixtures'

// The fixture still guards external network requests; the opaque srcdoc needs
// normal modern browser user-activation handling across document boundaries.
test.use({ serviceWorkers: 'allow', deviceScaleFactor: 1 })

test('Spaces external links use the foreground host, never opaque-frame native IPC', async ({ page, stack, isMobile }) => {
    const hits: string[] = []
    const destination = createServer((req, res) => {
        if (req.url !== '/favicon.ico') hits.push(req.url || '/')
        res.writeHead(200, { 'Content-Type': 'text/html' })
        res.end('<h1>External link fixture</h1>')
    })
    await new Promise<void>((resolve, reject) => {
        destination.once('error', reject)
        destination.listen(0, '127.0.0.1', resolve)
    })
    try {
        stack.allowPreviewServer(destination)
        const url = `http://127.0.0.1:${(destination.address() as AddressInfo).port}`
        const html = `<!doctype html><html><head><meta charset="utf-8"></head><body>
            <a id="title" href="${url}/title" target="_blank" rel="noopener">Open title</a><br/>
            <a id="cover" href="${url}/cover" target="_blank"><span>Open cover</span></a><br/>
            <a id="modifier" href="${url}/modifier">Modifier link</a><br/>
            <a id="same" href="about:srcdoc#section">Same-document anchor</a><br/>
            <a id="unsafe" href="javascript:document.body.dataset.unsafe='yes'" target="_blank">Unsafe link</a><br/>
            <a id="mailto" href="mailto:fixture@example.invalid" target="_blank">Mailto</a><br/>
            <a id="relative" href="/not-an-external-url" target="_blank">Relative new tab</a><br/>
            <a id="cancel" href="${url}/cancel" target="_blank" onclick="event.preventDefault()">Prevent default</a><br/>
            <div id="section">Section</div>
            <script>
            window.addEventListener('click', function(ev) {
                // Reproduce the relevant branch of tauri-plugin-opener's
                // injected window.click handler (no native IPC in Chromium).
                if (ev.defaultPrevented || ev.button !== 0 || ev.metaKey || ev.altKey) return;
                const anchor = ev.composedPath().find(n => n instanceof HTMLAnchorElement);
                if (!anchor || !anchor.href || (anchor.target !== '_blank' && !ev.ctrlKey && !ev.shiftKey)) return;
                if (['http:', 'https:', 'mailto:', 'tel:'].includes(new URL(anchor.href).protocol)) {
                    ev.preventDefault();
                    document.body.dataset.nativeAttempt = window.origin;
                }
            });
            const token = JSON.parse(document.getElementById('__seed_space_bridge__').textContent.match(/var init = (\\{.*\\});/)[1]).instanceId;
            function rawForward(id, url) { parent.postMessage({ __seedAppReq: true, id, instanceId: token, method: 'ui.openExternalLink', params: { url } }, '*'); }
            window.addEventListener('message', ev => {
                if (ev.source === parent && ev.data?.__seedAppRes && ev.data.id >= 900) { document.body.dataset['rpc' + ev.data.id] = String(ev.data.result); console.log('SPACE-LINK-PROBE ' + ev.data.id + ' ' + ev.data.result); }
            });
            // Run on page load, not from CDP evaluation (which can create
            // artificial user activation by itself).
            document.querySelector('#title').click();
            setTimeout(() => rawForward(999, '${url}/forged'), 6000);
            </script></body></html>`
        expect((await stack.request('/api/extensions/spaces/apps', 'POST', { id: 'links', name: 'Links', html })).status).toBe(201)
        const startupResult = page.waitForEvent('console', { predicate: msg => msg.text().startsWith('SPACE-LINK-PROBE 999 ') })
        await stack.open(page, '/ext/spaces/app?id=links')
        expect((await startupResult).text()).toBe('SPACE-LINK-PROBE 999 false')
        const iframe = page.locator('iframe[title="Links"]')
        await expect(iframe).toHaveAttribute('sandbox', 'allow-scripts allow-forms allow-downloads')
        const frame = iframe.contentFrame()
        const title = frame.locator('#title')
        await expect(title).toBeVisible()
        expect(await title.evaluate(() => window.origin)).toBe('null')
        // Both page-load synthetic click and a forged raw message must fail.
        await expect(frame.locator('body')).toHaveAttribute('data-rpc999', 'false')
        await expect(frame.locator('body')).not.toHaveAttribute('data-native-attempt', 'null')
        expect(hits).toEqual([])

        async function open(selector: string, path: string, modifier?: 'Control' | 'Shift' | 'Meta' | 'Enter') {
            const popupPromise = page.context().waitForEvent('page')
            const element = frame.locator(selector)
            if (isMobile) await element.tap()
            else if (modifier === 'Enter') await element.press('Enter')
            else await element.click(modifier ? { modifiers: [modifier] } : {})
            const popup = await popupPromise
            await expect(popup.getByRole('heading', { name: 'External link fixture' })).toBeVisible()
            expect(popup.url()).toBe(url + path)
            expect(await popup.evaluate(() => window.opener)).toBeNull()
            await popup.close()
            // Native opener protects against a burst of iframe messages during one transient gesture.
            await page.waitForTimeout(520)
        }
        await open('#title', '/title')
        await open('#cover span', '/cover')
        if (!isMobile) {
            await open('#modifier', '/modifier', 'Control')
            await open('#modifier', '/modifier', 'Meta')
            await open('#modifier', '/modifier', 'Shift')
            await open('#title', '/title', 'Enter')
        }
        const opened = hits.slice()
        await frame.locator('#same').click()
        expect(await frame.locator('#same').evaluate(() => location.hash)).toBe('#section')
        for (const id of ['unsafe', 'mailto', 'relative', 'cancel']) await frame.locator('#' + id).click()
        // Wait on a later trusted host roundtrip instead of arbitrary timing.
        await open('#title', '/title')
        expect(hits).toEqual([...opened, '/title'])
        await expect(frame.locator('body')).not.toHaveAttribute('data-native-attempt', 'null')
        await expect(frame.locator('body')).not.toHaveAttribute('data-unsafe', 'yes')
        await expect(iframe).toBeVisible()
        await expect(page).toHaveURL(/\/ext\/spaces\/app\?id=links$/)
        expect((await stack.request('/api/extensions/spaces/apps', 'POST', { id: 'links-other', name: 'Other app', html: '<p>Other app</p>' })).status).toBe(201)
        if (isMobile) await page.locator('[aria-label="Open sidebar"]:visible').click()
        await page.locator('[data-seed-ext-host="spaces:sidebar"]').getByText('Other app', { exact: true }).click()
        await expect(page).toHaveURL(/id=links-other$/)
        await expect(iframe).not.toBeVisible()
        const hidden = await title.evaluate(async el => {
            const win = el.ownerDocument.defaultView!
            return await new Promise(resolve => {
                win.addEventListener('message', function listener(ev) {
                    if (ev.data?.__seedAppRes && ev.data.id === 998) {
                        win.removeEventListener('message', listener)
                        resolve(ev.data.result)
                    }
                })
                // Obtain the already bound token from the test app's own bridge.
                const source = el.ownerDocument.getElementById('__seed_space_bridge__')!.textContent!
                const instanceId = JSON.parse(source.match(/var init = (\{.*\});/)![1]).instanceId
                win.parent.postMessage({ __seedAppReq: true, id: 998, instanceId, method: 'ui.openExternalLink', params: { url: el.getAttribute('href') } }, '*')
            })
        })
        expect(hidden).toBe(false)
        expect(hits).toEqual([...opened, '/title'])
    } finally {
        destination.closeAllConnections()
        await new Promise<void>((resolve, reject) => destination.close(err => err ? reject(err) : resolve()))
    }
})