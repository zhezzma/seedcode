import { hasOpenNativeDialog } from './dialog-registry.ts'

const EDITABLE_SELECTOR = 'input, textarea, select, [contenteditable]:not([contenteditable="false"]), .monaco-editor'
const INTERACTIVE_SELECTOR = 'button, a, input, textarea, select, label, summary, [role="button"], [role="menuitem"], [contenteditable]:not([contenteditable="false"]), .monaco-editor, dialog, [data-editing]'

export function isEditableElement(el: Element | null | undefined): boolean {
    if (!el || typeof el.closest !== 'function') {
        return false
    }
    return Boolean(el.closest(EDITABLE_SELECTOR))
}

export function isInteractiveClickTarget(target: EventTarget | null | undefined): boolean {
    if (!target || typeof (target as Element).closest !== 'function') {
        return false
    }
    return Boolean((target as Element).closest(INTERACTIVE_SELECTOR))
}

export function hasOpenModalDialog(doc?: Document | null): boolean {
    if (!doc || typeof doc.querySelector !== 'function') {
        return false
    }
    if (hasOpenNativeDialog(doc)) {
        return true
    }
    return Boolean(doc.querySelector('.modal.modal-open, [role="dialog"][aria-modal="true"]'))
}

export function shouldAutoFocusChatInput(opts: {
    disabled: boolean
    isRecording: boolean
    activeElement?: Element | null
    textarea?: Element | null
    hasOpenDialog?: boolean
    hasTextSelection?: boolean
}): boolean {
    if (opts.disabled || opts.isRecording || opts.hasOpenDialog || opts.hasTextSelection) {
        return false
    }
    if (opts.activeElement && opts.activeElement !== opts.textarea &&
        (isEditableElement(opts.activeElement) || opts.activeElement.closest('[data-editing]'))) {
        return false
    }
    return true
}

export function shouldRefocusOnWindowKeydown(
    e: { key: string; ctrlKey: boolean; metaKey: boolean; altKey: boolean; isComposing?: boolean },
    textarea: { disabled?: boolean } | null | undefined,
    activeElement: Element | null | undefined,
    hasOpenDialog: boolean,
): boolean {
    if (!textarea || textarea.disabled || e.ctrlKey || e.metaKey || e.altKey || e.isComposing) {
        return false
    }
    if (typeof e.key !== 'string' || e.key.length !== 1 || e.key === ' ') {
        return false
    }
    if (hasOpenDialog || activeElement === (textarea as unknown as Element) || isEditableElement(activeElement)
        || activeElement?.closest('[data-editing]')) {
        return false
    }
    return true
}
