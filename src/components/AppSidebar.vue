<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import {
    PlusIcon,
    ChevronDownIcon,
    EllipsisVerticalIcon,
    TrashIcon,
    HashtagIcon,
    FolderOpenIcon,
    SparklesIcon,
    Cog6ToothIcon,
    SunIcon,
    MoonIcon,
    PuzzlePieceIcon,
    CodeBracketIcon,
    UserCircleIcon,
} from '@heroicons/vue/24/outline'
import SidebarToggleIcon from './icons/SidebarToggleIcon.vue'
import { FolderIcon } from '@heroicons/vue/24/solid'
import { SIDEBAR_ITEMS, type NavItem, type SidebarNavigationEntry } from '../config/navigation'
import SidebarNavigation from './SidebarNavigation.vue'
import { hiddenSessionSidebarPage } from '../utils/sidebar-navigation'
import { isDesktopTauri } from '../utils/environment'
import SessionInfoModal from './chat/SessionInfoModal.vue'
import SessionMessageSearch from './chat/SessionMessageSearch.vue'
import type { SessionMessageHit } from '../utils/session-message-search'
import type { PaletteItem, PaletteMode } from '../utils/command-palette'
import GatewaySwitcher from './GatewaySwitcher.vue'
import ExtensionViewHost from './extensions/ExtensionViewHost.vue'

import { useConfirm } from '../composables/useConfirm'
import { useWorkspaceViewer } from '../composables/useWorkspaceViewer'
import { makeExtensionWorkspaceTabId, useWorkspacePanel, type WorkspacePanelTab } from '../composables/useWorkspacePanel'
import { useFloatingMenuDismiss } from '../composables/useFloatingMenuDismiss'
import { useToast } from '../composables/useToast'
import { apiGet } from '../composables/api-client'
import { NEW_SESSION_ROUTE_NAME } from '../utils/route-helpers'


import { SessionRow, useSessionsState, getSessionCapabilities, explicitUnreadSelection } from '../composables/useSessionsState'
import { useChatState } from '../composables/useChatState'
import { useAgentsState } from '../composables/useAgentsState'
import { useUiSettingsStore } from '../stores/setting'
import { useI18n } from 'vue-i18n'
import { createHostContext, gatewayEpoch, getExtensionScopeEpoch, invokeCreateActionView } from '../composables/extensions/extension-runtime'
import { getLoadedViewModule } from '../composables/extensions/bundle-cache'
import { isConnected } from '../composables/notify-server-connection'
import { activeDrawer, activeModal, activeTraceDrawer, getExtensionViewsBySlot, isExtensionViewActive } from '../extensions/extension-registry'
import { hasOpenNativeDialog } from '../utils/dialog-registry'
import { sanitizeExtensionSvg } from '../extensions/extension-guards'
import {
    resolveLocalizedLabel,
    type ExtensionUiManifestEntry,
    type SessionCapabilities,
    type SessionDeleteActionMeta,
} from '../extensions/types'

type SessionMenuItem = {
    key: string
    label: string
    tone?: 'default' | 'danger'
}

// 侧栏会话列表 tab：核心三桶（chats/archived/trash）+ 扩展声明式桶（sidebar-session-bucket）
export type SidebarSessionTab = 'chats' | 'archived' | 'trash' | `ext:${string}`

interface SidebarTabDef {
    key: SidebarSessionTab
    label: string
    emptyLabel: string
    order: number
    endpoint?: string
    category?: string
    pinnable: boolean
    archivable: boolean
}

const route = useRoute()
const router = useRouter()
const { confirm } = useConfirm()
const toast = useToast()
const { t, locale } = useI18n()
const configStore = useUiSettingsStore()

const sessionsState = useSessionsState()
const chatState = useChatState()
const agentsState = useAgentsState()

const sessionTab = ref<SidebarSessionTab>('chats')

const extensionBucketViews = computed(() =>
    getExtensionViewsBySlot('sidebar-session-bucket').filter(
        (v) => v.mode === 'declarative' && typeof v.endpoint === 'string' && v.endpoint.length > 0,
    ),
)

const sessionTabs = computed<SidebarTabDef[]>(() => {
    const tabs: SidebarTabDef[] = [
        { key: 'chats', label: t('sidebar.tabChats'), emptyLabel: t('sidebar.noChats'), order: 10, pinnable: true, archivable: true },
        ...extensionBucketViews.value.map((v) => ({
            key: `ext:${v.extensionId}:${v.id}` as SidebarSessionTab,
            label: resolveLocalizedLabel(v.label, configStore.language || 'zh-CN', v.id),
            emptyLabel: resolveLocalizedLabel(v.emptyLabel, configStore.language || 'zh-CN', t('sidebar.noSessions')),
            order: typeof v.order === 'number' ? v.order : 50,
            endpoint: v.endpoint!,
            category: v.category,
            pinnable: v.bucketCapabilities?.pinnable === true,
            archivable: v.bucketCapabilities?.archivable === true,
        })),
        { key: 'archived', label: t('sidebar.tabArchived'), emptyLabel: t('sidebar.noArchived'), order: 80, pinnable: false, archivable: false },
        { key: 'trash', label: t('sidebar.tabTrash'), emptyLabel: t('sidebar.noTrash'), order: 90, pinnable: false, archivable: false },
    ]
    return tabs.sort((a, b) => a.order - b.order)
})

const currentTabDef = computed(() => sessionTabs.value.find((tb) => tb.key === sessionTab.value) ?? sessionTabs.value[0])

watch(sessionTabs, (tabs) => {
    if (!tabs.some((tb) => tb.key === sessionTab.value)) {
        sessionTab.value = 'chats'
    }
})

// 已懒加载过的 tab；失败不标记，下次切换重试
const loadedTabs = new Set<SidebarSessionTab>()
// 在途懒加载的 tab 集合：spinner 跟随当前显示 tab 的在途状态
const loadingTabs = reactive(new Set<SidebarSessionTab>())
const tabLoadSeq = new Map<SidebarSessionTab, number>()
const tabLoading = computed(() => loadingTabs.has(sessionTab.value))

const extensionBucketEndpoints = computed(() => {
    const map = new Map<SidebarSessionTab, string>()
    for (const v of extensionBucketViews.value) {
        map.set(`ext:${v.extensionId}:${v.id}` as SidebarSessionTab, v.endpoint!)
    }
    return map
})

const extensionBucketSignature = computed(() =>
    [...extensionBucketEndpoints.value.entries()]
        .map(([key, endpoint]) => `${key}\0${endpoint}`)
        .join('\n'),
)

let lastBucketEndpoints = new Map(extensionBucketEndpoints.value)
watch([gatewayEpoch, extensionBucketSignature], ([nextEpoch], [prevEpoch]) => {
    const gatewaySwitched = nextEpoch !== prevEpoch
    const nextEndpoints = extensionBucketEndpoints.value
    const activeBucketKeys = new Set<string>(nextEndpoints.keys())
    sessionsState.pruneExtensionBuckets(activeBucketKeys)

    let activeTabInvalidated = false
    if (gatewaySwitched) {
        if (sessionTab.value !== 'chats' && loadedTabs.has(sessionTab.value)) {
            activeTabInvalidated = true
        }
        loadedTabs.clear()
        loadingTabs.clear()
        for (const [k, seq] of [...tabLoadSeq.entries()]) {
            tabLoadSeq.set(k, seq + 1)
        }
    } else {
        for (const tab of [...loadedTabs]) {
            if (!tab.startsWith('ext:')) continue
            const nextEndpoint = nextEndpoints.get(tab)
            const endpointChanged = nextEndpoint !== lastBucketEndpoints.get(tab)
            if (!nextEndpoint || endpointChanged) {
                loadedTabs.delete(tab)
                tabLoadSeq.set(tab, (tabLoadSeq.get(tab) ?? 0) + 1)
                loadingTabs.delete(tab)
                if (tab === sessionTab.value) {
                    activeTabInvalidated = true
                }
            }
        }
    }
    lastBucketEndpoints = new Map(nextEndpoints)

    if (sessionTab.value.startsWith('ext:') && !nextEndpoints.has(sessionTab.value)) {
        sessionTab.value = 'chats'
    } else if (activeTabInvalidated) {
        void switchSessionTab(sessionTab.value)
    }
})

const loadTabBucket = async (tab: SidebarSessionTab): Promise<unknown> => {
    if (tab === 'archived') return sessionsState.loadArchivedSessions()
    if (tab === 'trash') return sessionsState.loadDeletedSessions()
    const def = sessionTabs.value.find((tb) => tb.key === tab)
    if (def?.endpoint) {
        return sessionsState.loadExtensionBucketSessions(tab, def.endpoint)
    }
    return true
}

