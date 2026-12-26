import test from 'node:test'
import assert from 'node:assert/strict'
import { observeNativeModalOpen, registerDialogShadowRoot } from '../src/utils/dialog-registry.ts'

// Model the observer boundary only; real top-layer paint and focus are covered
// by the browser test with actual native modal dialogs and real extension UI.
function observerFixture() {
    const observers = new Map<Node, { emit: (records: MutationRecord[]) => void; disconnected: boolean }>()
    class Observer {
        private registration?: { emit: (records: MutationRecord[]) => void; disconnected: boolean }
        private readonly callback: (records: MutationRecord[]) => void
        constructor(callback: (records: MutationRecord[]) => void) { this.callback = callback }
        observe(root: Node, options: MutationObserverInit) {
            assert.deepEqual(options, { subtree: true, childList: true, attributeFilter: ['open'] })
            this.registration = { emit: this.callback, disconnected: false }
            observers.set(root, this.registration)
        }
        disconnect() { if (this.registration) this.registration.disconnected = true }
    }
    const doc = { defaultView: { MutationObserver: Observer } } as unknown as Document
    const shadow = (open = false, connected = true) => ({
        ownerDocument: doc, host: { isConnected: connected },
        querySelector: (selector: string) => selector === 'dialog:modal' && open ? {} : null,
    }) as unknown as ShadowRoot
    const element = (nativeModal: boolean, connected = true, containsModal = false) => ({
        nodeType: 1, isConnected: connected,
        matches: (selector: string) => selector === 'dialog:modal' && nativeModal,
        querySelector: (selector: string) => selector === 'dialog:modal' && containsModal ? {} : null,
    }) as unknown as Element
    const attribute = (target: Element) => ({ type: 'attributes', target }) as unknown as MutationRecord
    const added = (...addedNodes: Node[]) => ({ type: 'childList', addedNodes }) as unknown as MutationRecord
    return { doc, shadow, element, attribute, added, observers }
}

test('promotion observes true native dialog admissions, not CSS dialogs, closed dialogs or popovers', () => {
    const { doc, element, attribute, added, observers } = observerFixture()
    let admissions = 0
    const off = observeNativeModalOpen(() => { admissions++ }, doc)
    try {
        const observer = observers.get(doc)!
        observer.emit([attribute(element(false)), attribute(element(true, false)), added(element(false))])
        assert.equal(admissions, 0)
        observer.emit([attribute(element(true)), attribute(element(true))])
        assert.equal(admissions, 1, 'coalesce one mutation delivery')
        observer.emit([added(element(true))])
        observer.emit([added(element(false, true, true))])
        assert.equal(admissions, 3, 'new modal or its containing DOM subtree')
    } finally { off() }
    assert.equal(observers.get(doc)?.disconnected, true)
})

test('dynamic registered extension shadow roots are observed once and released at final unregister', () => {
    const { doc, shadow, element, attribute, observers } = observerFixture()
    let admissions = 0
    const existing = shadow()
    const disposeExisting = registerDialogShadowRoot(existing)
    const stop = observeNativeModalOpen(() => { admissions++ }, doc)
    let first: (() => void) | undefined
    let second: (() => void) | undefined
    try {
        assert.ok(observers.has(existing))
        const root = shadow(true)
        first = registerDialogShadowRoot(root)
        assert.equal(admissions, 1, 'already admitted modal in a newly registered root')
        const observer = observers.get(root)!
        second = registerDialogShadowRoot(root)
        assert.equal(observers.get(root), observer, 'shared root must not get duplicate observers')
        observer.emit([attribute(element(true))])
        assert.equal(admissions, 2)
        first()
        assert.equal(observer.disconnected, false)
        second()
        assert.equal(observer.disconnected, true)
    } finally {
        first?.(); second?.(); disposeExisting(); stop()
    }
    assert.equal(observers.get(existing)?.disconnected, true)
    const afterStop = shadow(true)
    const dispose = registerDialogShadowRoot(afterStop)
    try { assert.equal(observers.has(afterStop), false) } finally { dispose() }
})

test('without DOM MutationObserver the registry is safe', () => {
    observeNativeModalOpen(() => assert.fail('unexpected admission'), {} as Document)()
})
