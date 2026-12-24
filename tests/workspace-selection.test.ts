import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { describeSelectionSource, formatSelectionReference, formatLoadedSelectionReference, type ViewerSelection } from '../src/utils/viewer-selection.ts'
import type { ViewerTarget } from '../src/composables/useWorkspaceViewer.ts'

const sample: ViewerSelection = { text: 'hello\n```\nworld', range: { startLineNumber: 8, startColumn: 2, endLineNumber: 10, endColumn: 6 }, dirty: false }
const modes = [
    ['unstaged', 'unstaged diff / original / Git index (:0)', 'unstaged diff / modified / working tree'],
    ['staged', 'staged diff / original / HEAD', 'staged diff / modified / Git index (:0)'],
    ['commit', 'commit diff / original / revision abc123^', 'commit diff / modified / revision abc123'],
    ['untracked', undefined, 'untracked diff / modified / working tree'],
] as const
for (const [mode, original, modified] of modes) {
    test(`selection maps Git ${mode} sides to their actual source`, () => {
        const target: ViewerTarget = { type: 'diff', repo: 'nested', file: 'src/main.ts', mode, ref: 'abc123' }
        assert.equal(describeSelectionSource(target, { ...sample, side: 'original' }), original)
        assert.equal(describeSelectionSource(target, { ...sample, side: 'modified' }), modified)
        const reference = formatSelectionReference(target, 'C:\\repo\\nested\\src\\main.ts', { ...sample, side: 'modified' })!
        assert.ok(!reference.includes('@C:'))
        assert.ok(reference.includes(modified))
        assert.ok(reference.includes('L8:C2–L10:C6 (end exclusive)'))
        assert.ok(reference.includes('````\nhello\n```\nworld\n````'))
    })
}
test('selection only quotes real selected text and marks unsaved/truncated snapshots', () => {
    const reference = formatSelectionReference({ type: 'file', path:'src/test.ts' }, '/repo/src/test.ts', { ...sample, dirty:true, truncated:true })!
    assert.match(reference,/Unsaved editor buffer \(truncated file\)/)
    assert.match(reference,/not a claim about the current disk contents/)
})
test('rendered Markdown quotes actual visible text without invented source lines', () => {
    const result = formatSelectionReference({ type:'diff', repo:'.', mode:'commit', file:'doc.md', ref:'abc' }, '/repo/doc.md', { text:'Bold heading', rendered:true, side:'modified',dirty:false })!
    assert.match(result,/Rendered Markdown selection; source line numbers unavailable/)
    assert.match(result,/revision abc/)
    assert.match(result, /\nBold heading\n/)
})
test('no reference for absent side, missing commit revision, empty selection, or pathless text preview', () => {
    assert.equal(formatSelectionReference({type:'diff',repo:'.',file:'a',mode:'untracked'}, '/a',{...sample,side:'original'}),undefined)
    assert.equal(formatSelectionReference({type:'diff',repo:'.',file:'a',mode:'commit'}, '/a',{...sample,side:'modified'}),undefined)
    assert.equal(formatSelectionReference({type:'file',path:'a'}, '/a',{...sample,text:''}),undefined)
    assert.equal(formatSelectionReference({type:'text',content:'a'}, '/a',sample),undefined)
})

test('loaded snapshots never quote a newly resolved workspace, agent directory, or nested Git repository', () => {
    const targets: ViewerTarget[] = [
        { type: 'file', path: 'src/a.ts' },
        { type: 'agent-file', path: 'src/a.ts' },
        { type: 'diff', mode: 'commit', repo: 'nested', file: 'src/a.ts', ref: 'abc' },
        { type: 'diff', mode: 'staged', repo: 'nested', file: 'src/a.ts' },
        { type: 'diff', mode: 'unstaged', repo: 'nested', file: 'src/a.ts' },
    ]
    for (const target of targets) {
        const oldPath = target.type === 'diff' ? 'D:/old/nested/src/a.ts' : 'D:/old/src/a.ts'
        const newPath = oldPath.replace('/old/', '/new/')
        const selection: ViewerSelection = { ...sample, sourcePath: oldPath, ...(target.type === 'diff' ? { side: 'original' as const } : {}) }
        assert.equal(formatLoadedSelectionReference(target, null, selection), undefined)
        assert.equal(formatLoadedSelectionReference(target, newPath, selection), undefined)
        assert.equal(formatLoadedSelectionReference(target, oldPath, sample), undefined)
        assert.ok(formatLoadedSelectionReference(target, oldPath, selection)?.includes(JSON.stringify(oldPath)))
    }
})

