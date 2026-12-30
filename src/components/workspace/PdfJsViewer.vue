<script setup lang="ts">
/**
 * 内嵌 PDF 查看器：pdf.js 渲染到 canvas + 文本层。桌面 WebView2 / 安卓 WebView / 移动 Web 统一走这里，
 * 不依赖各平台的原生 PDF 能力、也不按平台分流（安卓 WebView 没有原生 PDF 查看器）。
 *
 * - 数据：props.src 是父组件经认证 raw 端点取回、显式定型为 application/pdf 的 blob object URL，
 *   这里 fetch 成 ArrayBuffer 交给 getDocument。下载 / 用系统程序打开交给父组件（走服务端通道，
 *   不依赖这份 blob，预览失败或超限时仍可下载）
 * - 懒加载：本组件由父组件以 defineAsyncComponent 异步引入；pdf.js 核心、worker、CMap/字体资源
 *   只在打开 PDF 之后才取（见 pdfjs-loader.ts）
 * - 版式：单列连续滚动。IntersectionObserver 只为视口上下各一屏多的页面创建 canvas / 文本层，
 *   滚远即销毁并释放该页解码缓存（page.cleanup，与 pdf.js 官方查看器销毁页视图同口径），内存与总页数无关；
 *   缩放只重渲染当前激活的页。混排尺寸的页在后台逐页探测，回填时按视口中点的滚动锚点补偿 scrollTop
 * * - 缩放：布局驱动（页宽高 = 原始尺寸 × 缩放），平移交给原生滚动。双指捏合、Ctrl+滚轮 / 触控板捏合
 *   以手势位置为锚点，按钮以视口中心为锚点；连续手势期间已渲染的页先被 CSS 拉伸，手势停稳后
 *   按新比例重渲染（按钮缩放立即重渲染）
 * - 清晰度：canvas 位图 = CSS 尺寸 × devicePixelRatio，受 maxCanvasPixels 约束时按比例降低输出倍率
 *   （移动端 WebView 的大 canvas 有面积 / 内存上限，超限会黑块甚至崩溃）
 * - 文本层：pdf.js 的 TextLayer 叠在 canvas 上，提供与原生查看器同级的文本选择 / 复制。字号 / 尺寸
 *   由 CSS 变量逐页解析：--scale-factor 是该页的内联缩放，--user-unit 取自该页 /UserUnit，
 *   --total-scale-factor = 两者之积（在文本层容器上算，根节点读不到子页的变量）；页的 /Rotate 由 data-main-rotation 样式处理
 * - 日文 / 中文：非内嵌 CJK 字体靠 CMap 解码文字、系统字体绘制字形，资源目录由 pdfjs-loader 给出
 * - 失败可见：单页渲染失败在该页上盖错误提示（含重试），不只是一行控制台日志
 *
 * 几何换算（页面定位、缩放锚点）在 pdf-viewer-math.ts，纯函数且有单测。
 */
import { ref, computed, watch, nextTick, onMounted, onBeforeUnmount, useTemplateRef } from 'vue'
import { useI18n } from 'vue-i18n'
import {
    ChevronLeftIcon, ChevronRightIcon,
    MagnifyingGlassMinusIcon, MagnifyingGlassPlusIcon, ArrowsPointingOutIcon,
    ArrowDownTrayIcon, ArrowTopRightOnSquareIcon, DocumentTextIcon,
} from '@heroicons/vue/24/outline'
import type { PDFDocumentProxy, PDFPageProxy, RenderTask } from 'pdfjs-dist'
import { loadPdfJs, type PdfJs, type PdfJsRuntime } from './pdfjs-loader'
import {
    PAGE_PADDING, MIN_SCALE, MAX_SCALE,
    clampScale, defaultScale, fitWidthScale, pageOrigin, pageAtOffset,
    anchorAt, scrollForAnchor, scrollAnchorAt, scrollTopForAnchor, wheelZoomFactor,
    type PageSize, type ZoomMode,
} from './pdf-viewer-math'

const props = defineProps<{
    /** PDF 的 blob object URL（父组件经认证 raw 端点取回并定型为 application/pdf）。 */
    src: string
    /** 文件名，用作文档区的无障碍名称。 */
    name: string
    /** 是否提供「用系统程序打开」：门控与 ⋮ 菜单一致（Tauri 桌面 + 本地网关），由父组件判定。 */
    canOpenLocally?: boolean
}>()
const emit = defineEmits<{
    /** 工具栏下载：父组件走服务端下载通道（流式落盘，不受预览的 64MB 上限约束）。 */
    (e: 'download'): void
    (e: 'open-locally'): void
}>()

const { t } = useI18n()

