import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { KeepAlive, createRenderer, defineComponent, effectScope, h, nextTick, ref } from 'vue'
import { useFloatingMenuDismiss } from '../src/composables/useFloatingMenuDismiss.ts'

interface ListenerEntry {
    type: string
    fn: (event: any) => void
    capture: boolean
}

const normalizeCapture = (opt?: boolean | AddEventListenerOptions) =>
    typeof opt === 'boolean' ? opt : Boolean(opt?.capture)

function createEventTargetStub() {
    const entries: ListenerEntry[] = []
    return {
        entries,
        addEventListener(type: string, fn: (event: any) => void, opt?: boolean | AddEventListenerOptions) {
            entries.push({ type, fn, capture: normalizeCapture(opt) })
        },
        removeEventListener(type: string, fn: (event: any) => void, opt?: boolean | AddEventListenerOptions) {
            const capture = normalizeCapture(opt)
            const idx = entries.findIndex((e) => e.type === type && e.fn === fn && e.capture === capture)
            if (idx >= 0) entries.splice(idx, 1)
        },
        dispatch(type: string, event: any) {
            for (const e of [...entries]) {
                if (e.type === type) e.fn(event)
            }
        },
    }
}

async function withDomStubs(fn: (doc: ReturnType<typeof createEventTargetStub>, win: ReturnType<typeof createEventTargetStub>) => Promise<void>) {
    const doc = createEventTargetStub()
    const win = createEventTargetStub()
    const origDoc = Object.getOwnPropertyDescriptor(globalThis, 'document')
    const origWin = Object.getOwnPropertyDescriptor(globalThis, 'window')
    Object.defineProperty(globalThis, 'document', { configurable: true, value: doc })
    Object.defineProperty(globalThis, 'window', { configurable: true, value: win })
    try {
        await fn(doc, win)
    } finally {
        if (origDoc) Object.defineProperty(globalThis, 'document', origDoc)
        else Reflect.deleteProperty(globalThis, 'document')
        if (origWin) Object.defineProperty(globalThis, 'window', origWin)
        else Reflect.deleteProperty(globalThis, 'window')
    }
}

test('打开按需绑定、内部点击忽略、外部点击关闭并自动解绑', () =>
    withDomStubs(async (doc, win) => {
        const open = ref(false)
        let dismissed = 0
        const insideNode = {} as Node
        const outsideNode = {} as Node
        const scope = effectScope()

        scope.run(() => {
            useFloatingMenuDismiss(open, () => {
                dismissed++
                open.value = false
            }, {
                isInside: (t) => t === insideNode,
            })
        })

        // 初始关闭态不绑任何监听
        assert.equal(doc.entries.length, 0)
        assert.equal(win.entries.length, 0)

        open.value = true
        await nextTick()
        assert.deepEqual(doc.entries.map((e) => [e.type, e.capture]), [['click', false], ['keydown', false]])

        // 内部点击不关闭
        doc.dispatch('click', { target: insideNode })
        assert.equal(dismissed, 0)
        assert.equal(open.value, true)

        // 外部点击关闭并自动解绑
        doc.dispatch('click', { target: outsideNode })
        await nextTick()
        assert.equal(dismissed, 1)
        assert.equal(open.value, false)
        assert.equal(doc.entries.length, 0)

        scope.stop()
    }))

test('Esc 关闭并阻止默认与同级传播；defaultPrevented 或非 Escape 忽略', () =>
    withDomStubs(async (doc) => {
        const open = ref(true)
        let dismissed = 0
        const scope = effectScope()

        scope.run(() => {
            useFloatingMenuDismiss(open, () => {
                dismissed++
                open.value = false
            })
        })

        assert.equal(doc.entries.length, 2)

        // 非 Escape / 已 defaultPrevented 均忽略
        doc.dispatch('keydown', { key: 'Enter', defaultPrevented: false, preventDefault() {}, stopImmediatePropagation() {} })
        doc.dispatch('keydown', { key: 'Escape', defaultPrevented: true, preventDefault() {}, stopImmediatePropagation() {} })
        assert.equal(dismissed, 0)

        let prevented = false
        let stopped = false
        doc.dispatch('keydown', {
            key: 'Escape',
            defaultPrevented: false,
            preventDefault() { prevented = true },
            stopImmediatePropagation() { stopped = true },
        })
        await nextTick()
        assert.equal(prevented, true)
        assert.equal(stopped, true)
        assert.equal(dismissed, 1)
        assert.equal(doc.entries.length, 0)

        scope.stop()
    }))

