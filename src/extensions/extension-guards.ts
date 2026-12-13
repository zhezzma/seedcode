export const FORBIDDEN_HOST_LAYER_RE =
    /@layer\b[^{;]*?(?:[\s,])(?:theme|base|components|utilities)(?=$|[\s,;{])/i

const ABSOLUTE_URL_RE = /^(?:https?:)?\/\//i
const FAST_SAFE_WHITESPACE_OR_CTRL_RE = /[\s\u0000-\u001f\u007f]/
const CLEAN_HTTP_BASE_RE = /^https?:\/\/[a-z0-9.-]+(?::\d+)?(?:\/[^?#\s\u0000-\u001f\u007f%\\]*)?$/

/**
 * 纯安全相对路径快判定（零 new URL()）：
 * 以 `/` 开头，不含 `//`、`\`、`%`、空白或控制字符，且路径部分不含 `.` 或 `..` 段。
 */
export function isFastSafeRelativePath(trimmed: string): boolean {
    if (!trimmed.startsWith('/')) return false
    if (
        trimmed.includes('//') ||
        trimmed.includes('\\') ||
        trimmed.includes('%') ||
        FAST_SAFE_WHITESPACE_OR_CTRL_RE.test(trimmed)
    ) {
        return false
    }
    const pathOnly = trimmed.split(/[?#]/, 1)[0]
    for (const seg of pathOnly.split('/')) {
        if (seg === '.' || seg === '..') return false
    }
    return true
}

function isCleanHttpBaseUrl(base: string): boolean {
    if (!CLEAN_HTTP_BASE_RE.test(base)) return false
    if (base.includes('//', 8)) return false
    const schemeEnd = base.indexOf('://')
    const afterScheme = base.slice(schemeEnd + 3)
    const slashIdx = afterScheme.indexOf('/')
    const hostPort = slashIdx >= 0 ? afterScheme.slice(0, slashIdx) : afterScheme
    if ((base.startsWith('http://') && hostPort.endsWith(':80')) || (base.startsWith('https://') && hostPort.endsWith(':443'))) {
        return false
    }
    if (slashIdx >= 0) {
        for (const seg of afterScheme.slice(slashIdx).split('/')) {
            if (seg === '.' || seg === '..') return false
        }
    }
    return true
}

function assertNoCrossExtensionAccess(extensionId: string, effectivePath: string): void {
    const match = /^\/api\/extensions\/([^/]+)(?:\/|$)/i.exec(effectivePath)
    if (match?.[1]) {
        const targetSeg = match[1]
        const targetNorm = targetSeg.trim().toLowerCase()
        const selfNorm = extensionId.trim().toLowerCase()
        if (targetNorm && targetNorm !== selfNorm && targetNorm !== 'ui-manifest') {
            throw new Error(`Extension "${extensionId}" is not allowed to call another extension's API ("${targetSeg}")`)
        }
    }
}

export interface ResolvedExtensionApiPath {
    target: string
    isRelative: boolean
    sameOrigin: boolean
}

/** 判断请求目标与当前网关是否同源（支持协议相对 URL `//host/path` 与带反代子路径的 gatewayBaseUrl）。 */
export function isSameGatewayOrigin(url: string, gatewayBaseUrl: string): boolean {
    try {
        const origin = new URL(gatewayBaseUrl || 'http://localhost', 'http://localhost').origin
        const targetOrigin = new URL(url, origin).origin
        return targetOrigin === origin
    } catch {
        return false
    }
}

/**
 * 校验声明式端点（如 sidebar-session-bucket 的 endpoint）：
 * 必须严格以 `/api/` 开头，且不得包含 `..`、`.` 路径穿越段、`//`、反斜杠、非法 `%` 编码或任何 URI scheme。
 */
export function isSafeApiEndpoint(endpoint: unknown): endpoint is string {
    if (typeof endpoint !== 'string') return false
    const trimmed = endpoint.trim()
    if (!trimmed || trimmed !== endpoint) return false
    if (!trimmed.startsWith('/api/')) return false
    if (trimmed.includes('//') || trimmed.includes('\\') || /^[a-z][a-z0-9+.-]*:/i.test(trimmed)) {
        return false
    }
    const pathOnly = trimmed.split(/[?#]/, 1)[0]
    for (const seg of pathOnly.split('/')) {
        if (!seg) continue
        let decoded: string
        try {
            decoded = decodeURIComponent(seg)
        } catch {
            return false
        }
        if (decoded === '..' || decoded === '.' || decoded.includes('/') || decoded.includes('\\')) {
            return false
        }
    }
    return true
}

function normalizeAndDecodePathname(pathname: string): string {
    const resolved: string[] = []
    for (const rawSeg of pathname.split('/')) {
        if (!rawSeg) continue
        let decoded: string
        try {
            decoded = decodeURIComponent(rawSeg)
        } catch {
            throw new Error(`Malformed percent-encoding in API path segment "${rawSeg}"`)
        }
        for (const part of decoded.split(/[\\/]+/)) {
            if (!part || part === '.') continue
            if (part === '..') {
                resolved.pop()
            } else {
                resolved.push(part)
            }
        }
    }
    return `/${resolved.join('/')}`
}

/**
 * 边界守卫解析器：
 * - 快路径：纯安全相对路径零 `new URL()`，直接校验跨扩展边界并返回 `{ target: trimmed, isRelative: true, sameOrigin: true }`，
 *   供 `ctx.api.*` 透传激活 `api-client.ts` 快路径，及 `ctx.api.fetch` 复用同源判定；
 * - 慢路径：经完整 URL 规范化（反代子路径、协议相对 `//`、percent-decode、消解 `..`）后校验并返回完整规范化 URL。
 */
export function resolveExtensionApiPath(
    extensionId: string,
    rawPath: string,
    apiBaseUrl = 'http://localhost',
): ResolvedExtensionApiPath {
    const trimmed = typeof rawPath === 'string' ? rawPath.trim() : ''
    if (!trimmed) {
        throw new Error(`Extension "${extensionId}" provided an empty API path`)
    }

    if (isFastSafeRelativePath(trimmed)) {
        const pathOnly = trimmed.split(/[?#]/, 1)[0]
        assertNoCrossExtensionAccess(extensionId, pathOnly)
        return { target: trimmed, isRelative: true, sameOrigin: true }
    }

    const fallbackOrigin =
        typeof window !== 'undefined' && window.location?.origin
            ? window.location.origin
            : 'http://localhost'
    let baseUrlObj: URL
    try {
        const baseInput = (apiBaseUrl || fallbackOrigin).trim() || fallbackOrigin
        baseUrlObj = new URL(baseInput, fallbackOrigin)
    } catch {
        baseUrlObj = new URL('http://localhost')
    }
    const baseOrigin = baseUrlObj.origin
    const basePath = baseUrlObj.pathname.replace(/\/+$/, '')

    const isAbsolute = ABSOLUTE_URL_RE.test(trimmed)
    let targetUrl: URL
    if (isAbsolute) {
        try {
            targetUrl = new URL(trimmed, baseOrigin)
        } catch {
            throw new Error(`Extension "${extensionId}" provided an invalid API URL`)
        }
        if (targetUrl.origin !== baseOrigin) {
            return { target: targetUrl.toString(), isRelative: false, sameOrigin: false }
        }
    } else {
        if (!trimmed.startsWith('/') || trimmed.startsWith('/\\')) {
            throw new Error(`Extension "${extensionId}" relative API path must start with "/"`)
        }
        try {
            targetUrl = new URL(`${baseOrigin}${basePath}${trimmed}`)
        } catch {
            throw new Error(`Extension "${extensionId}" provided an invalid API path`)
        }
        if (targetUrl.origin !== baseOrigin) {
            throw new Error(`Extension "${extensionId}" relative API path escaped gateway origin`)
        }
    }

    let decodedFullPath: string
    try {
        decodedFullPath = normalizeAndDecodePathname(targetUrl.pathname)
    } catch {
        throw new Error(`Extension "${extensionId}" provided an API path with malformed percent-encoding`)
    }

    const decodedBasePath = basePath ? normalizeAndDecodePathname(basePath) : ''
    let effectivePath = decodedFullPath
    if (
        decodedBasePath &&
        decodedBasePath !== '/' &&
        (decodedFullPath === decodedBasePath || decodedFullPath.startsWith(`${decodedBasePath}/`))
    ) {
        effectivePath = decodedFullPath.slice(decodedBasePath.length) || '/'
    }

    assertNoCrossExtensionAccess(extensionId, effectivePath)

    return { target: targetUrl.toString(), isRelative: false, sameOrigin: true }
}

/**
 * 边界守卫：经 URL 规范化（支持反代子路径前缀、大小写不敏感绝对 URL、逐段安全 percent-decode、
 * 消解 .. / // / %2f）后，拒绝非 `/` 开头的相对路径与畸形 `%` 编码，并禁止任意扩展通过
 * ctx.api.* 跨界请求其他扩展专属路由（/api/extensions/<otherId>/*）；放行 /api/extensions/ui-manifest 与自身路由。
 *
 * 返回规范化后的完整请求 URL 字符串，供调用方直接透传给 fetch / api-client（消除守卫与请求间解析分叉）。
 */
export function assertExtensionApiPathAllowed(
    extensionId: string,
    rawPath: string,
    apiBaseUrl = 'http://localhost',
): string {
    const resolved = resolveExtensionApiPath(extensionId, rawPath, apiBaseUrl)
    if (!resolved.isRelative) {
        return resolved.target
    }
    const cleanBase = (apiBaseUrl || '').trim().replace(/\/+$/, '')
    if (isCleanHttpBaseUrl(cleanBase)) {
        return `${cleanBase}${resolved.target}`
    }
    const fallbackOrigin =
        typeof window !== 'undefined' && window.location?.origin
            ? window.location.origin
            : 'http://localhost'
    let baseUrlObj: URL
    try {
        baseUrlObj = new URL(cleanBase || fallbackOrigin, fallbackOrigin)
    } catch {
        baseUrlObj = new URL('http://localhost')
    }
    const basePath = baseUrlObj.pathname.replace(/\/+$/, '')
    return new URL(`${baseUrlObj.origin}${basePath}${resolved.target}`).toString()
}

/**
 * 规范化扩展 CSS 的样式隔离工程护栏：
 * - 拒绝误声明宿主保留层（theme / base / components / utilities）；
 * - 含 `@layer` 时要求非纯 `@layer properties` 的样式表必须携带当前扩展作用域 `[data-seed-ext-scope="<id>"]`；
 * - 未包层的纯 CSS 自动包裹到 `@layer ext-components{:where([data-seed-ext-scope="<id>"]){...}}`。
 */
export function ensureLayeredExtensionCss(extensionId: string, css: string): string {
    const stripped = css.replace(/\/\*[\s\S]*?\*\//g, ' ')
    const scopeMarker = `[data-seed-ext-scope=${JSON.stringify(extensionId)}]`
    if (/@layer\b/i.test(stripped)) {
        if (FORBIDDEN_HOST_LAYER_RE.test(stripped)) {
            console.warn(`[extension-runtime] Rejected unscoped host @layer CSS from extension "${extensionId}"`)
            return ''
        }
        const isPropertiesOnly = /^\s*(?:@layer\s+properties\s*(?:\{[^{}]*\}|;)\s*)+$/i.test(stripped)
        if (!isPropertiesOnly && !stripped.includes(scopeMarker)) {
            console.warn(`[extension-runtime] Rejected @layer CSS missing scope "${scopeMarker}" from extension "${extensionId}"`)
            return ''
        }
        return css
    }
    return `@layer ext-components{:where(${scopeMarker}){${css}}}`
}

const ALLOWED_SVG_TAGS = new Set([
    'svg',
    'g',
    'path',
    'circle',
    'ellipse',
    'rect',
    'line',
    'polyline',
    'polygon',
    'defs',
    'lineargradient',
    'radialgradient',
    'stop',
    'clippath',
    'mask',
    'title',
    'desc',
    'symbol',
    'use',
])

const ALLOWED_SVG_ATTRS = new Set([
    'xmlns',
    'viewbox',
    'width',
    'height',
    'fill',
    'stroke',
    'stroke-width',
    'stroke-linecap',
    'stroke-linejoin',
    'stroke-dasharray',
    'stroke-dashoffset',
    'stroke-miterlimit',
    'stroke-opacity',
    'fill-opacity',
    'fill-rule',
    'clip-rule',
    'opacity',
    'transform',
    'd',
    'cx',
    'cy',
    'r',
    'rx',
    'ry',
    'x',
    'y',
    'x1',
    'y1',
    'x2',
    'y2',
    'points',
    'offset',
    'stop-color',
    'stop-opacity',
    'gradientunits',
    'gradienttransform',
    'id',
    'class',
    'aria-hidden',
    'aria-label',
    'role',
    'preserveaspectratio',
    'focusable',
    'clip-path',
    'mask',
    'href',
    'xlink:href',
])

const LOCAL_FRAGMENT_RE = /^#[A-Za-z_][\w-]*$/

function decodeNumericHtmlEntities(input: string): string {
    return input
        .replace(/&#(\d+);?/g, (_, dec) => {
            const cp = Number.parseInt(dec, 10)
            return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : ''
        })
        .replace(/&#x([0-9a-f]+);?/gi, (_, hex) => {
            const cp = Number.parseInt(hex, 16)
            return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : ''
        })
}

function isSafeSvgAttrValue(nameLower: string, rawValue: string): boolean {
    const decoded = decodeNumericHtmlEntities(rawValue).trim()
    const compact = decoded.replace(/[\s\u0000-\u001f]+/g, '').toLowerCase()
    if (compact.includes('javascript:') || compact.includes('vbscript:') || compact.includes('data:')) {
        return false
    }
    if (nameLower === 'href' || nameLower === 'xlink:href') {
        return LOCAL_FRAGMENT_RE.test(decoded)
    }
    if (/url\s*\(/i.test(decoded)) {
        const matches = [...decoded.matchAll(/url\s*\(\s*(['"]?)([^)'"]*)\1\s*\)/gi)]
        if (matches.length === 0) return false
        return matches.every((m) => LOCAL_FRAGMENT_RE.test((m[2] ?? '').trim()))
    }
    return true
}

const SVG_SANITIZE_CACHE_MAX = 128
let cachedDomParserCtor: typeof DOMParser | undefined
let cachedDomParser: DOMParser | null = null
let cachedXmlSerializerCtor: typeof XMLSerializer | undefined
let cachedXmlSerializer: XMLSerializer | null = null
const svgSanitizeCache = new Map<string, string | undefined>()

/** 构造器感知懒单例：检测 globalThis.DOMParser / XMLSerializer 引用变化（如测试 mock 替换）时重建实例并清空缓存。 */
function getSvgDomTools(): { parser: DOMParser; serializer: XMLSerializer } | null {
    const ParserCtor = typeof globalThis.DOMParser === 'function' ? globalThis.DOMParser : undefined
    const SerializerCtor = typeof globalThis.XMLSerializer === 'function' ? globalThis.XMLSerializer : undefined
    if (!ParserCtor || !SerializerCtor) {
        if (cachedDomParser || cachedXmlSerializer || svgSanitizeCache.size > 0) {
            cachedDomParserCtor = undefined
            cachedDomParser = null
            cachedXmlSerializerCtor = undefined
            cachedXmlSerializer = null
            svgSanitizeCache.clear()
        }
        return null
    }
    if (ParserCtor !== cachedDomParserCtor || SerializerCtor !== cachedXmlSerializerCtor) {
        cachedDomParserCtor = ParserCtor
        cachedXmlSerializerCtor = SerializerCtor
        cachedDomParser = new ParserCtor()
        cachedXmlSerializer = new SerializerCtor()
        svgSanitizeCache.clear()
    }
    return { parser: cachedDomParser!, serializer: cachedXmlSerializer! }
}

function sanitizeSvgWithDomParser(
    raw: string,
    parser: DOMParser,
    serializer: XMLSerializer,
): string | undefined {
    try {
        const doc = parser.parseFromString(raw, 'image/svg+xml')
        if (doc.querySelector('parsererror')) return undefined
        const root = doc.documentElement
        if (!root || root.tagName.toLowerCase() !== 'svg') return undefined

        const walk = (el: Element) => {
            for (const attr of [...el.attributes]) {
                const nameLower = attr.name.toLowerCase()
                if (
                    nameLower.startsWith('on') ||
                    !ALLOWED_SVG_ATTRS.has(nameLower) ||
                    !isSafeSvgAttrValue(nameLower, attr.value)
                ) {
                    el.removeAttribute(attr.name)
                }
            }
            for (const child of [...el.childNodes]) {
                if (child.nodeType === 1) {
                    const childEl = child as Element
                    if (!ALLOWED_SVG_TAGS.has(childEl.tagName.toLowerCase())) {
                        childEl.remove()
                    } else {
                        walk(childEl)
                    }
                } else if (child.nodeType !== 3) {
                    // 移除注释 / ProcessingInstruction / CDATA 等非文本节点
                    child.remove()
                }
            }
        }

        walk(root)
        return serializer.serializeToString(root)
    } catch {
        return undefined
    }
}

/**
 * 客户端 SVG 净化器：仅放行安全内联 `<svg>` 图标（基于浏览器原生 DOMParser + 白名单标签与属性），
 * 彻底剥离 `<script>` / `<foreignObject>` / `<iframe>` / `on*=` 事件 / `javascript:` / `data:` / 外部 `href`；
 * 无 DOMParser 环境直接 fail-closed 返回 undefined（避免脆弱的正则 XML 净化器）。
 */
export function sanitizeExtensionSvg(raw: unknown): string | undefined {
    if (typeof raw !== 'string') return undefined
    const trimmed = raw.trim()
    if (!trimmed || !/^<svg(?:\s|\/|>)/i.test(trimmed)) return undefined
    const tools = getSvgDomTools()
    if (!tools) return undefined
    if (svgSanitizeCache.has(trimmed)) {
        return svgSanitizeCache.get(trimmed)
    }
    const clean = sanitizeSvgWithDomParser(trimmed, tools.parser, tools.serializer)
    if (svgSanitizeCache.size >= SVG_SANITIZE_CACHE_MAX) {
        const oldestKey = svgSanitizeCache.keys().next().value
        if (oldestKey !== undefined) svgSanitizeCache.delete(oldestKey)
    }
    svgSanitizeCache.set(trimmed, clean)
    return clean
}