type Phase = 'loading' | 'ready' | 'error'
/** 当前激活（视口附近、持有 canvas / 文本层）的一页。 */
interface ActivePage {
    canvas: HTMLCanvasElement
    /** pdf.js 文本层容器；首次渲染完成后才创建。 */
    textLayer: HTMLDivElement | null
    text: InstanceType<PdfJs['TextLayer']> | null
    task: RenderTask | null
    /** 本页的 pdf.js 页对象：离屏时对它 cleanup() 释放解码缓存。 */
    page: PDFPageProxy | null
    /** 每次重渲染自增；异步步骤回来时比对，过期即丢弃。 */
    token: number
}

/** 按钮缩放步进；连续手势停稳这么久后才按新比例重渲染。 */
const ZOOM_STEP = 1.25
const RERENDER_DELAY_MS = 150
/** 页码跳转后滚动位置与落点相差不超过这么多（px）时，页码仍保持跳转目标。 */
const JUMP_SLACK = 24
/** 单页 canvas 最长边上限。 */
const MAX_CANVAS_EDGE = 8192
/** 单页 canvas 位图像素上限：触屏为主的小屏设备 2^23（约 32MB RGBA），桌面 2^24（同 pdf.js 官方查看器默认值）。 */
const maxCanvasPixels = typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches ? 2 ** 23 : 2 ** 24

const phase = ref<Phase>('loading')
const errorMessage = ref('')
const errorKind = ref<'load' | 'encrypted'>('load')
/** 已渲染出过页面：之后滚到尚未渲染的页也不再盖加载层。 */
const firstRenderDone = ref(false)
/** 各页 scale=1 的尺寸；未探测的页先沿用首页尺寸占位，后台逐页探测后修正。 */
const pageSizes = ref<PageSize[]>([])
/** 渲染失败的页 → 错误信息：在该页上盖用户可见的提示（含重试），滚离再滚回也会自动重试。 */
const failedPages = ref(new Map<number, string>())
const scale = ref(1)
const zoomMode = ref<ZoomMode>('default')
const currentPage = ref(1)
const pageInput = ref('1')

const scrollerRef = useTemplateRef<HTMLDivElement>('scrollerRef')
const pageInputRef = useTemplateRef<HTMLInputElement>('pageInputRef')
const isReady = computed(() => phase.value === 'ready')
const pageCount = computed(() => pageSizes.value.length)
const zoomPercent = computed(() => Math.round(scale.value * 100))

let runtime: PdfJsRuntime | null = null
let pdfDocument: PDFDocumentProxy | null = null
let loadingTask: ReturnType<PdfJs['getDocument']> | null = null
let observer: IntersectionObserver | null = null
let resizeObserver: ResizeObserver | null = null
const pageElements = new Map<number, HTMLDivElement>()
const activePages = new Map<number, ActivePage>()
let loadSeq = 0
let disposed = false
let rerenderTimer: number | null = null
let scrollFrame = 0
let resizeFrame = 0
let pinchFrame = 0
/** 页码跳转的落点：小页 / 末页滚不到顶时视口中点会落在别的页，落点附近以跳转目标为准。 */
let jumpAnchor: { page: number; top: number } | null = null

async function openDocument(src: string) {
    const seq = ++loadSeq
    releaseDocument()
    phase.value = 'loading'
    errorMessage.value = ''
    errorKind.value = 'load'
    try {
        const [loaded, data] = await Promise.all([loadPdfJs(), fetch(src).then(response => response.arrayBuffer())])
        if (seq !== loadSeq) return
        runtime = loaded
        const task = loaded.openDocument(data)
        loadingTask = task
        task.onPassword = () => {
            // 不做密码输入 UI：按加密文档报错，并保留下载入口
            errorKind.value = 'encrypted'
            void task.destroy().catch(() => undefined)
        }
        const opened = await task.promise
        if (seq !== loadSeq) {
            void opened.destroy().catch(() => undefined)
            return
        }
        pdfDocument = opened
        const first = await opened.getPage(1)
        if (seq !== loadSeq) return
        const base = first.getViewport({ scale: 1 })
        pageSizes.value = Array.from({ length: opened.numPages }, () => ({ width: base.width, height: base.height }))
        currentPage.value = 1
        pageInput.value = '1'
        if (scrollerRef.value) {
            scrollerRef.value.scrollTop = 0
            scrollerRef.value.scrollLeft = 0
        }
        phase.value = 'ready'
        // 等页面占位盒进 DOM 后再登记观察；首批渲染由 IntersectionObserver 的首次回调触发
        await nextTick()
        if (seq !== loadSeq) return
        observePages()
        applyZoomMode()
        void discoverPageSizes(seq)
    } catch (error) {
        if (seq !== loadSeq) return
        releaseDocument()
        phase.value = 'error'
        errorMessage.value = error instanceof Error ? error.message : String(error)
    }
}

/** 后台逐页取真实尺寸（顺序进行，不与首批渲染抢占 worker），修正沿用首页尺寸的占位盒。
 *  回填会改变其后所有页的位置：以视口中点的内容点为锚补偿 scrollTop，正在看的内容与页码保持不动。 */