const switchSessionTab = async (tab: SidebarSessionTab) => {
    sessionTab.value = tab
    if (tab === 'chats' || loadedTabs.has(tab)) return
    const seq = (tabLoadSeq.get(tab) ?? 0) + 1
    tabLoadSeq.set(tab, seq)
    loadedTabs.add(tab)
    loadingTabs.add(tab)
    try {
        if (await loadTabBucket(tab) == null) {
            if (tabLoadSeq.get(tab) === seq) loadedTabs.delete(tab)
        }
    } catch {
        if (tabLoadSeq.get(tab) === seq) loadedTabs.delete(tab)
    } finally {
        if (tabLoadSeq.get(tab) === seq) loadingTabs.delete(tab)
    }
}

// 行内重命名状态
const renamingKey = ref<string | null>(null)
const renameText = ref('')
const renameOriginal = ref('')
const renameInputRef = ref<HTMLInputElement | null>(null)
const setRenameInput = (el: unknown) => {
    renameInputRef.value = (el as HTMLInputElement) || null
}

// 会话信息弹窗状态
const infoModalOpen = ref(false)
const infoLoading = ref(false)
const infoSession = ref<SessionRow | null>(null)

const isCollapsed = computed(() => configStore.isSidebarCollapsed)

const toggleCollapsed = () => {
    configStore.toggleSidebarCollapsed()
}

// Active session key: prefer chatState (reactive), fallback to route param
const activeSessionKey = computed(() => {
    return chatState.sessionKey || (route.params.sessionkey as string) || ''
})

// ---------- 侧栏 tab 跟随当前会话 ----------
// 通知点击/路由跳转 /chat/:id 后，tab 自动切到该会话所属桶。
// key 所属桶（桶间互斥由 moveSessionToRouteState 保证）；
// 桶未加载或无此会话时返回 null，不盲切
const sessionTabOfKey = (key: string): SidebarSessionTab | null => {
    if (sessionsState.sessionsResult?.sessions?.some(s => s.id === key)) return 'chats'
    for (const tb of sessionTabs.value) {
        if (!tb.endpoint) continue
        const bucket = sessionsState.extensionBuckets[tb.key]
        if (bucket?.sessions?.some(s => s.id === key)) return tb.key
    }
    if (sessionsState.archivedSessionsResult?.sessions?.some(s => s.id === key)) return 'archived'
    if (sessionsState.deletedSessionsResult?.sessions?.some(s => s.id === key)) return 'trash'
    return null
}

let followedKey: string | null = null
watch([activeSessionKey, () => sessionsState.sessionsResult, () => sessionsState.extensionBuckets, () => sessionsState.archivedSessionsResult, () => sessionsState.deletedSessionsResult], () => {
    const key = activeSessionKey.value
    if (!key) {
        followedKey = null
        return
    }
    if (followedKey === key) return
    const tab = sessionTabOfKey(key)
    if (!tab) return
    followedKey = key
    if (tab !== sessionTab.value) void switchSessionTab(tab)
})


// 会话行的统一渲染投影（四桶共用）
type DisplaySession = {
    key: string
    label: string
    pinned: boolean
    archived: boolean
    /** 分组键用 agentId：显示名可重复/可改，不能作为分组身份 */
    agentId: string
    agent: string
    /** 软删会话被活会话 fork 引用的次数（仅回收站桶，> 0 = 清空时保留） */
    unread?:boolean
    referencedBy: number
    /** 服务端 session-detail 解析下发的净化 SVG 图标 */
    iconSvg?: string
    /** 服务端 origin provider 声明的分组名（如 '群聊'） */
    groupLabel?: string
    /** 服务端 origin provider 声明的归属扩展 ID */
    ownerExtensionId?: string
    /** 会话通用能力位 */
    capabilities?: Partial<SessionCapabilities>
    /** 侧栏删除动作自定义文案与确认提示 */
    deleteAction?: SessionDeleteActionMeta
}

const agentsById = computed(() => {
    const map = new Map<string, { name: string; createdAtMs: number }>()
    for (const agent of agentsState.agentsList ?? []) {
        map.set(agent.id, {
            name: agent.name ?? '',
            createdAtMs: agent.createdAt ? new Date(agent.createdAt).getTime() : 0,
        })
    }
    return map
})

const agentDisplayName = (s: SessionRow): string => {
    if (s.groupLabel) return s.groupLabel
    if (s.agentName) return s.agentName
    const agent = s.agentId ? agentsById.value.get(s.agentId) : undefined
    return agent?.name || s.agentId || ''
}

const displaySessions = computed<DisplaySession[]>(() => {
    const toRow = (s: SessionRow): DisplaySession => ({
        key: s.id,
        label: s?.name || '新对话',
        pinned: sessionTab.value !== 'trash' && Boolean(s.pinned),
        archived: Boolean(s.archived),
        agentId: s.agentId || '',
        agent: agentDisplayName(s),
        unread: s.unread===true && sessionTab.value!=='trash',
        referencedBy: sessionTab.value === 'trash' ? (s.referencedBy ?? 0) : 0,
        iconSvg: s.iconSvg,
        groupLabel: s.groupLabel,
        ownerExtensionId: s.ownerExtensionId,
        capabilities: s.capabilities,
        deleteAction: s.deleteAction,
    })
    if (sessionTab.value !== 'chats') {
        let raw: SessionRow[] | undefined
        if (sessionTab.value === 'trash') {
            raw = sessionsState.deletedSessionsResult?.sessions
        } else if (sessionTab.value === 'archived') {
            raw = sessionsState.archivedSessionsResult?.sessions
        } else {
            raw = sessionsState.extensionBuckets[sessionTab.value]?.sessions
        }
        return raw?.map((s: SessionRow) => toRow(s)) ?? []
    }
    return (sessionsState.sessionsResult?.sessions ?? []).map((s: SessionRow) => toRow(s))
})

// ---------- 按 agent 分组显示 ----------
// 开关持久化到 UI 设置（localStorage），刷新后保留
const groupByAgent = computed(() => configStore.isSidebarGrouped)
const toggleGroupByAgent = () => {
    configStore.toggleSidebarGrouped()
}

// agent 创建时间毫秒数（后端 /api/agents 同规则：缺失按 0），用于组固定排序
const agentCreatedAtMs = (agentId: string): number => {
    return agentsById.value.get(agentId)?.createdAtMs ?? 0
}

// 分组模型：按 agentId 分组（同名 agent 不合并）；
// 组头显示 agent 显示名，无 agent 的会话归入「未分组」组；
// 群行 agentId=hub，与普通会话同管线自然归入 hub agent 组（无伪组特判），
// 组内顺序=displaySessions 序（服务端置顶前置+modified 倒序）
const sessionGroups = computed(() => {
    const groups: Array<{ key: string, label: string, sessions: DisplaySession[] }> = []
    const indexOf = new Map<string, number>()
    for (const session of displaySessions.value) {
        const idx = indexOf.get(session.agentId)
        if (idx !== undefined) {
            groups[idx].sessions.push(session)
            continue
        }
        indexOf.set(session.agentId, groups.length)
        groups.push({
            key: session.agentId,
            label: session.agent || t('sidebar.ungrouped'),
            sessions: [session],
        })
    }
    // 组顺序固定不漂移：按 agent 创建时间从早到晚（与后端 agent 列表排序一致），
    // 「未分组」组（key 为空）永远最后；同刻/缺失时退回显示名拼音（agentId 决胜）。
    // 若按首现顺序（时间倒序），任一 agent 有会话更新其组就会跳到最上面；
    // 组内会话仍保持时间倒序不变
    const sorted = groups.sort((a, b) => {
        if (!a.key) return 1
        if (!b.key) return -1
        const byCreated = agentCreatedAtMs(a.key) - agentCreatedAtMs(b.key)
        if (byCreated !== 0) return byCreated
        return a.label.localeCompare(b.label, 'zh') || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
    })
    return sorted
})

