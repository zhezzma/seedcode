import { readFileSync, writeFileSync, existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { test, expect } from './fixtures'

// Avoid Playwright's service-worker blocking shim inside the opaque Spaces iframe.
// The fixture still guards external network requests and the app has no service worker.
// Chromium's high-DPR mobile emulation divides the opaque srcdoc iframe's CSS viewport by DPR.
// Keep the mobile touch/390px layout, but use one device pixel per CSS pixel for these iframe tests.
test.use({ serviceWorkers: 'allow', deviceScaleFactor: 1 })

const HTML = `<!doctype html><html><head><meta charset="utf-8"></head><body>
<button id="next">Next</button><div id="notes"></div><textarea id="input" aria-label="Markdown"></textarea><button id="save">Save</button><div id="preview"></div>
<script>
const $ = s => document.querySelector(s)
let offset=0, id=null, seq=0
async function list(){
 const rows=await SeedApp.db.list('notes',{sort:'order',limit:50,offset,fields:['title']})
 $('#notes').textContent=''
 for(const row of rows){
  if('content' in row) throw Error('Full body returned in list')
  const b=document.createElement('button'); b.textContent=row.title
  b.onclick=()=>open(row.id); $('#notes').append(b)
 }
}
async function preview(){const n=++seq;const html=await SeedApp.ui.renderMarkdown($('#input').value);if(n===seq)$('#preview').innerHTML=html}
async function open(next){id=next;const note=await SeedApp.db.get('notes',next);if(id!==next)return;$('#input').value=note.content;await preview()}
$('#next').onclick=()=>{offset+=50;return list()}
$('#input').oninput=preview
$('#save').onclick=async()=>{await SeedApp.db.update('notes',id,{content:$('#input').value})}
SeedApp.onDataChange(()=>{list();if(id)open(id)})
list()
</script></body></html>`

test('Spaces notebook reads pages without bodies and renders Markdown within real sandbox', async ({ page, stack }) => {
    const base = '/api/extensions/spaces/apps'
    const created = await stack.request(base, 'POST', { id: 'e2e-notes', name: 'E2E Notes', html: HTML })
    expect(created.status).toBe(201)
    const app = base + '/e2e-notes'
    const ops = Array.from({ length: 55 }, (_, order) => ({
        op: 'create', collection: 'notes', id: 'n' + order,
        data: { order, title: 'Note ' + order, content: '# Note ' + order + '\n\n**bold**\n\n|A|B|\n|-|-|\n|1|2|\n\n$ x^2 $\n\n```js\nconst x = 1\n```\n\n<img src=x onerror=alert(1)>' }
    }))
    expect((await stack.request(app + '/db/batch', 'POST', { ops })).ok).toBe(true)
    await stack.open(page, '/ext/spaces/app?id=e2e-notes')
    const iframe = page.locator('iframe[title="E2E Notes"]')
    await expect(iframe).toBeVisible()
    await expect(iframe).toHaveAttribute('sandbox', 'allow-scripts allow-forms allow-downloads')
    const frame = iframe.contentFrame()
    await expect(frame.locator('#notes button')).toHaveCount(50)
    await frame.getByRole('button', { name: 'Next' }).click()
    await expect(frame.locator('#notes button')).toHaveCount(5)
    await frame.getByRole('button', { name: 'Note 50', exact: true }).click()
    await expect(frame.locator('#preview h1')).toHaveText('Note 50')
    await expect(frame.locator('#preview strong')).toHaveText('bold')
    await expect(frame.locator('#preview table')).toBeVisible()
    await expect(frame.locator('#preview .hljs-keyword')).toHaveText('const')
    await expect(frame.locator('#preview math')).toBeAttached()
    await expect(frame.locator('#preview img')).toHaveCount(0)
    await frame.getByLabel('Markdown').fill('# Changed')
    await expect(frame.locator('#preview h1')).toHaveText('Changed')
    await frame.getByRole('button', { name: 'Save', exact: true }).click()
    await expect.poll(async () => (await (await stack.request(app + '/db/notes/n50')).json()).payload.record.content).toBe('# Changed')
    expect((await stack.request(app + '/db/notes/n50', 'PATCH', { content: '# Updated remotely' })).ok).toBe(true)
    await expect(frame.locator('#preview h1')).toHaveText('Updated remotely')
})

test('Milkdown notebook mounts offline, edits visually, autosaves and reloads remote Markdown', async ({ page, stack }, testInfo) => {
    const path = join(process.env.SEED_E2E_HUB_DIR!, 'src/extensions/spaces/examples/notebook.md')
    const html = readFileSync(path, 'utf8').replace(/\r\n/g, '\n').split('```html\n')[1].split('\n```')[0]
    const base = '/api/extensions/spaces/apps'
    const app = base + '/notebook'
    expect((await stack.request(base, 'POST', { id: 'notebook', name: 'Notebook', html, collections: { notes: { fields: { title: 'Title', path: 'Markdown document path' } } } })).ok).toBe(true)
    const created = await stack.request(app + '/assets/documents', 'POST', { content: '---\ncategory: notes\n---\n\n# Heading\n\n*Keep this*\n\nLast line' })
    expect(created.ok).toBe(true)
    const doc = (await created.json()).payload.file
    expect(doc.path).toMatch(/^assets\/documents\/[a-f0-9]{32}\/document\.md$/)
    // The mounted host permission gate must allow a real >256KiB document.
    const large = 'markdown '.repeat(35_000)
    const largeCreated = await stack.request(app + '/assets/documents', 'POST', { content: large })
    expect(largeCreated.ok).toBe(true)
    const largeDoc = (await largeCreated.json()).payload.file
    const largeUrl = app + '/' + largeDoc.path
    const largeWrite = await stack.request(largeUrl + '/text', 'PUT', { content: large + ' revised', expectedVersion: largeDoc.version })
    expect(largeWrite.ok).toBe(true)
    expect((await largeWrite.json()).payload.file.content).toBe(large + ' revised')
    expect((await stack.request(largeUrl, 'DELETE')).ok).toBe(true)
    const documentUrl = app + '/' + doc.path + '/text'
    const readDoc = async () => (await (await stack.request(documentUrl)).json()).payload.file
    expect((await stack.request(app + '/db/notes', 'POST', { id: 'intro', title: 'Intro note', path: doc.path })).ok).toBe(true)
    await stack.open(page, '/ext/spaces/app?id=notebook')
    const frame = page.locator('iframe[title="Notebook"]').contentFrame()
    await frame.getByRole('button', { name: '新建笔记', exact: true }).click()
    const blank = frame.locator('.milkdown .ProseMirror')
    await expect(blank).toBeVisible({ timeout: 30_000 })
    await expect(blank).toHaveAttribute('contenteditable', 'true')
    await blank.locator('p').first().click()
    await page.keyboard.insertText('/')
    const slash = frame.locator('.milkdown-slash-menu')
    await expect(slash).toBeVisible()
    const menuBounds = await slash.evaluate(el => ({ left: el.getBoundingClientRect().left, right: el.getBoundingClientRect().right, width: window.innerWidth }))
    expect(menuBounds.left).toBeGreaterThanOrEqual(-1)
    expect(menuBounds.right).toBeLessThanOrEqual(menuBounds.width + 1)
    if ((page.viewportSize()?.width ?? 0) <= 640) {
        expect(menuBounds.width).toBeGreaterThanOrEqual((page.viewportSize()?.width ?? 0) - 2)
    }
    await page.screenshot({ path: testInfo.outputPath('notebook-slash-menu.png') })
    await page.keyboard.press('Escape')
    await page.keyboard.press('Backspace')
    if ((page.viewportSize()?.width ?? 0) <= 640) await frame.getByRole('button', { name: '返回笔记列表', exact: true }).click()
    await frame.getByRole('button', { name: /Intro note/ }).click()
    const editor = frame.locator('.milkdown .ProseMirror')
    await expect(editor.getByRole('heading', { name: 'Heading' })).toBeVisible({ timeout: 30_000 })
    await expect(editor).toHaveAttribute('contenteditable', 'true')
    await expect(editor.locator('em')).toHaveText('Keep this')
    await expect(frame.locator('.milkdown-top-bar')).toHaveCount(0)
    await expect(frame.locator('#new svg')).toHaveCount(1)
    const last = editor.getByText('Last line', { exact: true })
    await last.click()
    await page.keyboard.press('End')
    await page.keyboard.insertText(' edited')
    await expect.poll(async () => (await readDoc()).content).toContain('Last line edited')
    expect((await readDoc()).content).toContain('*Keep this*')
    expect((await readDoc()).content).toContain('category: notes')
    await page.keyboard.press('Control+z')
    await expect(editor.getByText('Last line', { exact: true })).toBeVisible()
    await page.keyboard.press('Control+Shift+z')
    await expect(editor.getByText('Last line edited', { exact: true })).toBeVisible()
    await expect.poll(async () => (await readDoc()).content).toContain('Last line edited')
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jvZkAAAAASUVORK5CYII=', 'base64')
    await frame.locator('#imageFile').setInputFiles({ name: 'fixture.png', mimeType: 'image/png', buffer: png })
    await expect.poll(() => editor.getByRole('img', { name: 'fixture.png' }).evaluate((el: HTMLImageElement) => el.naturalWidth)).toBe(1)
    await expect.poll(async () => (await readDoc()).content).toMatch(/images\/[a-f0-9]{64}\.png/)
    // The pasted image uses the same real uploader; immutable bytes deduplicate.
    await editor.evaluate((el, bytes) => {
        const transfer = new DataTransfer()
        transfer.items.add(new File([Uint8Array.from(bytes)], 'paste.png', { type: 'image/png' }))
        el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }))
    }, Array.from(png))
    await expect.poll(() => editor.getByRole('img', { name: 'paste.png' }).evaluate((el: HTMLImageElement) => el.naturalWidth)).toBe(1)
    await expect.poll(async () => (await readDoc()).content).toContain('paste.png')
    const root = join(stack.dataDir, 'extension-data', 'spaces', 'notebook')
    const records = JSON.parse(readFileSync(join(root, 'data', 'notes.json'), 'utf8'))
    const index = records.find((r: { id: string }) => r.id === 'intro')
    const other = records.find((r: { id: string }) => r.id !== 'intro')
    expect(index.path).toBe(doc.path)
    expect(index).not.toHaveProperty('content')
    expect(readFileSync(join(root, doc.path), 'utf8')).toContain('images/')
    expect(readFileSync(join(root, doc.path), 'utf8')).not.toContain('assets/images/')
    const docDir = join(root, doc.path, '..')
    const images = readdirSync(join(docDir,'images'))
    expect(images).toHaveLength(1)
    expect(readFileSync(join(docDir,'images',images[0]))).toEqual(png)
    // Reopen the note through the real UI so relative image URLs must resolve
    // from its document root, not from the app-wide image directory.
    if ((page.viewportSize()?.width ?? 0) <= 640) await frame.getByRole('button', { name: '返回笔记列表', exact: true }).click()
    await frame.locator('.note[data-id="' + other.id + '"]').click()
    await expect(frame.locator('#title')).toHaveValue(other.title)
    if ((page.viewportSize()?.width ?? 0) <= 640) await frame.getByRole('button', { name: '返回笔记列表', exact: true }).click()
    await frame.getByRole('button', { name: /Intro note/ }).click()
    await expect.poll(() => editor.getByRole('img', { name: 'fixture.png' }).evaluate((el: HTMLImageElement) => el.naturalWidth)).toBe(1)
    expect((await stack.request(documentUrl, 'PUT', { content: '# Remote updated', expectedVersion: (await readDoc()).version })).ok).toBe(true)
    await expect(editor.getByRole('heading', { name: 'Remote updated' })).toBeVisible()
    if ((page.viewportSize()?.width ?? 0) <= 640) {
        await frame.getByRole('button', { name: '返回笔记列表', exact: true }).click()
        await frame.getByRole('button', { name: /Intro note/ }).click()
        await expect(editor.getByRole('heading', { name: 'Remote updated' })).toBeVisible()
    }
    await editor.getByRole('heading', { name: 'Remote updated' }).click()
    await page.keyboard.press('End')
    await page.keyboard.insertText(' local draft')
    expect((await stack.request(documentUrl, 'PUT', { content: '# Conflict from other device', expectedVersion: (await readDoc()).version })).ok).toBe(true)
    await expect(frame.locator('#status')).toContainText('内容保留')
    await expect(editor.getByRole('heading', { name: /local draft/ })).toBeVisible()
    expect((await readDoc()).content).toBe('# Conflict from other device')
    // Deleting a note in the real UI removes its entire owned directory,
    // but keeps the other note and its document intact.
    await frame.getByRole('button', { name: '删除笔记', exact: true }).click()
    const confirmation = page.locator('dialog[open]').filter({ hasText: '删除这篇笔记及其所有图片？' })
    await expect(confirmation).toBeVisible()
    await confirmation.locator('.modal-action button.btn-error').click()
    await expect.poll(() => existsSync(docDir)).toBe(false)
    expect(existsSync(join(root, other.path))).toBe(true)
    expect((await stack.request(documentUrl)).status).toBe(404)
    expect((await stack.request(app, 'DELETE')).ok).toBe(true)
    expect(existsSync(root)).toBe(false)
    expect((await stack.request(documentUrl)).status).toBe(404)

})