async function discoverPageSizes(seq: number) {
    const pages = pdfDocument?.numPages ?? 0
    for (let page = 2; page <= pages; page++) {
        if (seq !== loadSeq || !pdfDocument) return
        try {
            const viewport = (await pdfDocument.getPage(page)).getViewport({ scale: 1 })
            if (seq !== loadSeq) return
            const size = pageSizes.value[page - 1]
            if (!size || (size.width === viewport.width && size.height === viewport.height)) continue
            const scroller = scrollerRef.value
            // 先按旧布局记锚点（视口中点的内容点 + 锚点页左边），再改尺寸；等 Vue 把新页高写进 DOM 后（nextTick 在微任务内完成，
            // 中间不会绘制）再补滚动位置
            const anchor = scroller ? scrollAnchorAt(pageSizes.value, scroller.scrollTop, scroller.clientHeight, scale.value) : null
            const leftBefore = anchor && scroller ? pageOrigin(pageSizes.value, anchor.page, scale.value, scroller.clientWidth).left : 0
            size.width = viewport.width
            size.height = viewport.height
            if (!scroller || !anchor) continue
            await nextTick()
            if (seq !== loadSeq || disposed || !scrollerRef.value) return
            scroller.scrollTop = scrollTopForAnchor(pageSizes.value, anchor, scroller.clientHeight, scale.value)
            // 窄页在更宽的内容区里重新居中会横移：锚点页左边移动多少，scrollLeft 跟多少
            scroller.scrollLeft = Math.max(0, scroller.scrollLeft + pageOrigin(pageSizes.value, anchor.page, scale.value, scroller.clientWidth).left - leftBefore)
            // 刚跳页且落点未变：同步落点，页码继续以跳转目标为准
            if (jumpAnchor) jumpAnchor.top = scroller.scrollTop
        } catch {
            return // 文档已销毁
        }
    }
}

/** 释放当前文档：销毁 worker、清掉 canvas / 文本层与观察器。 */
function releaseDocument() {
    observer?.disconnect()
    observer = null
    for (const page of [...activePages.keys()]) deactivate(page)
    pageElements.clear()
    pageSizes.value = []
    failedPages.value.clear()
    jumpAnchor = null
    firstRenderDone.value = false
    const opened = pdfDocument
    const task = loadingTask
    pdfDocument = null
    loadingTask = null
    // destroy 同时终止该文档专用的 worker；未加载完的任务与已加载的文档指向同一资源，只销毁一次
    if (opened) void opened.destroy().catch(() => undefined)
    else if (task) void task.destroy().catch(() => undefined)
    // TextLayer 在 document.body 上缓存测量用 canvas，没有进行中的文本层时一并回收
    runtime?.pdfjs.TextLayer.cleanup()
}

function observePages() {
    const scroller = scrollerRef.value
    if (!scroller) return
    observer?.disconnect()
    observer = new IntersectionObserver(entries => {
        for (const entry of entries) {
            const page = Number((entry.target as HTMLElement).dataset.page)
            if (entry.isIntersecting) activate(page)
            else deactivate(page)
        }
    }, { root: scroller, rootMargin: '125% 0px' })
    pageElements.clear()
    for (const element of scroller.querySelectorAll<HTMLDivElement>('.pdf-page')) {
        pageElements.set(Number(element.dataset.page), element)
        observer.observe(element)
    }
}

function activate(page: number) {
    const element = pageElements.get(page)
    if (!element || !pdfDocument || activePages.has(page)) return
    const canvas = document.createElement('canvas')
    canvas.className = 'pdf-page-canvas'
    element.append(canvas)
    failedPages.value.delete(page) // 回到视口 = 自动重试
    activePages.set(page, { canvas, textLayer: null, text: null, task: null, page: null, token: 0 })
    void renderPage(page)
}

/** 页离开视口附近：取消渲染、移除 canvas / 文本层，并释放该页的解码图片等缓存（pdf.js 官方查看器销毁页视图时
 *  同样调用 page.cleanup）。cleanup 对正在渲染的页只登记不执行（pdf.js 内部等渲染结束再清），不会清掉别的激活中的渲染。 */
function deactivate(page: number) {
    const state = activePages.get(page)
    if (!state) return
    activePages.delete(page)
    state.token++
    state.task?.cancel()
    state.text?.cancel()
    state.canvas.remove()
    state.textLayer?.remove()
    state.page?.cleanup()
}

