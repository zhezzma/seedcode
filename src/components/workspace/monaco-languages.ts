/**
 * 纯语言查表与轻量启发式探测（零运行时依赖，不拉起 Monaco Editor / Workers）。
 *
 * 供 WorkspaceFileView / WorkspaceDiffEditor 静态导入（不影响首屏/非编辑器的按需加载）；
 * monaco-setup.ts 不再 re-export 本模块，避免误从 monaco-setup 导入语言工具而拉进 2MB Monaco。
 */

/** 文件扩展名 → Monaco language id */
export const EXT_TO_LANG: Record<string, string> = {
    ts: 'typescript', tsx: 'typescript',
    js: 'javascript', jsx: 'javascript', mjs: 'javascript', cjs: 'javascript',
    vue: 'html', // monaco 内置没有 vue，用 html 高亮 template / script 标签
    py: 'python',
    rs: 'rust',
    go: 'go',
    java: 'java',
    kt: 'kotlin',
    swift: 'swift',
    rb: 'ruby',
    php: 'php',
    cs: 'csharp',
    cpp: 'cpp', cc: 'cpp', cxx: 'cpp',
    c: 'c', h: 'c',
    css: 'css', scss: 'scss', sass: 'scss', less: 'less',
    html: 'html', htm: 'html',
    xml: 'xml', svg: 'xml',
    json: 'json',
    yaml: 'yaml', yml: 'yaml',
    md: 'markdown', markdown: 'markdown',
    sql: 'sql',
    sh: 'shell', bash: 'shell', zsh: 'shell',
    ps1: 'powershell',
    dockerfile: 'dockerfile',
    ini: 'ini',
    toml: 'ini',
    conf: 'ini',
    r: 'r',
    dart: 'dart',
    lua: 'lua',
    perl: 'perl',
}

/** 代码块语言标签（markdown fence 的 info string）→ monaco language id。
 *  展开 EXT_TO_LANG 复用全部扩展名映射，再补充语言全称与别名，消除重复表。
 *  纯查表、不调 monaco 运行时：既避免在 worker / 测试上下文拉起 monaco，也保证可测。
 *  未知标签回退 plaintext（monaco 不认的语言 id 不会报错，但显式回退更可控）。 */
const LANG_LABEL_TO_ID: Record<string, string> = {
    ...EXT_TO_LANG,
    javascript: 'javascript',
    typescript: 'typescript',
    python: 'python',
    rust: 'rust',
    golang: 'go',
    kotlin: 'kotlin',
    ruby: 'ruby',
    csharp: 'csharp', 'c#': 'csharp',
    'c++': 'cpp',
    shell: 'shell', shellscript: 'shell',
    powershell: 'powershell',
    plaintext: 'plaintext', text: 'plaintext', txt: 'plaintext',
}

export function languageFromPath(path: string): string {
    if (!path) return 'plaintext'
    const fileName = path.replace(/\\/g, '/').split('/').pop() || path
    const lower = fileName.toLowerCase()
    // 无扩展名的特殊文件
    if (lower === 'dockerfile') return 'dockerfile'
    if (lower === 'makefile') return 'makefile'
    const ext = lower.includes('.') ? lower.split('.').pop()! : ''
    return EXT_TO_LANG[ext] || 'plaintext'
}

/** 无路径时（纯文本预览）按内容特征猜 monaco language id。
 *  仅做轻量启发式：JSON / HTML / XML，其余回退 plaintext（够用，避免引入完整语言探测）。 */
const JSON_PROBE_MAX_LEN = 256 * 1024

export function guessLanguageFromContent(text: string): string {
    if (!text) return 'plaintext'
    const trimmed = text.trimStart()
    const nl = trimmed.indexOf('\n')
    const firstLine = (nl === -1 ? trimmed : trimmed.slice(0, nl)).trim()
    if (/^<!doctype\s+html/i.test(firstLine) || /^<html[\s>]/i.test(firstLine)) return 'html'
    if (/^<\?xml\s/i.test(firstLine)) return 'xml'
    if (/^<(template|script|style)[\s>]/i.test(firstLine)) return 'html'
    if (trimmed.length <= JSON_PROBE_MAX_LEN && (firstLine[0] === '{' || firstLine[0] === '[')) {
        try { JSON.parse(trimmed); return 'json' } catch { /* not json */ }
    }
    return 'plaintext'
}

export function resolveLanguageId(label: string): string {
    const l = (label || '').trim().toLowerCase()
    return l ? (LANG_LABEL_TO_ID[l] ?? 'plaintext') : 'plaintext'
}
