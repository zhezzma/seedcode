// Based on https://github.com/DCsunset/markdown-it-code-copy/blob/master/index.js
// Enhanced with code collapsing and scroll-to-top functionality

import { writeClipboard } from '../clipboard.ts'

/** HTML 文本转义：插入 innerHTML/属性的不可信内容必须先过这里。
 *  背景：本渲染器把 AI 输出的 fence 原文拼进 HTML 字符串再走 v-html，
 *  未转义即构成零交互 XSS（详见代码审核 #1）。 */
const escapeHtml = (text: string) => text
  .replaceAll('&', '&amp;')
  .replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;')
  .replaceAll('"', '&quot;')
  .replaceAll("'", '&#39;')

interface Options {
  svg: string
  buttonClass?: string
  buttonStyle?: string
  collapseButtonClass?: string
  collapseButtonStyle?: string
  headerClass?: string
  headerStyle?: string
  onCopySuccess?: (text: string, element: HTMLElement) => void
  onCopyError?: (error: Error, element: HTMLElement) => void
  onFullscreen?: (text: string, element: HTMLElement) => void
}

type RulesArgs = [Array<{
  info: string;
  content: string
}>, number, ...any[]]

const defaultOptions: Options = {
  svg: '',
  buttonClass: '',
  buttonStyle: '',
  collapseButtonClass: '',
  collapseButtonStyle: '',
  headerClass: '',
  headerStyle: ''
}

const buildClipboardTextPayload = (text: string) => text.replace(/^\uFEFF/, '')

const renderCode = (
  origRule: (...args: RulesArgs) => string,
  options: Options
) => {
  options = { ...defaultOptions, ...options }
  return (...args: RulesArgs) => {
    const [tokens, idx] = args;
    //处理这种```html:index.html
    const token = tokens[idx] as any;
    // Check if we need to handle language with file extension
    if (token.info && token.info.includes(':')) {
      // Split the language and filename
      const [language] = token.info.split(':', 2);
      // Set the language only (remove the filename part)
      token.info = language;
    }


    const rawContent = tokens[idx].content
    // 属性上下文转义：& 必须最先替换，否则会二次编码后续实体
    const clipboardContent = buildClipboardTextPayload(rawContent)
      .replaceAll('&', '&amp;')
      .replaceAll('"', '&quot;')
      .replaceAll("'", "&apos;")


    // Wrap the original rule call in a try-catch to handle language errors
    let origRendered;
    try {
      origRendered = origRule(...args);
    } catch (error) {
      // If there's an error with the language, fallback to plain text
      console.warn(`Markdown rendering error: ${(error as any).message}`);
      // Temporarily modify the token to use 'text' language instead
      const originalInfo = tokens[idx].info;
      tokens[idx].info = 'text';
      origRendered = origRule(...args);
      // Restore the original language info
      tokens[idx].info = originalInfo;
    }

    if (rawContent.length === 0) {
      return origRendered;
    }
    // Get language from token info if available
    const language = tokens[idx].info || '';
    const langLower = language.toLowerCase();
    const isPreviewable = ['html', 'svg', 'xml'].includes(langLower);
    const isSvg = langLower === 'svg';

    // 预览走 sandbox iframe（sandbox 不含 allow-scripts → 内嵌 <script>/事件处理器一律不执行，
    // 消除预览按钮 innerHTML 赋值带来的 XSS 面；正确范本见 WorkspaceFileView.vue）。
    // allow-same-origin 仅为让父文档读取 contentDocument 自适应高度；
    // html/xml 默认不渲染（data-srcdoc 惰性赋值），svg 默认渲染。
    const previewSrcDoc = isPreviewable
      ? `<!DOCTYPE html><html><head><meta charset="utf-8"></head><body style="margin:0;background:white;">${rawContent}</body></html>`
      : ''
    const previewAttr = escapeHtml(previewSrcDoc)
    const previewIframe = isPreviewable
      ? `<iframe class="code-preview-frame" sandbox="allow-same-origin" title="Preview"${isSvg ? ` srcdoc="${previewAttr}"` : ` data-srcdoc="${previewAttr}"`}></iframe>`
      : ''

    return `
<div class="markdown-it-code-title">
  <div class="code-header ${options.headerClass}" style="${options.headerStyle}">
    <div class="code-header-left">
      <span class="code-language">${escapeHtml(language)}</span>
      <button class="code-collapse-button ${options.collapseButtonClass}" style="${options.collapseButtonStyle}" title="Toggle code" >
        <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <polyline points="6 9 12 15 18 9"></polyline>
        </svg>
      </button>
    </div>
    <div class="code-header-right">
      ${isPreviewable ? `
      <button class="code-preview-button${isSvg ? ' active' : ''}" title="Preview">
        <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"></path><circle cx="12" cy="12" r="3"></circle></svg>
      </button>` : ''}
      <button data-clipboard-text="${clipboardContent}" class="code-fullscreen-button" title="Fullscreen">
        <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 3H5a2 2 0 0 0-2 2v3m18 0V5a2 2 0 0 0-2-2h-3m0 18h3a2 2 0 0 0 2-2v-3M3 16v3a2 2 0 0 0 2 2h3"></path></svg>
      </button>
      <button data-clipboard-text="${clipboardContent}" class="code-copy-button ${options.buttonClass}" style="${options.buttonStyle}" title="Copy code">
        ${options.svg}
      </button>
    </div>
  </div>
  <div class="code-preview${isSvg ? '' : ' hidden'}">${previewIframe}</div>
  <div class="code-content${isSvg ? ' hidden' : ''}">
    ${origRendered}
    <button class="code-scroll-top-button${rawContent.length > 500 ? '' : ' hidden'}" title="Scroll to code header">
      <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <polyline points="18 15 12 9 6 15"></polyline>
      </svg>
    </button>
  </div>
</div>
`
  }
}

