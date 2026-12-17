import test from 'node:test'
import assert from 'node:assert/strict'
import type { DisplayMessage } from '../src/composables/useChatMessages.ts'
import { collectSessionImageSources, getMarkdownImageCacheSize } from '../src/utils/session-image-gallery.ts'

const messages: DisplayMessage[] = [
    {
        id: 'user-1',
        role: 'user',
        blocks: [
            {
                type: 'text',
                text: '![first](/media/first.png)\n![second](https://cdn.example.com/second.jpg)',
            },
            {
                type: 'image',
                source: {
                    type: 'url',
                    media_type: 'image/webp',
                    url: '/assets/agents/coder/sessions/coder-1/attachments/upload-aaa-pic.webp',
                },
            },
        ],
    },
    {
        id: 'assistant-1',
        role: 'assistant',
        blocks: [
            {
                type: 'thinking',
                text: '![third](media/third.png)',
            },
            {
                type: 'image',
                source: {
                    type: 'url',
                    url: 'https://cdn.example.com/second.jpg',
                },
            },
            {
                type: 'tool',
                toolName: 'ignored',
            },
        ],
    },
]

test('collects structured, Markdown, and thinking images in display order', () => {
    assert.deepEqual(
        collectSessionImageSources(messages, 'https://api.example.com/'),
        [
            'https://api.example.com/media/first.png',
            'https://cdn.example.com/second.jpg',
            'https://api.example.com/assets/agents/coder/sessions/coder-1/attachments/upload-aaa-pic.webp',
            'https://api.example.com/media/third.png',
        ],
    )
})

test('keeps only the first occurrence of a repeated image URL', () => {
    const repeated: DisplayMessage[] = [
        {
            id: 'assistant-2',
            role: 'assistant',
            blocks: [
                { type: 'text', text: '![one](https://example.com/a.png)' },
                {
                    type: 'image',
                    source: { type: 'url', url: 'https://example.com/a.png' },
                },
            ],
        },
    ]

    assert.deepEqual(
        collectSessionImageSources(repeated, ''),
        ['https://example.com/a.png'],
    )
})

test('returns an empty gallery when messages have no rendered images', () => {
    assert.deepEqual(
        collectSessionImageSources([
            {
                id: 'assistant-3',
                role: 'assistant',
                blocks: [{ type: 'text', text: 'plain text' }],
            },
        ], ''),
        [],
    )
})

test('does not write streaming active blocks into markdownImageCache (prevents LRU thrashing)', () => {
    const beforeSize = getMarkdownImageCacheSize()
    const streamMsgs: DisplayMessage[] = [
        {
            id: 'streaming-pending',
            role: 'assistant',
            blocks: [
                { type: 'text', text: '![live1](/media/live1.png) token-1' },
                { type: 'thinking', text: '![live2](/media/live2.png) token-2', streaming: true },
            ],
        },
        {
            id: 'merged-assistant',
            role: 'assistant',
            blocks: [
                { type: 'text', text: '![live3](/media/live3.png) token-3', streaming: true },
                { type: 'thinking', text: '![live4](/media/live4.png) token-4', active: true },
            ],
        },
    ]

    const collected = collectSessionImageSources(streamMsgs, 'https://api.example.com')
    assert.deepEqual(collected, [
        'https://api.example.com/media/live1.png',
        'https://api.example.com/media/live2.png',
        'https://api.example.com/media/live3.png',
        'https://api.example.com/media/live4.png',
    ])
    assert.equal(getMarkdownImageCacheSize(), beforeSize, 'streaming blocks must not pollute markdownImageCache')
})