test('capture mousedown + guard 拦截 + scope 销毁自动清理', () =>
    withDomStubs(async (doc, win) => {
        const open = ref(true)
        let blocked = true
        let dismissed = 0
        const viewportEvents: string[] = []
        const scope = effectScope()

        scope.run(() => {
            useFloatingMenuDismiss(open, () => { dismissed++ }, {
                pointerEvent: 'mousedown',
                capture: true,
                guard: () => !blocked,
                onViewportChange: (e) => viewportEvents.push(e.type),
            })
        })

        assert.deepEqual(doc.entries.map((e) => [e.type, e.capture]), [['mousedown', true], ['keydown', false]])
        assert.deepEqual(win.entries.map((e) => [e.type, e.capture]), [['resize', false], ['scroll', true]])

        // guard 返回 false 时拦截外部 mousedown 与 Esc
        doc.dispatch('mousedown', { target: {} })
        doc.dispatch('keydown', { key: 'Escape', defaultPrevented: false, preventDefault() {}, stopImmediatePropagation() {} })
        assert.equal(dismissed, 0)

        // guard 放行后触发关闭
        blocked = false
        doc.dispatch('mousedown', { target: {} })
        assert.equal(dismissed, 1)

        // 视口变化透传
        win.dispatch('resize', { type: 'resize' })
        win.dispatch('scroll', { type: 'scroll' })
        assert.deepEqual(viewportEvents, ['resize', 'scroll'])

        // scope 销毁即使 open 仍为 true 也必须彻底解绑（含 capture 位匹配）
        scope.stop()
        assert.equal(doc.entries.length, 0)
        assert.equal(win.entries.length, 0)
    }))

test('escape: false 不绑定 keydown', () =>
    withDomStubs(async (doc) => {
        const open = ref(true)
        const scope = effectScope()

        scope.run(() => {
            useFloatingMenuDismiss(open, () => {}, { escape: false })
        })

        assert.deepEqual(doc.entries.map((e) => e.type), ['click'])
        scope.stop()
        assert.equal(doc.entries.length, 0)
    }))

test('KeepAlive 失活解绑且重新激活时若 open 仍为 true 对称恢复监听，ModelSelectDropdown 始终绑定 onViewportChange', () =>
    withDomStubs(async (doc, win) => {
        interface FakeNode { tag: string; children: FakeNode[]; parent: FakeNode | null }
        const makeNode = (tag: string): FakeNode => ({ tag, children: [], parent: null })
        const { render } = createRenderer<FakeNode, FakeNode>({
            patchProp() {},
            insert(child, parent, anchor) {
                if (child.parent) {
                    const i = child.parent.children.indexOf(child)
                    if (i >= 0) child.parent.children.splice(i, 1)
                }
                child.parent = parent
                const idx = anchor ? parent.children.indexOf(anchor) : -1
                if (idx >= 0) parent.children.splice(idx, 0, child)
                else parent.children.push(child)
            },
            remove(child) {
                if (!child.parent) return
                const i = child.parent.children.indexOf(child)
                if (i >= 0) child.parent.children.splice(i, 1)
                child.parent = null
            },
            createElement: (tag) => makeNode(tag),
            createText: () => makeNode('#text'),
            createComment: () => makeNode('#comment'),
            setText() {},
            setElementText() {},
            parentNode: (node) => node.parent,
            nextSibling(node) {
                if (!node.parent) return null
                const i = node.parent.children.indexOf(node)
                return i >= 0 && i + 1 < node.parent.children.length ? node.parent.children[i + 1] : null
            },
        })

        const open = ref(true)
        const showMenu = ref(true)
        let dismissed = 0
        const MenuComp = defineComponent({
            name: 'MenuComp',
            setup() {
                // 模拟受控场景：onDismiss 不强制把 open 置 false，失活后再次激活应由 onActivated 恢复监听
                useFloatingMenuDismiss(open, () => { dismissed++ }, {
                    onViewportChange: () => {},
                })
                return () => h('div')
            },
        })
        const OtherComp = defineComponent({ name: 'OtherComp', setup: () => () => h('span') })
        const Host = defineComponent({
            setup() {
                return () => h(KeepAlive, null, { default: () => (showMenu.value ? h(MenuComp) : h(OtherComp)) })
            },
        })

        const root = makeNode('root')
        render(h(Host), root)
        await nextTick()
        assert.equal(doc.entries.length, 2)
        assert.equal(win.entries.length, 2)

        // 切走失活：调用 onDismiss 并彻底解绑监听
        showMenu.value = false
        await nextTick()
        assert.equal(dismissed, 1)
        assert.equal(doc.entries.length, 0)
        assert.equal(win.entries.length, 0)

        // 切回激活：open 仍为 true 时由 onActivated 对称重新绑定
        showMenu.value = true
        await nextTick()
        assert.equal(doc.entries.length, 2)
        assert.equal(win.entries.length, 2)

        render(null, root)
        await nextTick()
        assert.equal(doc.entries.length, 0)
        assert.equal(win.entries.length, 0)

        const dropdownSrc = readFileSync(resolve('src/components/models/ModelSelectDropdown.vue'), 'utf8')
        assert.match(dropdownSrc, /onViewportChange:\s*updateDropdownPosition,/, 'ModelSelectDropdown 应始终传递 onViewportChange 以支持 variant 动态切换')
    }))
