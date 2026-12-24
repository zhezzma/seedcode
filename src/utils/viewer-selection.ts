import type { ViewerTarget } from '../composables/useWorkspaceViewer.ts'

export interface ViewerSelection {
    /** Snapshot includes exact selected text, even if disk/index has since changed. */
    text: string
    /** Absolute path captured with the loaded model, never resolved after closing the viewer. */
    sourcePath?: string
    range?: { startLineNumber: number; startColumn: number; endLineNumber: number; endColumn: number }
    side?: 'original' | 'modified'
    rendered?: boolean
    version?: number
    dirty: boolean
    truncated?: boolean
}

/** The server uses :0:<file>, HEAD:<file>, and ref^:<file> for these original versions. */
export function describeSelectionSource(target: ViewerTarget, selection: ViewerSelection): string | undefined {
    if (target.type === 'text') return undefined
    if (target.type !== 'diff') {
        if (selection.side) return undefined
        return `${target.type === 'agent-file' ? 'agent file' : target.type === 'absolute' ? 'absolute file' : 'workspace file'} snapshot`
    }
    if (!selection.side) return undefined
    const before = selection.side === 'original'
    switch (target.mode) {
        case 'unstaged': return before ? 'unstaged diff / original / Git index (:0)' : 'unstaged diff / modified / working tree'
        case 'untracked': return before ? undefined : 'untracked diff / modified / working tree'
        case 'staged': return before ? 'staged diff / original / HEAD' : 'staged diff / modified / Git index (:0)'
        case 'commit': return target.ref ? `commit diff / ${selection.side} / revision ${before ? `${target.ref}^` : target.ref}` : undefined
    }
}

/** Human- and model-readable excerpt. This is not an @path that re-reads another revision. */
export function formatSelectionReference(target: ViewerTarget, path: string, selection: ViewerSelection): string | undefined {
    const source = describeSelectionSource(target, selection)
    if (!source || !selection.text || (!selection.range && !selection.rendered)) return undefined
    const range = selection.range
    const location = range
        ? `L${range.startLineNumber}:C${range.startColumn}–L${range.endLineNumber}:C${range.endColumn} (end exclusive)`
        : 'Rendered Markdown selection; source line numbers unavailable'
    const snapshot = selection.dirty ? 'Unsaved editor buffer' : 'Loaded snapshot'
    const fence = '`'.repeat(Math.max(3, 1 + (selection.text.match(/`+/g) ?? []).reduce((max, run) => Math.max(max, run.length), 0)))
    return `\nSelected excerpt\nPath: ${JSON.stringify(path)}\nSource: ${source}\nRange: ${location}\nSnapshot: ${snapshot}${selection.truncated ? ' (truncated file)' : ''}. The excerpt below is the selected text, not a claim about the current disk contents.\n${fence}\n${selection.text}\n${fence}\n`
}

/** A loaded selection may only be cited under the same resolved path. */
export function formatLoadedSelectionReference(target: ViewerTarget, currentPath: string | null, selection: ViewerSelection): string | undefined {
    if (!currentPath || selection.sourcePath !== currentPath) return undefined
    return formatSelectionReference(target, selection.sourcePath, selection)
}
