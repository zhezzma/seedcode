import test from 'node:test'
import assert from 'node:assert/strict'
import { useWorkspaceViewer } from '../src/composables/useWorkspaceViewer.ts'

test.beforeEach(() => {
    useWorkspaceViewer().close()
})

test('默认无 current', () => {
    const v = useWorkspaceViewer()
    assert.equal(v.current.value, null)
    assert.equal(v.isActive.value, false)
})

test('openFile 设置 current.type=file', () => {
    const v = useWorkspaceViewer()
    v.openFile('/abs/path/file.ts')
    assert.deepEqual(v.current.value, { type: 'file', path: '/abs/path/file.ts' })
    assert.equal(v.isActive.value, true)
})

test('openDiff 设置 current.type=diff', () => {
    const v = useWorkspaceViewer()
    v.openDiff({ repo: 'r', mode: 'unstaged', file: 'a.ts' })
    assert.deepEqual(v.current.value, { type: 'diff', repo: 'r', mode: 'unstaged', file: 'a.ts', ref: undefined })
})

test('openDiff 工作区（unstaged/untracked）二进制文件改开文件预览（repo 前缀拼 workspace 相对路径）', () => {
    const v = useWorkspaceViewer()
    v.openDiff({ repo: 'sub', mode: 'unstaged', file: 'assets/logo.png' })
    assert.deepEqual(v.current.value, { type: 'file', path: 'sub/assets/logo.png' })
    v.openDiff({ repo: 'sub', mode: 'untracked', file: 'assets/new.png' })
    assert.deepEqual(v.current.value, { type: 'file', path: 'sub/assets/new.png' })
})

test('openDiff 根仓库（"."）工作区二进制：路径不带 "./" 前缀（repoJoin 同语义）', () => {
    const v = useWorkspaceViewer()
    v.openDiff({ repo: '.', mode: 'unstaged', file: 'docs/manual.pdf' })
    assert.deepEqual(v.current.value, { type: 'file', path: 'docs/manual.pdf' })
})

test('openDiff commit/staged 二进制文件维持 diff（禁止静默打开当前工作区最新版）', () => {
    const v = useWorkspaceViewer()
    v.openDiff({ repo: '.', mode: 'commit', ref: 'abc1234', file: 'docs/manual.pdf' })
    assert.deepEqual(v.current.value, { type: 'diff', repo: '.', mode: 'commit', ref: 'abc1234', file: 'docs/manual.pdf' })
    v.openDiff({ repo: 'r', mode: 'staged', file: 'assets/logo.png' })
    assert.deepEqual(v.current.value, { type: 'diff', repo: 'r', mode: 'staged', ref: undefined, file: 'assets/logo.png' })
})

test('openDiff 二进制删除态：维持 diff（文件已不在盘上，预览必 404，diff 可见删除事实）', () => {
    const v = useWorkspaceViewer()
    v.openDiff({ repo: 'sub', mode: 'unstaged', file: 'old-bundle.zip', deleted: true })
    assert.equal(v.current.value?.type, 'diff')
})

test('openDiff 非媒体二进制（pdf/keystore/sqlite…）在工作区模式改开预览，staged/commit 维持 diff', () => {
    const v = useWorkspaceViewer()
    for (const file of ['spec.pdf', 'release.keystore', 'cache.sqlite', 'model.glb']) {
        v.openDiff({ repo: 'r', mode: 'unstaged', file })
        assert.deepEqual(v.current.value, { type: 'file', path: `r/${file}` })
        v.openDiff({ repo: 'r', mode: 'staged', file })
        assert.deepEqual(v.current.value, { type: 'diff', repo: 'r', mode: 'staged', file, ref: undefined })
    }
})

test('openDiff 文本文件照常 diff（含无扩展名/文本格式排除项 svg/gltf）', () => {
    const v = useWorkspaceViewer()
    for (const file of ['a.ts', 'v.vue', 'icon.svg', 'scene.gltf', 'Makefile']) {
        v.openDiff({ repo: 'r', mode: 'unstaged', file })
        assert.equal(v.current.value?.type, 'diff')
    }
})

test('openAgentFile 设置 current.type=agent-file', () => {
    const v = useWorkspaceViewer()
    v.openAgentFile('AGENTS.md')
    assert.deepEqual(v.current.value, { type: 'agent-file', path: 'AGENTS.md' })
    assert.equal(v.isActive.value, true)
})

test('openAbsolute 设置 current.type=absolute', () => {
    const v = useWorkspaceViewer()
    v.openAbsolute('/abs/path/file.ts')
    assert.deepEqual(v.current.value, { type: 'absolute', path: '/abs/path/file.ts' })
    assert.equal(v.isActive.value, true)
})

test('openText 设置 current.type=text', () => {
    const v = useWorkspaceViewer()
    v.openText('hello world', 'Preview')
    assert.deepEqual(v.current.value, { type: 'text', content: 'hello world', title: 'Preview' })
    assert.equal(v.isActive.value, true)
})

test('openText 透传 language 到 target（代码块全屏按语言高亮）', () => {
    const v = useWorkspaceViewer()
    v.openText('print(1)', 'Preview', 'python')
    assert.deepEqual(v.current.value, { type: 'text', content: 'print(1)', title: 'Preview', language: 'python' })
    assert.equal(v.isActive.value, true)
})

test('openText 不传 language 时 target 不携带 language 字段（保持向后兼容）', () => {
    const v = useWorkspaceViewer()
    v.openText('x')
    assert.deepEqual(v.current.value, { type: 'text', content: 'x', title: undefined })
})

