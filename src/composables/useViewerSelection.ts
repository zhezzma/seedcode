import { shallowRef } from 'vue'
import type * as monaco from 'monaco-editor'
import type { ViewerSelection } from '../utils/viewer-selection'

/** Track a single active editor selection, not a hidden or previously loaded model. */
export function useViewerSelection() {
    const selection = shallowRef<ViewerSelection | null>(null)
    let validate: (() => boolean) | undefined
    const clear = () => { selection.value = null; validate = undefined }
    const set = (value: ViewerSelection | null, test?: () => boolean) => {
        selection.value = value
        validate = value ? test : undefined
    }
    function get(): ViewerSelection | null {
        if (validate && !validate()) { clear(); return null }
        return selection.value
    }
    function bind(editor: monaco.editor.IStandaloneCodeEditor, allowed: () => boolean,
        flags: () => Pick<ViewerSelection, 'dirty' | 'truncated' | 'side' | 'sourcePath'>): monaco.IDisposable {
        const readSelection = () => {
            if (!allowed()) return clear()
            const model = editor.getModel()
            const range = editor.getSelection()
            if (!model || !range || range.isEmpty() || (editor.getSelections()?.length ?? 0) !== 1) return clear()
            const text = model.getValueInRange(range)
            const version = model.getVersionId()
            if (!text) return clear()
            set({ text, range: { startLineNumber: range.startLineNumber, startColumn: range.startColumn,
                endLineNumber: range.endLineNumber, endColumn: range.endColumn }, version, ...flags() },
                () => allowed() && editor.getModel() === model && model.getVersionId() === version
                    && !!editor.getSelection()?.equalsRange(range))
        }
        const onSelection = editor.onDidChangeCursorSelection(readSelection)
        const onModel = editor.onDidChangeModel(clear)
        const onContent = editor.onDidChangeModelContent(clear)

        // Monaco has no reliable native mobile-selection handles in every WebView.
        // Long-pressing a source line selects exactly that line; movement/scroll cancels the gesture.
        const dom = editor.getDomNode()
        let start: { x: number; y: number; pointer: number; model: monaco.editor.ITextModel; version: number; time: number } | undefined
        let timer: ReturnType<typeof setTimeout> | undefined
        const cancel = () => { if (timer !== undefined) clearTimeout(timer); timer = undefined; start = undefined }
        const down = (ev: PointerEvent) => {
            if (ev.pointerType !== 'touch' || !ev.isPrimary || !allowed()) return
            cancel()
            const model = editor.getModel()
            if (!model) return
            start = { x: ev.clientX, y: ev.clientY, pointer: ev.pointerId, model, version: model.getVersionId(), time: ev.timeStamp }
        }
        const up = (ev: PointerEvent) => {
            const p = start
            cancel()
            if (!p || ev.pointerId !== p.pointer || ev.timeStamp - p.time < 500 || !allowed()) return
            // Apply after Monaco's own touch-end/tap handler so it cannot collapse our selected line.
            timer = setTimeout(() => {
                timer = undefined
                if (!allowed()) return
                const model = editor.getModel()
                const pos = editor.getTargetAtClientPoint(p.x, p.y)?.position
                if (!model || model !== p.model || model.getVersionId() !== p.version || !pos) return
                editor.focus()
                editor.setSelection({ startLineNumber: pos.lineNumber, startColumn: 1,
                    endLineNumber: pos.lineNumber, endColumn: model.getLineMaxColumn(pos.lineNumber) })
                readSelection()
            }, 0)
        }
        const move = (ev: PointerEvent) => {
            if (start?.pointer === ev.pointerId && Math.hypot(ev.clientX - start.x, ev.clientY - start.y) > 8) cancel()
        }
        dom?.addEventListener('pointerdown', down, true)
        dom?.addEventListener('pointermove', move, true)
        dom?.addEventListener('pointerup', up, true)
        dom?.addEventListener('pointercancel', cancel, true)
        const dispose = () => {
            cancel(); clear(); onSelection.dispose(); onModel.dispose(); onContent.dispose()
            dom?.removeEventListener('pointerdown', down, true)
            dom?.removeEventListener('pointermove', move, true)
            dom?.removeEventListener('pointerup', up, true)
            dom?.removeEventListener('pointercancel', cancel, true)
        }
        return { dispose }
    }
    return { selection, set, clear, get, bind }
}