/** 渲染（或按当前缩放重渲染）一页：先铺 canvas，再建 / 重排文本层。 */
async function renderPage(page: number) {
    const state = activePages.get(page)
    const pdfJs = runtime?.pdfjs
    if (!state || !pdfJs || !pdfDocument) return
    const token = ++state.token
    state.task?.cancel() // 取代同一页上一次未完成的渲染
    try {
        const pdfPage = await pdfDocument.getPage(page)
        if (!isLive(page, state, token)) {
            pdfPage.cleanup() // 取页期间该页已离屏（或被重新激活后由新一次渲染接管）：这份没人用了，立刻释放
            return
        }
        state.page = pdfPage
        const viewport = pdfPage.getViewport({ scale: scale.value })
        // 文本层先按新布局重排（便宜），canvas 重绘期间选择层已与页面对齐
        state.text?.update({ viewport })
        const output = new pdfJs.OutputScale()
        output.limitCanvas(viewport.width, viewport.height, maxCanvasPixels, MAX_CANVAS_EDGE)
        state.canvas.width = Math.max(1, Math.floor(viewport.width * output.sx))
        state.canvas.height = Math.max(1, Math.floor(viewport.height * output.sy))
        delete state.canvas.dataset.rendered
        const context = state.canvas.getContext('2d', { alpha: false })
        if (!context) throw new Error('Canvas 2D context is unavailable')
        state.task = pdfPage.render({
            canvas: state.canvas,
            canvasContext: context,
            viewport,
            transform: output.scaled ? [output.sx, 0, 0, output.sy, 0, 0] : undefined,
        })
        await state.task.promise
        if (!isLive(page, state, token)) return
        state.canvas.dataset.rendered = 'true'
        firstRenderDone.value = true
        if (!state.text) {
            const container = document.createElement('div')
            container.className = 'textLayer'
            // 逐页写入文本层的缩放变量：--scale-factor 从本页 .pdf-page 的内联样式继承（Vue 按 scale 响应，连续手势的
            // CSS 拉伸期间文本层随之回流），--user-unit 是本页 /UserUnit（默认 1；canvas 的 CSS 尺寸已含它，
            // 文本层的 --total-scale-factor 必须同口径 = --scale-factor × --user-unit）。变量在容器上解析，不能放根节点
            container.style.setProperty('--user-unit', String(viewport.userUnit || 1))
            state.textLayer = container
            pageElements.get(page)?.append(container)
            const text = new pdfJs.TextLayer({ textContentSource: pdfPage.streamTextContent(), container, viewport })
            state.text = text
            await text.render()
        }
    } catch (error) {
        // 取消（切页 / 重新缩放 / 关闭）是正常流程；其余错误只影响这一页，不打断整个文档
        if (!isLive(page, state, token) || error instanceof pdfJs.RenderingCancelledException || error instanceof pdfJs.AbortException) return
        console.warn(`[PdfJsViewer] page ${page} failed to render`, error)
        // 用户可见：页面上盖错误提示；若是首屏，加载层也要揭开，否则用户只看到一直转圈
        failedPages.value.set(page, error instanceof Error ? error.message : String(error))
        firstRenderDone.value = true
    }
}

/** 页级渲染失败后的重试：清掉失败态按当前缩放重渲染（页仍激活时直接重画，否则重新激活）。 */
function retryPage(page: number) {
    failedPages.value.delete(page)
    const state = activePages.get(page)
    if (state) {
        // 文本层可能是失败的一环；update 仅重排已有字符，不能重新读取失败的文本流。
        // 重试时释放旧层，renderPage 按正常路径重建即可。
        state.text?.cancel()
        state.textLayer?.remove()
        state.text = null
        state.textLayer = null
        void renderPage(page)
    } else activate(page)
}

function isLive(page: number, state: ActivePage, token: number): boolean {
    return !disposed && activePages.get(page) === state && state.token === token
}

function scheduleRerender(immediate: boolean) {
    if (rerenderTimer !== null) {
        window.clearTimeout(rerenderTimer)
        rerenderTimer = null
    }
    if (!immediate) {
        rerenderTimer = window.setTimeout(() => {
            rerenderTimer = null
            rerenderActive()
        }, RERENDER_DELAY_MS)
        return
    }
    rerenderActive()
}

function rerenderActive() {
    for (const page of activePages.keys()) void renderPage(page)
}

/** 改变缩放并保持 anchor（相对滚动容器左上角）下的内容点不动；rerenderNow=false 用于连续手势，停稳后再重渲染。 */
function setZoom(next: number, anchor: { x: number; y: number }, mode: ZoomMode, rerenderNow = true) {
    const scroller = scrollerRef.value
    if (!scroller || pageSizes.value.length === 0) return
    const previous = scale.value
    const target = clampScale(next)
    const content = anchorAt(pageSizes.value, previous, scroller.clientWidth, scroller.scrollLeft, scroller.scrollTop, anchor.x, anchor.y)
    zoomMode.value = mode
    if (target === previous) return
    scale.value = target
    // 等 Vue 把新页尺寸写进 DOM 后再摆滚动位置：nextTick 在微任务内完成，中间不会绘制，不产生跳动
    void nextTick(() => {
        if (disposed) return
        const offset = scrollForAnchor(pageSizes.value, content, previous, target, scroller.clientWidth, anchor.x, anchor.y)
        scroller.scrollLeft = offset.left
        scroller.scrollTop = offset.top
    })
    scheduleRerender(rerenderNow)
}

