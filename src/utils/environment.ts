const MOBILE_USER_AGENT_RE = /Android|iPhone|iPad|iPod/i

/** 是否运行在 Tauri v2 运行时（惰性检测 + Node 守卫）。 */
export const isTauri = (): boolean =>
    typeof window !== 'undefined' && Boolean((window as any).__TAURI_INTERNALS__)

/** 是否为移动端 UA（Android / iOS）。 */
export const isMobile = (): boolean =>
    typeof navigator !== 'undefined' && MOBILE_USER_AGENT_RE.test(navigator.userAgent)

/**
 * 桌面端 Tauri 运行环境：有 Tauri 注入对象且非移动 UA。
 * 窗口装饰类能力（悬浮窗口键、标题栏 drag region）仅此环境渲染；
 * 移动端 Tauri（App WebView）与普通浏览器均不满足。
 */
export const isDesktopTauri = isTauri() && !isMobile()