// 各 tab 的行菜单配置：
// - 对话：置顶/取消置顶仅普通会话有效（后端 pin 只作用于普通列表）
// - 归档仅对话 tab 的普通会话可用：任务会话（计划 tab）不支持归档
// - 已归档行（归档 tab 全部 + 计划 tab 中已归档项）显示取消归档
// - 回收站行：恢复/重命名/信息（删除/归档/置顶对软删会话无意义）；群行例外
//   不给重命名（改的是壳会话名，恢复后被群库名打回——改名走群 PATCH）
const getSessionMenuItems = (session: {
    pinned?: boolean
    archived?: boolean
    capabilities?: Partial<SessionCapabilities>
    deleteAction?: SessionDeleteActionMeta
}): SessionMenuItem[] => {
    const caps = getSessionCapabilities(session)
    if (sessionTab.value === 'trash') {
        const trashItems: SessionMenuItem[] = [
            { key: 'restore', label: t('sidebar.restore') },
        ]
        if (caps.rename !== false) {
            trashItems.push({ key: 'rename', label: t('sidebar.rename') })
        }
        if (caps.sessionInfo !== false) {
            trashItems.push({ key: 'info', label: t('sidebar.viewInfo') })
        }
        return trashItems
    }

    const items: SessionMenuItem[] = []
    if (caps.rename !== false) {
        items.push({
            key: 'rename',
            label: t('sidebar.rename'),
        })
    }

    if (currentTabDef.value?.pinnable) {
        items.push({
            key: session.pinned ? 'unpin' : 'pin',
            label: session.pinned ? t('sidebar.unpin') : t('sidebar.pin'),
        })
    }

    if (caps.sessionInfo !== false) {
        items.push({
            key: 'info',
            label: t('sidebar.viewInfo'),
        })
    }

    if (session.archived) {
        items.push({
            key: 'unarchive',
            label: t('sidebar.unarchive'),
        })
    } else if (currentTabDef.value?.archivable) {
        items.push({
            key: 'archive',
            label: t('sidebar.archive'),
        })
    }

    const deleteLabel = session.deleteAction?.label
        ? resolveLocalizedLabel(session.deleteAction.label, locale.value, '')
        : ''
    items.push({
        key: 'delete',
        label: deleteLabel || t('common.delete'),
        tone: 'danger',
    })
    return items
}

// 列表渲染模型：分组开 → 组头与行交错；关 → 纯行。
// 组头/行共用一个 v-for，行模板无需按两种视图复制
type SessionGroupItem = { kind: 'group', key: string, label: string, groupKey: string, ownerExtensionId?: string }
type SessionRowItem = {
    kind: 'session'
    key: string
    label: string
    pinned: boolean
    archived: boolean
    unread?:boolean
    referencedBy: number
    iconSvg?: string
    ownerExtensionId?: string
    capabilities?: Partial<SessionCapabilities>
    deleteAction?: SessionDeleteActionMeta
    menuItems: SessionMenuItem[]
}
type SessionListItem = SessionGroupItem | SessionRowItem
const toSessionItem = (session: DisplaySession): SessionRowItem => ({
    kind: 'session',
    key: session.key,
    label: session.label,
    pinned: session.pinned,
    archived: session.archived,
    unread:session.unread,
    referencedBy: session.referencedBy,
    iconSvg: sanitizeExtensionSvg(session.iconSvg),
    ownerExtensionId: session.ownerExtensionId,
    capabilities: session.capabilities,
    deleteAction: session.deleteAction,
    menuItems: getSessionMenuItems(session),
})

// 按 key 缓存已构建的行项：折叠/展开分组时只重排引用，不重跑 sanitizeExtensionSvg / getSessionMenuItems
const sessionItemsByKey = computed(() => {
    const map = new Map<string, SessionRowItem>()
    for (const session of displaySessions.value) {
        map.set(session.key, toSessionItem(session))
    }
    return map
})

// 单例 Teleport 会话行操作菜单（替代每行挂载 SessionActionMenu 实例与 ref setter 缓存）
const activeSessionMenuKey = ref<string | null>(null)
const sessionMenuAnchorEl = ref<HTMLElement | null>(null)
const sessionMenuScrollAnchorEl = ref<HTMLElement | null>(null)
const sessionMenuPoint = ref<{ x: number; y: number } | null>(null)
const sessionMenuPanelRef = ref<HTMLElement | null>(null)
const sessionMenuStyle = ref<Record<string, string>>({})
const activeSessionMenu = computed<SessionRowItem | null>(() =>
    activeSessionMenuKey.value ? (sessionItemsByKey.value.get(activeSessionMenuKey.value) ?? null) : null,
)

const updateSessionMenuPosition = () => {
    if (typeof window === 'undefined') return
    const margin = 8
    const panel = sessionMenuPanelRef.value
    const menuWidth = panel?.offsetWidth || 144
    const menuHeight = panel?.offsetHeight || 180

    let left = margin
    let top = margin

    if (sessionMenuPoint.value) {
        const { x, y } = sessionMenuPoint.value
        const spaceBelow = window.innerHeight - y
        const openUpward = spaceBelow < menuHeight + margin && y >= spaceBelow
        left = Math.max(margin, Math.min(x, window.innerWidth - menuWidth - margin))
        top = openUpward
            ? Math.max(margin, y - menuHeight)
            : Math.max(margin, Math.min(y, window.innerHeight - menuHeight - margin))
    } else if (sessionMenuAnchorEl.value) {
        const rect = sessionMenuAnchorEl.value.getBoundingClientRect()
        const spaceBelow = window.innerHeight - rect.bottom
        const spaceAbove = rect.top
        const openUpward = spaceBelow < menuHeight + margin && spaceAbove >= spaceBelow
        left = Math.max(margin, Math.min(rect.right - menuWidth, window.innerWidth - menuWidth - margin))
        top = openUpward
            ? Math.max(margin, rect.top - menuHeight - 4)
            : Math.max(margin, Math.min(rect.bottom + 4, window.innerHeight - menuHeight - margin))
    } else {
        return
    }

    sessionMenuStyle.value = {
        position: 'fixed',
        left: `${left}px`,
        top: `${top}px`,
    }
}

const closeSessionMenu = () => {
    activeSessionMenuKey.value = null
    sessionMenuAnchorEl.value = null
    sessionMenuScrollAnchorEl.value = null
    sessionMenuPoint.value = null
    sessionMenuStyle.value = {}
}

const toggleSessionMenu = (key: string, event: MouseEvent) => {
    event.stopPropagation()
    if (activeSessionMenuKey.value === key) {
        closeSessionMenu()
        return
    }
    sessionMenuPoint.value = null
    const triggerEl = (event.currentTarget as HTMLElement | null) ?? null
    sessionMenuAnchorEl.value = triggerEl
    sessionMenuScrollAnchorEl.value = triggerEl
    sessionMenuStyle.value = { position: 'fixed', visibility: 'hidden' }
    activeSessionMenuKey.value = key
    void nextTick(updateSessionMenuPosition)
}

const openSessionContextMenu = (key: string, event?: MouseEvent) => {
    const rowEl = (event?.currentTarget as HTMLElement | null) ?? null
    sessionMenuScrollAnchorEl.value = rowEl
    if (event && (event.clientX !== 0 || event.clientY !== 0)) {
        sessionMenuAnchorEl.value = null
        sessionMenuPoint.value = { x: event.clientX, y: event.clientY }
    } else {
        sessionMenuPoint.value = null
        sessionMenuAnchorEl.value = rowEl
    }
    sessionMenuStyle.value = { position: 'fixed', visibility: 'hidden' }
    activeSessionMenuKey.value = key
    void nextTick(updateSessionMenuPosition)
}

const onSessionMenuSelect = (actionKey: string, event: MouseEvent) => {
    event.stopPropagation()
    const target = activeSessionMenu.value
    closeSessionMenu()
    if (!target) return
    void handleSessionMenuSelect(target, actionKey)
}

const onSessionMenuViewportChange = (event: Event) => {
    if (!activeSessionMenuKey.value) return
    if (event.type === 'resize') {
        closeSessionMenu()
        return
    }
    const target = event.target
    if (target === document || target === window) {
        closeSessionMenu()
        return
    }
    if (
        target instanceof Node
        && target !== sessionMenuPanelRef.value
        && !sessionMenuPanelRef.value?.contains(target)
        && sessionMenuScrollAnchorEl.value
        && target.contains(sessionMenuScrollAnchorEl.value)
    ) {
        closeSessionMenu()
    }
}

useFloatingMenuDismiss(activeSessionMenu, closeSessionMenu, {
    isInside: (target) => Boolean(sessionMenuPanelRef.value?.contains(target) || sessionMenuAnchorEl.value?.contains(target)),
    onViewportChange: onSessionMenuViewportChange,
})

watch(activeSessionMenu, (menu) => {
    if (menu) return
    if (activeSessionMenuKey.value !== null) {
        closeSessionMenu()
    }
})

watch([sessionTab, isCollapsed, () => route.fullPath], () => {
    if (activeSessionMenuKey.value) closeSessionMenu()
})

// 组的展开/收起状态：按 tab 独立记忆互不干扰（仅会话内记忆，不持久化）
const collapsedGroups = ref<Record<string, Set<string>>>({
    chats: new Set(),
    archived: new Set(),
    trash: new Set(),
})
const toggleGroup = (key: string) => {
    const tab = sessionTab.value
    const next = new Set(collapsedGroups.value[tab] ?? [])
    if (next.has(key)) {
        next.delete(key)
    } else {
        next.add(key)
    }
    collapsedGroups.value = { ...collapsedGroups.value, [tab]: next }
}
// 当前 tab 下某组是否收起
const isGroupCollapsed = (key: string) => collapsedGroups.value[sessionTab.value]?.has(key) ?? false