/** 按 zoomMode 重算缩放（首页宽度 / 当前可视宽度）：首次加载、容器尺寸变化、切换模式时调用。 */
function applyZoomMode(rerenderNow = true) {
    const scroller = scrollerRef.value
    const first = pageSizes.value[0]
    if (!scroller || !first) return
    const target = zoomMode.value === 'fit-width'
        ? fitWidthScale(first.width, scroller.clientWidth)
        : defaultScale(first.width, scroller.clientWidth)
    // 锚在视口左上角：容器变宽变窄时，顶部正在看的那一页保持在原位
    setZoom(target, { x: 0, y: 0 }, zoomMode.value, rerenderNow)
}

function zoomBy(factor: number) {
    const scroller = scrollerRef.value
    if (!scroller) return
    setZoom(scale.value * factor, { x: scroller.clientWidth / 2, y: scroller.clientHeight / 2 }, 'custom')
}

function toggleFitWidth() {
    zoomMode.value = zoomMode.value === 'fit-width' ? 'default' : 'fit-width'
    applyZoomMode()
}

/** 跳到某页顶部；页比视口宽时让页的左边缘可见，否则回到水平起点。 */
function goToPage(page: number) {
    const scroller = scrollerRef.value
    if (!scroller || pageSizes.value.length === 0) return
    const target = Math.min(pageSizes.value.length, Math.max(1, Math.trunc(page) || 1))
    const origin = pageOrigin(pageSizes.value, target, scale.value, scroller.clientWidth)
    const width = (pageSizes.value[target - 1]?.width ?? 0) * scale.value
    const inView = origin.left >= scroller.scrollLeft && origin.left + width <= scroller.scrollLeft + scroller.clientWidth
    if (width > scroller.clientWidth || !inView) scroller.scrollLeft = Math.max(0, origin.left - PAGE_PADDING)
    scroller.scrollTop = Math.max(0, origin.top - PAGE_PADDING)
    jumpAnchor = { page: target, top: scroller.scrollTop }
    currentPage.value = target
}

function submitPageInput() {
    goToPage(Number(pageInput.value))
    pageInput.value = String(currentPage.value)
}

function onScroll() {
    if (scrollFrame) return
    scrollFrame = requestAnimationFrame(() => {
        scrollFrame = 0
        const scroller = scrollerRef.value
        if (!scroller || pageSizes.value.length === 0) return
        // 刚跳页、滚动位置还在落点附近：页码保持跳转目标
        if (jumpAnchor && Math.abs(scroller.scrollTop - jumpAnchor.top) < JUMP_SLACK) {
            currentPage.value = jumpAnchor.page
            return
        }
        jumpAnchor = null
        // 以视口中点所在的页为当前页：小屏上末页往往滚不到顶，按顶边判定会一直停在上一页
        currentPage.value = pageAtOffset(pageSizes.value, scroller.scrollTop + scroller.clientHeight / 2, scale.value)
    })
}

// 输入框聚焦期间不覆盖用户正在输入的页码
watch(currentPage, page => {
    if (document.activeElement !== pageInputRef.value) pageInput.value = String(page)
})

function onScrollerResize() {
    if (resizeFrame) return
    resizeFrame = requestAnimationFrame(() => {
        resizeFrame = 0
        // 手动缩放过就尊重用户的比例；跟随容器变化的只有 default / fit-width
        if (zoomMode.value !== 'custom') applyZoomMode(false)
    })
}

/** Ctrl+滚轮 / 触控板捏合缩放（普通滚轮交给原生滚动）。页面已禁用浏览器缩放，这里接管为文档缩放。 */
function onWheel(event: WheelEvent) {
    if (!event.ctrlKey) return
    event.preventDefault()
    const scroller = scrollerRef.value
    if (!scroller) return
    const rect = scroller.getBoundingClientRect()
    setZoom(scale.value * wheelZoomFactor(event.deltaY, event.deltaMode), { x: event.clientX - rect.left, y: event.clientY - rect.top }, 'custom', false)
}

// ── 双指捏合：Pointer Events 跟踪两个触摸指针的间距比。滚动区 touch-action 为 pan-x pan-y，
// 单指滚动仍由浏览器原生处理（接管时触发 pointercancel），双指捏合不被浏览器消费、事件送达这里。 ──
const pointers = new Map<number, { x: number; y: number }>()
let pinch: { distance: number; scale: number } | null = null

function startPinch(): { distance: number; scale: number } | null {
    const [a, b] = [...pointers.values()]
    return a && b ? { distance: Math.hypot(a.x - b.x, a.y - b.y) || 1, scale: scale.value } : null
}

