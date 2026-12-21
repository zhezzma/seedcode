import test from 'node:test'
import assert from 'node:assert'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const dir = path.dirname(fileURLToPath(import.meta.url))
const read = (rel: string) => readFileSync(path.join(dir, '..', rel), 'utf8')

/**
 * 限宽容器（确认弹窗 / toast / 各 modal / 侧栏面板 / 文件查看器）里渲染的动态文本——
 * 路径、URL、服务端原始报错、文档原文、token——没有空格就没有 CSS 断行机会（`/` 不算），
 * 会直接撑破容器。渲染动态文本的元素**自身**必须带断行类（wrap-anywhere / break-all /
 * break-words）或裁剪类（truncate / line-clamp-n）；仅靠祖先的 overflow 兜底不算。
 *
 * 选类：
 * - 散文 / 报错 / 文档原文 → wrap-anywhere：只在某个词放不下时才断，块级与 flex/grid
 *   里都生效（break-words 在 flex/grid 里不改变 min-content、无效；break-all 会让英文
 *   每一行都从单词中间断开）。
 * - 无空格的等宽单 token（mcp__server__tool）→ break-all，与同级列表一致。
 */
const WRAP = /(?<![\w-])(?:wrap-anywhere|break-all|break-words|truncate|line-clamp-\d+)(?![\w-])/

test('ConfirmPlugin: 确认弹窗正文对超长路径可换行', () => {
    // 回归：删除文件时正文是「确定删除这个文件？\n\n<路径>」，仅有 whitespace-pre-wrap 时
    // 整条路径当一个词撑破 modal-box
    const p = read('src/components/ConfirmPlugin.vue').match(/<p class="([^"]*)">\{\{ confirmState\.message \}\}<\/p>/)
    assert.ok(p, 'message <p> must exist')
    assert.match(p[1], /whitespace-pre-wrap/, 'must keep pre-wrap for the blank line between message and path')
    assert.match(p[1], WRAP, 'message <p> must wrap unbreakable text')
})

test('MessagePlugin: toast 消息对超长路径 / 报错可换行', () => {
    // 回归：「已下载: D:\…\xxx.png」「<动作>: <Error message>」直接拼进 toast；
    // .toast 容器被 max-width: calc(100vw - 2rem) 限宽，span 自身不断行就溢出提示框
    const m = read('src/components/MessagePlugin.vue').match(/<span class="([^"]*)">\{\{ toast\.message \}\}<\/span>/)
    assert.ok(m, 'toast message <span> must exist')
    assert.match(m[1], WRAP, 'toast message must wrap unbreakable text')
    assert.match(m[1], /(?<![\w-])min-w-0(?![\w-])/, 'flex child must be allowed to shrink')
})

/** 同类问题的其它落点：每个条目 = [文件, 定位渲染动态文本的元素（捕获 class）, 期望的断行类, 说明] */
const GUARDS: Array<[string, RegExp, RegExp, string]> = [
    ['src/components/workspace/WorkspaceDiffEditor.vue',
        /<div class="([^"]*)">\{\{ error \}\}<\/div>/, /wrap-anywhere/, '文件加载失败的原始报错（flex 子项）'],
    ['src/components/workspace/WorkspaceFileView.vue',
        /<div class="([^"]*)">\{\{ error \}\}<\/div>/, /wrap-anywhere/, '文件加载失败的原始报错（flex 子项）'],
    ['src/components/agents/tabs/AgentSkills.vue',
        /<pre\s+class="([^"]*)">\{\{ currentSkillDocContent \}\}<\/pre>/, /wrap-anywhere/, 'SKILL.md 原文里的长 URL / 路径（英文正文不能按字符硬断）'],
    ['src/components/models/OAuthFlowPanel.vue',
        /<span class="([^"]*)">\{\{ error \}\}<\/span>/, /wrap-anywhere/, 'OAuth 报错（.alert 是 grid）'],
    ['src/components/models/OAuthFlowPanel.vue',
        /<span class="([^"]*)" style="white-space: pre-line">\{\{ prompt\.message/, /wrap-anywhere/, 'OAuth 服务端提示（.label 是 flex）'],
    ['src/components/models/OAuthFlowPanel.vue',
        /<p class="([^"]*)">\s*\{\{ parsedDeviceCode \? parsedDeviceCode\.label : instructions \}\}/, /wrap-anywhere/, 'OAuth 服务端说明'],
    ['src/components/workspace/git/HistoryList.vue',
        /<div v-else-if="git\.commitsError\.value" class="([^"]*)">/, /wrap-anywhere/, 'git 提交列表加载报错'],
    ['src/components/workspace/WorkspaceTabFiles.vue',
        /<div v-else-if="tree\.errorAt\(''\)" class="([^"]*)">/, /wrap-anywhere/, '目录树加载报错'],
    ['src/views/McpView.vue',
        /<div class="([^"]*)">\{\{ tool\.registeredName \}\}/, /break-all/, 'mcp__server__tool 名（上限 64 字符、无断行机会）'],
]

for (const [file, element, wrap, why] of GUARDS) {
    test(`${path.basename(file)}: ${why} 可断行`, () => {
        const m = read(file).match(element)
        assert.ok(m, `element not found in ${file}`)
        assert.match(m[1], wrap, `class must include ${wrap} in ${file}`)
    })
}
