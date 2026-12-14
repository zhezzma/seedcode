import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'

const root = path.resolve(import.meta.dirname, '..')
const sidebarSource = readFileSync(path.join(root, 'src/components/AppSidebar.vue'), 'utf8')

test('sidebar defines core + dynamic extension session tabs with pill segmented-control styling', () => {
    assert.match(sidebarSource, /export type SidebarSessionTab = 'chats' \| 'archived' \| 'trash' \| `ext:\$\{string\}`/)
    assert.doesNotMatch(sidebarSource, /key: 'groups'/)
    assert.doesNotMatch(sidebarSource, /sessionTab === 'groups'/)
    assert.match(sidebarSource, /const sessionTabs = computed<SidebarTabDef\[\]>\(\(\) => \{/)
    assert.match(sidebarSource, /getExtensionViewsBySlot\('sidebar-session-bucket'\)/)
    assert.match(sidebarSource, /key: 'chats'/)
    assert.match(sidebarSource, /key: 'archived'/)
    assert.match(sidebarSource, /key: 'trash'/)
    assert.match(sidebarSource, /rounded-full bg-base-300 p-1/)
    assert.match(sidebarSource, /sessionTab === tab\.key\s*\n\s*\? 'bg-base-100 border-base-300 shadow-sm text-base-content'/)
    assert.match(sidebarSource, /:aria-selected="sessionTab === tab\.key"/)
    assert.doesNotMatch(sidebarSource, /tabs tabs-boxed/)
    assert.doesNotMatch(sidebarSource, /tab-active/)
})

test('sidebar group toggle renders sessions grouped by agent', () => {
    // #分组 开关在 tab 分段控件右侧，aria-pressed 表达开启态
    // 开关状态持久化到 UI 设置 store（localStorage），刷新后保留
    const settingsSource = readFileSync(path.join(root, 'src/stores/setting.ts'), 'utf8')
    assert.match(settingsSource, /isSidebarGrouped: boolean/)
    assert.match(settingsSource, /isSidebarGrouped: false/)
    assert.match(settingsSource, /toggleSidebarGrouped\(\) \{\s*this\.isSidebarGrouped = !this\.isSidebarGrouped\s*this\.persist\(\)/)
    assert.match(sidebarSource, /const groupByAgent = computed\(\(\) => configStore\.isSidebarGrouped\)/)
    assert.match(sidebarSource, /const toggleGroupByAgent = \(\) => \{\s*configStore\.toggleSidebarGrouped\(\)/)
    assert.match(sidebarSource, /:aria-pressed="groupByAgent"/)
    assert.match(sidebarSource, /:title="\$t\('sidebar\.group'\)"/)
    // 分组键：agentName 优先；任务会话接口只带 agentId，本地经 agent 列表解析名称。
    // 只取 name 字段（如「万能助手」），不取 identity.name（人设名，如「小段」），最终回退 agentId
    assert.match(sidebarSource, /const agentDisplayName = \(s: SessionRow\): string => \{/)
    assert.match(sidebarSource, /const agentsById = computed/)
    assert.match(sidebarSource, /agentsById\.value\.get\(s\.agentId\)/)
    assert.match(sidebarSource, /return agent\?\.name \|\| s\.agentId \|\| ''/)
    assert.doesNotMatch(sidebarSource, /identity\?\.name/)
    assert.match(sidebarSource, /agent: agentDisplayName\(s\),/)
    assert.match(sidebarSource, /const sessionGroups = computed\(\(\) => \{/)
    assert.match(sidebarSource, /label: session\.agent \|\| t\('sidebar\.ungrouped'\)/)
    // 组顺序固定不漂移：按 agent 创建时间从早到晚（未分组 key 为空永远最后），
    // 同刻退回显示名拼音（agentId 决胜）；不随会话更新时间跳位，组内仍保持时间倒序。
    // 群行按 agentId=hub 自然归入 hub agent 组，同规则参与排序（无伪组特判）
    assert.match(sidebarSource, /const agentCreatedAtMs = \(agentId: string\): number => \{/)
    assert.match(sidebarSource, /const sorted = groups\.sort\(\(a, b\) => \{\s*if \(!a\.key\) return 1\s*if \(!b\.key\) return -1\s*const byCreated = agentCreatedAtMs\(a\.key\) - agentCreatedAtMs\(b\.key\)\s*if \(byCreated !== 0\) return byCreated\s*return a\.label\.localeCompare\(b\.label, 'zh'\) \|\| \(a\.key < b\.key \? -1 : a\.key > b\.key \? 1 : 0\)/)
    // 渲染模型单一 v-for：组头与行交错，行模板不按两种视图复制
    assert.match(sidebarSource, /v-for="session in sessionListItems"/)
    assert.match(sidebarSource, /v-if="session\.kind === 'group'"/)
    // 组头可点击展开/收起：收起状态按 tab 独立记忆（互不干扰）+ toggle + 键盘可达 + aria-expanded
    assert.match(sidebarSource, /const collapsedGroups = ref<Record<string, Set<string>>>\(\{/)
    assert.match(sidebarSource, /const toggleGroup = \(key: string\) => \{\s*const tab = sessionTab\.value\s*const next = new Set\(collapsedGroups\.value\[tab\] \?\? \[\]\)/)
    assert.match(sidebarSource, /const isGroupCollapsed = \(key: string\) => collapsedGroups\.value\[sessionTab\.value\]\?\.has\(key\) \?\? false/)
    assert.match(sidebarSource, /@click="toggleGroup\(session\.groupKey\)"/)
    assert.match(sidebarSource, /:aria-expanded="!isGroupCollapsed\(session\.groupKey\)"/)
    // 收起的组只渲染组头，会话行不进列表
    assert.match(sidebarSource, /const collapsed = collapsedGroups\.value\[sessionTab\.value\] \?\? new Set<string>\(\)/)
    assert.match(sidebarSource, /if \(collapsed\.has\(group\.key\)\) continue/)
    // 文件夹图标随展开状态切换：开 FolderOpenIcon / 合 FolderIcon
    assert.match(sidebarSource, /isGroupCollapsed\(session\.groupKey\) \? FolderIcon : FolderOpenIcon/)
    // 分组关闭时输出纯行列表，空态/加载态判断仍基于 displaySessions
    assert.match(sidebarSource, /if \(!groupByAgent\.value\) \{/)
    assert.match(sidebarSource, /<div v-else-if="!displaySessions \|\| displaySessions\.length === 0"/)
})

test('sidebar grouping i18n keys exist in zh and en locales', () => {
    const zhSource = readFileSync(path.join(root, 'src/i18n/zh.ts'), 'utf8')
    const enSource = readFileSync(path.join(root, 'src/i18n/en.ts'), 'utf8')
    for (const source of [zhSource, enSource]) {
        assert.match(source, /ungrouped: '/)
    }
    assert.match(zhSource, /group: '分组'/)
    assert.match(enSource, /group: 'Group'/)
})

test('sidebar tab switch lazily loads the matching data bucket and retries on failure', () => {
    assert.match(sidebarSource, /if \(tab === 'archived'\) return sessionsState\.loadArchivedSessions\(\)/)
    assert.match(sidebarSource, /if \(tab === 'trash'\) return sessionsState\.loadDeletedSessions\(\)/)
    assert.match(sidebarSource, /sessionsState\.loadExtensionBucketSessions\(tab, def\.endpoint\)/)
    assert.match(sidebarSource, /const loadedTabs = new Set<SidebarSessionTab>\(\)/)
    assert.match(sidebarSource, /const tabLoadSeq = new Map<SidebarSessionTab, number>\(\)/)
    assert.match(sidebarSource, /if \(await loadTabBucket\(tab\) == null\) \{\s*if \(tabLoadSeq\.get\(tab\) === seq\) loadedTabs\.delete\(tab\)/)
    assert.match(sidebarSource, /\} catch \{[\s\S]*?loadedTabs\.delete\(tab\)/)
})

test('sidebar tab loading state is per-tab, safe under concurrent tab switches', () => {
    assert.match(sidebarSource, /const loadingTabs = reactive\(new Set<SidebarSessionTab>\(\)\)/)
    assert.match(sidebarSource, /const tabLoading = computed\(\(\) => loadingTabs\.has\(sessionTab\.value\)\)/)
    assert.match(sidebarSource, /finally \{\s*if \(tabLoadSeq\.get\(tab\) === seq\) loadingTabs\.delete\(tab\)\s*\}/)
    assert.doesNotMatch(sidebarSource, /tabLoading\.value = /)
})

test('sidebar current tab renders only its matching bucket', () => {
    assert.match(sidebarSource, /sessionsState\.extensionBuckets\[sessionTab\.value\]\?\.sessions/)
    assert.match(sidebarSource, /sessionsState\.deletedSessionsResult\?\.sessions/)
    assert.match(sidebarSource, /sessionsState\.archivedSessionsResult\?\.sessions/)
})

test('sidebar empty state per tab and loading indicator during first lazy load', () => {
    assert.match(sidebarSource, /currentTabDef\?\.emptyLabel \|\| \$t\('sidebar\.noSessions'\)/)
    assert.match(sidebarSource, /<div v-if="tabLoading"[\s\S]*?loading loading-spinner/)
    assert.match(sidebarSource, /<div v-else-if="!displaySessions \|\| displaySessions\.length === 0"/)
})

test('sidebar empty state keys exist in both zh and en locales', () => {
    const zhSource = readFileSync(path.join(root, 'src/i18n/zh.ts'), 'utf8')
    const enSource = readFileSync(path.join(root, 'src/i18n/en.ts'), 'utf8')
    for (const source of [zhSource, enSource]) {
        assert.match(source, /noChats: '/)
        assert.match(source, /noSessions: '/)
        assert.match(source, /noArchived: '/)
    }
})

test('sidebar row menu is capability-aware', () => {
    assert.match(sidebarSource, /if \(currentTabDef\.value\?\.pinnable\) \{\s*items\.push\(\{\s*key: session\.pinned \? 'unpin' : 'pin'/)
    assert.match(sidebarSource, /if \(session\.archived\) \{\s*items\.push\(\{\s*key: 'unarchive'[\s\S]*?\} else if \(currentTabDef\.value\?\.archivable\) \{\s*items\.push\(\{\s*key: 'archive'/)
})

test('sidebar tab follows the active session bucket after navigation', () => {
    assert.match(sidebarSource, /const sessionTabOfKey = \(key: string\): SidebarSessionTab \| null => \{[\s\S]*?sessionsResult\?\.sessions\?\.some\(s => s\.id === key\)\) return 'chats'[\s\S]*?archivedSessionsResult\?\.sessions\?\.some\(s => s\.id === key\)\) return 'archived'[\s\S]*?deletedSessionsResult\?\.sessions\?\.some\(s => s\.id === key\)\) return 'trash'[\s\S]*?return null/)
    assert.doesNotMatch(sidebarSource, /groupSessionsResult|taskSessionsResult/)
    assert.match(sidebarSource, /watch\(\[activeSessionKey, \(\) => sessionsState\.sessionsResult, \(\) => sessionsState\.extensionBuckets, \(\) => sessionsState\.archivedSessionsResult, \(\) => sessionsState\.deletedSessionsResult\]/)
    assert.match(sidebarSource, /if \(!key\) \{\s*followedKey = null\s*return\s*\}\s*if \(followedKey === key\) return/)
    assert.match(sidebarSource, /followedKey = key/)
    assert.match(sidebarSource, /if \(!tab\) return/)
    assert.match(sidebarSource, /if \(tab !== sessionTab\.value\) void switchSessionTab\(tab\)/)
})

test('sidebar renders extension-owned rows inline using server-declared icon/groupLabel metadata', () => {
    // chats tab 直出 sessionsResult 统一列表（服务端排序：置顶前置+modified 倒序）
    assert.match(sidebarSource, /return \(sessionsState\.sessionsResult\?\.sessions \?\? \[\]\)\.map\(\(s: SessionRow\) => toRow\(s\)\)/)
    assert.doesNotMatch(sidebarSource, /isGroupSessionRow|TEAM_CHAT_HUB_AGENT|deleteTeamGroup/)
    // 图标由服务端 session-detail 下发的净化 SVG 字符串直接渲染（零客户端图标名硬编码）
    assert.match(sidebarSource, /iconSvg: s\.iconSvg/)
    assert.match(sidebarSource, /v-html="session\.iconSvg"/)
    assert.doesNotMatch(sidebarSource, /SESSION_ICON_MAP/)
})

test('sidebar renders new-chat button alongside dynamic create-action slot buttons (expanded, collapsed & multi-action)', () => {
    assert.match(sidebarSource, /class="shrink-0 px-4 flex gap-2"/)
    assert.match(sidebarSource, /lg:flex-col lg:items-center lg:px-0 lg:gap-2/)
    assert.match(sidebarSource, /@click="createNewSession"/)
    assert.match(sidebarSource, /singleCreateAction/)
    assert.match(sidebarSource, /hasMultipleCreateActions/)
    assert.match(sidebarSource, /v-for="action in createActionViews"/)
    assert.match(sidebarSource, /@click="handleCreateAction\(action\)"/)
})

test('session row menu uses unified lifecycle actions (pin/archive/delete) with no team-chat special case', () => {
    assert.match(sidebarSource, /key: session\.pinned \? 'unpin' : 'pin'/)
    assert.match(sidebarSource, /key: 'archive'/)
    assert.doesNotMatch(sidebarSource, /key: 'dissolve'/)
    assert.doesNotMatch(sidebarSource, /sessionTab\.value === 'groups'/)
})

test('extension session buckets do not reload on unrelated manifestVersion bumps across agent switches', () => {
    assert.doesNotMatch(sidebarSource, /watch\(manifestVersion/)
    assert.match(sidebarSource, /watch\(\[gatewayEpoch, extensionBucketSignature\]/)
})
