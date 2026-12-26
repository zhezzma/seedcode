import test from 'node:test'
import assert from 'node:assert/strict'
import { buildEditMedia, buildEditEchoSignature, buildOptimisticEditContent, canSubmitEdit, type EditDraftItem } from '../src/utils/edit-message.ts'

const image: EditDraftItem = { id: 'i', kind: 'image', name: 'pic.png', url: '/assets/a.png', mimeType: 'image/png' }
const file: EditDraftItem = {
    id: 'f', kind: 'attachment', name: 'large.png', url: '/assets/large.png',
    marker: { name: 'large.png', sizeText: '40 MB', absPath: '/real/large.png', url: '/assets/large.png' },
}
test('edit media uses replacement arrays with original channels and no path or mime from client', () => {
    assert.deepEqual(buildEditMedia([]), { images: [], attachments: [] })
    assert.deepEqual(buildEditMedia([image, file, image]), {
        images: [{ url: '/assets/a.png' }],
        attachments: [{ url: '/assets/large.png', name: 'large.png' }],
    })
    assert.equal(canSubmitEdit('   ', [], false), false)
    assert.equal(canSubmitEdit('', [image], false), true)
    assert.equal(canSubmitEdit('', [file], false), true)
    assert.equal(canSubmitEdit('text', [{ ...image, uploading: true }], false), false)
    assert.equal(canSubmitEdit('text', [{ ...image, failed: true }], false), false)
    assert.equal(canSubmitEdit('text', [image], true), false)
})
test('same-count replacement retains exact URL identity and pure image does not add empty text', () => {
    const old = buildOptimisticEditContent('', [image])
    const replacement = buildOptimisticEditContent('', [{ ...image, url: '/assets/b.png' }])
    assert.deepEqual(old, [{ type: 'image', url: '/assets/a.png', mimeType: 'image/png', data: '' }])
    assert.notEqual(buildEditEchoSignature(old), buildEditEchoSignature(replacement))
    const fileReplacement = { ...file, url: '/assets/new.png', marker: { ...file.marker!, url: '/assets/new.png' } }
    assert.notEqual(buildEditEchoSignature(buildOptimisticEditContent('same', [file])), buildEditEchoSignature(buildOptimisticEditContent('same', [fileReplacement])))
})