const STYLE_ELEMENT_ID = 'markdown-it-code-title-styles'

const CODE_TITLE_CSS = `
.markdown-it-code-title {
  position: relative;
  border-radius: 6px;
  overflow: hidden;
}
.markdown-it-code-title .code-header {
  position: relative;
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 8px 16px;
  font-size: 0.9em;
  background-color: var(--color-base-200);
  z-index:1;
}

.markdown-it-code-title .code-header-right {
  display: flex;
  align-items: center;
  gap: 8px;
}

.markdown-it-code-title .code-header-left {
  display: flex;
  align-items: center;
  gap: 8px;
  cursor: pointer;
}
.markdown-it-code-title .code-language {
  text-transform: uppercase;
  font-size: 0.8em;
  font-weight: bold;
  color: #999;
}
.markdown-it-code-title .code-collapse-button {
  background: none;
  border: none;
  color: #999;
  cursor: pointer;
  padding: 2px;
  display: flex;
  align-items: center;
  justify-content: center;
  transition: transform 0.2s;
}
.markdown-it-code-title .code-collapse-button.collapsed {
  transform: rotate(-90deg);
}

.markdown-it-code-title .code-copy-button {
  background: none;
  border: none;
  color: #999;
  cursor: pointer;
  padding: 4px;
  display: flex;
  align-items: center;
  justify-content: center;
  opacity: 0.6;
  transition: opacity 0.2s;
}
.markdown-it-code-title .code-copy-button:hover {
  opacity: 1;
}

.markdown-it-code-title .code-preview-button {
  background: none;
  border: none;
  color: #999;
  cursor: pointer;
  padding: 4px;
  display: flex;
  align-items: center;
  justify-content: center;
  opacity: 0.6;
  transition: opacity 0.2s;
}
.markdown-it-code-title .code-preview-button:hover,
.markdown-it-code-title .code-preview-button.active {
  opacity: 1;
  color: #fff;
}

.markdown-it-code-title .code-preview {
  padding: 16px;
  background: white;
  overflow: auto;
  min-height: 50px;
}
.markdown-it-code-title .code-preview-frame {
  border: none;
  width: 100%;
  height: 150px;
  display: block;
  background: white;
}
.markdown-it-code-title .code-preview.hidden {
  display: none;
}
.markdown-it-code-title .code-preview.collapsed {
  display: none;
}

.markdown-it-code-title .code-content {
  position: relative;
  transition: max-height 0.3s ease-out, opacity 0.2s ease;
  max-height: 100%;
  overflow: visible;
  z-index:0;
}
.markdown-it-code-title .code-content.collapsed {
  max-height: 0;
  overflow: hidden;
  opacity: 0.8;
}

.markdown-it-code-title .code-scroll-top-button {
  position: absolute;
  bottom: 10px;
  right: 10px;
  color: #555;
  cursor: pointer;
  padding: 4px;
  display: flex;
  align-items: center;
  justify-content: center;
  opacity: 0.6;
  transition: all 0.2s ease;
  border-radius: 50%;
  box-shadow: 0 2px 5px rgba(0, 0, 0, 0.1);
  z-index: 10;
  background-color: color-mix(in oklab, var(--color-base-100) 80%, transparent);
}

.markdown-it-code-title .code-scroll-top-button:hover {
  opacity: 1;
}
.markdown-it-code-title .code-scroll-top-button.hidden {
  opacity: 0;
  visibility: hidden;
}

.markdown-it-code-title .code-fullscreen-button {
  background: none;
  border: none;
  color: #999;
  cursor: pointer;
  padding: 4px;
  display: flex;
  align-items: center;
  justify-content: center;
  opacity: 0.6;
  transition: opacity 0.2s;
}
.markdown-it-code-title .code-fullscreen-button:hover {
  opacity: 1;
}
`

