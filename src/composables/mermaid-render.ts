import mermaid, { MermaidConfig } from 'mermaid'
import { useToast } from './useToast'
import { i18n } from '../i18n'
import { getMermaidCache, isMermaidDarkTheme, setMermaidCache } from '../utils/markdown/mermaid-cache'
import { writeClipboard } from '../utils/clipboard.ts'
import { saveBlob } from '../utils/fileDownload.ts'

/** 判定是否为确定的 Mermaid 语法/解析错误（仅此类错误写入缓存，避免瞬态异常永久污染缓存） */
export function isMermaidSyntaxError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const err = error as { name?: unknown; message?: unknown; str?: unknown; hash?: unknown }
  const name = typeof err.name === 'string' ? err.name : ''
  if (name === 'UnknownDiagramError' || name === 'SyntaxError') return true
  if (err.hash && typeof err.hash === 'object' && ('expected' in err.hash || 'token' in err.hash)) {
    return true
  }
  const msg = typeof err.message === 'string'
    ? err.message
    : (typeof err.str === 'string' ? err.str : '')
  return /(?:parse|syntax|lexical)\s+error|no diagram type detected|expecting\s+.+,\s+got\s+/i.test(msg)
}

/** 单调递增渲染序号，防并发 mermaid.render 产生 DOM ID 碰撞 */
let mermaidRenderSeq = 0

/** HTML 转义：错误路径里的错误消息与原始图表代码都会拼进 innerHTML，
 *  未转义即 XSS（代码审核 #1） */
const escapeHtml = (text: string) => text
  .replaceAll('&', '&amp;')
  .replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;')
  .replaceAll('"', '&quot;')
  .replaceAll("'", '&#39;')

//该文件不放在./markdown-it-mermaid中因为使用document..不能被works引用

// 根据模式获取对应的mermaid配置
function getMermaidConfig(isDark: boolean): MermaidConfig {


    return {
        startOnLoad: false,
        theme: isDark ? "base" : "forest", // 暗色模式严格对齐参考配色，亮色模式保持 forest
        darkMode: isDark,
        ...(isDark ? {
            themeVariables: {
                background: '#181818',
                primaryColor: '#242424',
                primaryTextColor: '#efefef',
                primaryBorderColor: '#00b1ff',
                secondaryColor: '#2a2a2a',
                secondaryTextColor: '#efefef',
                secondaryBorderColor: '#2e2e2e',
                tertiaryColor: '#1c1c1c',
                tertiaryTextColor: '#d4d4d4',
                tertiaryBorderColor: '#2e2e2e',
                lineColor: '#8a8a8a',
                textColor: '#efefef',
                mainBkg: '#242424',
                nodeBorder: '#2e2e2e',
                clusterBkg: '#1c1c1c',
                clusterBorder: '#2e2e2e',
                edgeLabelBackground: '#242424',
                actorBkg: '#242424',
                actorBorder: '#00b1ff',
                actorTextColor: '#efefef',
                noteBkgColor: '#2a2a2a',
                noteBorderColor: '#2e2e2e',
                noteTextColor: '#efefef',
            },
        } : {}),
        look: "handDrawn",
        logLevel: 'error',
        // strict：图表代码来自 AI 输出，应用侧从未注册 mermaid click 回调，
        // loose 放大攻击面（允许内联事件/javascript: 链接）而无任何功能收益
        securityLevel: 'strict',
        fontFamily: '"Roboto", "PingFang SC", "Microsoft YaHei", sans-serif',
        fontSize: 16,
        flowchart: {
            htmlLabels: true,
            curve: 'basis', // 曲线风格: basis, cardinal, step
            useMaxWidth: true,
            padding: 10
        },
        sequence: {
            diagramMarginX: 50,
            diagramMarginY: 10,
            actorMargin: 50,
            width: 150,
            height: 65,
            boxMargin: 10,
            boxTextMargin: 5,
            noteMargin: 10,
            messageMargin: 35
        },
        gantt: {
            titleTopMargin: 25,
            barHeight: 20,
            barGap: 4,
            topPadding: 50,
            leftPadding: 75,
            gridLineStartPadding: 35,
            fontSize: 14,
            sectionFontSize: 14,
            numberSectionStyles: 4
        },
        suppressErrorRendering: true
    };
}


