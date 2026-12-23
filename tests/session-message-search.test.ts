import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildSessionMessageSearchPath, splitSearchSnippet, findSearchMessageBubble } from '../src/utils/session-message-search.ts'

test('content search builds encoded query, optionally scoped to an agent', () => {
    const url = new URL(buildSessionMessageSearchPath('文本 & a+b', 'agent #1', 30), 'http://example.test')
    assert.equal(url.pathname, '/api/sessions/messages/search')
    assert.equal(url.searchParams.get('q'), '文本 & a+b')
    assert.equal(url.searchParams.get('agentId'), 'agent #1')
    assert.equal(url.searchParams.get('offset'), '30')
    assert.equal(url.searchParams.get('limit'), '30')
    assert.equal(new URL(buildSessionMessageSearchPath('x', ''), 'http://example.test').searchParams.has('agentId'), false)
})

test('snippet highlighting preserves escaped literal text, Chinese, and surrogate pairs', () => {
    const snippet = '<b>前缀😀命中</b>尾巴'
    const matched = '😀命中'
    const result = splitSearchSnippet({ snippet, matchStart: snippet.indexOf(matched), matchLength: matched.length })
    assert.equal(result.match, matched)
    assert.equal(result.before + result.match + result.after, snippet)
    assert.deepEqual(splitSearchSnippet({ snippet: 'abc', matchStart: -1, matchLength: 999 }), { before: '', match: 'abc', after: '' })
})
test('search resolves only exact entries or proven merged message ownership', () => {
    const bubbles = [{ entryId: '10', mergedEntryIds: ['12', '14'] }, { entryId: '20' }]
    assert.equal(findSearchMessageBubble('10', bubbles), '10')
    assert.equal(findSearchMessageBubble('14', bubbles), '10')
    assert.equal(findSearchMessageBubble('13', bubbles), null)
    assert.equal(findSearchMessageBubble('20', bubbles), '20')
})