/**
 * Monaco Editor 全局初始化。
 *
 * - 注册 Web Workers（Vite 用 `?worker` 语法把每个 worker 文件单独打包）。
 * - 模块顶层执行；多次 import 是幂等的（只设置一次 self.MonacoEnvironment）。
 *
 * 性能权衡：
 * - 默认引入了 json / css / html / ts 四种语言 worker，命中我们最常见的
 *   *.json / *.css / *.html / *.ts 文件；其它语言走通用 editor.worker，
 *   只有 token 级语法高亮、无 IntelliSense。
 * - 完整 monaco bundle 较大（~2MB gzipped），但 Vite dev 是按需加载的，dev 下感知小。
 *   生产 build 时 vite 会 tree-shake，但仍占明显体积——后续若需要瘦身可以
 *   切到 `monaco-editor-vite-plugin`。
 */
import * as monaco from 'monaco-editor'
import EditorWorker from 'monaco-editor/esm/vs/editor/editor.worker?worker'
import JsonWorker from 'monaco-editor/esm/vs/language/json/json.worker?worker'
import CssWorker from 'monaco-editor/esm/vs/language/css/css.worker?worker'
import HtmlWorker from 'monaco-editor/esm/vs/language/html/html.worker?worker'
import TsWorker from 'monaco-editor/esm/vs/language/typescript/ts.worker?worker'

declare global {
    interface Window {
        MonacoEnvironment?: monaco.Environment
    }
}

if (typeof self !== 'undefined' && !self.MonacoEnvironment) {
    self.MonacoEnvironment = {
        getWorker(_workerId: string, label: string): Worker {
            if (label === 'json') return new JsonWorker()
            if (label === 'css' || label === 'scss' || label === 'less') return new CssWorker()
            if (label === 'html' || label === 'handlebars' || label === 'razor') return new HtmlWorker()
            if (label === 'typescript' || label === 'javascript') return new TsWorker()
            return new EditorWorker()
        },
    }
}

// 单文件编辑场景缺少完整 tsconfig / node_modules 上下文，语义校验会产生大量跨文件误报红线
// 且消耗 TS worker CPU；保留语法校验，关闭语义校验。
monaco.typescript.typescriptDefaults.setDiagnosticsOptions({ noSemanticValidation: true })
monaco.typescript.javascriptDefaults.setDiagnosticsOptions({ noSemanticValidation: true })

// 暗色主题严格对齐参考配色（炭灰中性色阶 + #00b1ff / #1e729e 强调色）
monaco.editor.defineTheme('seedcode-dark', {
    base: 'vs-dark',
    inherit: true,
    rules: [],
    colors: {
        'editor.background': '#181818',
        'editorGutter.background': '#181818',
        'editor.lineHighlightBackground': '#242424',
        'editor.selectionBackground': '#1e729e80',
        'editor.inactiveSelectionBackground': '#2e2e2e',
        'editorCursor.foreground': '#00b1ff',
        'editorLineNumber.foreground': '#626262',
        'editorLineNumber.activeForeground': '#d4d4d4',
        'editorWidget.background': '#242424',
        'editorWidget.border': '#2e2e2e',
        'dropdown.background': '#242424',
        'dropdown.border': '#2e2e2e',
        'input.background': '#363636',
        'input.border': '#2e2e2e',
        focusBorder: '#00b1ff',
        'scrollbarSlider.background': '#efefef22',
        'scrollbarSlider.hoverBackground': '#efefef38',
        'scrollbarSlider.activeBackground': '#efefef4d',
    },
})

/** 根据 daisyUI 当前主题决定 Monaco 主题 */
export function monacoThemeFromDaisy(): 'vs' | 'seedcode-dark' {
    const theme = document.documentElement.getAttribute('data-theme')
    return theme === 'dark' ? 'seedcode-dark' : 'vs'
}

let themeSyncStarted = false

/** 全局单例：监听 html[data-theme] 变化并同步 Monaco 全局主题（monaco.editor.setTheme
 *  作用于全部编辑器实例，无需每个组件各挂一个 MutationObserver）。幂等，重复调用为 no-op。 */
export function ensureMonacoThemeSync(): void {
    if (themeSyncStarted || typeof document === 'undefined' || typeof MutationObserver === 'undefined') return
    themeSyncStarted = true
    const observer = new MutationObserver(() => {
        monaco.editor.setTheme(monacoThemeFromDaisy())
    })
    observer.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['data-theme'],
    })
}

/** 文件查看器共享的编辑器排版/显示配置。
 *  WorkspaceFileView 与 WorkspaceDiffEditor 共用，保证视觉与交互一致。
 *  readOnly / value / language / theme 由调用方各自传入或后续 updateOptions。 */
export const MONACO_FILE_EDITOR_OPTIONS: monaco.editor.IEditorConstructionOptions = {
    automaticLayout: false, // 自己用 ResizeObserver 控制（automaticLayout 在隐藏容器中会跳）
    minimap: { enabled: false },
    scrollBeyondLastLine: false,
    fontSize: 13,
    fontFamily: 'ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, "Liberation Mono", monospace',
    lineNumbersMinChars: 3,
    renderLineHighlight: 'line',
    wordWrap: 'off',
    smoothScrolling: true,
}

export { monaco }
