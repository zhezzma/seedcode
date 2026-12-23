import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const testDir = path.dirname(fileURLToPath(import.meta.url))
const detailPath = path.resolve(testDir, '../src/components/models/ModelDetail.vue')

// 注：本文件原有针对 src-tauri/resources/seedagent/dist 打包产物的测试
// （images-adapters / index / model-resolve 共 7 个）已删除——产物目录
// gitignore，干净检出上必然失败，属结构性腐化；产物回归应由打包流水线自持。

test('ModelDetail: 渲染键对齐数据身份键 (id, type)——同 id 的 chat/image 合法共存不撞 key', () => {
    const source = readFileSync(detailPath, 'utf8')
    assert.match(source, /:key="`\$\{item\.id\}:\$\{item\.type\}`"/,
        '模型卡片 v-for 键应为 `${item.id}:${item.type}`（pi-ai 模型身份键是 id+type）')
})

test('ModelsView: ModelDetail 绑定 :key="selectedProviderId" 防切换提供商状态残留', () => {
    const viewSource = readFileSync(path.resolve(testDir, '../src/views/ModelsView.vue'), 'utf8')
    assert.match(viewSource, /<ModelDetail v-if="selectedProviderId" :key="selectedProviderId"/,
        'ModelDetail must key on selectedProviderId so switching providers resets modal/sync state')
})

test('Models/Prompts/WorkspaceBindDialog 弹窗按需挂载 v-if + open 属性 + 无原生 confirm/alert', () => {
    const detailSource = readFileSync(detailPath, 'utf8')
    const providerFormSource = readFileSync(path.resolve(testDir, '../src/components/models/ProviderFormModal.vue'), 'utf8')
    const modelFormSource = readFileSync(path.resolve(testDir, '../src/components/models/ModelFormModal.vue'), 'utf8')
    const oauthPanelSource = readFileSync(path.resolve(testDir, '../src/components/models/OAuthFlowPanel.vue'), 'utf8')
    const promptModalSource = readFileSync(path.resolve(testDir, '../src/components/prompts/PromptEditorModal.vue'), 'utf8')
    const bindDialogSource = readFileSync(path.resolve(testDir, '../src/components/workspace/WorkspaceBindDialog.vue'), 'utf8')

    for (const [name, src] of [
        ['ProviderFormModal', providerFormSource],
        ['ModelFormModal', modelFormSource],
        ['PromptEditorModal', promptModalSource],
        ['WorkspaceBindDialog', bindDialogSource],
    ]) {
        assert.match(src, /<dialog v-if="show" class="modal modal-open" open>/, `${name} must use v-if="show" and native open attr`)
        assert.match(src, /immediate:\s*true/, `${name} show watcher must use immediate: true`)
    }
    assert.match(providerFormSource, /const headersError = computed\(/, 'ProviderFormModal must cache headers JSON validation in dedicated headersError computed')
    const hasAttemptedIdx = providerFormSource.indexOf('const hasAttemptedSubmit = ref(false)')
    const showWatchIdx = providerFormSource.indexOf('watch(() => props.show')
    assert.ok(hasAttemptedIdx !== -1 && showWatchIdx !== -1 && hasAttemptedIdx < showWatchIdx,
        'ProviderFormModal must declare hasAttemptedSubmit before immediate watch on props.show to avoid TDZ ReferenceError')
    // 单弹窗约束：ModelDetail 不再挂独立 OAuthModal / 额外登录按钮，OAuth 交互流内嵌在 ProviderFormModal 中
    assert.doesNotMatch(detailSource, /\bOAuthModal\b/, 'ModelDetail must not mount a separate OAuthModal')
    assert.doesNotMatch(detailSource, /ArrowTopRightOnSquareIcon/, 'ModelDetail must not render a redundant OAuth login button next to Edit')
    assert.match(providerFormSource, /<OAuthFlowPanel\b/, 'ProviderFormModal must embed OAuthFlowPanel inline when authMode === oauth')
    assert.match(oauthPanelSource, /prompt\.type === 'select' && prompt\.options && prompt\.options\.length > 0/,
        'OAuthFlowPanel must render selectable options for select prompts (e.g. openai-codex / anthropic)')
    assert.match(oauthPanelSource, /handleSelectOption\(option\.id\)/,
        'OAuthFlowPanel must submit option.id when user picks a select option')
    assert.match(oauthPanelSource, /copyAuthUrl = \(\) => copyText\('url', url\.value\)/)
    assert.match(oauthPanelSource, /await writeClipboard\(text\)/)
    assert.match(oauthPanelSource, /@click="copyAuthUrl"/)
    assert.match(oauthPanelSource, /@click="openAuthUrl"/)
    assert.match(oauthPanelSource, /v-if="copyUrlFailed"/)
    assert.match(oauthPanelSource, /watch\(url, clearCopyFeedback\)/)
    assert.equal(detailSource.split("t('common.confirm'), { danger: true }").length - 1, 3,
        'ModelDetail destructive confirms must pass title and { danger: true }')
    assert.doesNotMatch(detailSource, /\balert\(/, 'ModelDetail must use toast instead of alert')
    assert.doesNotMatch(detailSource, /if \(!confirm\(/, 'ModelDetail must use await confirm() from useConfirm')
    assert.doesNotMatch(providerFormSource, /\balert\(/, 'ProviderFormModal must use toast instead of alert')
})

test('ModelDetail: 同步与清理提示走全局浮动 toast，不在页面内联渲染', () => {
    const detailSource = readFileSync(detailPath, 'utf8')
    assert.doesNotMatch(detailSource, /\bsyncError\b/, 'ModelDetail must not keep inline syncError state or banner')
    assert.doesNotMatch(detailSource, /\bsyncResult\b/, 'ModelDetail must not keep inline syncResult state or banner')
    assert.match(detailSource, /toast\.success\(t\('model\.syncSuccess'/, 'ModelDetail must toast sync success')
    assert.match(detailSource, /toast\.success\(t\('model\.clearSuccess'/, 'ModelDetail must toast clear success')
    assert.match(detailSource, /toast\.error\(e\?\.message \|\| t\('model\.syncFailed'\)\)/, 'ModelDetail must toast sync failure')
})
