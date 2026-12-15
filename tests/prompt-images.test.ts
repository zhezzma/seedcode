import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
    buildPromptImageBlocks,
    parseDataUrlToPromptImageBlock,
    type PromptImageBlock,
} from '../src/utils/prompt-images.ts'

const testDir = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(testDir, '..')

// 与 seedagent/src/server/routes/chat.ts isValidPromptImageBlock 保持逐字段一致
function isValidServerPromptImageBlock(block: unknown): block is PromptImageBlock {
    if (typeof block !== 'object' || block === null) return false
    const record = block as Record<string, unknown>
    if (record.type !== 'image') return false
    const source = record.source
    if (typeof source !== 'object' || source === null) return false
    const src = source as Record<string, unknown>
    return (
        src.type === 'base64' &&
        typeof src.mediaType === 'string' &&
        src.mediaType.trim().length > 0 &&
        typeof src.data === 'string' &&
        src.data.length > 0
    )
}

test('parseDataUrlToPromptImageBlock: 标准、带参数、大写 MIME 及多行 base64 均规范化为合法服务端 ImageBlock', () => {
    const png = parseDataUrlToPromptImageBlock('data:image/png;base64,iVBORw0KGgo=')
    assert.deepEqual(png, {
        type: 'image',
        source: {
            type: 'base64',
            mediaType: 'image/png',
            data: 'iVBORw0KGgo=',
        },
    })
    assert.equal(isValidServerPromptImageBlock(png), true)

    const withParam = parseDataUrlToPromptImageBlock('data:IMAGE/JPEG;charset=utf-8;BASE64,/9j/\r\n4AAQ\n')
    assert.deepEqual(withParam, {
        type: 'image',
        source: {
            type: 'base64',
            mediaType: 'image/jpeg',
            data: '/9j/4AAQ',
        },
    })
    assert.equal(isValidServerPromptImageBlock(withParam), true)
})

test('parseDataUrlToPromptImageBlock: 非法、非 image/*、纯空白 base64 均返回 null 且无 ReDoS', () => {
    assert.equal(parseDataUrlToPromptImageBlock(''), null)
    assert.equal(parseDataUrlToPromptImageBlock('https://example.com/a.png'), null)
    assert.equal(parseDataUrlToPromptImageBlock('data:image/png,rawtext'), null)
    assert.equal(parseDataUrlToPromptImageBlock('data:image/png;base64,'), null)
    assert.equal(parseDataUrlToPromptImageBlock('data:image/png;base64,   \n\t '), null)
    assert.equal(parseDataUrlToPromptImageBlock('data:image/png;base64,AA BB'), null)
    assert.equal(parseDataUrlToPromptImageBlock('data:;base64,AAAA'), null)
    assert.equal(parseDataUrlToPromptImageBlock('data:   ;base64,AAAA'), null)
    assert.equal(parseDataUrlToPromptImageBlock('data:text/plain;base64,SGVsbG8='), null)
    assert.equal(parseDataUrlToPromptImageBlock('data:application/octet-stream;base64,AAAA'), null)

    // 回归：含大量分号且缺少 base64 标记的畸形头不得触发指数回溯
    const started = performance.now()
    assert.equal(parseDataUrlToPromptImageBlock(`data:image/png${';'.repeat(500)},AAAA`), null)
    assert.ok(performance.now() - started < 50)
})

test('buildPromptImageBlocks: 仅保留可解析的图片附件并产出服务端认可的数组', () => {
    const blocks = buildPromptImageBlocks([
        { dataUrl: '' },
        { dataUrl: 'not-a-data-url' },
        { dataUrl: 'data:text/plain;base64,SGVsbG8=' },
        { dataUrl: 'data:image/webp;base64,UklGRg==' },
        { dataUrl: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=' },
    ])
    assert.equal(blocks.length, 2)
    assert.ok(blocks.every(isValidServerPromptImageBlock))
    assert.equal(blocks[0].source.mediaType, 'image/webp')
    assert.equal(blocks[1].source.mediaType, 'image/svg+xml')
})

test('sse-client 与 useChatState 接线：body.images 传输 PromptImageBlock[] 而非旧版 dataUrl 字符串', () => {
    const sseClientSrc = readFileSync(path.join(repoRoot, 'src/composables/sse-client.ts'), 'utf8')
    const chatStateSrc = readFileSync(path.join(repoRoot, 'src/composables/useChatState.ts'), 'utf8')
    const fileReaderSrc = readFileSync(path.join(repoRoot, 'src/utils/fileReader.ts'), 'utf8')

    assert.match(sseClientSrc, /images\?:\s*PromptImageBlock\[\]/)
    assert.doesNotMatch(sseClientSrc, /images\?:\s*string\[\]/)
    assert.match(chatStateSrc, /buildPromptImageBlocks\(attachments\)/)
    assert.match(chatStateSrc, /body\.images\s*=\s*imageBlocks/)
    assert.match(fileReaderSrc, /if\s*\(\s*file\.type\?\.startsWith\('image\/'\)\s*\)/)
})