// Exercise the actual SFC action bodies with a tiny synthetic editor/confirmation environment.
// No production files, gateway, or model calls.
function componentFunction(file: string, name: string): string {
    const source = readFileSync(new URL('../src/components/workspace/' + file + '.vue', import.meta.url), 'utf8')
    const body = source.match(new RegExp('^async function ' + name + '\\([\\s\\S]*?^}', 'm'))?.[0]
    assert.ok(body, name)
    return stripTypeScriptTypes(body)
}
function invokeActions(functions: string[], name: string, context: Record<string, unknown>) {
    return new Function('context', 'with (context) {\n' + functions.join('\n') + '\nreturn ' + name + '\n}')(context) as () => Promise<unknown>
}
test('reference action cancels without changing draft and only appends after confirmed same-root close', async () => {
    const file: ViewerTarget = { type: 'file', path: 'a.ts' }
    const originalPath = '/old/a.ts'
    for (const mode of ['cancel', 'confirm', 'rootChanged', 'rootChangedBack'] as const) {
        const selected = { ...sample, sourcePath: originalPath, dirty: true }
        const target = { value: file as ViewerTarget | null }
        const sourcePath = { value: originalPath }
        const draft: string[] = ['existing draft']
        const errors: string[] = []
        let closed = false
        const ctx = {
            target, sourcePath, selectionBusy: { value: false },
            props: { agentId: 'alpha' }, draftEpoch: 1, route: { path: '/chat/alpha-1' },
            settings: { activeGatewayId: 'gateway' },
            chatInput: { getDraftKey: () => 'draft-key' },
            resolveChatDraftKeyFromPath: () => 'draft-key',
            fileViewRef: { value: { getSelection: () => selected, isSaving: false } },
            diffViewRef: { value: null },
            viewer: { current: target, close() { closed = true; target.value = null } },
            t: (key: string) => key,
            useToast: () => ({ error: (key: string) => errors.push(key) }),
            confirmDiscardIfDirty: async () => {
                if (mode === 'rootChanged' || mode === 'rootChangedBack') {
                    sourcePath.value = '/new/a.ts'
                    ctx.draftEpoch++
                    if (mode === 'rootChangedBack') {
                        sourcePath.value = originalPath
                        ctx.draftEpoch++
                    }
                }
                return mode !== 'cancel'
            },
            appendViewerSelection: (target: ViewerTarget, path: string, selection: ViewerSelection) => {
                const text = formatLoadedSelectionReference(target, path, selection)
                if (!text) return false
                draft.push(text)
                return true
            },
        }
        await invokeActions([componentFunction('WorkspaceViewer', 'close'), componentFunction('WorkspaceViewer', 'onReferenceSelection')], 'onReferenceSelection', ctx)()
        assert.equal(ctx.selectionBusy.value, false)
        assert.equal(closed, mode === 'confirm')
        assert.equal(draft.length, mode === 'confirm' ? 2 : 1)
        if (mode === 'confirm') assert.ok(draft[1].includes(JSON.stringify(originalPath)))
        assert.equal(errors.length, mode === 'rootChanged' || mode === 'rootChangedBack' ? 1 : 0)
    }
})
test('dirty editor and working-tree diff cannot save an old buffer under a new root', async () => {
    for (const component of ['WorkspaceFileView', 'WorkspaceDiffEditor']) {
        const isDirty = { value: true }
        const calls: string[] = []
        const ctx = {
            editor: {}, diffEditor: {}, editable: { value: true }, viewer: { invalidated: { value: false } },
            loading: { value: false }, isReadOnly: { value: false }, isSaving: { value: false }, isDirty,
            loadedSourcePath: '/old/a.ts', loadedRequestedPath: '/old/a.ts', props: { sourcePath: '/new/a.ts' },
            modifiedModel: { getAlternativeVersionId: () => 2 }, baselineVersionId: 1,
            toast: { error: (key: string) => calls.push(key) }, t: (key: string) => key,
            saveByScope: () => { throw new Error('unexpected write') },
            saveFile: () => { throw new Error('unexpected write') },
        }
        const result = await invokeActions([componentFunction(component, 'save')], 'save', ctx)()
        assert.equal(result, false)
        assert.equal(isDirty.value, true)
        assert.equal(ctx.isSaving.value, false)
        assert.deepEqual(calls, ['workspace.sourcePathChanged'])
    }
})