const sessionListItems = computed<SessionListItem[]>(() => {
    const byKey = sessionItemsByKey.value
    if (!groupByAgent.value) {
        return [...byKey.values()]
    }
    const collapsed = collapsedGroups.value[sessionTab.value] ?? new Set<string>()
    const items: SessionListItem[] = []
    for (const group of sessionGroups.value) {
        const ownerExtensionId = group.sessions.find(s => s.ownerExtensionId)?.ownerExtensionId
        items.push({ kind: 'group', key: `group:${group.key}`, label: group.label, groupKey: group.key, ownerExtensionId })
        // 收起的组只保留组头，会话行不进列表
        if (collapsed.has(group.key)) continue
        for (const session of group.sessions) {
            const rowItem = byKey.get(session.key)
            if (rowItem) items.push(rowItem)
        }
    }
    return items
})

const closeSidebarDrawer = () => {
    closeSessionMenu()
    const drawer = document.getElementById('sidebar-drawer') as HTMLInputElement
    if (drawer) drawer.checked = false
}


let sessionSelectionSeq=0
const selectSession = async (key: string) => {
    const seq=++sessionSelectionSeq
    explicitUnreadSelection.value=undefined
    const gatewayKey=()=>JSON.stringify([gatewayEpoch.value,configStore.activeGatewayId,configStore.apiBaseUrl,configStore.token])
    const gateway=gatewayKey()
    const row=sessionsState.findSessionLocal(key)
    const replyId=row?.unread&&!row.deleted&&!row.hiddenFromListings&&!row.ownerDisabled?row.replyEntryId:undefined
    const stillCurrent=()=>seq===sessionSelectionSeq&&gateway===gatewayKey()
    if (!await useWorkspaceViewer().requestClose() || !stillCurrent()) return
    await router.push({ name: 'chat', params: { sessionkey: key } })
    if(!stillCurrent()||route.name!=='chat'||route.params.sessionkey!==key)return
    closeSidebarDrawer()
    if(replyId!==undefined&&Number.isSafeInteger(replyId)){
        explicitUnreadSelection.value={sessionId:key,entryId:replyId,gateway,routePath:route.fullPath,expiresAt:Date.now()+30_000}
    }
}

onBeforeUnmount(()=>{sessionSelectionSeq++})

const messageSearchOpen = ref(false)
const paletteMode = ref<PaletteMode>('messages')
const openingSearchHit = ref(false)
const searchOpeningError = ref('')
let searchModalVersion = 0
let searchSelectionController: AbortController | undefined
const openMessageSearch = (mode: PaletteMode = 'messages') => {
    if (openingSearchHit.value) return
    if (messageSearchOpen.value) { paletteMode.value = mode; return }
    paletteMode.value = mode
    searchModalVersion++
    searchOpeningError.value = ''
    messageSearchOpen.value = true
}
const closeMessageSearch = () => {
    searchModalVersion++
    searchSelectionController?.abort()
    searchSelectionController = undefined
    openingSearchHit.value = false
    messageSearchOpen.value = false
}
watch([gatewayEpoch, () => configStore.activeGatewayId, () => configStore.apiBaseUrl, () => configStore.token], closeMessageSearch)
function handlePaletteShortcut(event: KeyboardEvent) {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.altKey || event.shiftKey ||
        !(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 'k') return
    const target = event.target instanceof HTMLElement ? event.target : null
    if (target?.closest('.monaco-editor, [contenteditable="true"]')) return
    if (hasOpenNativeDialog() && !(messageSearchOpen.value && target?.closest('.search-dialog'))) return
    if (!messageSearchOpen.value && (activeModal.value || activeDrawer.value || activeTraceDrawer.value)) return
    event.preventDefault()
    openMessageSearch('commands')
}
onMounted(() => window.addEventListener('keydown', handlePaletteShortcut))
onBeforeUnmount(() => {
    window.removeEventListener('keydown', handlePaletteShortcut)
    closeMessageSearch()
})
const selectSearchHit = async (hit: SessionMessageHit) => {
    if (openingSearchHit.value) return
    openingSearchHit.value = true
    searchOpeningError.value = ''
    const version = searchModalVersion
    const controller = searchSelectionController = new AbortController()
    const gateway = JSON.stringify([gatewayEpoch.value, configStore.activeGatewayId, configStore.apiBaseUrl, configStore.token])
    const current = () => version === searchModalVersion && messageSearchOpen.value &&
        gateway === JSON.stringify([gatewayEpoch.value, configStore.activeGatewayId, configStore.apiBaseUrl, configStore.token])
    try {
        const row = await apiGet<SessionRow>(`/api/sessions/${encodeURIComponent(hit.sessionId)}/info`, true, controller.signal)
        if (!current()) return
        if (!row || row.deleted || row.hiddenFromListings || row.ownerDisabled) {
            searchOpeningError.value = t('chat.searchJumpUnavailable')
            return
        }
        if (!await useWorkspaceViewer().requestClose()) return
        if (!current()) return
        const failure = await router.push({ name: 'chat', params: { sessionkey: hit.sessionId },
            query: { entry: String(hit.entryId), searchJump: String(Date.now()) } })
        if (!current()) return
        if (failure) {
            searchOpeningError.value = t('chat.searchJumpUnavailable')
            return
        }
        closeMessageSearch()
        closeSidebarDrawer()
    } catch {
        if (current()) searchOpeningError.value = t('chat.searchJumpUnavailable')
    } finally {
        if (version === searchModalVersion) {
            searchSelectionController = undefined
            openingSearchHit.value = false
        }
    }
}
const createActionViews = computed(() => getExtensionViewsBySlot('create-action'))
const singleCreateAction = computed(() =>
    createActionViews.value.length === 1 ? createActionViews.value[0] : null,
)
const hasMultipleCreateActions = computed(() => createActionViews.value.length >= 2)

const createMenuOpen = ref(false)
const createGroupRef = ref<HTMLElement | null>(null)
const createMenuTriggerRef = ref<HTMLElement | null>(null)
const createMenuPanelRef = ref<HTMLElement | null>(null)
const createMenuStyle = ref<Record<string, string>>({})

const updateCreateMenuPosition = () => {
    const collapsedDesktop = isCollapsed.value && typeof window !== 'undefined' && window.innerWidth >= 1024
    const anchor = collapsedDesktop ? createMenuTriggerRef.value : (createGroupRef.value ?? createMenuTriggerRef.value)
    const rect = anchor?.getBoundingClientRect()
    if (!rect) return
    const margin = 8
    if (collapsedDesktop) {
        const top = Math.max(margin, Math.min(rect.top, window.innerHeight - 200))
        createMenuStyle.value = {
            position: 'fixed',
            left: `${rect.right + 8}px`,
            top: `${top}px`,
            minWidth: '184px',
            maxHeight: `${Math.max(160, window.innerHeight - top - margin)}px`,
        }
        return
    }
    const maxHeight = Math.max(160, Math.min(320, window.innerHeight - rect.bottom - margin * 2))
    createMenuStyle.value = {
        position: 'fixed',
        left: `${rect.left}px`,
        top: `${rect.bottom + 6}px`,
        width: `${Math.max(rect.width, 200)}px`,
        maxHeight: `${maxHeight}px`,
    }
}

const closeCreateMenu = () => {
    createMenuOpen.value = false
}

const toggleCreateMenu = () => {
    createMenuOpen.value = !createMenuOpen.value
    if (createMenuOpen.value) {
        void nextTick(updateCreateMenuPosition)
    }
}

useFloatingMenuDismiss(createMenuOpen, closeCreateMenu, {
    isInside: (target) => Boolean(createMenuTriggerRef.value?.contains(target) || createMenuPanelRef.value?.contains(target)),
    onViewportChange: updateCreateMenuPosition,
})

watch([isCollapsed, () => route.fullPath, hasMultipleCreateActions], () => {
    if (createMenuOpen.value) closeCreateMenu()
})

const handleCreateAction = async (entry: ExtensionUiManifestEntry) => {
    closeCreateMenu()
    closeSidebarDrawer()
    try {
        await invokeCreateActionView(entry)
    } catch (e: any) {
        toast.error(e?.message || String(e))
    }
}

const createNewSession = () => {
    // Navigate to new-session route
    router.push({ name: NEW_SESSION_ROUTE_NAME })
    closeSidebarDrawer()
}