// 创建全局事件处理器
function setupGlobalMermaidEventHandlers() {
    // 拖动相关变量
    let isDragging = false;
    let startX = 0;
    let startY = 0;
    let currentX = 0;
    let currentY = 0;
    let activeContainer: HTMLElement | null = null;
    const scaleStep = 0.1; // 缩放步长

    const zoomAtCenter = (container: HTMLElement, delta: number) => {
        const oldScale = parseFloat(container.dataset.scale || '1');
        const newScale = oldScale + delta;
        if (newScale <= 0) return;

        // 获取容器的中心点
        const rect = container.getBoundingClientRect();
        const centerX = rect.width / 2;
        const centerY = rect.height / 2;
        const scaleFactor = newScale / oldScale;

        // 从当前容器读取平移值，避免多图之间共享拖动状态导致缩放漂移
        const translateX = parseFloat(container.dataset.translateX || '0');
        const translateY = parseFloat(container.dataset.translateY || '0');
        const newX = translateX - ((centerX / oldScale) * (scaleFactor - 1));
        const newY = translateY - ((centerY / oldScale) * (scaleFactor - 1));

        updateContainerTransform(container, newScale, newX, newY);
    };

    // 使用事件代理模式，在document级别监听所有控制按钮点击
    document.addEventListener('click', (e) => {
        const target = e.target as HTMLElement
        const button = target.closest('.mermaid-controls button') as HTMLElement
        if (!button) return  // 阻止默认行为


        // 找到当前图表相关元素
        const wrapper = button.closest('.mermaid-diagram-wrapper') as HTMLElement
        if (!wrapper) return

        const container = wrapper.querySelector('.mermaid-diagram-container') as HTMLElement
        const diagramElement = wrapper.querySelector('.mermaid-diagram') as HTMLElement
        // 检查是否存在错误容器
        const hasErrorContainer = diagramElement?.querySelector('.mermaid-error-container')
        // 只获取正常渲染的SVG，排除错误图标
        const svgEl = !hasErrorContainer ? diagramElement?.querySelector('svg') : null
        // 根据按钮类型执行不同操作
        if (button.classList.contains('mermaid-zoom-in')) {
            if (container) zoomAtCenter(container, scaleStep);
        }
        else if (button.classList.contains('mermaid-zoom-out')) {
            if (container && parseFloat(container.dataset.scale || '1') > scaleStep) {
                zoomAtCenter(container, -scaleStep);
            }
        }
        else if (button.classList.contains('mermaid-reset')) {
            if (container) {
                updateContainerTransform(container, 1, 0, 0);
            }
        }
        else if (button.classList.contains('mermaid-toggle-code')) {
            const codeContainer = wrapper.querySelector('.mermaid-code-container') as HTMLElement;
            if (codeContainer && container) {
                if (codeContainer.style.display === 'none') {
                    codeContainer.style.display = 'block';
                    container.style.display = 'none';
                    button.classList.add('active');
                } else {
                    codeContainer.style.display = 'none';
                    container.style.display = 'block';
                    button.classList.remove('active');
                }
            }
        }
        else if (button.classList.contains('mermaid-download')) {
            if (svgEl) {
                const svgText = svgEl.outerHTML
                const blob = new Blob([svgText], { type: 'image/svg+xml' })
                void (async () => {
                    try {
                        const savedPath = await saveBlob(blob, `mermaid-${Date.now()}.svg`)
                        useToast().success(i18n.global.t('chat.downloadImageSuccess', { path: savedPath }))
                    } catch (error) {
                        console.error('下载SVG图表失败:', error)
                        useToast().error(i18n.global.t('chat.downloadImageFailed'))
                    }
                })()
            } else {
                useToast().error("无法下载图表，因为图表渲染失败或不存在。")
            }
        }
        else if (button.classList.contains('mermaid-copy')) {
            // 复制图表代码
            const originalCode = decodeURIComponent(
                diagramElement?.getAttribute('data-mermaid') || ''
            )
            writeClipboard(originalCode)
                .then(() => useToast().success("图表代码已复制到剪贴板!"))
                .catch(() => useToast().error("复制失败，请手动选择并复制。"))
        }
    }, true) // 使用捕获阶段以确保事件被处理

    let activeWheelContainer: HTMLElement | null = null;
    let isCtrlPressed = false;

    const handleContainerWheel = (e: WheelEvent) => {
        if (!e.ctrlKey) return;

        const container = activeWheelContainer;
        if (!container || !container.isConnected) {
            detachContainerWheel();
            return;
        }

        // 阻止默认滚动/页面缩放行为
        e.preventDefault();
        if (e.deltaY === 0) return;

        // 获取容器的边界矩形
        const rect = container.getBoundingClientRect();

        // 计算鼠标在容器内的相对位置（考虑当前缩放）
        const mouseX = (e.clientX - rect.left);
        const mouseY = (e.clientY - rect.top);

        // 获取当前缩放和位置
        let oldScale = parseFloat(container.dataset.scale || '1');
        let newScale = oldScale;
        let translateX = parseFloat(container.dataset.translateX || '0');
        let translateY = parseFloat(container.dataset.translateY || '0');

        // 根据滚轮方向缩放
        if (e.deltaY < 0) {
            // 向上滚动 / 双指外扩，放大
            newScale = oldScale + scaleStep;
        } else {
            // 向下滚动 / 双指捏合，缩小
            if (oldScale > scaleStep) {
                newScale = oldScale - scaleStep;
            } else {
                return; // 防止缩放过小
            }
        }

        // 计算缩放比例变化
        const scaleFactor = newScale / oldScale;

        // 调整平移值，使缩放以鼠标位置为中心
        // 这个公式确保鼠标下的点在缩放前后保持相对位置不变
        const newTranslateX = translateX - ((mouseX / oldScale) * (scaleFactor - 1));
        const newTranslateY = translateY - ((mouseY / oldScale) * (scaleFactor - 1));

        // 应用变换
        updateContainerTransform(container, newScale, newTranslateX, newTranslateY);
    };

    const detachContainerWheel = () => {
        if (!activeWheelContainer) return;
        activeWheelContainer.classList.remove('ctrl-pressed');
        activeWheelContainer.removeEventListener('wheel', handleContainerWheel);
        activeWheelContainer = null;
    };

    const attachContainerWheel = (container: HTMLElement) => {
        if (activeWheelContainer === container) return;
        detachContainerWheel();
        activeWheelContainer = container;
        if (isCtrlPressed) {
            container.classList.add('ctrl-pressed');
        }
        container.addEventListener('wheel', handleContainerWheel, { passive: false });
    };

    // 按 .mermaid-diagram-container 的 pointerenter / pointerleave 按需挂/卸 { passive: false } wheel：
    // 既避免全页非 passive wheel 阻塞主滚动合成，又完整支持触控板双指捏合（ctrlKey=true 无 keydown）
    // 及先按 Ctrl 再切焦滚动场景
    document.addEventListener('pointerenter', (e) => {
        if (!(e.target instanceof Element)) return;
        const container = e.target.closest('.mermaid-diagram-container') as HTMLElement | null;
        if (container) {
            attachContainerWheel(container);
        }
    }, true);

    document.addEventListener('pointerleave', (e) => {
        if (activeWheelContainer && e.target === activeWheelContainer) {
            detachContainerWheel();
        }
    }, true);

    // 监听Ctrl键按下/释放，仅在当前命中图表容器上维护 zoom-in 光标样式（避免在 body 上切换类触发全页样式重算）
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Control') {
            isCtrlPressed = true;
            activeWheelContainer?.classList.add('ctrl-pressed');
        }
    });

    document.addEventListener('keyup', (e) => {
        if (e.key === 'Control') {
            isCtrlPressed = false;
            activeWheelContainer?.classList.remove('ctrl-pressed');
        }
    });

    // 当窗口失去焦点时，重置 Ctrl 状态并卸载当前容器 wheel 监听（同时清理 ctrl-pressed 类）
    window.addEventListener('blur', () => {
        isCtrlPressed = false;
        detachContainerWheel();
    });

    // 更新容器变换的辅助函数
    function updateContainerTransform(container: HTMLElement, scale: number, translateX: number, translateY: number) {
        container.style.transform = `scale(${scale}) translate(${translateX}px, ${translateY}px)`;
        container.dataset.scale = scale.toString();
        // 存储当前的平移值，以便在缩放时保持位置
        container.dataset.translateX = translateX.toString();
        container.dataset.translateY = translateY.toString();
    }

    // 鼠标/触摸共享拖拽状态机
    const beginDrag = (container: HTMLElement, clientX: number, clientY: number) => {
        isDragging = true;
        activeContainer = container;
        container.classList.add('dragging');
        startX = clientX;
        startY = clientY;
        currentX = parseFloat(container.dataset.translateX || '0');
        currentY = parseFloat(container.dataset.translateY || '0');
    };

    const moveDrag = (clientX: number, clientY: number) => {
        if (!isDragging || !activeContainer) return;
        const scale = parseFloat(activeContainer.dataset.scale || '1');
        const dx = (clientX - startX) / scale;
        const dy = (clientY - startY) / scale;
        updateContainerTransform(activeContainer, scale, currentX + dx, currentY + dy);
    };

    const endDrag = () => {
        if (isDragging && activeContainer) {
            currentX = parseFloat(activeContainer.dataset.translateX || '0');
            currentY = parseFloat(activeContainer.dataset.translateY || '0');
            activeContainer.classList.remove('dragging');
            isDragging = false;
            activeContainer = null;
        }
    };

    const resolveDragContainer = (target: EventTarget | null): HTMLElement | null => {
        const el = target as HTMLElement | null;
        if (!el || el.closest('.mermaid-controls')) return null;
        return el.closest('.mermaid-diagram-container') as HTMLElement | null;
    };

    const handleMouseMove = (e: MouseEvent) => moveDrag(e.clientX, e.clientY);

    const stopMouseDrag = () => {
        endDrag();
        document.removeEventListener('mousemove', handleMouseMove);
        document.removeEventListener('mouseup', stopMouseDrag);
        document.removeEventListener('mouseleave', stopMouseDrag);
    };

    // 鼠标按下事件 - 仅命中图表容器时按需挂载拖动监听，结束即卸载
    document.addEventListener('mousedown', (e) => {
        const container = resolveDragContainer(e.target);
        if (!container) return;

        // 阻止默认行为，防止文本选择
        e.preventDefault();
        beginDrag(container, e.clientX, e.clientY);

        document.addEventListener('mousemove', handleMouseMove);
        document.addEventListener('mouseup', stopMouseDrag);
        document.addEventListener('mouseleave', stopMouseDrag);
    });

    const handleTouchMove = (e: TouchEvent) => {
        if (!isDragging || !activeContainer || e.touches.length !== 1) return;
        e.preventDefault();
        moveDrag(e.touches[0].clientX, e.touches[0].clientY);
    };

    const stopTouchDrag = () => {
        endDrag();
        document.removeEventListener('touchmove', handleTouchMove);
        document.removeEventListener('touchend', stopTouchDrag);
        document.removeEventListener('touchcancel', stopTouchDrag);
    };

    // 触摸开始事件 - passive 避免阻塞页面常规滚动；仅命中图表容器时按需挂载 touchmove/touchend
    document.addEventListener('touchstart', (e) => {
        if (e.touches.length !== 1) return; // 只处理单指触摸
        const container = resolveDragContainer(e.target);
        if (!container) return;

        beginDrag(container, e.touches[0].clientX, e.touches[0].clientY);

        document.addEventListener('touchmove', handleTouchMove, { passive: false });
        document.addEventListener('touchend', stopTouchDrag);
        document.addEventListener('touchcancel', stopTouchDrag);
    }, { passive: true });
}



