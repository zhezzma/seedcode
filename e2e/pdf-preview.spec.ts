/**
 * PDF 预览端到端：真实前端 + 真实 SeedAgent（隔离 DATA_DIR）。
 *
 * 覆盖：工作区树点开 .pdf → viewer 用 pdf.js 内嵌查看器渲染（blob 来自认证的 workspace /raw 端点，
 * 响应须为 inline application/pdf + accept-ranges）：
 * - 不再有平台分流：桌面 UA、安卓浏览器 UA、安卓 System WebView UA（wv，没有原生 PDF 查看器）都渲染同一组件，
 *   不出现 iframe
 * - canvas 真的画出页面，文本层可选择 / 复制；缩放、翻页、页码跳转、适应宽度可用；下载入口保留
 * - 懒加载：打开文本文件时 pdf.js 的任何字节都不取，打开 PDF 后才取核心 chunk / worker / 标准字体
 * - 日文：非内嵌 CID 字体 + UniJIS-UCS2-H 编码的 PDF 经 CMap 资源解码后文本层内容正确
 * - 回归：白名单外的文档（docx）仍是二进制横幅
 * 服务端 Range/206 与 /assets 对 PDF 415 由 seedagent 单测覆盖，这里只验客户端链路。
 */
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Locator, Page, TestInfo } from '@playwright/test'
import { test, expect } from './fixtures'
import type { E2EStack } from './stack'

/** 安卓 System WebView 的 UA（带 wv 标记；即 navigator.pdfViewerEnabled=false、没有原生 PDF 查看器的那类环境）。 */
const ANDROID_WEBVIEW_UA = 'Mozilla/5.0 (Linux; Android 14; Pixel 8; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/130.0.6723.107 Mobile Safari/537.36'
/** pdf.js 相关产物：核心 chunk、worker、查看器组件块、CMap / 字体 / ICC / wasm 资源。 */
const PDF_JS_ASSET = /\/static\/(?:pdf\.min-[\w-]+\.js|pdf\.worker\.min-[\w-]+\.mjs|PdfJsViewer-[\w-]+\.(?:js|css)|pdfjs\/[^/]+\/[^/]+\/[^/]+)$/

/** 最小合法 PDF（xref 偏移按真实字节计算，不依赖阅读器容错重建）。对象正文只含 latin1，字节长度即字符数。 */
function buildPdf(objects: string[]): Buffer {
    let body = '%PDF-1.4\n'
    const offsets: number[] = []
    objects.forEach((object, index) => { offsets.push(Buffer.byteLength(body)); body += `${index + 1} 0 obj\n${object}\nendobj\n` })
    const xref = Buffer.byteLength(body)
    body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
    for (const offset of offsets) body += `${String(offset).padStart(10, '0')} 00000 n \n`
    body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
    return Buffer.from(body, 'latin1')
}

/** 多页 PDF，每页一行 Helvetica（标准 14 字体、未内嵌）文本，首页额外用 Symbol,Italic 字体画一个字形。
 *  常见拉丁标准字体会被系统字体替代、不取资源；Symbol / ZapfDingbats 一类没有可替代的系统字体，
 *  pdf.js 必定从 standardFontDataUrl 取 FoxitSymbol.pfb——以此验证标准字体资源链路。 */
function latinPdf(pages: string[]): Buffer {
    const helvetica = 3 + pages.length * 2
    return buildPdf([
        '<< /Type /Catalog /Pages 2 0 R >>',
        `<< /Type /Pages /Kids [${pages.map((_, index) => `${3 + index * 2} 0 R`).join(' ')}] /Count ${pages.length} >>`,
        ...pages.flatMap((text, index) => {
            const symbol = index === 0 ? ` BT /F2 24 Tf 72 660 Td (a) Tj ET` : ''
            const stream = `BT /F1 36 Tf 72 720 Td (${text}) Tj ET${symbol}`
            return [
                `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${4 + index * 2} 0 R /Resources << /Font << /F1 ${helvetica} 0 R /F2 ${helvetica + 1} 0 R >> >> >>`,
                `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`,
            ]
        }),
        '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
        '<< /Type /Font /Subtype /Type1 /BaseFont /Symbol,Italic >>',
    ])
}

/** 日文 PDF：未内嵌的 CID 字体（HeiseiMin-W3 / Adobe-Japan1）+ UniJIS-UCS2-H 编码，文字以 UTF-16BE 码元写入。
 *  不加载 CMap 资源就无法把字符码解成文字，文本层内容正确即证明解码链路（cMapUrl）是通的。 */
