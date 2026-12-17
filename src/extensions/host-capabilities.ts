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

const OPEN_DIALOG_SELECTOR = 'dialog[open], dialog.modal-open'

/**
 * 当前文档或任一活跃扩展宿主内是否存在打开的原生 <dialog>（兼容 DaisyUI `dialog.modal-open`）。两条路径：
 * 1. 顶层 document（如 ConfirmPlugin / A2UIModal 等宿主弹层）；
 * 2. shadowRoot 注册表（ExtensionViewHost attachShadow 时登记、卸载时注销；跳过已离屏断连宿主防误报）。
 */
export function hasOpenNativeDialog(doc: Document | undefined = defaultDocument()): boolean {
    if (typeof doc?.querySelector !== 'function') return false
    if (doc.querySelector(OPEN_DIALOG_SELECTOR)) return true
    for (const sr of activeShadowRoots.keys()) {
        if (sr.host && sr.host.isConnected === false) continue
        if (sr.querySelector(OPEN_DIALOG_SELECTOR)) return true
    }
    return false
}