let delegationInstalled = false
let activeOnCopySuccess: Options['onCopySuccess']
let activeOnCopyError: Options['onCopyError']
let activeOnFullscreen: Options['onFullscreen']

const isNonEmptyCallback = (fn: unknown): fn is (...args: any[]) => any => {
  if (typeof fn !== 'function') return false
  const body = fn.toString().replace(/\/\*[\s\S]*?\*\/|\/\/.*/g, '').trim()
  return !/^(?:function\s*\([^)]*\)|\([^)]*\)\s*=>|\w+\s*=>)\s*\{\s*\}$/.test(body)
}

// sandbox="allow-same-origin"（无 allow-scripts）使父文档可读取 frame 文档以自适应高度，
// 同时内嵌脚本因缺少 allow-scripts 无法执行
export const resizeCodePreview = (iframe: HTMLIFrameElement) => {
  const measure = () => {
    try {
      const doc = iframe.contentDocument;
      if (!doc || !doc.body) return;
      const svg = doc.querySelector('svg');
      let h = 0;
      if (svg) {
        h = Math.ceil(svg.getBoundingClientRect().height);
      }
      if (!h) {
        h = Math.max(doc.body.scrollHeight, doc.documentElement.scrollHeight);
      }
      if (h > 0) iframe.style.height = `${h + 16}px`;
    } catch { /* 沙箱不可达时保持默认高度 */ }
  };
  measure();
  // 外链图片等子资源晚于 onload 改变布局，延迟补测一次
  setTimeout(measure, 300);
};

const copyCodeToClipboard = (button: HTMLElement) => {
  const code = button.dataset.clipboardText || ''
  writeClipboard(code).then(() => {
    activeOnCopySuccess?.(code, button)
  }).catch((error) => {
    activeOnCopyError?.(error, button)
  });
};

const toggleCodePreview = (button: HTMLElement) => {
  const codeBlock = button.closest('.markdown-it-code-title');
  if (!codeBlock) return;
  const codeContent = codeBlock.querySelector('.code-content');
  const previewContent = codeBlock.querySelector('.code-preview');

  if (!codeContent || !previewContent) return;

  if (previewContent.classList.contains('hidden')) {
    // html/xml 预览惰性加载：首次展开才把 data-srcdoc 赋给 srcdoc，
    // 避免隐藏 iframe 提前加载外链资源。内容已在渲染期存入属性，
    // 不再走 innerHTML 赋值（原实现即此处的 XSS 注入点）。
    const frame = previewContent.querySelector('iframe[data-srcdoc]');
    if (frame && !frame.hasAttribute('srcdoc')) {
      frame.setAttribute('srcdoc', frame.getAttribute('data-srcdoc') || '');
      frame.removeAttribute('data-srcdoc');
    }
    previewContent.classList.remove('hidden');
    codeContent.classList.add('hidden');
    button.classList.add('active');
  } else {
    previewContent.classList.add('hidden');
    codeContent.classList.remove('hidden');
    button.classList.remove('active');
  }
};

const fullscreenCodeContent = (button: HTMLElement) => {
  const code = button.dataset.clipboardText || ''
  activeOnFullscreen?.(code, button)
};