function cjkPdf(text: string): Buffer {
    const hex = Buffer.from(text, 'utf16le').swap16().toString('hex').toUpperCase()
    const stream = `BT /F1 32 Tf 60 740 Td <${hex}> Tj ET`
    return buildPdf([
        '<< /Type /Catalog /Pages 2 0 R >>',
        '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
        '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
        `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`,
        '<< /Type /Font /Subtype /Type0 /BaseFont /HeiseiMin-W3 /Encoding /UniJIS-UCS2-H /DescendantFonts [6 0 R] >>',
        '<< /Type /Font /Subtype /CIDFontType0 /BaseFont /HeiseiMin-W3 /CIDSystemInfo << /Registry (Adobe) /Ordering (Japan1) /Supplement 2 >> /FontDescriptor 7 0 R /DW 1000 >>',
        '<< /Type /FontDescriptor /FontName /HeiseiMin-W3 /Flags 4 /FontBBox [-250 -250 1500 1500] /ItalicAngle 0 /Ascent 880 /Descent -120 /CapHeight 880 /StemV 90 >>',
    ])
}

/** canvas 上非白色采样点的占比：证明真的画出了内容，而不是只有一张空白位图。 */
async function inkRatio(canvas: Locator): Promise<number> {
    return canvas.evaluate((element: HTMLCanvasElement) => {
        const context = element.getContext('2d')!
        const data = context.getImageData(0, 0, element.width, element.height).data
        const stride = 4 * 97 // 落在像素的 R 通道上
        let samples = 0
        let ink = 0
        for (let i = 0; i < data.length; i += stride) {
            samples++
            if (data[i]! < 128 && data[i + 1]! < 128 && data[i + 2]! < 128) ink++
        }
        return ink / samples
    })
}

async function openTreeEntry(page: Page, name: string) {
    // viewer 打开时移动端的工作区抽屉是关着的；以 Files 标签是否可见判断抽屉开合
    // （关闭的抽屉里的文件行仍可能报告可见，直接点会点不到）
    const filesTab = page.getByRole('tab', { name: 'Files', exact: true })
    if (!await filesTab.isVisible()) await page.getByTitle('Workspace (Ctrl+B)', { exact: true }).click()
    await expect(filesTab).toBeVisible()
    const entry = page.getByTitle(name, { exact: true })
    await expect(entry).toBeVisible()
    return entry
}

/** 关闭 viewer：移动端 viewer 全屏盖住工作区抽屉，开下一个文件前必须先关（与其他 e2e 的做法一致）。 */
async function closeViewer(viewer: Locator) {
    if (await viewer.isVisible()) await viewer.getByRole('button', { name: 'Close', exact: true }).click()
    await expect(viewer).not.toBeVisible()
}

async function screenshot(page: Page, testInfo: TestInfo, name: string) {
    const file = testInfo.outputPath(name)
    await page.screenshot({ path: file })
    await testInfo.attach(name.replace(/\.png$/, ''), { path: file, contentType: 'image/png' })
}

