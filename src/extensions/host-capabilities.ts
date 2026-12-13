/**
 * 宿主能力探测纯函数：扩展通过 ctx.ui.hasHeaderSlot()/ctx.ui.hasOpenDialog() 间接消费，
 * 禁止扩展直接探测宿主内部 DOM 结构（getElementById/querySelector 属宿主实现细节，
 * 结构变更会静默破坏扩展）。可注入 Document 便于 node:test 纯跑。
 *
 * 非浏览器环境（Node/SSR/Worker）安全：默认参数经 typeof 守卫，不裸引用 document。
 */

/** 非浏览器环境下为 undefined（不抛 ReferenceError）。 */
function defaultDocument(): Document | undefined {
    return typeof document !== 'undefined' ? document : undefined
}

/** 宿主扩展路由页头部操作条（Teleport 目标）是否存在。 */
export function hasHostRouteActionsSlot(doc: Document | undefined = defaultDocument()): boolean {
    if (typeof doc?.getElementById !== 'function') return false
    return Boolean(doc.getElementById('seed-ext-route-actions'))
}

/**
 * 扩展视图 shadowRoot 注册表：ExtensionViewHost 在 attachShadow 时登记、卸载时注销。
 * Escape 分层关闭等场景按注册表查询（O(活跃 shadowRoot 数)），避免每次按键全文档
 * querySelectorAll，且自动覆盖嵌套宿主。
 *
 * 引用计数 Map：同一 shadowRoot 被登记多次时，需等全部注销函数执行后才移除。
 */
const activeShadowRoots = new Map<ShadowRoot, number>()

/** 登记一个扩展视图 shadowRoot；返回注销函数（幂等，引用计数减一）。 */
export function registerExtensionShadowRoot(shadowRoot: ShadowRoot): () => void {
    activeShadowRoots.set(shadowRoot, (activeShadowRoots.get(shadowRoot) ?? 0) + 1)
    let done = false
    return () => {
        if (done) return
        done = true
        const count = (activeShadowRoots.get(shadowRoot) ?? 0) - 1
        if (count <= 0) {
            activeShadowRoots.delete(shadowRoot)
        } else {
            activeShadowRoots.set(shadowRoot, count)
        }
    }
}

/**
 * 当前文档或任一扩展宿主内是否存在打开的原生 <dialog>。三条路径：
 * 1. 顶层 document（如 ConfirmPlugin 等宿主弹层）；
 * 2. shadowRoot 注册表（ExtensionViewHost attachShadow 时登记）；
 * 3. DOM 兜底：外层 [data-seed-ext-host] 标记 → 内层 [data-seed-ext-scope] 元素的
 *    shadowRoot（覆盖未走注册表的宿主实例）。注意 shadowRoot 挂在内层 hostEl 上，
 *    外层标记节点自身的 shadowRoot 恒为 null。
 */
export function hasOpenNativeDialog(doc: Document | undefined = defaultDocument()): boolean {
    if (typeof doc?.querySelector !== 'function') return false
    if (doc.querySelector('dialog[open]')) return true
    for (const sr of activeShadowRoots.keys()) {
        if (sr.querySelector('dialog[open]')) return true
    }
    if (typeof doc.querySelectorAll !== 'function') return false
    for (const host of doc.querySelectorAll('[data-seed-ext-host]')) {
        const sr = host.shadowRoot
            ?? host.querySelector('[data-seed-ext-scope]')?.shadowRoot
            ?? null
        if (sr?.querySelector('dialog[open]')) return true
    }
    return false
}
