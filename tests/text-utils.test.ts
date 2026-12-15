import test from 'node:test'
import assert from 'node:assert/strict'

import { cleanTextForTTS } from '../src/utils/textUtils.ts'

test('cleanTextForTTS strips markdown images completely instead of leaving !alt', () => {
    assert.equal(cleanTextForTTS('Hello ![diagram](https://example.com/a.png) world'), 'Hello world')
    assert.equal(cleanTextForTTS('![](https://example.com/empty.png)Text'), 'Text')
})

test('cleanTextForTTS keeps markdown link text while removing images alongside links', () => {
    assert.equal(
        cleanTextForTTS('See [docs](https://example.com/docs) and ![preview](https://example.com/p.png).'),
        'See docs and .',
    )
})

test('cleanTextForTTS strips nested image badge links without leaving [](url) shell', () => {
    assert.equal(
        cleanTextForTTS('[![Build](https://a/b.svg)](https://ci.example.com)'),
        '',
    )
    assert.equal(
        cleanTextForTTS('Status [![Build](https://a/b.svg)](https://ci.example.com) green'),
        'Status green',
    )
})
