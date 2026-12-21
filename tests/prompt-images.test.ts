import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
    buildPromptAttachmentRefs,
    buildPromptImageBlocks,
} from '../src/utils/prompt-images.ts'
import type { PromptImageBlock } from '../src/types/chat.ts'

const testDir = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(testDir, '..')

// 与 seedagent/src/server/routes/chat.ts isValidPromptImageBlock 保持逐字段一致
function isValidServerPromptImageBlock(block: unknown): block is PromptImageBlock {
    if (typeof block !== 'object' || block === null) return false
    const record = block as Record<string, unknown>
    return (
        record.type === 'image' &&
        typeof record.url === 'string' &&
        record.url.trim().length > 0 &&
        typeof record.mimeType === 'string' &&
        record.mimeType.trim().length > 0
    )
}

test('buildPromptImageBlocks / buildPromptAttachmentRefs: 按 URL 引用与图片白名单/32MB 上限严格分流', () => {
    const list = [
        { name: 'pending.png', mimeType: 'image/png', size: 100 }, // 无 url（未上传），均跳过
        { name: 'ok.webp', mimeType: 'image/webp', size: 1024, url: '/assets/agents/coder/sessions/coder-1/attachments/upload-aaa-ok.webp' },
        { name: 'huge.png', mimeType: 'image/png', size: 40 * 1024 * 1024, url: '/assets/agents/coder/sessions/coder-1/attachments/upload-bbb-huge.png' },
        { name: 'icon.svg', mimeType: 'image/svg+xml', size: 500, url: '/assets/agents/coder/sessions/coder-1/attachments/upload-ccc-icon.svg' },
        { name: 'demo.mp4', mimeType: 'video/mp4', size: 5_000_000, url: '/assets/agents/coder/sessions/coder-1/attachments/upload-ddd-demo.mp4' },
        { name: 'report.xlsx', mimeType: 'application/vnd.ms-excel', size: 2048, url: '/assets/agents/coder/sessions/coder-1/attachments/upload-eee-report.xlsx' },
    ]
    const images = buildPromptImageBlocks(list)
    const attachments = buildPromptAttachmentRefs(list)

    assert.equal(images.length, 1)
    assert.ok(images.every(isValidServerPromptImageBlock))
    assert.deepEqual(images[0], {
        type: 'image',
        url: '/assets/agents/coder/sessions/coder-1/attachments/upload-aaa-ok.webp',
        mimeType: 'image/webp',
    })

    // 超 32MB 图片、SVG、视频与文档统一走 attachments 引用
    assert.deepEqual(attachments.map(a => a.name), ['huge.png', 'icon.svg', 'demo.mp4', 'report.xlsx'])
})

test('sse-client 与 useChatState 接线：body.images 传输 URL PromptImageBlock[] 且携带 body.attachments', () => {
    const sseClientSrc = readFileSync(path.join(repoRoot, 'src/composables/sse-client.ts'), 'utf8')
    const chatStateSrc = readFileSync(path.join(repoRoot, 'src/composables/useChatState.ts'), 'utf8')

    assert.match(sseClientSrc, /images\?:\s*PromptImageBlock\[\]/)
    assert.match(sseClientSrc, /attachments\?:\s*PromptAttachmentRef\[\]/)
    assert.doesNotMatch(sseClientSrc, /images\?:\s*string\[\]/)
    assert.match(chatStateSrc, /buildPromptImageBlocks\(attachments\)/)
    assert.match(chatStateSrc, /buildPromptAttachmentRefs\(attachments\)/)
    assert.match(chatStateSrc, /body\.images\s*=\s*imageBlocks/)
    assert.match(chatStateSrc, /body\.attachments\s*=\s*attachmentRefs/)
})