async function runPdfPreviewScenario(stack: E2EStack, page: Page, testInfo: TestInfo) {
    writeFileSync(join(stack.workspaceDir, 'manual.pdf'), latinPdf(['SeedCode PDF preview 141421', 'Second page 271828']))
    writeFileSync(join(stack.workspaceDir, 'youkou.pdf'), cjkPdf('日本語 招生要項 2026'))
    writeFileSync(join(stack.workspaceDir, 'blocked.docx'), Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0]))

    const requested: string[] = []
    page.on('request', request => requested.push(new URL(request.url()).pathname))

    await stack.open(page)
    const userAgent = await page.evaluate(() => navigator.userAgent)
    testInfo.annotations.push({ type: 'userAgent', description: userAgent })

    // 先开一个文本文件：此刻 pdf.js 的任何字节都不该被取（核心库 / worker / 查看器块 / CMap 与字体资源）
    const textResponse = page.waitForResponse(r => /\/workspace\/file\?path=placeholder\.txt(&|$)/.test(r.url()))
    await (await openTreeEntry(page, 'placeholder.txt')).click()
    await textResponse
    const textViewer = page.getByRole('region', { name: /placeholder\.txt$/i })
    await expect(textViewer).toBeVisible()
    expect(requested.filter(path => PDF_JS_ASSET.test(path)), 'pdf.js must stay unloaded until a PDF opens').toEqual([])
    await closeViewer(textViewer)

    const rawResponse = page.waitForResponse(r => /\/workspace\/raw\?path=manual\.pdf(&|$)/.test(r.url()))
    await (await openTreeEntry(page, 'manual.pdf')).click()
    const viewer = page.getByRole('region', { name: /manual\.pdf$/i })
    await expect(viewer).toBeVisible()

    // 认证 raw 端点：inline（无 attachment）application/pdf，声明可 Range
    const response = await rawResponse
    expect(response.status(), 'raw pdf status').toBe(200)
    expect(response.headers()['content-type']).toBe('application/pdf')
    expect(await response.headerValue('content-disposition')).toBeNull()
    expect(response.headers()['accept-ranges']).toBe('bytes')

    // 所有平台统一走 pdf.js 查看器：没有 iframe，canvas 真的画出页面，文本层带可选文字
    const toolbar = viewer.getByRole('toolbar')
    await expect(toolbar).toBeVisible()
    await expect(viewer.locator('iframe')).toHaveCount(0)
    const firstPage = viewer.locator('.pdf-page[data-page="1"] canvas.pdf-page-canvas')
    await expect(firstPage).toHaveAttribute('data-rendered', 'true', { timeout: 30_000 })
    expect(await inkRatio(firstPage), 'first page must be painted').toBeGreaterThan(0.005)
    await expect(viewer.locator('.textLayer').first()).toContainText('SeedCode PDF preview 141421')

    // 懒加载：打开 PDF 之后才取 pdf.js 核心 chunk、worker 与标准字体（Symbol,Italic 没有可替代的系统字体）
    const pdfAssets = requested.filter(path => PDF_JS_ASSET.test(path))
    expect(pdfAssets.some(path => /\/static\/pdf\.min-[\w-]+\.js$/.test(path)), 'pdf.js core chunk').toBe(true)
    expect(pdfAssets.some(path => /\/static\/pdf\.worker\.min-[\w-]+\.mjs$/.test(path)), 'pdf.js worker').toBe(true)
    expect(pdfAssets.some(path => /\/static\/pdfjs\/[^/]+\/standard_fonts\/FoxitSymbol\.pfb$/.test(path)), 'standard font').toBe(true)

    // 缩放：按钮放大一档 = ×1.25（CSS 尺寸与位图都跟着变），「适应宽度」铺满可视宽度后可切回
    const widthBefore = (await firstPage.boundingBox())!.width
    const bitmapBefore = await firstPage.evaluate((canvas: HTMLCanvasElement) => canvas.width)
    const zoomLabel = toolbar.getByText(/^\d+%$/)
    const zoomBefore = await zoomLabel.textContent()
    await toolbar.getByRole('button', { name: 'Zoom in', exact: true }).click()
    await expect(zoomLabel).not.toHaveText(zoomBefore!)
    expect((await firstPage.boundingBox())!.width / widthBefore, 'one zoom step is x1.25').toBeCloseTo(1.25, 1)
    await expect.poll(() => firstPage.evaluate((canvas: HTMLCanvasElement) => canvas.width)).toBeGreaterThan(bitmapBefore * 1.2)
    await expect(firstPage).toHaveAttribute('data-rendered', 'true', { timeout: 30_000 })

    // 翻页：下一页 / 上一页，页码输入框跟随；末页时「下一页」禁用；页码可直接输入跳转
    const pageInput = toolbar.getByRole('textbox', { name: 'Page number' })
    await expect(pageInput).toHaveValue('1')
    await toolbar.getByRole('button', { name: 'Next page', exact: true }).click()
    await expect(pageInput).toHaveValue('2')
    await expect(toolbar.getByRole('button', { name: 'Next page', exact: true })).toBeDisabled()
    await expect(viewer.locator('.pdf-page[data-page="2"] canvas.pdf-page-canvas')).toHaveAttribute('data-rendered', 'true')
    await expect(viewer.locator('.pdf-page[data-page="2"] .textLayer')).toContainText('Second page 271828')
    await toolbar.getByRole('button', { name: 'Previous page', exact: true }).click()
    await expect(pageInput).toHaveValue('1')
    await pageInput.fill('2')
    await pageInput.press('Enter')
    await expect(pageInput).toHaveValue('2')

    const fitButton = toolbar.getByRole('button', { name: 'Fit width', exact: true })
    await fitButton.click()
    await expect(toolbar.getByRole('button', { name: 'Reset zoom', exact: true })).toHaveAttribute('aria-pressed', 'true')
    const usableWidth = await viewer.locator('.pdf-scroll').evaluate(element => element.clientWidth - 24)
    const fittedWidth = (await viewer.locator('.pdf-page[data-page="1"]').boundingBox())!.width
    expect(fittedWidth / usableWidth, 'fit width fills the visible width').toBeCloseTo(1, 1)

    // 留存渲染证据
    await screenshot(page, testInfo, 'pdf-preview.png')

    // 下载入口保留：工具栏按钮与 ⋮ 菜单走同一服务端通道。安卓 WebView UA 下浏览器走 location.href 兜底
    // （真实 WebView 由原生 DownloadListener 接管），浏览器自动化里观察不到下载事件，只验按钮存在。
    const toolbarDownload = toolbar.getByRole('button', { name: 'Download', exact: true })
    await expect(toolbarDownload).toBeVisible()
    if (!/; wv\)/.test(userAgent)) {
        const download = page.waitForEvent('download')
        await toolbarDownload.click()
        expect((await download).suggestedFilename()).toBe('manual.pdf')
    }

    // Escape 会连带关闭 viewer 本身（WorkspaceViewer 的全局 Esc），之后按实际状态决定是否再点 Close。
    await viewer.getByRole('button', { name: 'More actions', exact: true }).click()
    await expect(page.getByRole('menuitem', { name: 'Download', exact: true })).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(page.getByRole('menuitem', { name: 'Download', exact: true })).toBeHidden()
    await closeViewer(viewer)

    // 日文：CMap 资源经真实静态托管取回，文本层解出正确文字
    const cmapResponse = page.waitForResponse(r => /\/static\/pdfjs\/[^/]+\/cmaps\/UniJIS-UCS2-H\.bcmap$/.test(r.url()))
    await (await openTreeEntry(page, 'youkou.pdf')).click()
    const cjkViewer = page.getByRole('region', { name: /youkou\.pdf$/i })
    await expect(cjkViewer).toBeVisible()
    await expect(cjkViewer.locator('iframe')).toHaveCount(0)
    await expect(cjkViewer.locator('.pdf-page[data-page="1"] canvas.pdf-page-canvas')).toHaveAttribute('data-rendered', 'true', { timeout: 30_000 })
    expect((await cmapResponse).status(), 'cmap asset').toBe(200)
    await expect(cjkViewer.locator('.textLayer').first()).toContainText('日本語 招生要項 2026')
    // 小屏默认缩放下这行字只占页面很小一块，阈值只用来排除「整页空白」（空白页为 0）
    expect(await inkRatio(cjkViewer.locator('.pdf-page[data-page="1"] canvas.pdf-page-canvas')), 'cjk glyphs must be painted').toBeGreaterThan(0.002)
    await screenshot(page, testInfo, 'pdf-preview-cjk.png')
    await closeViewer(cjkViewer)

    // 回归：白名单外的文档（docx）仍是二进制横幅，且不发 raw 请求
    let rawForDocx = 0
    page.on('response', r => { if (/\/workspace\/raw\?path=blocked\.docx/.test(r.url())) rawForDocx++ })
    await (await openTreeEntry(page, 'blocked.docx')).click()
    const docxViewer = page.getByRole('region', { name: /blocked\.docx$/i })
    await expect(docxViewer).toBeVisible()
    await expect(docxViewer.getByText('Binary file, cannot preview')).toBeVisible()
    await expect(docxViewer.locator('iframe, canvas.pdf-page-canvas')).toHaveCount(0)
    expect(rawForDocx, 'docx must not hit the raw preview endpoint').toBe(0)
}

test('workspace PDF renders in the pdf.js viewer on desktop and mobile browser user agents, with download kept and other documents staying binary', async ({ stack, page }, testInfo) => {
    await runPdfPreviewScenario(stack, page, testInfo)
})

// 安卓 System WebView（UA 带 wv）：没有原生 PDF 查看器的那类环境，必须渲染出同一个 pdf.js 查看器。
// 只在移动 project（触屏 + 390×844）上叠加 WebView UA；桌面 project 已由上面的用例覆盖桌面 UA。
test.describe('Android System WebView UA', () => {
    test.use({ userAgent: ANDROID_WEBVIEW_UA })
    test.skip(({ isMobile }) => !isMobile, 'the WebView user agent only applies to the mobile layout project')
    test('workspace PDF renders in the same pdf.js viewer under the Android WebView user agent', async ({ stack, page }, testInfo) => {
        await runPdfPreviewScenario(stack, page, testInfo)
    })
})
