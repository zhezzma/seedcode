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
  onCopySuccess?: (text: string, element: HTMLElement) => void
  onCopyError?: (error: Error, element: HTMLElement) => void
  onFullscreen?: (text: string, element: HTMLElement) => void
}

type RulesArgs = [Array<{
  info: string
  content: string
  map?: [number, number] | null
  markup?: string
}>, number, any?, any?, any?]

const buildClipboardTextPayload = (text: string) => text.replace(/^\uFEFF/, '')

const envSourceLinesCache = new WeakMap<object, { source: string; lines: string[] }>()

const getEnvSourceLines = (env: { source: string }): string[] => {
  const cached = envSourceLinesCache.get(env)
  if (cached && cached.source === env.source) {
    return cached.lines
  }
  const lines = env.source.split('\n')
  envSourceLinesCache.set(env, { source: env.source, lines })
  return lines
}

/** 判定 fence 在原始 Markdown 中是否已闭合（markdown-it-code-title 与 markdown-it-mermaid 共用）：
 *  - 流式输出未闭合的 ```svg 暂不默认渲染 <iframe srcdoc>，避免每个 chunk 重建 iframe；
 *  - 流式输出未闭合的 ```mermaid 降级为普通代码块，避免提前渲染闪烁；
 *  - 剥离引用块前缀 `>`，修复 `> ```mermaid` / `> ```svg` 闭合行误判。 */
export const isFenceUnclosed = (
  token: { map?: [number, number] | null; markup?: string },
  env: any,
): boolean => {
  if (!env || typeof env !== 'object' || typeof env.source !== 'string' || !token.map || !token.markup) return false
  const lines = getEnvSourceLines(env)
  const endLineIdx = token.map[1] - 1
  if (endLineIdx < 0 || endLineIdx >= lines.length) return false
  const line = lines[endLineIdx].replace(/^(?:\s*>\s*)+/, '').trim()
  const marker = token.markup[0]
  if (marker !== '`' && marker !== '~') return false
  if (!line.startsWith(token.markup)) return true
  for (let i = token.markup.length; i < line.length; i++) {
    if (line[i] !== marker) return true
  }
  return false
}

const renderCode = (
  origRule: (...args: RulesArgs) => string,
  options: Options
) => {
  const svgIcon = options?.svg ?? ''
  return (...args: RulesArgs) => {
    const [tokens, idx, , env] = args;
    //处理这种```html:index.html
    const token = tokens[idx];
    // Check if we need to handle language with file extension
    if (token.info && token.info.includes(':')) {
      // Split the language and filename
      const [language] = token.info.split(':', 2);
      // Set the language only (remove the filename part)
      token.info = language;
    }


    const rawContent = token.content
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
      const originalInfo = token.info;
      token.info = 'text';
      origRendered = origRule(...args);
      // Restore the original language info
      token.info = originalInfo;
    }

    if (rawContent.length === 0) {
      return origRendered;
    }
    // Get language from token info if available
    const language = token.info || '';
    const langLower = language.toLowerCase();
    const isPreviewable = ['html', 'svg', 'xml'].includes(langLower);
    const isSvg = langLower === 'svg';
    // 流式输出未闭合的 ```svg 暂不默认创建 <iframe srcdoc>，闭合后再立即切到预览态
    const autoPreviewSvg = isSvg && !isFenceUnclosed(token, env);

    // 预览走 sandbox iframe（sandbox 不含 allow-scripts → 内嵌 <script>/事件处理器一律不执行，
    // 消除预览按钮 innerHTML 赋值带来的 XSS 面；正确范本见 WorkspaceFileView.vue）。
    // allow-same-origin 仅为让父文档读取 contentDocument 自适应高度；
    // html/xml 及未闭合流式 svg 默认不渲染（data-srcdoc 惰性赋值），已闭合 svg 默认渲染。
    const previewSrcDoc = isPreviewable
      ? `<!DOCTYPE html><html><head><meta charset="utf-8"></head><body style="margin:0;background:white;">${rawContent}</body></html>`
      : ''
    const previewAttr = escapeHtml(previewSrcDoc)
    const previewIframe = isPreviewable
      ? `<iframe class="code-preview-frame" sandbox="allow-same-origin" title="Preview"${autoPreviewSvg ? ` srcdoc="${previewAttr}"` : ` data-srcdoc="${previewAttr}"`}></iframe>`
      : ''

    return `
<div class="markdown-it-code-title">
  <div class="code-header">
    <div class="code-header-left">
      <span class="code-language">${escapeHtml(language)}</span>
      <button class="code-collapse-button" title="Toggle code" >
        <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <polyline points="6 9 12 15 18 9"></polyline>
        </svg>
      </button>
    </div>
    <div class="code-header-right">
      ${isPreviewable ? `
      <button class="code-preview-button${autoPreviewSvg ? ' active' : ''}" title="Preview">
        <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"></path><circle cx="12" cy="12" r="3"></circle></svg>
      </button>` : ''}
      <button class="code-fullscreen-button" title="Fullscreen">
        <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 3H5a2 2 0 0 0-2 2v3m18 0V5a2 2 0 0 0-2-2h-3m0 18h3a2 2 0 0 0 2-2v-3M3 16v3a2 2 0 0 0 2 2h3"></path></svg>
      </button>
      <button data-clipboard-text="${clipboardContent}" class="code-copy-button" title="Copy code">
        ${svgIcon}
      </button>
    </div>
  </div>
  <div class="code-preview${autoPreviewSvg ? '' : ' hidden'}">${previewIframe}</div>
  <div class="code-content${autoPreviewSvg ? ' hidden' : ''}">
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

let delegationInstalled = false
let activeOnCopySuccess: Options['onCopySuccess']
let activeOnCopyError: Options['onCopyError']
let activeOnFullscreen: Options['onFullscreen']

// sandbox="allow-same-origin"（无 allow-scripts）使父文档可读取 frame 文档以自适应高度，
// 同时内嵌脚本因缺少 allow-scripts 无法执行
export const resizeCodePreview = (iframe: HTMLIFrameElement) => {
  const measure = () => {
    if (!iframe.isConnected) return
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
  const copyBtn = button.closest('.code-header-right')?.querySelector('.code-copy-button') as HTMLElement | null
  const code = copyBtn?.dataset.clipboardText || ''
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
  md.renderer.rules.fence = renderCode(md.renderer.rules.fence, options)

  // 仅当调用方显式传入回调时更新，避免无参 createMarkdownItInstance() 覆盖真实回调
  if (typeof options?.onCopySuccess === 'function') {
    activeOnCopySuccess = options.onCopySuccess
  }
  if (typeof options?.onCopyError === 'function') {
    activeOnCopyError = options.onCopyError
  }
  if (typeof options?.onFullscreen === 'function') {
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
  }
}