function onPointerDown(event: PointerEvent) {
    const scroller = scrollerRef.value
    if (event.pointerType === 'mouse' || !scroller) return
    // 触摸指针一律捕获：手指滑出滚动区后 move / up 仍送达这里，捏合中不丢事件
    try {
        scroller.setPointerCapture(event.pointerId)
    } catch {
        // 指针已不活跃（极少见）：不捕获时滚动区内的事件仍能收到，不影响单指滚动
    }
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY })
    pinch = pointers.size === 2 ? startPinch() : null
}

function onPointerMove(event: PointerEvent) {
    if (!pointers.has(event.pointerId)) return
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY })
    // 高频 move 合并到每帧一次布局
    if (!pinch || pointers.size !== 2 || pinchFrame) return
    pinchFrame = requestAnimationFrame(applyPinch)
}

function applyPinch() {
    pinchFrame = 0
    const scroller = scrollerRef.value
    const [a, b] = [...pointers.values()]
    if (!scroller || !pinch || !a || !b) return
    const rect = scroller.getBoundingClientRect()
    setZoom(pinch.scale * (Math.hypot(a.x - b.x, a.y - b.y) / pinch.distance), {
        x: (a.x + b.x) / 2 - rect.left,
        y: (a.y + b.y) / 2 - rect.top,
    }, 'custom', false)
}

function onPointerUp(event: PointerEvent) {
    if (!pointers.delete(event.pointerId)) return
    if (pinch && pointers.size < 2) {
        pinch = null
        cancelAnimationFrame(pinchFrame)
        pinchFrame = 0
        scheduleRerender(true) // 手势结束：按最终比例重渲染
    } else if (pointers.size === 2) {
        pinch = startPinch()
    }
}

/** ←/→ 翻页，+/− 缩放，0 恢复默认缩放；上下 / PageUp / PageDown / Home / End 是滚动容器的原生行为。 */
function onKeydown(event: KeyboardEvent) {
    // 页码输入框里的按键是输入，不是快捷键
    if (event.ctrlKey || event.metaKey || event.altKey || (event.target as HTMLElement).tagName === 'INPUT') return
    let handled = true
    if (event.key === 'ArrowLeft') goToPage(currentPage.value - 1)
    else if (event.key === 'ArrowRight') goToPage(currentPage.value + 1)
    else if (event.key === '+' || event.key === '=') zoomBy(ZOOM_STEP)
    else if (event.key === '-') zoomBy(1 / ZOOM_STEP)
    else if (event.key === '0') { zoomMode.value = 'default'; applyZoomMode() }
    else handled = false
    if (handled) event.preventDefault()
}

onMounted(() => {
    scrollerRef.value?.addEventListener('wheel', onWheel, { passive: false })
    resizeObserver = new ResizeObserver(onScrollerResize)
    if (scrollerRef.value) resizeObserver.observe(scrollerRef.value)
    void openDocument(props.src)
})

onBeforeUnmount(() => {
    disposed = true
    loadSeq++
    if (rerenderTimer !== null) window.clearTimeout(rerenderTimer)
    cancelAnimationFrame(scrollFrame)
    cancelAnimationFrame(resizeFrame)
    cancelAnimationFrame(pinchFrame)
    scrollerRef.value?.removeEventListener('wheel', onWheel)
    resizeObserver?.disconnect()
    releaseDocument()
})
</script>