// 分组组头「+」按钮：若该组归属扩展且该扩展声明了 create-action 视图，优先调起扩展新建入口；
// 否则为普通 agent 打开新对话页（?agent= 让 /new 预选该智能体）
const createSessionForAgent = (agentId: string, ownerExtensionId?: string) => {
    if (ownerExtensionId) {
        const action = getExtensionViewsBySlot('create-action').find(v => v.extensionId === ownerExtensionId)
        if (action) {
            void handleCreateAction(action)
            return
        }
    }
    router.push({ name: NEW_SESSION_ROUTE_NAME, query: { agent: agentId } })
    closeSidebarDrawer()
}

const handleDeleteSession = async (session: { key: string, label: string, deleteAction?: SessionDeleteActionMeta }) => {
    // 扩展可声明自定义删除确认文案（如解散群聊）；普通会话软删可从回收站恢复，无需确认打断
    if (session.deleteAction?.confirmMessage) {
        const msg = resolveLocalizedLabel(session.deleteAction.confirmMessage, locale.value, '')
        if (msg && !await confirm(msg)) {
            return
        }
    }
    const result = await sessionsState.deleteSession(session.key)
    if (result?.deleted && chatState.sessionKey === session.key) {
        router.push({ name: 'home' })
    }
}

// 归档/取消归档后：若归档的是当前会话，回首页；若在归档 tab 取消归档，会话自动搬回对话/计划桶
const handleArchiveSession = async (session: { key: string, label: string }) => {
    await sessionsState.archiveSession(session.key)

    if (chatState.sessionKey === session.key) {
        router.push({ name: 'home' })
    }
}

const handleUnarchiveSession = async (session: { key: string, label: string }) => {
    await sessionsState.unarchiveSession(session.key)
}

// 恢复回收站会话（本地搬回原桶；归档过再删的恢复后回归档桶）
const handleRestoreSession = async (session: { key: string, label: string }) => {
    await sessionsState.restoreSession(session.key)
    toast.success(t('sidebar.restoreSuccess', { key: session.label }))
}

// 清空回收站：确认后物理清理全部软删会话；不保证全清——busy agent 整体跳过、
// 被活会话引用的死树保留（防断链）。purge 后已重拉列表，以剩余数量为准提示
const isPurging = ref(false)
const handlePurgeDeleted = async () => {
    // 确认框用全量 total：当前页行数有 pageSize 上界，软删超页时少报（与 purge 后
    // 的 remaining 同一口径）
    const count = sessionsState.deletedSessionsResult?.total ?? displaySessions.value.length
    if (!await confirm(t('sidebar.emptyTrashConfirm', { count }))) {
        return
    }

    isPurging.value = true
    try {
        const results = await sessionsState.purgeDeleted()
        const purged = results.reduce((sum, r) => sum + (r.deletedConversations || 0), 0)
        const remaining = sessionsState.deletedSessionsResult?.total
            ?? sessionsState.deletedSessionsResult?.sessions?.length ?? 0
        const skippedBusy = results.filter(r => r.skipped === 'busy').map(r => r.agentId)
        // 版本门卫跳过：会话未清理但原因不是被引用保留，单独分档避免误导（
        // no-database 的 agent 无会话，不可能贡献剩余，无需分档）
        const skippedVersion = results.filter(r => r.skipped === 'schema-version').map(r => r.agentId)

        if (remaining === 0) {
            toast.success(t('sidebar.purgeSuccess'))
        } else if (skippedBusy.length > 0) {
            toast.warning(t('sidebar.purgePartialBusy', { purged, count: remaining, agents: skippedBusy.join(', ') }))
        } else if (skippedVersion.length > 0) {
            toast.warning(t('sidebar.purgePartialVersion', { count: remaining, agents: skippedVersion.join(', ') }))
        } else {
            toast.info(t('sidebar.purgePartial', { purged, count: remaining }))
        }
    } finally {
        isPurging.value = false
    }
}

const startRename = async (session: { key: string, label: string }) => {
    renamingKey.value = session.key
    renameText.value = session.label
    renameOriginal.value = session.label
    await nextTick()
    renameInputRef.value?.focus()
    renameInputRef.value?.select()
}

const cancelRename = () => {
    renamingKey.value = null
    renameText.value = ''
    renameOriginal.value = ''
}

const confirmRename = async () => {
    const key = renamingKey.value
    if (!key) return

    const next = renameText.value.trim()
    const original = renameOriginal.value.trim()
    cancelRename()
    // 空值或未变化时不发请求
    if (!next || next === original) return

    try {
        await sessionsState.patchSession(key, { label: next })
    } catch {
        // patchSession 内部已记录错误
    }
}

let infoVersion = 0
let infoController: AbortController | undefined
const closeSessionInfo = () => {
    infoVersion++
    infoController?.abort()
    infoController = undefined
    infoModalOpen.value = false
    infoLoading.value = false
    infoSession.value = null
}
watch([gatewayEpoch, () => configStore.activeGatewayId, () => configStore.apiBaseUrl, () => configStore.token], closeSessionInfo, { flush: 'sync' })
onBeforeUnmount(closeSessionInfo)
const openSessionInfo = async (session: { key: string, label: string }) => {
    closeSessionInfo()
    const version = infoVersion
    const controller = infoController = new AbortController()
    infoModalOpen.value = true
    infoLoading.value = true
    try {
        // This is a modal-only read; no stale response can upsert another gateway's session rows.
        const detail = await apiGet<SessionRow>(`/api/sessions/${encodeURIComponent(session.key)}/info`, true, controller.signal)
        if (version === infoVersion) infoSession.value = detail ?? null
    } catch {
        if (version === infoVersion) infoSession.value = null
    } finally {
        if (version === infoVersion) {
            infoController = undefined
            infoLoading.value = false
        }
    }
}
const handleSessionMenuSelect = async (session: { key: string, label: string, deleteAction?: SessionDeleteActionMeta }, action: string) => {
    if (action === 'rename') {
        await startRename(session)
        return
    }

    if (action === 'pin') {
        await sessionsState.pinSession(session.key)
        return
    }

    if (action === 'unpin') {
        await sessionsState.unpinSession(session.key)
        return
    }

    if (action === 'info') {
        await openSessionInfo(session)
        return
    }

    if (action === 'archive') {
        await handleArchiveSession(session)
        return
    }

    if (action === 'unarchive') {
        await handleUnarchiveSession(session)
        return
    }

    if (action === 'restore') {
        await handleRestoreSession(session)
        return
    }

    if (action === 'delete') {
        await handleDeleteSession(session)
    }
}

const sidebarPageViews = computed(() => getExtensionViewsBySlot('sidebar-page'))
const sidebarSectionViews = computed(() => getExtensionViewsBySlot('sidebar-section'))
const sidebarSectionViewProps = computed(() => {
    const q: Record<string, string> = {}
    for (const [k, v] of Object.entries(route.query)) {
        if (typeof v === 'string') q[k] = v
        else if (Array.isArray(v) && typeof v[0] === 'string') q[k] = v[0]
    }
    return {
        collapsed: isCollapsed.value,
        routePath: route.path,
        routeQuery: q,
        closeSidebar: closeSidebarDrawer,
    }
})

const isItemActive = (item: NavItem) => {
    if (item.route === 'home') {
        return route.name === NEW_SESSION_ROUTE_NAME
    }
    if (item.route === route.name) {
        if (item.query && Object.keys(item.query).length > 0) {
            return Object.keys(item.query).every((k) => route.query[k] === item.query![k])
        }
        return true
    }
    return false
}

const activeHiddenSidebarPage = computed(() => {
    if (route.name !== 'chat' || typeof route.params.sessionkey !== 'string') return undefined
    return hiddenSessionSidebarPage(sessionsState.findSessionLocal(route.params.sessionkey), sidebarPageViews.value)
})
const isExtPageActive = (entry: ExtensionUiManifestEntry) =>
    (route.name === 'extension-view' && route.params.extId === entry.extensionId && route.params.viewId === entry.id) ||
    (activeHiddenSidebarPage.value?.extensionId === entry.extensionId && activeHiddenSidebarPage.value?.id === entry.id)

const handleNavClick = (item: NavItem) => {
    if (item.route) {
        router.push({ name: item.route, query: item.query })
        closeSidebarDrawer()
    }
}