// 记录当前 mermaid.initialize 已应用的暗色模式，主题变更时按需惰性重配
let initializedDark: boolean | null = null
let mermaidConfigEpoch = 0
let globalHandlersInstalled = false

function ensureMermaidInitialized(): boolean {
    const isDark = isMermaidDarkTheme()
    if (initializedDark !== isDark) {
        ++mermaidConfigEpoch
        mermaid.initialize(getMermaidConfig(isDark))
        initializedDark = isDark
    }
    if (!globalHandlersInstalled) {
        globalHandlersInstalled = true
        setupGlobalMermaidEventHandlers()
    }
    return isDark
}

// 初始化mermaid配置
export function initializeMermaid() {
    ensureMermaidInitialized()
}

const ensureMermaidStyles = () => {
    if (document.getElementById('mermaid-interactive-styles')) return
    const styleEl = document.createElement('style')
    styleEl.id = 'mermaid-interactive-styles'
    styleEl.textContent = `
      .mermaid-diagram-wrapper {
        position: relative;
        margin: 10px 0;
        border: 1px solid var(--color-base-300, #e0e0e0);
        border-radius: 4px;
        overflow: hidden;
      }
      .mermaid-controls {
        position: absolute;
        top: 5px;
        right: 5px;
        display: flex;
        gap: 4px;
        background: color-mix(in oklab, var(--color-base-200, #f5f5f5) 85%, transparent);
        border-radius: 4px;
        padding: 2px;
        z-index: 10;
        opacity: 0.4;
        transition: opacity 0.2s;
      }
      .mermaid-diagram-wrapper:hover .mermaid-controls {
        opacity: 1;
      }
      .mermaid-controls button {
        background: transparent;
        border: none;
        cursor: pointer;
        width: 24px;
        height: 24px;
        display: flex;
        align-items: center;
        justify-content: center;
        border-radius: 50%;
        color: var(--color-base-content, #333);
        padding: 0;
      }
      .mermaid-controls button:hover {
        background: var(--color-base-300, rgba(0, 0, 0, 0.1));
      }
      .mermaid-diagram-container {
        overflow: auto;
        position: relative;
        min-height: 50px;
        transition: transform 0.2s;
        background: var(--color-base-100, #ffffff);
        cursor: grab; /* 添加抓取光标，表示可拖动 */
        transform-origin: center center; /* 确保缩放是从中心点开始的 */
      }
      .mermaid-diagram-container.dragging {
        cursor: grabbing; /* 拖动时的光标 */
        transition: none; /* 拖动时禁用过渡效果，使移动更流畅 */
        user-select: none; /* 防止文本选择 */
      }
      /* 当按下Ctrl键且指针位于图表容器内时显示缩放光标 */
      .mermaid-diagram-container.ctrl-pressed {
        cursor: zoom-in;
      }
      .mermaid-loading {
        text-align: center;
        padding: 20px;
        color: color-mix(in oklab, var(--color-base-content, #666) 65%, transparent);
      }
      .mermaid-svg,
      .mermaid-diagram svg {
        display: block;
        margin: 0 auto;
        max-width: 100%;
        pointer-events: auto; /* 确保SVG元素可以接收鼠标事件 */
      }
      .mermaid-error-container {
        position: relative;
        border-left: 3px solid var(--color-error, #ff5252);
        padding-left: 8px;
      }
      .mermaid-error-icon {
        position: absolute;
        top: 0px;
        left: 0px;
        cursor: pointer;
        z-index: 10;
      }
      .mermaid-code-container {
        padding: 16px;
        background: var(--color-base-200, rgba(0, 0, 0, 0.05));
        border-radius: 8px;
        overflow-x: auto;
        font-family: monospace;
        font-size: 14px;
        line-height: 1.5;
        margin: 0;
      }
      .mermaid-code-container pre {
        margin: 0;
        background: transparent;
      }
      .mermaid-controls button.active {
        background: var(--color-primary, #0052d9);
        color: var(--color-primary-content, #ffffff);
      }

    `
    document.head.appendChild(styleEl)
}