<template>
    <div class="pdf-js-viewer flex h-full w-full flex-col bg-base-200/60" @keydown="onKeydown">
        <div class="flex h-11 shrink-0 items-center gap-0.5 border-b border-base-content/10 px-1.5" role="toolbar" :aria-label="t('workspace.pdf.toolbar')">
            <button type="button" class="btn btn-ghost btn-sm btn-circle" :disabled="!isReady || currentPage <= 1"
                :title="t('workspace.pdf.previousPage')" :aria-label="t('workspace.pdf.previousPage')" @click="goToPage(currentPage - 1)">
                <ChevronLeftIcon class="h-5 w-5" />
            </button>
            <input ref="pageInputRef" v-model="pageInput" type="text" inputmode="numeric" autocomplete="off"
                class="input input-sm h-8 w-12 px-1 text-center text-sm tabular-nums" :disabled="!isReady"
                :aria-label="t('workspace.pdf.pageNumber')" @change="submitPageInput">
            <span class="px-0.5 text-sm text-base-content/70 tabular-nums" aria-hidden="true">/ {{ pageCount }}</span>
            <button type="button" class="btn btn-ghost btn-sm btn-circle" :disabled="!isReady || currentPage >= pageCount"
                :title="t('workspace.pdf.nextPage')" :aria-label="t('workspace.pdf.nextPage')" @click="goToPage(currentPage + 1)">
                <ChevronRightIcon class="h-5 w-5" />
            </button>

            <div class="flex-1" />

            <button type="button" class="btn btn-ghost btn-sm btn-circle" :disabled="!isReady || scale <= MIN_SCALE"
                :title="t('workspace.pdf.zoomOut')" :aria-label="t('workspace.pdf.zoomOut')" @click="zoomBy(1 / ZOOM_STEP)">
                <MagnifyingGlassMinusIcon class="h-5 w-5" />
            </button>
            <span class="w-12 text-center text-sm text-base-content/80 tabular-nums">{{ zoomPercent }}%</span>
            <button type="button" class="btn btn-ghost btn-sm btn-circle" :disabled="!isReady || scale >= MAX_SCALE"
                :title="t('workspace.pdf.zoomIn')" :aria-label="t('workspace.pdf.zoomIn')" @click="zoomBy(ZOOM_STEP)">
                <MagnifyingGlassPlusIcon class="h-5 w-5" />
            </button>
            <button type="button" class="btn btn-ghost btn-sm btn-circle" :disabled="!isReady" :aria-pressed="zoomMode === 'fit-width'"
                :title="zoomMode === 'fit-width' ? t('workspace.pdf.resetZoom') : t('workspace.pdf.fitWidth')"
                :aria-label="zoomMode === 'fit-width' ? t('workspace.pdf.resetZoom') : t('workspace.pdf.fitWidth')" @click="toggleFitWidth">
                <ArrowsPointingOutIcon class="h-5 w-5" />
            </button>

            <div class="flex-1" />

            <button v-if="canOpenLocally" type="button" class="btn btn-ghost btn-sm btn-circle"
                :title="t('workspace.menu.openLocally')" :aria-label="t('workspace.menu.openLocally')" @click="emit('open-locally')">
                <ArrowTopRightOnSquareIcon class="h-5 w-5" />
            </button>
            <button type="button" class="btn btn-ghost btn-sm btn-circle"
                :title="t('workspace.menu.download')" :aria-label="t('workspace.menu.download')" @click="emit('download')">
                <ArrowDownTrayIcon class="h-5 w-5" />
            </button>
        </div>

        <div class="pdf-stage">
            <div ref="scrollerRef" class="pdf-scroll" tabindex="0" :aria-label="t('workspace.pdf.document', { name })"
                @scroll.passive="onScroll"
                @pointerdown="onPointerDown" @pointermove="onPointerMove" @pointerup="onPointerUp" @pointercancel="onPointerUp">
                <div class="pdf-pages">
                    <div v-for="(size, index) in pageSizes" :key="index + 1" class="pdf-page" :data-page="index + 1"
                        :style="{ width: `${size.width * scale}px`, height: `${size.height * scale}px`, '--scale-factor': scale }">
                        <!-- 单页渲染失败：页上盖可见提示（含重试），canvas 已被重置为空白 -->
                        <div v-if="failedPages.has(index + 1)" class="pdf-page-error" role="alert">
                            <p>{{ t('workspace.pdf.renderError') }}</p>
                            <p v-if="failedPages.get(index + 1)" class="pdf-page-error-detail wrap-anywhere">{{ failedPages.get(index + 1) }}</p>
                            <button type="button" class="btn btn-sm" @click="retryPage(index + 1)">{{ t('common.retry') }}</button>
                        </div>
                    </div>
                </div>
            </div>

            <div v-if="!isReady || !firstRenderDone" class="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-2 bg-base-100/70 px-6 text-center text-sm text-base-content/70">
                <template v-if="phase === 'loading'">
                    <span class="loading loading-spinner loading-md text-primary" />
                    <span>{{ t('workspace.pdf.loading') }}</span>
                </template>
                <div v-else-if="phase === 'error'" role="alert" class="flex flex-col items-center gap-2">
                    <DocumentTextIcon class="h-8 w-8" />
                    <p>{{ errorKind === 'encrypted' ? t('workspace.pdf.encrypted') : t('workspace.pdf.loadFailed') }}</p>
                    <p v-if="errorKind === 'load' && errorMessage" class="max-w-full wrap-anywhere font-mono text-xs text-base-content/50">{{ errorMessage }}</p>
                </div>
            </div>
        </div>
    </div>
</template>

<style>
/*
 * 不用 scoped：canvas 与文本层是命令式创建的，带不上 scoped 的 data-v 标记，统一以 .pdf-js-viewer 前缀限定。
 * --user-unit / --total-scale-factor / --scale-round-* 是 pdf.js 文本层定位所依赖的 CSS 变量，取值同 pdfjs-dist
 * web/pdf_viewer.css 的 .pdfViewer .page；但必须在逐页元素上解析（见 .textLayer 规则）——自定义属性的 var() 在声明处
 * 求值后再继承，放在根节点上读不到子页内联的 --scale-factor，整条链变成 invalid，字号会退回继承值、选区错位。
 */
.pdf-js-viewer .pdf-stage {
    position: relative;
    flex: 1 1 auto;
    min-height: 0;
}
/* touch-action 只放行平移：单指滚动归浏览器，双指捏合的事件才会送达脚本；overflow-anchor 关掉浏览器的
   滚动锚定，避免与缩放时的显式滚动定位互相拉扯 */