// Fast redirects are only eligible after a real entry-page visit in the current
// connection. A disconnect/account change invalidates them so the extension can revalidate.
const redirectScopes = new Map<string, number>()
function resolveEntryChatRoute(entry: ExtensionUiManifestEntry) {
    if (!isExtensionViewActive(entry)) return undefined
    const mod = getLoadedViewModule(entry)
    if (!mod?.resolveNavigation) return undefined
    try {
        const target = mod.resolveNavigation(createHostContext(entry.extensionId))
        const resolved = target ? router.resolve(target) : undefined
        return resolved?.name === 'chat' && typeof resolved.params.sessionkey === 'string' ? resolved : undefined
    } catch {
        // The entry page remains the authoritative initializer.
        return undefined
    }
}
watch(() => [isConnected.value, gatewayEpoch.value, configStore.activeGatewayId, configStore.apiBaseUrl, configStore.token],
    () => redirectScopes.clear(), { flush: 'sync' })
watch(() => [route.name, route.params.extId, route.params.viewId, route.params.sessionkey] as const,
    (next, previous) => {
        if (!isConnected.value || previous[0] !== 'extension-view' || next[0] !== 'chat'
            || typeof previous[1] !== 'string' || typeof previous[2] !== 'string' || typeof next[3] !== 'string') return
        const entry = sidebarPageViews.value.find(view => view.extensionId === previous[1] && view.id === previous[2])
        // Leaving an entry for an unrelated conversation while its initializer
        // is still loading (especially after reconnect) is not a validated redirect.
        if (entry && resolveEntryChatRoute(entry)?.params.sessionkey === next[3]) {
            redirectScopes.set(JSON.stringify([entry.extensionId, entry.id]), getExtensionScopeEpoch(entry.extensionId))
        }
    }, { flush: 'sync' })

const handleExtPageClick = (entry: ExtensionUiManifestEntry) => {
    const key = JSON.stringify([entry.extensionId, entry.id])
    if (isConnected.value && redirectScopes.get(key) === getExtensionScopeEpoch(entry.extensionId)) {
        const resolved = resolveEntryChatRoute(entry)
        if (resolved && typeof resolved.params.sessionkey === 'string') {
            const row = sessionsState.findSessionLocal(resolved.params.sessionkey)
            const page = hiddenSessionSidebarPage(row, sidebarPageViews.value)
            if (page?.id === entry.id && page.extensionId === entry.extensionId) {
                void router.push(resolved)
                closeSidebarDrawer()
                return
            }
        }
    }
    void router.push({ name: 'extension-view', params: { extId: entry.extensionId, viewId: entry.id } })
    closeSidebarDrawer()
}

const navigationEntries = computed<SidebarNavigationEntry[]>(() => [
    ...SIDEBAR_ITEMS.map(item => ({
        id: 'nav:' + item.route,
        label: t(item.label),
        icon: item.icon,
        extension: false,
        active: isItemActive(item),
        open: () => handleNavClick(item),
    })),
    ...sidebarPageViews.value.map(entry => ({
        id: 'ext:' + encodeURIComponent(entry.extensionId) + ':' + encodeURIComponent(entry.id),
        label: resolveLocalizedLabel(entry.label, locale.value, entry.id),
        icon: FolderIcon,
        iconSvg: entry.iconSvg,
        extension: true,
        active: isExtPageActive(entry),
        open: () => { if (isExtensionViewActive(entry)) handleExtPageClick(entry) },
    })),
])

// Command palette only exposes existing, explicit client UI actions.
type PaletteAction = PaletteItem & { navigate?: boolean; run: () => unknown }
const workspacePanel = useWorkspacePanel()
const commandActions = computed<PaletteAction[]>(() => {
    const local = (id: string, label: string, run: () => unknown, keywords: string, navigate = false, icon?: PaletteItem['icon']): PaletteAction =>
        ({ id, label, keywords, navigate, run, icon })
    const actions: PaletteAction[] = [
        local('new', t('sidebar.newChat'), createNewSession, 'new chat session 新建 会话', true, PlusIcon),
        ...SIDEBAR_ITEMS.map(item => local('nav:' + item.route, t(item.label), () => handleNavClick(item), item.route, true, item.icon)),
        local('settings', t('common.settings'), () => { void router.push({ name: 'settings' }); closeSidebarDrawer() }, 'settings preferences', true, Cog6ToothIcon),
        local('theme', t(configStore.isDark ? 'sidebar.commandLightTheme' : 'sidebar.commandDarkTheme'), () => configStore.toggleTheme(), 'theme dark light appearance 主题', false, configStore.isDark ? SunIcon : MoonIcon),
    ]
    const extension = (entry: ExtensionUiManifestEntry, run: () => unknown, navigate: boolean) => {
        if (!isExtensionViewActive(entry)) return
        actions.push({
            id: `ext:${entry.slot}:${entry.extensionId}:${entry.id}:${entry.hash ?? ''}`,
            label: resolveLocalizedLabel(entry.label, locale.value, entry.id),
            detail: entry.extensionName,
            keywords: entry.extensionId,
            icon: PuzzlePieceIcon,
            navigate,
            run: () => { if (isExtensionViewActive(entry)) return run() },
        })
    }
    for (const entry of getExtensionViewsBySlot('sidebar-page')) extension(entry, () => handleExtPageClick(entry), true)
    for (const entry of createActionViews.value) extension(entry, () => { closeSidebarDrawer(); return invokeCreateActionView(entry) }, true)
    if ((route.name === 'chat' || route.name === NEW_SESSION_ROUTE_NAME) &&
        chatState.agentsSelectedId && getSessionCapabilities(chatState.currentSession).workspace) {
        actions.push(local('workspace:toggle', t(workspacePanel.isOpen.value ? 'sidebar.commandHideWorkspace' : 'sidebar.commandShowWorkspace'),
            () => { workspacePanel.toggle(); closeSidebarDrawer() }, 'workspace panel Ctrl+B 工作区', false, FolderOpenIcon))
        const tab = (id: WorkspacePanelTab) => { workspacePanel.setTab(id); workspacePanel.open(); closeSidebarDrawer() }
        for (const [id, key, icon] of [['files', 'workspace.tabFiles', FolderOpenIcon], ['git', 'workspace.tabGit', CodeBracketIcon], ['agent', 'workspace.tabAgent', UserCircleIcon]] as const) {
            actions.push(local('workspace:' + id, t('sidebar.commandOpenWorkspaceTab', { tab: t(key) }), () => tab(id), id + ' workspace', false, icon))
        }
        for (const entry of getExtensionViewsBySlot('workspace-tab', {
            sessionOwner: chatState.currentSession?.ownerExtensionId,
            sessionCategory: chatState.currentSession?.sessionCategory,
        })) extension(entry, () => tab(makeExtensionWorkspaceTabId(entry.extensionId, entry.id)), false)
    }
    return actions
})
const paletteContext = () => JSON.stringify([gatewayEpoch.value, configStore.activeGatewayId, configStore.apiBaseUrl,
    configStore.token, route.fullPath, chatState.sessionKey, chatState.agentsSelectedId])
async function selectPaletteCommand(id: string) {
    if (openingSearchHit.value || paletteMode.value !== 'commands') return
    const selected = commandActions.value.find(action => action.id === id)
    if (!selected) return
    const context = paletteContext(), version = searchModalVersion
    openingSearchHit.value = true
    searchOpeningError.value = ''
    const current = () => version === searchModalVersion && messageSearchOpen.value &&
        paletteMode.value === 'commands' && context === paletteContext()
    try {
        if (selected.navigate && !await useWorkspaceViewer().requestClose()) return
        if (!current()) return
        const action = commandActions.value.find(item => item.id === id)
        if (!action) { searchOpeningError.value = t('sidebar.commandUnavailable'); return }
        closeMessageSearch()
        const closedVersion = searchModalVersion
        // Remove the native search dialog before an extension opens its own modal.
        await nextTick()
        if (closedVersion !== searchModalVersion || context !== paletteContext()) return
        const live = commandActions.value.find(item => item.id === id)
        if (!live) { toast.warning(t('sidebar.commandUnavailable')); return }
        await live.run()
    } catch {
        if (current()) searchOpeningError.value = t('sidebar.commandFailed')
        else if (context === paletteContext()) toast.error(t('sidebar.commandFailed'))
    } finally {
        if (version === searchModalVersion) openingSearchHit.value = false
    }
}
</script>

