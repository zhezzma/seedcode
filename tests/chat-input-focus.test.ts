import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import {
    hasOpenModalDialog,
    isEditableElement,
    isInteractiveClickTarget,
    shouldAutoFocusChatInput,
    shouldRefocusOnWindowKeydown,
} from '../src/utils/chat-input-focus.ts'

const root = path.resolve(import.meta.dirname, '..')
const chatInputVue = readFileSync(path.join(root, 'src/components/chat/ChatInput.vue'), 'utf8')
const useChatInputTs = readFileSync(path.join(root, 'src/composables/useChatInput.ts'), 'utf8')
const homeViewVue = readFileSync(path.join(root, 'src/views/HomeView.vue'), 'utf8')
const mediaPreviewVue = readFileSync(path.join(root, 'src/components/chat/MediaPreviewOverlay.vue'), 'utf8')

const mockEl = (matchesSelector: string | null) => ({
    closest: (selector: string) => {
        if (!matchesSelector) return null
        return selector.split(',').some((s) => s.trim().includes(matchesSelector)) ? {} : null
    },
}) as unknown as Element

test('isEditableElement and isInteractiveClickTarget distinguish form controls and plain content', () => {
    const plain = mockEl(null)
    const button = mockEl('button')
    const textarea = mockEl('textarea')
    const monaco = mockEl('.monaco-editor')
    const dialog = mockEl('dialog')

    assert.equal(isEditableElement(plain), false)
    assert.equal(isEditableElement(button), false)
    assert.equal(isEditableElement(textarea), true)
    assert.equal(isEditableElement(monaco), true)
    assert.equal(isEditableElement(null), false)

    assert.equal(isInteractiveClickTarget(plain), false)
    assert.equal(isInteractiveClickTarget(button), true)
    assert.equal(isInteractiveClickTarget(textarea), true)
    assert.equal(isInteractiveClickTarget(dialog), true)
})

test('shouldAutoFocusChatInput respects disabled, recording, dialog, text selection, and other editable elements', () => {
    const targetTextarea = mockEl('textarea')
    const otherTextarea = mockEl('textarea')
    const plain = mockEl(null)

    assert.equal(shouldAutoFocusChatInput({ disabled: false, isRecording: false, activeElement: plain, textarea: targetTextarea }), true)
    assert.equal(shouldAutoFocusChatInput({ disabled: false, isRecording: false, activeElement: targetTextarea, textarea: targetTextarea }), true)
    assert.equal(shouldAutoFocusChatInput({ disabled: true, isRecording: false, activeElement: plain, textarea: targetTextarea }), false)
    assert.equal(shouldAutoFocusChatInput({ disabled: false, isRecording: true, activeElement: plain, textarea: targetTextarea }), false)
    assert.equal(shouldAutoFocusChatInput({ disabled: false, isRecording: false, hasOpenDialog: true, activeElement: plain, textarea: targetTextarea }), false)
    assert.equal(shouldAutoFocusChatInput({ disabled: false, isRecording: false, hasTextSelection: true, activeElement: plain, textarea: targetTextarea }), false)
    assert.equal(shouldAutoFocusChatInput({ disabled: false, isRecording: false, activeElement: otherTextarea, textarea: targetTextarea }), false)
})

