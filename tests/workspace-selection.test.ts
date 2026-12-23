import test from 'node:test'
import assert from 'node:assert/strict'
import { describeSelectionSource, formatSelectionReference, type ViewerSelection } from '../src/utils/viewer-selection.ts'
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
