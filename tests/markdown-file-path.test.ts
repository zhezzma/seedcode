import test from 'node:test'
import assert from 'node:assert/strict'
import { isMarkdownFileReference, resolveMarkdownFilePath, sessionMarkdownSource, type MarkdownFileSource } from '../src/utils/markdown-file-path.ts'
import { resolveMarkdownResourceUrls } from '../src/utils/media-url.ts'

const skill: MarkdownFileSource = { path: 'skills/scene-production/SKILL.md', scope: 'agent', agentId: 'GYJClient' }

test('skill references resolve from the current document, not server origin', () => {
    assert.deepEqual(resolveMarkdownFilePath('../level-design/references/town-scene-production.md', skill),
        { path: 'skills/level-design/references/town-scene-production.md', scope: 'agent' })
    assert.deepEqual(resolveMarkdownFilePath('./%E5%9B%BE%20%E7%89%87.png', skill),
        { path: 'skills/scene-production/图 片.png', scope: 'agent' })
    assert.deepEqual(resolveMarkdownFilePath('../a%23b.html#section', skill),
        { path: 'skills/a#b.html', scope: 'agent' })
    assert.deepEqual(resolveMarkdownFilePath('../scripts/run.py', skill),
        { path: 'skills/scripts/run.py', scope: 'agent' })
})

test('workspace and absolute documents keep their correct file scope', () => {
    assert.deepEqual(resolveMarkdownFilePath('../README', {path:'docs/sub/read.md',scope:'workspace',agentId:'a'}),
        { path:'docs/README',scope:'workspace' })
    assert.deepEqual(resolveMarkdownFilePath('../image.png', {path:'D:\\docs\\sub\\read.md',scope:'absolute',agentId:''}),
        { path:'D:/docs/image.png',scope:'absolute' })
    assert.deepEqual(resolveMarkdownFilePath('../image.png', {path:'/home/docs/read.md',scope:'absolute',agentId:''}),
        { path:'/home/image.png',scope:'absolute' })
    assert.deepEqual(resolveMarkdownFilePath('D:%5Cdocs%5Cfile.md',skill), {path:'D:/docs/file.md',scope:'absolute'})
})

test('relative links cannot escape their file scope or silently become absolute', () => {
    assert.equal(resolveMarkdownFilePath('../../../../outside.md', skill), null)
    assert.equal(resolveMarkdownFilePath('%2E%2E/%2E%2E/%2E%2E/secret', skill), null)
    assert.equal(resolveMarkdownFilePath('../a.md', {path:'read.md',scope:'workspace',agentId:'a'}), null)
    for (const href of ['#section','?q=1','https://example.com/a.md','//cdn.example.com/a.png','/assets/a.png','/api/files/download','/static/a.js','mailto:a@b.com','javascript:alert(1)']) {
        assert.equal(isMarkdownFileReference(href),false,href)
        assert.equal(resolveMarkdownFilePath(href,skill),null)
    }
})

test('document links and inline images carry their file reference; URLs retain their semantics', () => {
    const html = '<a href="../level-design/references/town-scene-production.md" target="_blank">Town</a><img src="./test.png"><a href="https://example.com">Web</a><img src="/assets/session/a.png">'
    const out = resolveMarkdownResourceUrls(html, 'http://127.0.0.1:18789', skill)
    assert.match(out, /href="#" data-markdown-file-link="\.\.\/level-design\/references\/town-scene-production\.md"/)
    assert.match(out, /target="_self"/)
    assert.match(out, /src="data:image\/gif;base64,[^"]+" data-markdown-file-src="\.\/test\.png"/)
    assert.match(out, /href="https:\/\/example\.com"/)
    assert.match(out, /src="http:\/\/127\.0\.0\.1:18789\/assets\/session\/a\.png"/)
    assert.doesNotMatch(out,/18789\/\.\.\/level-design/)
    assert.match(resolveMarkdownResourceUrls(html,'http://127.0.0.1:18789'), /18789\/\.\.\/level-design/)
})

test('chat paths resolve against the actual session directory and retain scoped access', () => {
    const cwd = sessionMarkdownSource('GYJClient', 'D:/Workspace/GYJClient', 'd:/Workspace/GYJClient/')
    assert.deepEqual(cwd, {path:'',scope:'workspace',agentId:'GYJClient',directory:true})
    assert.deepEqual(resolveMarkdownFilePath('docs/superpowers/2026-12-23-maze19-random-layout-handoff.md', cwd!),
        {path:'docs/superpowers/2026-12-23-maze19-random-layout-handoff.md',scope:'workspace'})
    const nested = sessionMarkdownSource('GYJClient','D:/Workspace/GYJClient/sub','D:/Workspace/GYJClient')!
    assert.deepEqual(resolveMarkdownFilePath('../README.md',nested),{path:'README.md',scope:'workspace'})
    const other = sessionMarkdownSource('GYJClient','D:/Other/worktree','D:/Workspace/GYJClient')!
    assert.deepEqual(resolveMarkdownFilePath('docs/a.html',other),{path:'D:/Other/worktree/docs/a.html',scope:'absolute'})
    const root = sessionMarkdownSource('GYJClient')!
    assert.deepEqual(resolveMarkdownFilePath('docs/a.md',root), {path:'docs/a.md',scope:'workspace'})
    assert.equal(resolveMarkdownFilePath('../private.txt',root),null)
    assert.equal(sessionMarkdownSource('GYJClient','relative/path'),undefined)
    assert.equal(sessionMarkdownSource(''),undefined)
})

test('known UNC document paths remain usable for chained document references', () => {
    const link = resolveMarkdownFilePath('%5C%5Cserver%5Cshare%5Cdocs%5Ca.md', skill)!
    assert.deepEqual(link, {path:'//server/share/docs/a.md',scope:'absolute'})
    assert.deepEqual(resolveMarkdownFilePath('../b.png',{...link,agentId:''}), {path:'//server/share/b.png',scope:'absolute'})
    assert.deepEqual(sessionMarkdownSource('a','//server/share/Project/docs','//SERVER/SHARE/project'),
        {path:'docs',scope:'workspace',agentId:'a',directory:true})
})

test('absolute images inside a known document share the same path and fragment parsing', () => {
    const out = resolveMarkdownResourceUrls('<img src="D:/docs/my%23image.png#preview">', 'http://localhost:18789', skill)
    assert.match(out,/data-markdown-file-src="D:\/docs\/my%23image\.png#preview"/)
    assert.deepEqual(resolveMarkdownFilePath('D:/docs/my%23image.png#preview',skill),
        {path:'D:/docs/my#image.png',scope:'absolute'})
})