test('shouldRefocusOnWindowKeydown only steals focus for printable single-char keys outside editors and modals', () => {
    const textarea = { disabled: false, closest: () => ({}) } as unknown as Element & { disabled: boolean }
    const otherInput = mockEl('input')
    const plain = mockEl(null)

    assert.equal(shouldRefocusOnWindowKeydown({ key: 'a', ctrlKey: false, metaKey: false, altKey: false }, textarea, plain, false), true)
    assert.equal(shouldRefocusOnWindowKeydown({ key: '你', ctrlKey: false, metaKey: false, altKey: false }, textarea, plain, false), true)
    assert.equal(shouldRefocusOnWindowKeydown({ key: 'c', ctrlKey: true, metaKey: false, altKey: false }, textarea, plain, false), false)
    assert.equal(shouldRefocusOnWindowKeydown({ key: 'a', ctrlKey: false, metaKey: true, altKey: false }, textarea, plain, false), false)
    assert.equal(shouldRefocusOnWindowKeydown({ key: 'a', ctrlKey: false, metaKey: false, altKey: true }, textarea, plain, false), false)
    assert.equal(shouldRefocusOnWindowKeydown({ key: 'a', ctrlKey: false, metaKey: false, altKey: false, isComposing: true }, textarea, plain, false), false)
    assert.equal(shouldRefocusOnWindowKeydown({ key: ' ', ctrlKey: false, metaKey: false, altKey: false }, textarea, plain, false), false)
    assert.equal(shouldRefocusOnWindowKeydown({ key: 'Tab', ctrlKey: false, metaKey: false, altKey: false }, textarea, plain, false), false)
    assert.equal(shouldRefocusOnWindowKeydown({ key: 'Escape', ctrlKey: false, metaKey: false, altKey: false }, textarea, plain, false), false)
    assert.equal(shouldRefocusOnWindowKeydown({ key: 'a', ctrlKey: false, metaKey: false, altKey: false }, textarea, plain, true), false)
    assert.equal(shouldRefocusOnWindowKeydown({ key: 'a', ctrlKey: false, metaKey: false, altKey: false }, textarea, otherInput, false), false)
    assert.equal(shouldRefocusOnWindowKeydown({ key: 'a', ctrlKey: false, metaKey: false, altKey: false }, textarea, textarea, false), false)
    assert.equal(shouldRefocusOnWindowKeydown({ key: 'a', ctrlKey: false, metaKey: false, altKey: false }, { disabled: true }, plain, false), false)
})

test('hasOpenModalDialog detects daisyUI .modal.modal-open and aria-modal dialogs', () => {
    const docWithDaisyModal = {
        querySelector: (selector: string) => selector.includes('.modal.modal-open') ? {} : null,
    } as unknown as Document
    const docWithAriaDialog = {
        querySelector: (selector: string) => selector.includes('[role="dialog"][aria-modal="true"]') ? {} : null,
    } as unknown as Document
    const docEmpty = {
        querySelector: () => null,
    } as unknown as Document

    assert.equal(hasOpenModalDialog(docWithDaisyModal), true)
    assert.equal(hasOpenModalDialog(docWithAriaDialog), true)
    assert.equal(hasOpenModalDialog(docEmpty), false)
    assert.equal(hasOpenModalDialog(null), false)
})

test('ChatInput and useChatInput wire persistent focus across mount, session switch, send, voice, toolbar, and unmount', () => {
    assert.match(useChatInputTs, /const focusTextareaAtEnd = \(\) => \{/)
    assert.match(useChatInputTs, /nextTick\(\(\) => focusTextareaAtEnd\(\)\)/)
    assert.match(chatInputVue, /onMounted\(\(\) => \{[\s\S]*focusInput\(\)[\s\S]*window\.addEventListener\('keydown', handleWindowKeydown\)/)
    assert.match(chatInputVue, /onUnmounted\(\(\) => \{[\s\S]*window\.removeEventListener\('keydown', handleWindowKeydown\)[\s\S]*cancelRecording\(\)/)
    assert.match(chatInputVue, /const onSend = [\s\S]*cancelRecording\(\)/)
    assert.match(chatInputVue, /props\.overlayActive \|\| voiceState\.value !== 'idle'/)
    assert.match(chatInputVue, /watch\(\(\) => chatState\.sessionKey,[\s\S]*focusInput\(\)/)
    assert.match(chatInputVue, /@click="handleContainerClick"/)
    assert.match(chatInputVue, /@mousedown\.prevent @click="onSend\('steer'\)"/)
    assert.match(chatInputVue, /@mousedown\.prevent @click="onSend\('follow'\)"/)
    assert.match(chatInputVue, /@mousedown\.prevent @click="onSend\(\)"/)
    assert.match(homeViewVue, /:overlay-active="showWorkspaceViewer"/)
    assert.match(mediaPreviewVue, /v-if="lightboxOpen" role="dialog" aria-modal="true"/)
    assert.match(mediaPreviewVue, /v-if="fileViewerOpen" role="dialog" aria-modal="true"/)
})

test('inline media draft owns non-interactive thumbnails and blank space', () => {
    const editArea = mockEl('[data-editing]')
    assert.equal(isInteractiveClickTarget(editArea), true)
    assert.equal(shouldAutoFocusChatInput({ disabled: false, isRecording: false, activeElement: editArea, textarea: mockEl('textarea') }), false)
    assert.equal(shouldRefocusOnWindowKeydown({ key: 'a', ctrlKey: false, metaKey: false, altKey: false }, { disabled: false }, editArea, false), false)
    assert.match(chatInputVue, /document\.querySelector\('\[data-editing\]'\)/)
})