const toggleCodeCollapse = (element: HTMLElement) => {
  const codeBlock = element.closest('.markdown-it-code-title');
  if (!codeBlock) return;
  const codeContent = codeBlock.querySelector('.code-content');
  const previewContent = codeBlock.querySelector('.code-preview');
  const collapseButton = element.querySelector('.code-collapse-button') || element;
  const scrollTopButton = codeBlock.querySelector('.code-scroll-top-button');

  if (!codeContent) return;

  // Toggle collapsed class on content
  codeContent.classList.toggle('collapsed');
  if (previewContent) {
    previewContent.classList.toggle('collapsed');
  }

  // Toggle collapsed class on button for rotation
  collapseButton.classList.toggle('collapsed');

  // Hide scroll-top button when collapsed
  if (scrollTopButton) {
    if (codeContent.classList.contains('collapsed')) {
      scrollTopButton.classList.add('hidden');
    } else {
      scrollTopButton.classList.remove('hidden');
    }
  }
};

const scrollToElement = (element: HTMLElement) => {
  // 查找第一个有滚动条的父元素
  const getScrollParent = (node: HTMLElement | null): Element => {
    if (!node) return document.documentElement;

    const overflowY = window.getComputedStyle(node).overflowY;
    const isScrollable = overflowY !== 'visible' && overflowY !== 'hidden';

    if (isScrollable && node.scrollHeight > node.clientHeight) {
      return node;
    }
    return getScrollParent(node.parentElement) || document.documentElement;
  };

  const scrollParent = getScrollParent(element);
  const elementRect = element.getBoundingClientRect();
  const containerRect = scrollParent.getBoundingClientRect();
  const scrollTop = elementRect.top - containerRect.top + scrollParent.scrollTop - 120;

  scrollParent.scrollTo({
    top: scrollTop,
    behavior: 'smooth'
  });
};

export default (md: any, options: Options) => {
  md.renderer.rules.code_block = renderCode(
    md.renderer.rules.code_block,
    options
  )
  md.renderer.rules.fence = renderCode(md.renderer.rules.fence, options)

  // 仅当调用方传入非空回调时更新，避免无参 createMarkdownItInstance() 锁死或覆盖真实回调
  if (isNonEmptyCallback(options?.onCopySuccess)) {
    activeOnCopySuccess = options.onCopySuccess
  }
  if (isNonEmptyCallback(options?.onCopyError)) {
    activeOnCopyError = options.onCopyError
  }
  if (isNonEmptyCallback(options?.onFullscreen)) {
    activeOnFullscreen = options.onFullscreen
  }

  if (typeof window !== 'undefined' && typeof document !== 'undefined') {
    // 渲染产物不写 onclick=/onload=，交互统一走这里的事件委托（一次性安装）。
    // 动机：① 未来若启用 CSP（script-src 'self' 会拦内联事件属性，当前 csp 为 null）
    // 渲染层无需再改；② v-html 注入的节点不逐个绑事件，避免泄漏监听器。
    // - click 冒泡：按 class 就近匹配目标，分发给上方各处理函数
    // - load 捕获：load 不冒泡，捕获阶段监听是父文档收到后代 iframe load 的唯一方式
    if (!delegationInstalled) {
      delegationInstalled = true;
      document.addEventListener('click', (e) => {
        const target = e.target as HTMLElement | null;
        if (!target || typeof target.closest !== 'function') return;
        const copyBtn = target.closest('.code-copy-button') as HTMLElement | null;
        if (copyBtn) { copyCodeToClipboard(copyBtn); return; }
        const previewBtn = target.closest('.code-preview-button') as HTMLElement | null;
        if (previewBtn) { toggleCodePreview(previewBtn); return; }
        const fullscreenBtn = target.closest('.code-fullscreen-button') as HTMLElement | null;
        if (fullscreenBtn) { fullscreenCodeContent(fullscreenBtn); return; }
        const scrollTopBtn = target.closest('.code-scroll-top-button') as HTMLElement | null;
        if (scrollTopBtn) {
          const header = scrollTopBtn.closest('.markdown-it-code-title')?.querySelector('.code-header') as HTMLElement | null;
          if (header) scrollToElement(header);
          return;
        }
        const headerLeft = target.closest('.code-header-left') as HTMLElement | null;
        if (headerLeft) toggleCodeCollapse(headerLeft);
      });
      document.addEventListener('load', (e) => {
        const t = e.target as HTMLElement | null;
        if (t && t.classList && t.classList.contains('code-preview-frame')) {
          resizeCodePreview(t as HTMLIFrameElement);
        }
      }, true);
    }

    if (!document.getElementById(STYLE_ELEMENT_ID) && document.head) {
      const style = document.createElement('style');
      style.id = STYLE_ELEMENT_ID;
      style.appendChild(document.createTextNode(CODE_TITLE_CSS));
      document.head.appendChild(style);
    }
  }
}