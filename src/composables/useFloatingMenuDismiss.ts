import { getCurrentInstance, onActivated, onDeactivated, onScopeDispose, toValue, watch, type MaybeRefOrGetter } from 'vue'

export interface FloatingMenuDismissOptions {
    isInside?: (target: Node) => boolean
    pointerEvent?: 'click' | 'mousedown'
    capture?: boolean
    escape?: boolean
    guard?: () => boolean
    onViewportChange?: (event: Event) => void
}

/** 浮层菜单按需全局监听：仅在打开态绑定外部点击 / Esc / 视口变化，关闭、失活或销毁时自动解绑。 */
export function useFloatingMenuDismiss(
    open: MaybeRefOrGetter<unknown>,
    onDismiss: () => void,
    options: FloatingMenuDismissOptions = {},
): void {
    const pointerEvent = options.pointerEvent ?? 'click'
    const capture = options.capture ?? false
    const escape = options.escape ?? true
    let attached = false
    const isOpen = () => Boolean(toValue(open))
    const allowed = () => isOpen() && (!options.guard || options.guard())

    const onPointer = (event: Event) => {
        const target = event.target as Node | null
        if (!allowed() || !target || options.isInside?.(target)) return
        onDismiss()
    }
    const onKeydown = (event: KeyboardEvent) => {
        if (event.key !== 'Escape' || event.defaultPrevented || !allowed()) return
        event.preventDefault()
        event.stopImmediatePropagation()
        onDismiss()
    }
    const onViewport = (event: Event) => { if (isOpen()) options.onViewportChange?.(event) }

    const setBound = (bind: boolean) => {
        if (attached === bind || typeof document === 'undefined') return
        attached = bind
        const hasWin = Boolean(options.onViewportChange && typeof window !== 'undefined')
        if (bind) {
            document.addEventListener(pointerEvent, onPointer, capture)
            if (escape) document.addEventListener('keydown', onKeydown)
            if (hasWin) {
                window.addEventListener('resize', onViewport, { passive: true })
                window.addEventListener('scroll', onViewport, { capture: true, passive: true })
            }
        } else {
            document.removeEventListener(pointerEvent, onPointer, capture)
            if (escape) document.removeEventListener('keydown', onKeydown)
            if (hasWin) {
                window.removeEventListener('resize', onViewport)
                window.removeEventListener('scroll', onViewport, true)
            }
        }
    }

    watch(isOpen, setBound, { immediate: true })
    onScopeDispose(() => setBound(false))
    if (getCurrentInstance()) {
        onActivated(() => { if (isOpen()) setBound(true) })
        onDeactivated(() => { if (isOpen()) onDismiss(); setBound(false) })
    }
}
