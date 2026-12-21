import type { RouteLocationRaw } from 'vue-router'

type NavigateHandler = (to: RouteLocationRaw) => unknown
let handler: NavigateHandler | null = null

/** 由应用入口（src/main.ts）注入 router.push，解耦底层模块对 src/router 的静态依赖 */
export function registerNavigator(fn: NavigateHandler): void {
    handler = fn
}

/** 安全触发路由跳转；未注册时（如单测独立加载）静默忽略 */
export function navigateTo(to: RouteLocationRaw): void {
    void handler?.(to)
}