.pdf-js-viewer .pdf-scroll {
    position: absolute;
    inset: 0;
    overflow: auto;
    touch-action: pan-x pan-y;
    overscroll-behavior: contain;
    overflow-anchor: none;
}
.pdf-js-viewer .pdf-pages {
    box-sizing: border-box;
    width: max-content;
    min-width: 100%;
    padding: 12px; /* PAGE_PADDING */
}
/* auto 外边距：页比内容区窄时居中，更宽时退成 0，左侧不会被居中裁掉 */
.pdf-js-viewer .pdf-page {
    position: relative;
    margin: 0 auto 12px; /* PAGE_GAP */
    background: #fff;
    box-shadow: 0 1px 4px rgb(0 0 0 / 0.3);
    contain: layout paint;
}
.pdf-js-viewer .pdf-page:last-child {
    margin-bottom: 0;
}
.pdf-js-viewer .pdf-page-canvas {
    position: absolute;
    inset: 0;
    display: block;
    width: 100%;
    height: 100%;
}
/* 单页渲染失败的提示：盖在页上（文本层 z-index 0 之上），不挡其它页 */
.pdf-js-viewer .pdf-page-error {
    position: absolute;
    inset: 0;
    z-index: 2;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 0.5rem;
    padding: 1rem;
    text-align: center;
    font-size: 0.875rem;
    color: #b91c1c;
    background: rgb(255 255 255 / 0.88);
}
.pdf-js-viewer .pdf-page-error-detail {
    max-width: 100%;
    font-family: ui-monospace, monospace;
    font-size: 0.75rem;
    opacity: 0.7;
}

/* 以下 .textLayer 规则摘自 pdfjs-dist@5.7.284 web/pdf_viewer.css（仅取文本选择所需的基座规则；
   查找高亮等与本查看器无关的规则未收录）。升级 pdfjs-dist 时需对照更新。 */
.pdf-js-viewer .textLayer {
    --csstools-color-scheme--light: initial;
    color-scheme: only light;
    position: absolute;
    inset: 0;
    overflow: clip;
    text-align: initial;
    line-height: 1;
    -webkit-text-size-adjust: none;
    text-size-adjust: none;
    forced-color-adjust: none;
    transform-origin: 0 0;
    caret-color: CanvasText;
    z-index: 0;
    /* 文本层承载选择 / 复制，覆盖应用可能的全局禁选 */
    -webkit-user-select: text;
    user-select: text;
    /* 逐页缩放链：--scale-factor 继承自本页 .pdf-page 的内联样式，--user-unit 由 renderPage 写在本容器上，
       --total-scale-factor 在这里求值（pdf.js 给容器写的 width/height = 总缩放 × 原始页宽高，字号同链） */
    --user-unit: 1;
    --total-scale-factor: calc(var(--scale-factor) * var(--user-unit));
    --scale-round-x: 1px;
    --scale-round-y: 1px;
    --min-font-size: 1;
    --text-scale-factor: calc(var(--total-scale-factor) * var(--min-font-size));
    --min-font-size-inv: calc(1 / var(--min-font-size));
}
.pdf-js-viewer .textLayer :is(span, br) {
    color: transparent;
    position: absolute;
    white-space: pre;
    cursor: text;
    transform-origin: 0% 0%;
}
.pdf-js-viewer .textLayer > :not(.markedContent),
.pdf-js-viewer .textLayer .markedContent span:not(.markedContent) {
    z-index: 1;
    --font-height: 0;
    font-size: calc(var(--text-scale-factor) * var(--font-height));
    --scale-x: 1;
    --rotate: 0deg;
    transform: rotate(var(--rotate)) scaleX(var(--scale-x)) scale(var(--min-font-size-inv));
}
.pdf-js-viewer .textLayer .markedContent {
    display: contents;
}
.pdf-js-viewer .textLayer span[role="img"] {
    -webkit-user-select: none;
    user-select: none;
    cursor: default;
}
.pdf-js-viewer .textLayer ::selection {
    background: rgba(0 0 255 / 0.25);
}
/* 带 /Rotate 的页（扫描件常见）：canvas 画的是旋转后的内容，文本层容器仍是未旋转的宽高，
   由 pdf.js 写入的 data-main-rotation 旋转并对齐到页盒（同 pdf_viewer.css 的 [data-main-rotation] 规则） */
.pdf-js-viewer .textLayer[data-main-rotation="90"] {
    transform: rotate(90deg) translateY(-100%);
}
.pdf-js-viewer .textLayer[data-main-rotation="180"] {
    transform: rotate(180deg) translate(-100%, -100%);
}
.pdf-js-viewer .textLayer[data-main-rotation="270"] {
    transform: rotate(270deg) translateX(-100%);
}
/* pdf.js 文本层挂在 document.body 上的测量用 canvas（在组件根之外，不能加前缀） */
.hiddenCanvasElement {
    position: absolute;
    top: 0;
    left: 0;
    width: 0;
    height: 0;
    display: none;
}
</style>
