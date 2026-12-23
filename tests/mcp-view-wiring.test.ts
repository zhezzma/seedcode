import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

/**
 * MCP 管理页 wiring 测试（SFC 源码断言，对齐本仓 view-header-mobile-nav 模式）。
 *
 * 覆盖代码评审中两处 vue-tsc 查不出的功能性致命伤的回归：
 *   1. /api/mcp/servers 与 /tools 的 payload 是 { servers } / { tools, state }，
 *      不是裸数组——曾因类型断言成数组导致整页白屏/工具抽屉脏数据；
 *   2. OAuth 打开浏览器必须走 openExternalLink（Tauri WebView 内 window.open
 *      不可靠），删除确认必须走 useConfirm（不用原生 window.confirm）。
 * 另覆盖轮询清理、请求代次、ViewHeader 属性等结构性不变量。
 */
const testDir = path.dirname(fileURLToPath(import.meta.url))
const read = (rel: string) => readFileSync(path.resolve(testDir, '..', rel), 'utf8')

const view = read('src/views/McpView.vue')
const utils = read('src/utils/mcp.ts')
const zh = read('src/i18n/zh.ts')
const en = read('src/i18n/en.ts')

test('列表接口按 { servers } 形状解包（不是裸数组）', () => {
    assert.match(
        view,
        /apiGet<\{ servers\?: McpServerItem\[\] \}>\('\/api\/mcp\/servers'/,
        'list endpoint must be typed as { servers } payload',
    )
    assert.match(view, /servers\.value = Array\.isArray\(res\?\.servers\) \? res\.servers : \[\]/)
})

test('工具接口按 { tools, state } 形状解包并直接展示权威 registeredName', () => {
    assert.match(view, /apiGet<\{\s*tools\?: McpToolInfo\[\];\s*state\?: McpServerState\s*\}>\(/)
    assert.match(view, /tools\.value = res\?\.tools \?\? \[\]/)
    assert.match(view, /\{\{ tool\.registeredName \}\}/)
    assert.doesNotMatch(view, /mcpToolNames|createMcpToolName|toolDisplayNames/)
    assert.doesNotMatch(utils, /createMcpToolName|mcpToolNames|sha256Hex/)
})

test('OAuth 授权链接走 openExternalLink，不用 window.open', () => {
    assert.match(view, /import \{ openExternalLink \} from '\.\.\/utils\/external-link'/)
    assert.match(view, /if \(!openExternalLink\(url\)\)/)
    assert.doesNotMatch(view, /window\.open\(/)
})

test('授权启动等待态：/oauth/start 立即返回 + authStarting 指示 + 新 URL 就绪自动打开', () => {
    // 等待态单飞（任一启动中全局禁用两处按钮）+ spinner/文案切换
    assert.match(view, /const authStarting = ref<string \| null>\(null\)/)
    assert.ok(view.split(':disabled="authStarting !== null"').length >= 3, 'both authorize buttons must disable while any starting')
    assert.match(view, /authStarting === item\.id \? t\('mcp\.authStarting'\) : t\('mcp\.openAuth'\)/)
    // 只开本轮新 URL（旧 URL 在新流程 resetOauth 前的快照里仍可见）；超时软提示而非报错
    assert.match(view, /const previousUrl = servers\.value\.find\(\(s\) => s\.id === item\.id\)\?\.authorizationUrl/)
    assert.match(view, /if \(url && url !== previousUrl\)/)
    assert.match(view, /const deadline = Date\.now\(\) \+ 30_000/)
    assert.match(view, /toast\.info\(t\('mcp\.authOpenSlow'\)\)/)
    // POST 失败即收场，不空转轮询
    assert.match(view, /api-client 已弹真实原因 toast，直接收场不空转/)
})

test('OAuth 回调手动补投：调 /oauth/complete 提交粘贴 URL，并展示应到的回调地址', () => {
    // 端点拼接过 encodeURIComponent，body 形状 { url }
    assert.match(
        view,
        /apiPost<\{ server\?: McpServerItem \}>\(\s*`\/api\/mcp\/servers\/\$\{encodeURIComponent\(item\.id\)\}\/oauth\/complete`,\s*\{ url \},/,
        'must POST { url } to /oauth/complete with encoded id',
    )
    // 粘贴面仅在拿到回调地址投影时出现（用户据此核对应等什么样的跳转地址）
    assert.match(view, /v-if="item\.oauthRedirectUrl"/)
    assert.match(view, /data-testid="mcp-oauth-paste-input"/)
    assert.match(view, /data-testid="mcp-oauth-paste-submit"/)
    // 提交按服务器隔离 + 全局单飞防重；成功后停止轮询，未收敛继续轮询（锚定 else 分支，
    // openAuthorization 里同款 startPolling 调用不应满足此断言）
    assert.match(view, /const callbackInputs = ref<Record<string, string>>\(\{\}\)/)
    assert.match(view, /const submittingCallback = ref<string \| null>\(null\)/)
    assert.match(view, /startPolling\(item\.id\)\s*\n\s*toast\.info\(t\('mcp\.authSubmitted'\)\)/)
    assert.match(view, /:disabled="submittingCallback !== null \|\|/)
})

test('MCP 编辑表单覆盖全部 OAuth 细化字段（McpOAuthSettings 全选项表单化）', () => {
    for (const testid of [
        'mcp-form-oauth-client-id',
        'mcp-form-oauth-client-secret',
        'mcp-form-callback-port',
        'mcp-form-callback-timeout',
        'mcp-form-callback-url',
        'mcp-form-oauth-scope',
        'mcp-form-client-name',
        'mcp-form-auth-metadata-url',
    ]) {
        assert.ok(view.includes(`data-testid="${testid}"`), `missing ${testid}`)
    }
    // dcr/cimd 单选在位
    assert.match(view, /form\.clientRegistration = 'cimd'/)
    assert.match(view, /form\.clientRegistration = 'dcr'/)
    // 序列化覆盖全部字段（不再是裸 { type: 'oauth' }，也不再依赖 extraAuth 透传）
    assert.match(utils, /clientRegistration: 'cimd' as const/)
    assert.match(utils, /\{ callbackUrl \}/)
    assert.doesNotMatch(utils, /extraAuth/)
})

test('OAuth 表单 i18n 键 zh/en 双侧齐全（细化字段与错误文案）', () => {
    for (const source of [zh, en]) {
        for (const key of [
            'oauthClientId:',
            'oauthClientSecret:',
            'oauthSecretMaskedHint:',
            'callbackPort:',
            'callbackPortInvalid:',
            'callbackTimeoutMs:',
            'callbackTimeoutInvalid:',
            'callbackTimeoutMsHint:',
            'callbackUrl:',
            'callbackUrlInvalid:',
            'callbackPortMismatch:',
            'callbackUrlHint:',
            'oauthScope:',
            'oauthScopeHint:',
            'clientName:',
            'clientNameHint:',
            'clientRegistration:',
            'clientRegistrationDcr:',
            'clientRegistrationCimd:',
            'cimdConflict:',
            'cimdCallbackUrl:',
            'cimdHint:',
            'authServerMetadataUrl:',
            'authMetadataUrlInvalid:',
            'authServerMetadataUrlHint:',
        ]) {
            assert.ok(source.includes(key), `missing mcp.form.${key}`)
        }
    }
})

test('手动补投 i18n 键 zh/en 双侧齐全', () => {
    for (const source of [zh, en]) {
        for (const key of [
            'authRedirectHint:',
            'authPasteHint:',
            'authPastePlaceholder:',
            'authPasteSubmit:',
            'authCompleted:',
            'authSubmitted:',
        ]) {
            assert.ok(source.includes(key), `missing mcp.${key}`)
        }
    }
})

test('删除确认走 useConfirm，不用原生 window.confirm', () => {
    assert.match(view, /import \{ useConfirm \} from '\.\.\/composables\/useConfirm'/)
    assert.match(view, /const \{ confirm \} = useConfirm\(\)/)
    assert.match(view, /if \(!\(await confirm\(/)
    assert.doesNotMatch(view, /window\.confirm\(/)
})

test('轮询定时器在 onUnmounted 全清（无泄漏），到达 15 分钟上限时执行最后一次状态拉取再停止', () => {
    assert.match(view, /onUnmounted\(\(\) => \{[\s\S]{0,120}stopAllPolling\(\)/)
    assert.match(view, /const pollTimers = new Map<string, ReturnType<typeof setInterval>>\(\)/)
    // 挂载异步加载期间不得起定时器（alive 守卫）
    assert.match(view, /if \(!alive\) return/)
    // 到达 15 分钟上限时做最后一次单点拉取（不重启定时器）后再收场；且在飞期间跳过 deadline tick 避免反向复活新 15 分钟轮询
    assert.match(view, /if \(document\.hidden \|\| pollingInFlight\.has\(serverId\)\) return/)
    assert.match(view, /if \(deadline !== undefined && Date\.now\(\) >= deadline\) \{[\s\S]*?stopPolling\(serverId\)[\s\S]*?void pollServerOnce\(serverId, \{ restartTimer: false \}\)/)
    // OAuthFlowPanel 同样在到达 15 分钟上限时先做最后一次 pollOAuthStatus 再决定是否判过期
    const oauthPanel = read('src/components/models/OAuthFlowPanel.vue')
    assert.match(oauthPanel, /const timedOut = Date\.now\(\) >= deadline[\s\S]*?if \(timedOut\) \{\s*stopPolling\(\)\s*\}[\s\S]*?const res = await pollOAuthStatus\(sessionId\.value\)/)
    assert.match(oauthPanel, /else if \(timedOut\) \{\s*status\.value = 'failed'/)
})

test('工具抽屉请求有代次保护（后到覆盖先到）', () => {
    assert.match(view, /let toolsSeq = 0/)
    assert.match(view, /const seq = \+\+toolsSeq/)
    assert.match(view, /if \(seq !== toolsSeq\) return/)
})

test('所有服务端 id 拼接都过 encodeURIComponent', () => {
    const urlBuilds = view.match(/\/api\/mcp\/servers\/\$\{[^}]+\}/g) ?? []
    assert.ok(urlBuilds.length >= 7, 'expected all server paths to interpolate encodeURIComponent(id)')
    for (const build of urlBuilds) {
        assert.match(build, /encodeURIComponent\(/, `path build must encode id: ${build}`)
    }
})

test('ViewHeader 传 wc-pad 与 is-main-page（悬浮窗键避让 + 移动端返回箭头）', () => {
    assert.match(view, /<ViewHeader :title="t\('mcp\.title'\)" is-main-page wc-pad>[\s\S]*?<template #actions>[\s\S]*?data-testid="mcp-add"[\s\S]*?<PlusIcon[\s\S]*?<\/ViewHeader>/)
    assert.doesNotMatch(view, /<h2[^>]*>\{\{ t\('mcp\.title'\) \}\}<\/h2>/)
})

test('操作区 = 主行（开关/编辑）+ ⋮ 溢出菜单，工具入口在工具数徽标上', () => {
    // 与扩展、提示词页统一的响应式卡片网格和底部操作栏。
    assert.match(view, /grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4/)
    assert.match(view, /card bg-base-200 border border-base-300 shadow-sm/)
    assert.match(view, /flex flex-wrap items-center justify-end gap-1 mt-auto pt-2 border-t border-base-300/)
    // 其余收进溢出菜单（触屏上 icon-only 语义不可读）
    assert.match(view, /<EllipsisVerticalIcon class="w-4 h-4" \/>/)
    for (const key of ["t('mcp.connect')", "t('mcp.disconnect')", "t('mcp.ping')", "t('mcp.authorize')", "t('mcp.resources')", "t('mcp.prompts')", "t('mcp.invalidate')", "t('common.delete')"]) {
        assert.ok(view.includes(key), `溢出菜单缺少动作项：${key}`)
    }
    // 工具入口：工具数徽标本身是按钮（不再在主行平铺工具按钮）
    assert.match(view, /:title="t\('mcp\.tools'\)" data-testid="mcp-tools" @click="openTools\(item\)"/)
    assert.match(view, /<WrenchScrewdriverIcon class="w-3 h-3" \/>/)
    // 菜单项点选后必须走 withMenuClose 收起 details 型 dropdown
    assert.match(view, /function withMenuClose\(event: Event, action: \(\) => void\)/)
    assert.ok(view.split('withMenuClose($event,').length >= 7, 'all menu items must close the dropdown')
    // 点击菜单外任意处自动收起本视图内打开的菜单（details 原生不响应外部点击，需 document 级监听 + 卸载清理 + 根 ref 收窄查询）
    assert.match(view, /function closeOpenDropdowns\(event: Event\)/)
    assert.match(view, /rootRef\.value\?\.querySelectorAll\('details\.dropdown\[open\]'\)/)
    assert.match(view, /document\.addEventListener\('click', closeOpenDropdowns\)/)
    assert.match(view, /document\.removeEventListener\('click', closeOpenDropdowns\)/)
})

test('窄视口菜单仅纵向滚动，并按真实布局尺寸测量', () => {
    assert.match(view, /menu\.style\.flexWrap = 'nowrap'/)
    assert.match(view, /menu\.offsetWidth/)
    assert.match(view, /menu\.scrollHeight/)
    assert.doesNotMatch(view, /menu\.getBoundingClientRect\(\)/)
    assert.match(view, /Math\.min\(viewportMaxH, Math\.max\(120,/)
})

test('菜单项按 enabled/state 门控（禁用不显示连接/授权，未连接不显示断开/探活/资源/提示）', () => {
    assert.match(view, /v-if="item\.enabled && item\.state !== 'connected'"/, 'connect hidden when disabled or connected')
    assert.match(view, /v-if="item\.enabled && isOAuthServer\(item\)"/, 'authorize hidden when disabled')
    assert.match(view, /v-if="item\.state === 'connected' && item\.capabilities\?\.resources"/, 'resources need connection')
    assert.match(view, /v-if="item\.state === 'connected' && item\.capabilities\?\.prompts"/, 'prompts need connection')
})

test('编辑弹窗 PC 端加宽，回调端口/超时与高级参数均走等分网格防溢出', () => {
    // 弹窗移动端维持 max-w-lg，sm+ 加宽到 2xl
    assert.match(view, /mcp-editor"[\s\S]*?modal-box w-full max-w-lg sm:max-w-2xl/)
    // 表单滚动容器全局放开 DaisyUI .label 自动换行并禁止横向撑破
    assert.match(view, /max-h-\[70vh\] overflow-y-auto overflow-x-hidden px-1 \[&_\.label\]:whitespace-normal/)
    // 回调端口不再固定 w-40，走 sm:grid-cols-2 + min-w-0 各占一半不撑破
    assert.match(view, /<div class="grid grid-cols-1 sm:grid-cols-2 gap-3 items-start">\s*\n\s*<div class="form-control w-full min-w-0">\s*\n\s*<label class="label"><span class="label-text">\{\{ t\('mcp\.form\.callbackPort'\)/)
    // 继承服务端环境变量：提示独立成行换行，不与开关同行挤爆宽度
    assert.match(view, /data-testid="mcp-form-inherit-env"[\s\S]*?<\/label>\s*\n\s*<label class="label pt-0">\s*\n\s*<span class="label-text-alt opacity-50 leading-4 break-words">\{\{ t\('mcp\.form\.inheritEnvHint'\)/)
    // 高级参数卡片 min-w-0 overflow-hidden，内部双列使用 sm:grid-cols-2 + min-w-0
    assert.match(view, /<details class="rounded-lg border border-base-300 p-3 min-w-0 overflow-hidden" data-testid="mcp-form-advanced">/)
    assert.match(view, /data-testid="mcp-form-advanced"[\s\S]*?<div class="grid grid-cols-1 sm:grid-cols-2 gap-3 items-start">\s*\n\s*<div class="form-control w-full min-w-0">/)
})

test('启停切换后单点轮询收敛（不冗余全量拉表；未收敛或跳过刷新时条件起表跟进）', () => {
    assert.match(view, /await apiPut\(`\/api\/mcp\/servers\/\$\{encodeURIComponent\(item\.id\)\}`, \{ enabled: next \}\)/)
    const toggleFn = view.match(/async function toggleEnabled\([\s\S]*?\n\}/)
    assert.ok(toggleFn, 'toggleEnabled must exist')
    const bodyWithoutComments = toggleFn[0].replace(/\/\/.*$/gm, '')
    assert.match(bodyWithoutComments, /const refreshed = await pollServerOnce\(item\.id\)/, 'toggle must poll single server once and inspect whether refresh occurred')
    assert.doesNotMatch(bodyWithoutComments, /loadServers\(/, 'toggle should not trigger redundant full list loadServers')
    assert.match(bodyWithoutComments, /if \(notConverged\) startPolling\(item\.id\)/, 'toggle must conditionally startPolling when server has not converged or poll was skipped')
    assert.match(bodyWithoutComments, /!next && currentState === 'connected'/, 'disabling while still connected must trigger convergence polling')
    assert.match(bodyWithoutComments, /next && currentState === 'disabled'/, 'enabling while still disabled must trigger convergence polling')
})

test('MCP 修复回归：补全键防抖代次 / 订阅按 serverId 隔离 / 4 个弹窗 v-if + open + tabindex 聚焦 + closePrompts', () => {
    assert.match(view, /const cacheKey = `\$\{serverId\}\/\$\{prompt\.name\}\/\$\{argName\}\/\$\{value\}`/)
    assert.match(view, /completionSeqs\.get\(fieldKey\) !== seq/)
    assert.match(view, /const subscribeKey = \(serverId: string, uri: string\) => `\$\{serverId\}\\0\$\{uri\}`/)
    for (const tid of ['mcp-editor', 'mcp-tools-modal', 'mcp-resources-modal', 'mcp-prompts-modal']) {
        assert.match(view, new RegExp(`<dialog v-if="[^"]+" class="modal modal-open" open data-testid="${tid}"[\\s\\S]{0,120}tabindex="-1"`), `${tid} must be v-if mounted with native open attr and tabindex="-1"`)
    }
    assert.match(view, /function closePrompts\(\) \{\s*promptsTarget\.value = null\s*clearCompletionTimers\(\)\s*completionSeqs\.clear\(\)\s*completionCache\.clear\(\)\s*\}/)
    assert.match(view, /const COMPLETION_CACHE_MAX = \d+/)
    assert.doesNotMatch(view, /\bArrowPathIcon\b/, 'unused ArrowPathIcon import should stay removed')
    assert.ok(view.split('closePrompts').length >= 6, 'closePrompts should be defined once and reused across all 4 close entry points')
    assert.match(view, /function focusDialog\(/)
})

test('溢出菜单 i18n 键 zh/en 双侧齐全', () => {
    assert.ok(zh.includes("moreActions: '更多操作'"))
    assert.ok(en.includes("moreActions: 'More actions'"))
})

test('已彻底移除 extraTransport 与 extraFieldsHint 死代码', () => {
    assert.doesNotMatch(utils, /extraTransport|KNOWN_STDIO_KEYS|KNOWN_HTTP_KEYS/)
    assert.doesNotMatch(view, /extraTransport|extraFieldsHint|mcp-extra-fields/)
    assert.match(utils, /\r?\n        transport,\r?\n/)
})

test('编辑表单掩码提示：SECRET_MASK 从 utils/mcp 契约导入，掩码态提示双 locale 有文案', () => {
    // 掩码常量必须单点定义在 utils/mcp（wire 契约），视图内不得重复定义
    assert.match(utils, /export const SECRET_MASK = '\*\*\*'/)
    assert.match(view, /SECRET_MASK/)
    assert.doesNotMatch(view, /const SECRET_MASK/)
    assert.match(view, /v-if="form\.apiKeyValue === SECRET_MASK/)
    assert.match(zh, /apiKeyMaskedHint: '[^']*\*\*\*/)
    assert.match(en, /apiKeyMaskedHint: '[^']*\*\*\*/)
})

test('lastError 分级展示：连接存活时降级为警告色（流断开类软错误不再红牌常驻）', () => {
    assert.match(view, /:class="item\.state === 'connected' \? 'alert-warning' : 'alert-error'"/)
})

test('mcp.* i18n 键 zh/en 双侧齐全', () => {
    for (const rel of ['src/i18n/zh.ts', 'src/i18n/en.ts']) {
        const source = rel.endsWith('zh.ts') ? zh : en
        for (const key of [
            'title:',
            'add:',
            'empty:',
            'allAgents:',
            'authRequired:',
            'openAuth:',
            'authStarting:',
            'authOpenSlow:',
            'confirmDelete:',
            'loadFailed:',
            'authOpenFailed:',
            "state: {",
        ]) {
            assert.ok(source.includes(key), `${rel} missing mcp.${key}`)
        }
    }
    // 插值参数一致（删除确认带名称占位）
    for (const source of [zh, en]) {
        assert.match(source, /confirmDelete: '[^']*\{name\}/)
    }
})

test('资源/提示入口按能力位门控（且需已连接），不依赖缓存内容', () => {
    assert.match(view, /v-if="item\.state === 'connected' && item\.capabilities\?\.resources"/, 'resources button gated by connection + capability')
    assert.match(view, /v-if="item\.state === 'connected' && item\.capabilities\?\.prompts"/, 'prompts button gated by connection + capability')
})

test('新端点 wiring：resources/read、prompts/get、complete、logging/set-level、ping、oauth/invalidate', () => {
    assert.match(view, /\/resources\/read/)
    assert.match(view, /\/prompts\/get/)
    assert.match(view, /\/complete`/)
    assert.match(view, /\/logging\/set-level/)
    assert.match(view, /\/ping`/)
    assert.match(view, /\/oauth\/invalidate/)
})

test('OAuth 新字段表单存在（编辑不丢 resourceMetadataUrl/skipIssuerValidation）', () => {
    assert.match(view, /v-model="form\.resourceMetadataUrl"/)
    assert.match(view, /v-model="form\.skipIssuerValidation"/)
    assert.match(utils, /resourceMetadataUrl\?: string/)
    assert.match(utils, /skipIssuerValidation\?: boolean/)
})

test('凭据失效走 useConfirm 确认（不裸删）', () => {
    assert.match(view, /confirm\(t\('mcp\.confirmInvalidate'/)
})

test('日志级别选择器用 RFC 5424 八级枚举', () => {
    assert.match(view, /v-for="level in MCP_LOG_LEVELS"/)
    assert.match(utils, /MCP_LOG_LEVELS: readonly string\[\]/)
})

test('protocol 字段表单存在（radio 两档取值与类型面/回填/下发一致）', () => {
    // UI：radio 双档（auto / 2026-07-28），radio 不走 v-model（:checked + @click）
    assert.match(view, /:checked="form\.protocol === 'auto'" @click="form\.protocol = 'auto'"/)
    assert.match(view, /:checked="form\.protocol === '2026-07-28'"/)
    // 类型面：表单模型含 protocol 联合类型，空表单缺省 auto，回填缺字段回落 auto
    assert.match(utils, /protocol: 'auto' \| '2026-07-28'/)
    assert.match(utils, /protocol: 'auto',/)
    assert.match(utils, /protocol: item\.protocol \?\? 'auto'/)
    // 下发：始终显式（auto 也发，否则已存 2026-07-28 切不回来）
    assert.match(utils, /protocol: form\.protocol,/)
})

test('i18n：新键 zh/en 双语齐备', () => {
    for (const key of ['resourceMetadataUrl:', 'skipIssuerValidation:', 'resourceMetadataUrlInvalid:', 'logsLevel:', 'pingOk:', 'invalidate:', 'confirmInvalidate:', 'protocol:', 'protocolAuto:', 'protocolStateless:', 'protocolHint:']) {
        assert.ok(zh.includes(`            ${key.trim()}`) || zh.includes(key), `zh missing ${key}`)
        assert.ok(en.includes(key), `en missing ${key}`)
    }
})

test('stdio env 键值对编辑器在位（行编辑 + 添加/删除 + 掩码提示 + 继承开关）', () => {
    // 行编辑：v-for 渲染键/值两列，删除按钮 splice
    assert.match(view, /v-for="\(pair, index\) in form\.envPairs"/)
    assert.match(view, /v-model="pair\.key"/)
    assert.match(view, /v-model="pair\.value"/)
    assert.match(view, /form\.envPairs\.splice\(index, 1\)/)
    // 添加一行空键值对
    assert.match(view, /form\.envPairs\.push\(\{ key: '', value: '' \}\)/)
    // 掩码语义：值出现 *** 时提示（不修改保存 = 保留原值）
    assert.match(view, /form\.envPairs\.some\(p => p\.value === SECRET_MASK\)/)
    // 继承服务端环境变量开关（缺省 true，仅 false 下发）
    assert.match(view, /v-model="form\.inheritEnv"/)
})

test('高级参数折叠区在位（请求超时 + 按传输类型切换的调优字段 + data-testid）', () => {
    assert.ok(view.includes('data-testid="mcp-form-advanced"'))
    // 顶层请求超时（两种传输通用）
    assert.match(view, /v-model="form\.requestTimeoutMs"/)
    // 通用消息大小上限
    assert.match(view, /v-model="form\.maxMessageBytes"/)
    // stdio 专属：stderr 缓冲 + 退出超时
    assert.match(view, /v-model="form\.maxStderrBytes"/)
    assert.match(view, /v-model="form\.closeTimeoutMs"/)
    // http 专属：GET 流开关 + 重连三件套
    assert.match(view, /v-model="form\.openGetStream"/)
    assert.match(view, /v-model="form\.reconnectInitialDelayMs"/)
    assert.match(view, /v-model="form\.reconnectMaxDelayMs"/)
    assert.match(view, /v-model="form\.reconnectMaxRetries"/)
    // 折叠区内随传输类型切换（不是两套独立表单字段）
    assert.match(view, /data-testid="mcp-form-advanced"[\s\S]*?<template v-if="form\.transportKind === 'stdio'">/)
    for (const testid of [
        'mcp-form-request-timeout',
        'mcp-form-max-message-bytes',
        'mcp-form-max-stderr-bytes',
        'mcp-form-close-timeout',
        'mcp-form-open-get-stream',
        'mcp-form-reconnect-initial',
        'mcp-form-reconnect-max-delay',
        'mcp-form-reconnect-retries',
    ]) {
        assert.ok(view.includes(`data-testid="${testid}"`), `missing ${testid}`)
    }
})

test('描述文本域在位（description 下发空串 = 显式清除）', () => {
    assert.match(view, /v-model="form\.description"/)
    assert.match(utils, /description: form\.description\.trim\(\),/)
})

test('序列化语义：env 掩码回传/空行丢弃、布尔缺省省略、调优空值不下发（源码断言）', () => {
    // env：*** 掩码原样回传（服务端按同键回退真值）——与 headers/clientSecret 同语义
    assert.match(utils, /env\[pair\.key\.trim\(\)\] = pair\.value\.trim\(\)/)
    // inheritEnv/openGetStream：服务端缺省 true，仅显式 false 才下发
    assert.match(utils, /form\.inheritEnv === false \? \{ inheritEnv: false \}/)
    assert.match(utils, /form\.openGetStream === false \? \{ openGetStream: false \}/)
    // 调优数字：空 = 不下发（用服务端缺省），非空才 Number() 下发
    assert.match(utils, /maxMessageBytes !== '' \? \{ maxMessageBytes: Number\(maxMessageBytes\) \}/)
    // 请求超时例外：空 = null 显式清除（服务端 undefined 是部分更新保留语义，
    // 发 undefined 会让已配置值永远清不掉）
    assert.match(utils, /requestTimeoutMs !== '' \? \{ requestTimeoutMs: Number\(requestTimeoutMs\) \} : \{ requestTimeoutMs: null \}/)
    // reconnect：任一非空才下发对象
    assert.match(utils, /initialDelayMs !== '' \|\| maxDelayMs !== '' \|\| maxRetries !== ''/)
    // description 恒为字符串（空串 = 显式清除）
    assert.match(utils, /description: form\.description\.trim\(\),/)
})

test('env/高级参数 i18n 键 zh/en 双侧齐全', () => {
    for (const source of [zh, en]) {
        for (const key of [
            'description:',
            'descriptionPlaceholder:',
            'descriptionHint:',
            'env:',
            'envHint:',
            'addEnv:',
            'envMaskedHint:',
            'inheritEnv:',
            'inheritEnvHint:',
            'advanced:',
            'requestTimeoutMs:',
            'requestTimeoutMsHint:',
            'requestTimeoutInvalid:',
            'maxMessageBytes:',
            'maxMessageBytesHint:',
            'maxMessageBytesInvalid:',
            'maxStderrBytes:',
            'maxStderrBytesHint:',
            'maxStderrBytesInvalid:',
            'closeTimeoutMs:',
            'closeTimeoutMsHint:',
            'closeTimeoutInvalid:',
            'openGetStream:',
            'openGetStreamHint:',
            'reconnectInitialDelayMs:',
            'reconnectMaxDelayMs:',
            'reconnectMaxRetries:',
            'reconnectHint:',
            'reconnectInvalid:',
        ]) {
            assert.ok(source.includes(key), `missing mcp.form.${key}`)
        }
    }
})
