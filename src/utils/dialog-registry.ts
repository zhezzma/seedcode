/** Shared dialog discovery, safe even when no document exists (Node/SSR). */
function defaultDocument(): Document | undefined {
    return typeof document !== 'undefined' ? document : undefined
}

// Reference-count registrations so one disposer cannot detach a shared root.
const activeShadowRoots = new Map<ShadowRoot, number>()

/** Register a shadow root and return an idempotent disposer. */
export function registerDialogShadowRoot(shadowRoot: ShadowRoot): () => void {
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
