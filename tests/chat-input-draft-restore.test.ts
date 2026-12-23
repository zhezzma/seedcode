import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const testDir = path.dirname(fileURLToPath(import.meta.url))
const chatInputSource = readFileSync(path.resolve(testDir, '../src/composables/useChatInput.ts'), 'utf8')
const chatStateSource = readFileSync(path.resolve(testDir, '../src/composables/useChatState.ts'), 'utf8')
const homeViewSource = readFileSync(path.resolve(testDir, '../src/views/HomeView.vue'), 'utf8')

test('input box content is recorded as per-session draft in the existing inputText watch', () => {
    assert.match(
        chatInputSource,
        /watch\(inputText, \(val\) => \{[\s\S]*?const clearKey = _sessionKeyResolver[\s\S]*?setDraft\(clearKey, val\)[\s\S]*?scheduleDraftSave\(_sessionKeyResolver/,
        'useChatInput should save the draft keyed by the current session inside the existing watch(inputText)',
    )
})

test('session switch restores the draft in the existing route watcher', () => {
    // /new 分支（createNewSession）与切会话分支（setSessionKey）都要恢复草稿
    assert.match(
        homeViewSource,
        /await chatState\.createNewSession\(\)\s*\n\s*\/\/ 恢复 \/new 页遗留的输入草稿\s*\n\s*restoreSessionDraft\(\)/,
        'the /new branch should restore the new-session draft',
    )
    assert.match(
        homeViewSource,
        /if \(sameSession && pending\) \{\s*await pending\s*\} else \{[\s\S]*?await chatState\.setSessionKey\(sessionkey\)[\s\S]*?if \(pending\) await pending[\s\S]*?try \{ await promise \}[\s\S]*?if \(!stillCurrent\(\)\) return\s*\/\/ 恢复该会话的输入草稿\s*restoreSessionDraft\(\)/,
        'the session-switch branch should restore that session draft',
    )
})

test('attachment changes are persisted per session next to the text draft', () => {
    assert.match(
        chatInputSource,
        /watch\(attachments, \(list\) => \{[\s\S]*?setDraftAttachments\(_sessionKeyResolver/,
        'useChatInput should save attachments keyed by the current session (gateway sentinel on /new)',
    )
})

test('session switch restores attachment drafts with regenerated runtime ids', () => {
    assert.match(
        chatInputSource,
        /getDraftAttachments\(key\)[\s\S]{0,400}createRuntimeId\('attachment'\)/,
        'restoreSessionDraft should restore attachments from the store and regenerate runtime ids',
    )
})

test('attachment restore skips redundant persistence by comparing toRaw(list) with lastRestoredAttachments', () => {
    assert.match(
        chatInputSource,
        /import\s*\{[^}]*\btoRaw\b[^}]*\}\s*from\s*'vue'/,
        'useChatInput must import toRaw from vue',
    )
    assert.match(
        chatInputSource,
        /if\s*\(toRaw\(list\)\s*===\s*lastRestoredAttachments\)/,
        'watch(attachments) must unwrap Vue reactive Proxy via toRaw(list) when matching lastRestoredAttachments',
    )
})

test('A8: /new, /fork command echo and forkFromEntry navigate via navigateTo without pre-calling setSessionKey', () => {
    // HomeView 路由 watcher 对 chatState.sessionKey === sessionkey 直接早退；
    // 若导航前同步调用 setSessionKey(newSessionId)，watcher 会跳过 restoreSessionDraft / setCurrentAgent / loadCommands
    const cmdStart = chatStateSource.indexOf("case 'new':")
    assert.notEqual(cmdStart, -1, 'useChatState 应存在 case new/fork 命令分支')
    const cmdEnd = chatStateSource.indexOf('default:', cmdStart)
    const cmdSection = chatStateSource.slice(cmdStart, cmdEnd)
    assert.match(
        cmdSection,
        /navigateTo\(\{\s*name:\s*'chat',\s*params:\s*\{\s*sessionkey:\s*newSessionId\s*\}\s*\}\)/,
        '/new 与 /fork 命令应通过 navigateTo 跳转到新会话',
    )
    assert.doesNotMatch(
        cmdSection,
        /\bsetSessionKey\s*\(/,
        '/new 与 /fork 命令不得在 navigateTo 前调用 setSessionKey，以免触发 HomeView 路由 watcher 早退跳过草稿/agent/命令刷新',
    )

    const forkStart = chatStateSource.indexOf('const forkFromEntry = async')
    assert.notEqual(forkStart, -1, 'useChatState 应存在 forkFromEntry')
    const forkEnd = chatStateSource.indexOf('const isForkingEntry =', forkStart)
    const forkSection = chatStateSource.slice(forkStart, forkEnd)
    assert.match(
        forkSection,
        /navigateTo\(\{\s*name:\s*'chat',\s*params:\s*\{\s*sessionkey:\s*newSessionId\s*\}\s*\}\)/,
        'forkFromEntry 应通过 navigateTo 跳转到新会话',
    )
    assert.doesNotMatch(
        forkSection,
        /\bsetSessionKey\s*\(/,
        'forkFromEntry 不得在 navigateTo 前调用 setSessionKey，以免触发 HomeView 路由 watcher 早退跳过草稿/agent/命令刷新',
    )
})