test('close 清空', () => {
    const v = useWorkspaceViewer()
    v.openFile('/a')
    v.close()
    assert.equal(v.current.value, null)
})

test('viewer.close() 不再触发 git status 重拉（spec: 仅保存/mutation 才刷新）', async () => {
    const { useWorkspaceGit } = await import('../src/composables/useWorkspaceGit.ts')
    const git = useWorkspaceGit()
    git.reset()
    ;(git as any).statusRepo = 'repoX'
    ;(git as any).statusData = { branch: 'main', upstream: null, head: 'h', ahead: 0, behind: 0, staged: [], unstaged: [], untracked: [] }

    const v = useWorkspaceViewer()
    v.openFile('/x')
    v.close()

    // 新契约：close 不动 git store。刷新由 WorkspaceFileView.save / stage / unstage / discard / commit 负责。
    assert.equal(git.statusRepo, 'repoX')
    assert.notEqual(git.status.value, null)
})

test('setDirty/dirty: 默认 null，setDirty 写入后可读、close 会清除', () => {
    const v = useWorkspaceViewer()
    assert.equal(v.dirty.value, null)
    v.setDirty('src/a.ts')
    assert.deepEqual(v.dirty.value, { path: 'src/a.ts' })
    v.openFile('src/a.ts')
    // 打开后 dirty 不变，仅 close() 才会重置
    assert.deepEqual(v.dirty.value, { path: 'src/a.ts' })
    v.close()
    assert.equal(v.dirty.value, null)
})

test('setDirty(null) 是明确重置', () => {
    const v = useWorkspaceViewer()
    v.setDirty('a')
    v.setDirty(null)
    assert.equal(v.dirty.value, null)
})

test('文档链接复用各种 scope 的文件查看器并请求初始预览', () => {
    const v = useWorkspaceViewer()
    v.openAgentFile('skills/level-design/references/town-scene-production.md', true)
    assert.deepEqual(v.current.value, { type: 'agent-file', path: 'skills/level-design/references/town-scene-production.md', preview: true })
    v.openFile('docs/index.html', true)
    assert.deepEqual(v.current.value, { type: 'file', path: 'docs/index.html', preview: true })
    v.openAbsolute('D:/images/a.png', true)
    assert.deepEqual(v.current.value, { type: 'absolute', path: 'D:/images/a.png', preview: true })
    v.openFile('code.ts')
    assert.deepEqual(v.current.value, { type: 'file', path: 'code.ts' })
})

test('viewer back returns through files and restores preview, then chat', () => {
    const v=useWorkspaceViewer()
    v.openFile('docs/a.md')
    v.setPreviewMode(true)
    v.openFile('docs/b.md',true)
    v.openAgentFile('skills/c.html',true)
    v.openAgentFile('skills/c.html',true) // 同一目标不重复压栈
    v.back()
    assert.deepEqual(v.current.value,{type:'file',path:'docs/b.md',preview:true})
    v.back()
    assert.deepEqual(v.current.value,{type:'file',path:'docs/a.md',preview:true})
    v.back()
    assert.equal(v.current.value,null)
})

test('requestClose before async viewer mount clears the whole file history', async () => {
    const v = useWorkspaceViewer()
    v.openFile('a.md', true)
    v.openFile('b.md', true)
    assert.equal(await v.requestClose(), true)
    assert.equal(v.current.value, null)
    v.openFile('c.md')
    v.back()
    assert.equal(v.current.value, null)
})

test('requestClose delegates to the mounted editor guard; cancellation keeps navigation and dirty state', async () => {
    const v = useWorkspaceViewer()
    v.openFile('a.md', true)
    v.openFile('b.md')
    v.setDirty('b.md')
    let allow = false
    let called = 0
    const unregister = v.registerCloseHandler(async () => {
        called++
        if (allow) v.close()
    })
    try {
        assert.equal(await v.requestClose(), false)
        assert.deepEqual(v.current.value, { type: 'file', path: 'b.md' })
        assert.deepEqual(v.dirty.value, { path: 'b.md' })
        v.back()
        assert.deepEqual(v.current.value, { type: 'file', path: 'a.md', preview: true })
        v.openFile('b.md')
        allow = true
        assert.equal(await v.requestClose(), true)
        assert.equal(called, 2)
        assert.equal(v.dirty.value, null)
        v.openFile('new.md')
        v.back()
        assert.equal(v.current.value, null)
    } finally {
        unregister()
    }
})

test('closing the viewer for a session change clears navigation history', () => {
    const v=useWorkspaceViewer()
    v.openFile('old.md',true)
    v.openFile('old-child.md',true)
    v.close()
    v.openFile('new-session.md',true)
    v.back()
    assert.equal(v.current.value,null)
})

test('related directory targets distinguish duplicate files and preserve dirty invalidation', () => {
    const v=useWorkspaceViewer()
    v.openFile('README.md',false,'a')
    v.openFile('README.md',false,'b')
    assert.equal(v.current.value.directoryId,'b')
    v.back()
    assert.equal(v.current.value.directoryId,'a')
    v.setDirty('README.md')
    v.invalidateDirectory('b')
    assert.ok(v.dirty.value)
    assert.equal(v.invalidated.value,false)
    v.invalidateDirectory('a')
    assert.ok(v.dirty.value)
    assert.equal(v.invalidated.value,true)
    v.close()
    assert.equal(v.current.value,null)
    assert.equal(v.invalidated.value,false)
})
