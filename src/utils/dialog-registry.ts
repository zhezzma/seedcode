/** Shared dialog discovery, safe even when no document exists (Node/SSR). */
function defaultDocument(): Document | undefined {
    return typeof document !== 'undefined' ? document : undefined
}

// Reference-count registrations so one disposer cannot detach a shared root.
const activeShadowRoots = new Map<ShadowRoot, number>()
const rootListeners = new Set<(root: ShadowRoot, registered: boolean) => void>()

/** Register a shadow root and return an idempotent disposer. */
export function registerDialogShadowRoot(shadowRoot: ShadowRoot): () => void {
    const count = activeShadowRoots.get(shadowRoot) ?? 0
    activeShadowRoots.set(shadowRoot, count + 1)
    if (count === 0) for (const notify of rootListeners) notify(shadowRoot, true)
    let done = false
    return () => {
        if (done) return
        done = true
        const count = (activeShadowRoots.get(shadowRoot) ?? 0) - 1
        if (count <= 0) {
            activeShadowRoots.delete(shadowRoot)
            for (const notify of rootListeners) notify(shadowRoot, false)
        } else {
            activeShadowRoots.set(shadowRoot, count)
        }
    }
}

const OPEN_DIALOG_SELECTOR = 'dialog[open], dialog.modal-open'

/** Check native dialogs in the document and connected registered shadow roots. */
export function hasOpenNativeDialog(doc: Document | undefined = defaultDocument()): boolean {
    if (typeof doc?.querySelector !== 'function') return false
    if (doc.querySelector(OPEN_DIALOG_SELECTOR)) return true
    for (const sr of activeShadowRoots.keys()) {
        if (sr.host && sr.host.isConnected === false) continue
        if (sr.querySelector(OPEN_DIALOG_SELECTOR)) return true
    }
    return false
}

/** Watch actual native modal admissions while a top-layer notification is present.
 * Only native :modal dialogs enter the browser top layer; CSS dialog.modal-open
 * and manual popovers must not trigger promotion. Observe registered extension
 * roots as well as light DOM, without patching the native showModal prototype.
 */
export function observeNativeModalOpen(onOpen: () => void, doc = defaultDocument()): () => void {
    const Observer = doc?.defaultView?.MutationObserver
    if (!doc || !Observer) return () => {}

    const observers = new Map<Document | ShadowRoot, MutationObserver>()
    const isModal = (node: Node): boolean => node.nodeType === 1
        && (node as Element).isConnected && (node as Element).matches('dialog:modal')
    const includesModal = (node: Node): boolean => isModal(node)
        || (node.nodeType === 1 && Boolean((node as Element).querySelector('dialog:modal')))
    const observe = (root: Document | ShadowRoot) => {
        const observer = new Observer(records => {
            if (records.some(record => record.type === 'attributes'
                ? isModal(record.target)
                : Array.from(record.addedNodes).some(includesModal))) onOpen()
        })
        observer.observe(root, { subtree: true, childList: true, attributeFilter: ['open'] })
        observers.set(root, observer)
    }
    const onRoot = (root: ShadowRoot, registered: boolean) => {
        if (root.ownerDocument !== doc) return
        if (registered) {
            observe(root)
            if (root.host.isConnected && root.querySelector('dialog:modal')) onOpen()
        } else {
            observers.get(root)?.disconnect()
            observers.delete(root)
        }
    }
    observe(doc)
    for (const root of activeShadowRoots.keys()) onRoot(root, true)
    rootListeners.add(onRoot)
    return () => {
        rootListeners.delete(onRoot)
        for (const observer of observers.values()) observer.disconnect()
        observers.clear()
    }
}
