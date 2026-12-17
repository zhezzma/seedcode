import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'

const root = path.resolve(import.meta.dirname, '..')
const navigationSource = readFileSync(path.join(root, 'src/config/navigation.ts'), 'utf8')
const sidebarSource = readFileSync(path.join(root, 'src/components/AppSidebar.vue'), 'utf8')
const zhSource = readFileSync(path.join(root, 'src/i18n/zh.ts'), 'utf8')
const enSource = readFileSync(path.join(root, 'src/i18n/en.ts'), 'utf8')

test('navigation drops task sessions and archived standalone pages', () => {
    // 独立任务/归档页面与底部导航入口全部删除，入口收敛到侧栏 tabs
    assert.doesNotMatch(navigationSource, /route: 'tasks'/)
    assert.doesNotMatch(navigationSource, /route: 'archived'/)
    assert.doesNotMatch(navigationSource, /ArchiveBoxIcon/)
    assert.doesNotMatch(navigationSource, /CalendarDaysIcon/)
})

test('sidebar renders dynamic session tabs and lazy-loads per tab', () => {
    assert.match(sidebarSource, /const sessionTab = ref<SidebarSessionTab>\('chats'\)/)
    assert.match(sidebarSource, /getExtensionViewsBySlot\('sidebar-session-bucket'\)/)
    assert.match(sidebarSource, /sessionsState\.loadExtensionBucketSessions\(/)
    assert.match(sidebarSource, /sessionsState\.loadArchivedSessions\(\)/)
    assert.match(sidebarSource, /const loadedTabs = new Set<SidebarSessionTab>\(\)/)
    assert.match(sidebarSource, /t\('sidebar\.tabChats'\)/)
    assert.match(sidebarSource, /t\('sidebar\.tabArchived'\)/)
})

test('sidebar batch delete button is removed', () => {
    assert.doesNotMatch(sidebarSource, /handleDeleteAllSessions/)
    assert.doesNotMatch(sidebarSource, /deleteSessions\(/)
    // 旧「删除全部会话」入口的残留文案不得回归；TrashIcon 现用于回收站 tab
    // （sidebar-tabs.test.ts 钉住第 4 桶与清空按钮语义），此处不再禁图标本体
    assert.doesNotMatch(sidebarSource, /sidebar\.clearAll/)
})

test('row menu items are capability-aware', () => {
    assert.match(sidebarSource, /if \(currentTabDef\.value\?\.pinnable\) \{\s*items\.push\(\{\s*key: session\.pinned \? 'unpin' : 'pin'/)
    assert.match(sidebarSource, /if \(session\.archived\) \{\s*items\.push\(\{\s*key: 'unarchive'/)
    assert.match(sidebarSource, /\} else if \(currentTabDef\.value\?\.archivable\) \{\s*items\.push\(\{\s*key: 'archive',\s*label: t\('sidebar\.archive'\)/)
    assert.match(sidebarSource, /const handleUnarchiveSession = async \(session: \{ key: string, label: string \}\) => \{\s*await sessionsState\.unarchiveSession\(session\.key\)/)
    assert.match(sidebarSource, /if \(action === 'unarchive'\) \{\s*await handleUnarchiveSession\(session\)/)
})

test('AppSidebar uses singleton Teleport menu and caches sessionItemsByKey for session row actions', () => {
    assert.match(sidebarSource, /const sessionItemsByKey = computed\(/)
    assert.match(sidebarSource, /menuItems: getSessionMenuItems\(session\)/)
    assert.match(sidebarSource, /activeSessionMenu/)
    assert.match(sidebarSource, /onSessionMenuSelect\(action\.key, \$event\)/)
    assert.doesNotMatch(sidebarSource, /sessionMenuRefs/)
    assert.doesNotMatch(sidebarSource, /sessionMenuRefSetters/)
})

test('session rows open context menu on right-click and keep rename input behavior', () => {
    assert.match(sidebarSource, /@contextmenu\.prevent="openSessionContextMenu\(session\.key, \$event\)"/)
    assert.match(sidebarSource, /<input[\s\S]*?@contextmenu\.stop/)
    assert.equal(
        existsSync(path.join(root, 'src/components/chat/SessionActionMenu.vue')),
        false,
        'deprecated SessionActionMenu.vue must be deleted',
    )
})

test('session action menu uses icon-only vertical trigger and guarded singleton Teleport menu', () => {
    assert.match(sidebarSource, /import \{[\s\S]*?EllipsisVerticalIcon[\s\S]*?\} from '@heroicons\/vue\/24\/outline'/)
    assert.match(sidebarSource, /<EllipsisVerticalIcon class="h-4 w-4" \/>/)
    assert.match(sidebarSource, /class="menu fixed p-2 shadow-xl/)
    assert.match(sidebarSource, /sessionMenuStyle\.value = \{ position: 'fixed', visibility: 'hidden' \}/)
    assert.match(sidebarSource, /event\.type === 'resize'/)
    assert.match(sidebarSource, /sessionMenuScrollAnchorEl\.value = rowEl/)
    assert.match(sidebarSource, /target\.contains\(sessionMenuScrollAnchorEl\.value\)/)
    assert.match(sidebarSource, /const closeSidebarDrawer = \(\) => \{\s*closeSessionMenu\(\)/)
    assert.match(sidebarSource, /if \(activeSessionMenuKey\.value !== null\) \{\s*closeSessionMenu\(\)/)
})

test('sidebar singleton menu tracks active session key cleanly', () => {
    assert.match(sidebarSource, /const activeSessionMenuKey = ref<string \| null>\(null\)/)
    assert.match(sidebarSource, /:aria-expanded="activeSessionMenuKey === session\.key"/)
})

test('sidebar i18n includes tab labels and archive actions in Chinese and English', () => {
    assert.match(zhSource, /tabChats: '对话'/)
    assert.match(zhSource, /tabArchived: '归档'/)
    assert.match(zhSource, /archive: '归档'/)
    assert.match(zhSource, /unarchive: '取消归档'/)
    assert.match(zhSource, /pin: '置顶'/)
    assert.match(zhSource, /unpin: '取消置顶'/)
    assert.match(zhSource, /more: '更多'/)
    assert.match(enSource, /tabChats: 'Chats'/)
    assert.match(enSource, /tabArchived: 'Archived'/)
    assert.match(enSource, /archive: 'Archive'/)
    assert.match(enSource, /unarchive: 'Unarchive'/)
    assert.match(enSource, /pin: 'Pin'/)
    assert.match(enSource, /unpin: 'Unpin'/)
    assert.match(enSource, /more: 'More'/)
})