async function renderMermaidElements(mermaidElements: Iterable<Element>, isStale?: () => boolean): Promise<void> {
    const isDark = ensureMermaidInitialized()
    const configEpoch = mermaidConfigEpoch
    const renderPromises = Array.from(mermaidElements).map(async (element) => {
        const diagramId = element.id
        const code = decodeURIComponent(element.getAttribute('data-mermaid') || '')

        if (!code) return

        const cacheKey = `${isDark ? 'dark' : 'light'}:${code}`;
        const cachedSvg = getMermaidCache(cacheKey)
        if (cachedSvg !== undefined) {
            if (!isStale?.() && element.isConnected) {
                element.innerHTML = cachedSvg;
            } else if (!isStale) {
                element.innerHTML = cachedSvg;
            }
            return;
        }

        try {
            // 使用mermaid.render异步渲染图表，附加单调序号后缀防并发 DOM ID 碰撞
            const renderId = `svg-${diagramId || 'mermaid'}-${++mermaidRenderSeq}`
            const { svg } = await mermaid.render(renderId, code)

            // 校验 await 期间主题未漂移，避免主题切换并发渲染污染 mermaidCache
            if (configEpoch === mermaidConfigEpoch && initializedDark === isDark && isMermaidDarkTheme() === isDark) {
                setMermaidCache(cacheKey, svg)
            }

            if (!isStale?.() && element.isConnected) {
                element.innerHTML = svg
            } else if (!isStale) {
                element.innerHTML = svg
            }
        } catch (error) {
            console.error('Mermaid渲染错误:', error)
            const errorMessage = error instanceof Error ? error.message : '未知错误'
            const originalCode = code

            const errorIconSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="16" height="16" fill="red">
        <path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm1 15h-2v-2h2v2zm0-4h-2V7h2v6z"/>
      </svg>`
            const errorHtml = `
        <div class="mermaid-error-container">
          <div class="mermaid-error-icon" title="${escapeHtml(errorMessage)}">${errorIconSvg}</div>
          <pre class="language-mermaid"><code class="language-mermaid">${escapeHtml(originalCode)}</code></pre>
        </div>
      `
            // 仅确定的语法/解析错误写入缓存，避免瞬态异常永久污染缓存
            if (isMermaidSyntaxError(error)) {
                setMermaidCache(cacheKey, errorHtml)
            }
            if (!isStale?.() && element.isConnected) {
                element.innerHTML = errorHtml
            } else if (!isStale) {
                element.innerHTML = errorHtml
            }
        }
    })

    await Promise.all(renderPromises)
}

/** 已挂载容器原地填充 .mermaid-diagram：避免二次整段 v-html 重写、避免图片/播放器/轮播被整体重建；
 *  默认仅处理仍含 .mermaid-loading 的待渲染节点，避免同消息多张 Mermaid 图时对已缓存 SVG 重复写 innerHTML；
 *  主题切换时传 `{ force: true }` 原地重绘所有图表。 */
export async function renderMermaidInContainer(
    container: HTMLElement,
    isStale?: () => boolean,
    options?: { force?: boolean },
): Promise<void> {
    const force = options?.force === true
    const pendingElements = Array.from(container.querySelectorAll('.mermaid-diagram'))
        .filter((element) => force || element.querySelector('.mermaid-loading') !== null)
    if (pendingElements.length === 0) return
    ensureMermaidStyles()
    await renderMermaidElements(pendingElements, isStale)
}