<template>
    <div class="flex flex-col h-full bg-[var(--app-sidebar-bg)] dark:border-r dark:border-base-300 pt-[env(safe-area-inset-top)]">
        <!-- Header -->
        <div class="shrink-0 px-5 py-3 flex items-center justify-between"
            :class="isCollapsed && 'lg:flex-col lg:items-center lg:gap-2 lg:px-0'"
            :data-tauri-drag-region="isDesktopTauri ? 'deep' : undefined">
            <div class="flex items-center gap-2">
                <img src="/icon.svg" alt="SeedCode" class="h-7 w-7" />
                <span class="text-lg font-bold tracking-tight" :class="isCollapsed && 'lg:hidden'">SeedCode</span>
            </div>
            <div class="flex gap-1">
                <!-- 收起/展开（桌面端，仅图标） -->
                <button @click="toggleCollapsed"
                    class="btn btn-ghost btn-circle btn-sm hover:bg-base-300 hidden lg:inline-flex"
                    :title="isCollapsed ? $t('sidebar.expand') : $t('sidebar.collapse')"
                    :aria-label="isCollapsed ? $t('sidebar.expand') : $t('sidebar.collapse')">
                    <SidebarToggleIcon side="left" :open="!isCollapsed" class="h-5 w-5" />
                </button>
            </div>
        </div>

        <!-- New Chat + 动态扩展 create-action 按钮（0个=单全宽；1个=展开并排/折叠纵排；2+个=组合下拉/折叠右侧浮层） -->
        <div ref="createGroupRef"
            class="shrink-0 px-4 flex gap-2"
            :class="isCollapsed && 'lg:flex-col lg:items-center lg:px-0 lg:gap-2'">
            <!-- 0 或 1 个扩展 create-action -->
            <template v-if="!hasMultipleCreateActions">
                <button type="button" @click="createNewSession"
                    :class="isCollapsed && 'lg:w-9 lg:h-9 lg:p-0 lg:flex-none'"
                    class="btn btn-primary btn-sm gap-2 shadow-md hover:shadow-lg transition-shadow rounded-xl flex-1 min-w-0"
                    :title="$t('sidebar.newChat')"
                    :aria-label="$t('sidebar.newChat')">
                    <PlusIcon class="h-5 w-5 shrink-0" />
                    <span class="font-medium truncate" :class="isCollapsed && 'lg:hidden'">{{ $t('sidebar.newChat') }}</span>
                </button>
                <button v-if="singleCreateAction" type="button"
                    @click="handleCreateAction(singleCreateAction)"
                    :class="isCollapsed && 'lg:w-9 lg:h-9 lg:p-0 lg:flex-none'"
                    class="btn btn-primary btn-sm gap-2 shadow-md hover:shadow-lg transition-shadow rounded-xl flex-1 min-w-0"
                    :title="resolveLocalizedLabel(singleCreateAction.label, configStore.language || 'zh-CN', singleCreateAction.id)"
                    :aria-label="resolveLocalizedLabel(singleCreateAction.label, configStore.language || 'zh-CN', singleCreateAction.id)">
                    <span v-if="singleCreateAction.iconSvg" class="h-5 w-5 shrink-0 inline-flex items-center justify-center [&>svg]:w-5 [&>svg]:h-5" v-html="singleCreateAction.iconSvg"></span>
                    <SparklesIcon v-else class="h-5 w-5 shrink-0" />
                    <span class="font-medium truncate" :class="isCollapsed && 'lg:hidden'">{{ resolveLocalizedLabel(singleCreateAction.label, configStore.language || 'zh-CN', singleCreateAction.id) }}</span>
                </button>
            </template>

            <!-- 2+ 个扩展 create-action：展开态为组合分段主按钮，折叠态为纵排 [新对话] + [更多新建浮层] -->
            <div v-else
                class="flex flex-1 min-w-0 shadow-md hover:shadow-lg transition-shadow rounded-xl"
                :class="isCollapsed && 'lg:flex-col lg:items-center lg:gap-2 lg:flex-none lg:shadow-none lg:hover:shadow-none'">
                <button type="button" @click="createNewSession"
                    :class="isCollapsed && 'lg:w-9 lg:h-9 lg:p-0 lg:flex-none lg:rounded-xl lg:border-r-0 lg:shadow-md'"
                    class="btn btn-primary btn-sm gap-2 rounded-l-xl rounded-r-none border-r border-primary-content/20 flex-1 min-w-0 shadow-none"
                    :title="$t('sidebar.newChat')"
                    :aria-label="$t('sidebar.newChat')">
                    <PlusIcon class="h-5 w-5 shrink-0" />
                    <span class="font-medium truncate" :class="isCollapsed && 'lg:hidden'">{{ $t('sidebar.newChat') }}</span>
                </button>
                <button ref="createMenuTriggerRef" type="button" @click.stop="toggleCreateMenu"
                    :class="isCollapsed && 'lg:w-9 lg:h-9 lg:p-0 lg:flex-none lg:rounded-xl lg:shadow-md'"
                    class="btn btn-primary btn-sm px-2.5 rounded-r-xl rounded-l-none shrink-0 shadow-none"
                    :title="$t('sidebar.moreCreateActions')"
                    :aria-label="$t('sidebar.moreCreateActions')"
                    :aria-expanded="createMenuOpen">
                    <ChevronDownIcon class="h-4 w-4 shrink-0 transition-transform"
                        :class="[
                            createMenuOpen ? 'rotate-180' : '',
                            isCollapsed ? (createMenuOpen ? 'lg:rotate-90' : 'lg:-rotate-90') : '',
                        ]" />
                </button>
            </div>
        </div>

        <SessionMessageSearch v-if="messageSearchOpen" v-model:mode="paletteMode" :commands="commandActions" :agents="agentsState.agentsList" :opening="openingSearchHit" :opening-error="searchOpeningError" @close="closeMessageSearch" @select="selectSearchHit" @command="selectPaletteCommand" />
        <Teleport to="body">
            <div v-if="createMenuOpen && hasMultipleCreateActions"
                ref="createMenuPanelRef"
                :style="createMenuStyle"
                role="menu"
                class="z-[160] rounded-xl border border-base-300 bg-base-100 p-1.5 shadow-xl overflow-y-auto">
                <button v-for="action in createActionViews" :key="`${action.extensionId}:${action.id}`"
                    type="button" role="menuitem"
                    @click="handleCreateAction(action)"
                    class="flex items-center gap-2.5 w-full px-3 py-2 rounded-lg text-sm font-medium text-base-content hover:bg-base-200 transition-colors cursor-pointer text-left">
                    <span v-if="action.iconSvg" class="h-4 w-4 shrink-0 text-primary inline-flex items-center justify-center [&>svg]:w-4 [&>svg]:h-4" v-html="action.iconSvg"></span>
                    <SparklesIcon v-else class="h-4 w-4 shrink-0 text-primary" />
                    <span class="truncate">{{ resolveLocalizedLabel(action.label, configStore.language || 'zh-CN', action.id) }}</span>
                </button>
            </div>
        </Teleport>

        <!-- Divider -->
        <div class="shrink-0 px-4 py-3">
            <div class="border-t border-base-300"></div>
        </div>


        <!-- Navigation + extension sections share a height budget to preserve the conversation list. -->
        <div class="shrink-0 flex flex-col max-h-[55vh] min-h-0">
            <SidebarNavigation :entries="navigationEntries" :collapsed="isCollapsed" />

            <!-- 动态扩展侧栏分组（sidebar-section 插槽：主导航与会话区之间，高度受限防挤占会话区） -->
            <template v-if="sidebarSectionViews.length > 0">
                <div class="sidebar-scroll min-h-0 px-3 pt-3 pb-2 max-h-[36vh] overflow-y-auto flex flex-col gap-2"
                    :class="isCollapsed && 'lg:px-0 lg:items-center'">
                    <ExtensionViewHost
                        v-for="sec in sidebarSectionViews"
                        :key="`${sec.extensionId}:${sec.id}:${sec.hash ?? ''}`"
                        :entry="sec"
                        :view-props="sidebarSectionViewProps"
                        :class="isCollapsed ? 'lg:w-auto w-full' : 'w-full'"
                    />
                </div>
            </template>
        </div>

        <!-- 保留未启用扩展侧栏分组时的原导航分隔线 -->
        <div v-if="sidebarSectionViews.length === 0" class="shrink-0 px-4 py-2">
            <div class="border-t border-base-300"></div>
        </div>

        <!-- Session Tabs: 核心桶 + 扩展声明式桶（胶囊分段控件）+ 分组开关 -->
        <div class="sidebar-scroll shrink-0 px-3 pt-2 pb-1 flex items-center gap-1 overflow-y-hidden" :class="isCollapsed && 'lg:hidden'">
            <div role="tablist" class="flex flex-1 min-w-0 items-center gap-0.5 rounded-full bg-base-300 p-1">
                <button v-for="tab in sessionTabs" :key="tab.key" role="tab" type="button"
                    class="flex flex-1 min-w-0 items-center justify-center rounded-full px-1 py-1 text-xs font-medium whitespace-nowrap cursor-pointer border transition-all duration-200"
                    :class="sessionTab === tab.key
                        ? 'bg-base-100 border-base-300 shadow-sm text-base-content'
                        : 'border-transparent text-base-content/55 hover:text-base-content'"
                    :aria-selected="sessionTab === tab.key"
                    :title="tab.label"
                    @click="switchSessionTab(tab.key)">
                    <span class="truncate">{{ tab.label }}</span>
                </button>
            </div>
            <button type="button" @click="toggleGroupByAgent"
                class="flex w-8 shrink-0 items-center justify-center rounded-full py-1 cursor-pointer border transition-all duration-200"
                :class="groupByAgent
                    ? 'bg-primary/10 border-primary/20 text-primary'
                    : 'border-transparent text-base-content/55 hover:text-base-content hover:bg-base-300/60'"
                :aria-pressed="groupByAgent" :title="$t('sidebar.group')" :aria-label="$t('sidebar.group')">
                <HashtagIcon class="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            </button>
        </div>

        <!-- Conversations List - scrollable -->
        <div class="sidebar-scroll flex-1 overflow-y-auto px-3 pb-4 min-h-0" :class="isCollapsed && 'lg:hidden'">
            <!-- 回收站：清空按钮（仅回收站 tab 显示，整行带边框） -->
            <div v-if="sessionTab === 'trash' && displaySessions.length > 0 && !tabLoading"
                class="pb-2">
                <button type="button" :disabled="isPurging"
                    class="btn btn-sm btn-block btn-outline btn-error gap-1.5 rounded-xl font-medium"
                    @click="handlePurgeDeleted">
                    <TrashIcon class="h-4 w-4" />
                    <span>{{ isPurging ? $t('sidebar.purging') : $t('sidebar.emptyTrash') }}</span>
                </button>
            </div>
            <!-- Loading state: 当前 tab 首次懒加载在途 -->
            <div v-if="tabLoading"
                class="flex items-center justify-center py-4">
                <span class="loading loading-spinner loading-sm"></span>
            </div>
            <!-- Empty state -->
            <div v-else-if="!displaySessions || displaySessions.length === 0"
                class="text-center py-4 text-base-content/50 text-sm">
                {{ currentTabDef?.emptyLabel || $t('sidebar.noSessions') }}
            </div>
            <!-- Sessions list: 分组开时组头与行交错，否则纯行 -->
            <div v-else class="space-y-1">
                <template v-for="session in sessionListItems" :key="session.key">
                    <!-- 分组头：agent 名（仅分组模式），点击展开/收起该组会话 -->
                    <div v-if="session.kind === 'group'" role="button" tabindex="0"
                        class="flex items-center gap-2 mt-2.5 mb-1 pl-2 py-1 cursor-pointer select-none transition-colors"
                        :title="session.label" :aria-expanded="!isGroupCollapsed(session.groupKey)"
                        @click="toggleGroup(session.groupKey)"
                        @keydown.enter.prevent="toggleGroup(session.groupKey)"
                        @keydown.space.prevent="toggleGroup(session.groupKey)">
                        <component :is="isGroupCollapsed(session.groupKey) ? FolderIcon : FolderOpenIcon"
                            class="h-4 w-4 shrink-0" aria-hidden="true" />
                        <span class="truncate flex-1 font-semibold text-sm  hover:text-base-content " :class="isGroupCollapsed(session.groupKey) ? 'text-base-content/90' : 'text-base-content/50'">{{ session.label }}</span>
                        <!-- 组头 +：为该 agent 新建对话（未分组无 agentId 不显示，
                             群行归 hub agent 组同样可建）；click/keydown 阻止冒泡，
                             避免顺带触发展开/收起 -->
                        <button v-if="session.groupKey" type="button"
                            class="btn btn-ghost btn-circle btn-xs w-8 shrink-0"
                            :title="$t('sidebar.newChatForAgent')" :aria-label="$t('sidebar.newChatForAgent')"
                            @click.stop="createSessionForAgent(session.groupKey, session.ownerExtensionId)"
                            @keydown.stop>
                            <PlusIcon class="h-3.5 w-3.5" />
                        </button>
                    </div>
                    <a v-else @click="selectSession(session.key)"
                        @contextmenu.prevent="openSessionContextMenu(session.key, $event)"
                        class="flex items-center gap-2 pl-3 py-1 rounded-xl cursor-pointer transition-colors group"
                        :class="activeSessionKey === session.key
                            ? 'bg-base-300  '
                            : 'hover:bg-base-300'">
                        <template v-if="session.pinned">
                            <span class="h-4 w-4 shrink-0 inline-flex items-center justify-center" :title="$t('sidebar.pin')" aria-hidden="true">📌</span>
                            <span class="sr-only">{{ $t('sidebar.pin') }}</span>
                        </template>
                        <input v-if="renamingKey === session.key" :ref="setRenameInput" v-model="renameText" type="text"
                            class="input input-xs input-bordered flex-1 min-w-0 h-6 rounded-lg" @click.stop @contextmenu.stop
                            @keydown.enter.prevent="confirmRename" @keydown.esc.prevent="cancelRename"
                            @blur="confirmRename" />
                        <template v-else>
                            <!-- 扩展会话图标标识（由服务端 session-detail 统一解析下发净化 SVG，零客户端硬编码） -->
                            <span v-if="session.iconSvg"
                                class="h-3.5 w-3.5 shrink-0 inline-flex items-center justify-center text-base-content/50 [&>svg]:w-3.5 [&>svg]:h-3.5"
                                aria-hidden="true" v-html="session.iconSvg" />
                            <span v-if="session.unread" class="size-2 rounded-full bg-primary shrink-0" :title="$t('sidebar.unreadReply')" :aria-label="$t('sidebar.unreadReply')" role="img" />
                            <span class="text-sm truncate flex-1"
                                :class="activeSessionKey === session.key ? 'font-semibold text-primary' : ''">{{
                                session.label }}</span>
                            <!-- 回收站：被 fork 链引用标记（清空时会被保留，tooltip 说明原因） -->
                            <span v-if="session.referencedBy > 0"
                                class="shrink-0 badge badge-ghost badge-sm gap-0.5 font-normal text-base-content/50"
                                :title="$t('sidebar.referencedTooltip', { count: session.referencedBy })">
                                {{ $t('sidebar.referencedBadge', { count: session.referencedBy }) }}
                            </span>
                            <button
                                type="button"
                                :aria-expanded="activeSessionMenuKey === session.key"
                                aria-haspopup="menu"
                                class="btn btn-ghost btn-sm min-h-0 h-6 w-8 shrink-0 px-1.5 rounded-full opacity-100 lg:opacity-0 lg:group-hover:opacity-100 transition-opacity hover:bg-base-300"
                                :title="$t('sidebar.more')"
                                :aria-label="$t('sidebar.more')"
                                @click="toggleSessionMenu(session.key, $event)">
                                <EllipsisVerticalIcon class="h-4 w-4" />
                            </button>
                        </template>
                    </a>
                </template>
            </div>
        </div>

        <!-- 网关账号区：当前网关名称+地址，点击弹出账号菜单（切换账号/添加服务器/设置）；
             菜单关闭时发 navigate，移动端在此收起抽屉 -->
        <GatewaySwitcher :collapsed="isCollapsed" @navigate="closeSidebarDrawer" @search="openMessageSearch" />
    </div>

    <Teleport to="body">
        <ul v-if="activeSessionMenu"
            ref="sessionMenuPanelRef"
            :style="sessionMenuStyle"
            role="menu"
            class="menu fixed p-2 shadow-xl bg-base-100 rounded-box w-36 border border-base-300 z-[160]"
            @click.stop>
            <li v-for="action in activeSessionMenu.menuItems" :key="action.key" role="none">
                <button type="button" class="rounded-lg" role="menuitem" :class="{
                    'text-error hover:bg-error/10': action.tone === 'danger',
                }" @click="onSessionMenuSelect(action.key, $event)">
                    {{ action.label }}
                </button>
            </li>
        </ul>
    </Teleport>

    <SessionInfoModal :open="infoModalOpen" :session="infoSession" :loading="infoLoading"
        @close="closeSessionInfo" />

</template>

<style scoped>
/* Custom scrollbar for dark theme */
:deep(.sidebar-scroll) {
    scrollbar-gutter: stable;
}

:deep(.sidebar-scroll)::-webkit-scrollbar {
    width: 6px;
}

:deep(.sidebar-scroll)::-webkit-scrollbar-track {
    background: transparent;
}

:deep(.sidebar-scroll)::-webkit-scrollbar-thumb {
    /* daisyUI 5 主题变量是 --color-base-*（旧版 --bc 已不存在） */
    background: color-mix(in oklab, var(--color-base-content) 20%, transparent);
    border-radius: 3px;
}

:deep(.sidebar-scroll)::-webkit-scrollbar-thumb:hover {
    background: color-mix(in oklab, var(--color-base-content) 30%, transparent);
}
</style>