test('ordinary Markdown file opens in read-only mode then visually edits and retains source and BOM through save', async ({ page, stack }) => {
    const file = 'visual-note.md'
    const original = '# Visual Heading\r\n\r\n*Unchanged emphasis*\r\n\r\n![Local image](local.png)\r\n\r\nEdit me'
    writeFileSync(join(stack.workspaceDir, 'local.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jvZkAAAAASUVORK5CYII=', 'base64'))
    const bom = Buffer.from([0xef,0xbb,0xbf])
    writeFileSync(join(stack.workspaceDir, file), Buffer.concat([bom, Buffer.from(original)]))
    await stack.open(page)
    const entry = page.getByTitle(file, { exact: true })
    if (!await entry.isVisible()) await page.getByTitle('Workspace (Ctrl+B)', { exact: true }).click()
    await entry.click()
    const viewer = page.getByRole('region', { name: /visual-note\.md$/ })
    await expect(viewer.locator('.markdown-body').getByRole('heading', { name: 'Visual Heading' })).toBeVisible()
    await expect(viewer.locator('.milkdown .ProseMirror')).toHaveCount(0)
    await viewer.getByTitle('Visual edit', { exact: true }).click()
    const editor = viewer.locator('.milkdown .ProseMirror')
    await expect(editor.getByRole('heading', { name: 'Visual Heading' })).toBeVisible({ timeout: 30_000 })
    await expect.poll(() => editor.getByRole('img', { name: 'Local image' }).evaluate((el: HTMLImageElement) => el.naturalWidth)).toBe(1)
    await expect(viewer.getByTitle('Save (Ctrl+S)', { exact: true })).toBeDisabled()
    await editor.getByText('Edit me', { exact: true }).click()
    await page.keyboard.press('End')
    await page.keyboard.insertText(' now')
    await expect(viewer.getByTitle('Save (Ctrl+S)', { exact: true })).toBeEnabled()
    await viewer.getByTitle('Source', { exact: true }).click()
    await expect(viewer.locator('.monaco-editor .view-lines')).toBeVisible()
    await expect(viewer.getByTitle('Visual edit', { exact: true })).toHaveCount(0)
    await viewer.getByTitle('Read-only preview', { exact: true }).click()
    await expect(viewer.locator('.markdown-body').getByText('Edit me now', { exact: true })).toBeVisible()
    await expect(viewer.locator('.milkdown .ProseMirror')).toHaveCount(0)
    await expect(viewer.getByTitle('Save (Ctrl+S)', { exact: true })).toBeEnabled()
    await viewer.getByTitle('Visual edit', { exact: true }).click()
    await expect(editor.getByText('Edit me now', { exact: true })).toBeVisible()
    await viewer.getByTitle('Save (Ctrl+S)', { exact: true }).click()
    await expect(viewer.getByTitle('Save (Ctrl+S)', { exact: true })).toBeDisabled()
    const bytes = readFileSync(join(stack.workspaceDir, file))
    expect(bytes.subarray(0,3).equals(bom)).toBe(true)
    expect(bytes.subarray(3,6).equals(bom)).toBe(false)
    expect(bytes.toString('utf8')).toContain('![Local image](local.png)')
    expect(bytes.toString('utf8')).toContain('*Unchanged emphasis*')
    expect(bytes.toString('utf8')).toContain('Edit me now')
    expect(bytes.toString('utf8')).toContain('\r\n')
    expect(bytes.toString('utf8').replace(/^\uFEFF/, '').startsWith('# Visual Heading')).toBe(true)
    await viewer.getByTitle('Read-only preview', { exact: true }).click()
    await expect(viewer.locator('.markdown-body').getByRole('heading',{name:'Visual Heading'})).toBeVisible()
})
