export const FORBIDDEN_HOST_LAYER_RE = /@layer\s+(?:theme|base|components|utilities)\b/i

/** 判断请求目标与当前网关是否同源（支持协议相对 URL `//host/path`）。 */
export function isSameGatewayOrigin(url: string, gatewayOrigin: string): boolean {
    try {
        const origin = new URL(gatewayOrigin, 'http://localhost').origin
        const targetOrigin = new URL(url, origin).origin
        return targetOrigin === origin
    } catch {
        return false
    }
}

/**
 * 边界守卫：经 URL 规范化（消解 .. / // / 相对路径 / 协议相对 URL）后，
 * 禁止任意扩展通过 ctx.api.* 跨界请求其他扩展专属路由（/api/extensions/<otherId>/*），
 * 放行全局目录 /api/extensions 与自身路由。
 */
export function assertExtensionApiPathAllowed(
    extensionId: string,
    rawPath: string,
    gatewayOrigin = 'http://localhost',
): void {
    let normalizedOrigin = 'http://localhost'
    try {
        normalizedOrigin = new URL(gatewayOrigin || 'http://localhost', 'http://localhost').origin
    } catch {
        normalizedOrigin = 'http://localhost'
    }
    const isAbsolute = rawPath.startsWith('http://') || rawPath.startsWith('https://') || rawPath.startsWith('//')
    if (isAbsolute && !isSameGatewayOrigin(rawPath, normalizedOrigin)) return

    let pathname = rawPath
    try {
        const normalizedInput = isAbsolute ? rawPath : (rawPath.startsWith('/') ? rawPath : `/${rawPath}`)
        pathname = new URL(normalizedInput, normalizedOrigin).pathname
    } catch {
        throw new Error(`Extension "${extensionId}" provided an invalid API path`)
    }

    const collapsed = pathname.replace(/\/{2,}/g, '/')
    const match = /^\/api\/extensions\/([^/]+)(?:\/|$)/i.exec(collapsed)
    if (!match?.[1]) return

    let targetSeg = match[1]
    try {
        targetSeg = decodeURIComponent(targetSeg)
    } catch {
        // 保持原始段名校验
    }
    const targetNorm = targetSeg.trim().toLowerCase()
    const selfNorm = extensionId.trim().toLowerCase()
    if (targetNorm && targetNorm !== selfNorm && targetNorm !== 'ui-manifest') {
        throw new Error(`Extension "${extensionId}" is not allowed to call another extension's API ("${targetSeg}")`)
    }
}

/**
 * 校验并规范化扩展 CSS：构建产物必须仅使用 properties / ext-components / ext-utilities 层
 * 并带扩展作用域；绝不因匹配到任意 @layer 就裸放行未隔离样式。
 */
export function ensureLayeredExtensionCss(extensionId: string, css: string): string {
    const scopeMarker = `[data-seed-ext-scope=${JSON.stringify(extensionId)}]`
    if (/@layer\b/i.test(css)) {
        if (FORBIDDEN_HOST_LAYER_RE.test(css)) {
            console.warn(`[extension-runtime] Rejected unscoped host @layer CSS from extension "${extensionId}"`)
            return ''
        }
        if (!css.includes(scopeMarker) && !/@layer\s+properties\b/i.test(css)) {
            console.warn(`[extension-runtime] Rejected @layer CSS missing scope "${scopeMarker}" from extension "${extensionId}"`)
            return ''
        }
        return css
    }
    return `@layer ext-components{:where(${scopeMarker}){${css}}}`
}
