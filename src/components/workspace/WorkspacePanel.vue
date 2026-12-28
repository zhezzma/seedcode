<script setup lang="ts">
import { useAgentsState } from "../../composables/useAgentsState.ts"
/**
 * Workspace Panel 外壳：
 * - 提供 tab 切换 (Agent / Files / Git)，子组件用 :key=agentId 跨 agent 强制 remount
 * - 左侧 splitter 拖动调整宽度（240～600）；拖动时用本地 ref 实时刷新视觉，
 *   仅 mouseup 时一次性 persist 到 settings store，避免每像素一次 localStorage 写
 * - 刷新入口：桌面=面板右键菜单（刷新/新建）+ Files 空白左键 + 文件行菜单「刷新」
 *   （共用 useWorkspaceRefresh）；移动端 drawer 顶部保留 🔄/✕ 按钮（无悬浮窗口键，不重叠）
 * - Agent 切换时通过 ensureAgent 守护各 store 归属（条件 reset，同 agent 重挂不清 cache）
 *
 * 模板用单根 `<div class="contents">` 包裹 splitter + aside：Vue 3 多根 SFC 不会
 * fallthrough class 到子节点，外部传入的 `class="hidden lg:flex"` 会静默丢失。
 * `display:contents` 让 wrapper 不参与布局，splitter 与 aside 仍是父 flex 的 item。
 */
import { ref, watch, onUnmounted, computed } from 'vue'
import { useFloatingMenuDismiss } from '../../composables/useFloatingMenuDismiss'
import SidebarNavRow from '../SidebarNavRow.vue'
import { XMarkIcon, ArrowPathIcon, DocumentPlusIcon, FolderPlusIcon, ArrowUpOnSquareIcon, FolderIcon, CodeBracketIcon, PlusIcon, MinusIcon, ArrowUturnLeftIcon, CommandLineIcon, UserCircleIcon, Cog6ToothIcon, PuzzlePieceIcon, EllipsisHorizontalIcon } from '@heroicons/vue/24/outline'
import { useI18n } from 'vue-i18n'
import { useContextMenu, type ContextMenuItem } from '../../composables/useContextMenu'
import { useWorkspaceRefresh } from '../../composables/useWorkspaceRefresh'
import { isDesktopTauri } from '../../utils/environment'
import { runNewFileFlow, runNewDirFlow, runUploadFlow, openInTerminalAt, shouldShowLocalOpenItems } from '../../composables/useFileActions'
import { effectiveGatewayMode } from '../../composables/local-server'
import {
    useWorkspacePanel,
    PANEL_MIN_WIDTH,
    PANEL_MAX_WIDTH,
    isExtensionWorkspaceTab,
    makeExtensionWorkspaceTabId,
    type WorkspacePanelTab,
} from '../../composables/useWorkspacePanel'
import { useWorkspaceTree } from '../../composables/useWorkspaceTree'
import { useWorkspaceGit } from '../../composables/useWorkspaceGit'
import { useGitBulkActions } from '../../composables/useGitBulkActions'
import { useAgentFiles } from '../../composables/useAgentFiles'
import { useChatState } from '../../composables/useChatState'
import { useUiSettingsStore } from '../../stores/setting'
import { manifestError, manifestRefreshing } from '../../composables/extensions/extension-runtime'
import { getExtensionViewsBySlot, manifestLoaded } from '../../extensions/extension-registry'
import { sanitizeExtensionSvg } from '../../extensions/extension-guards'
import { resolveLocalizedLabel } from '../../extensions/types'
import WorkspaceTabFiles from './WorkspaceTabFiles.vue'
import WorkspaceTabGit from './WorkspaceTabGit.vue'
import WorkspaceTabSessionSettings from './WorkspaceTabSessionSettings.vue'
import AgentDetail from '../agents/AgentDetail.vue'
import ExtensionViewHost from '../extensions/ExtensionViewHost.vue'

const props = defineProps<{ agentId: string; mobile?: boolean }>()

const panel = useWorkspacePanel()
const tree = useWorkspaceTree()
const git = useWorkspaceGit()
const agentFiles = useAgentFiles()
const chatState = useChatState()
const settingsStore = useUiSettingsStore()

const currentSessionOwner = computed(() => chatState.currentSession?.ownerExtensionId)
const extensionTabs = computed(() =>
    getExtensionViewsBySlot('workspace-tab', { sessionOwner: currentSessionOwner.value, sessionCategory: chatState.currentSession?.sessionCategory }),
)
const extensionTabItems = computed(() => {
    const locale = settingsStore.language || 'zh-CN'
    return extensionTabs.value.map((entry) => ({
        entry,
        tabId: makeExtensionWorkspaceTabId(entry.extensionId, entry.id),
        label: resolveLocalizedLabel(entry.label, locale, entry.id),
        iconSvg: sanitizeExtensionSvg(entry.iconSvg),
    }))
})
const activeExtTab = computed(() =>
    extensionTabItems.value.find((item) => item.tabId === panel.activeTab.value)?.entry ?? null,
)
const extTabViewProps = computed(() => ({
    agentId: props.agentId,
    sessionKey: chatState.sessionKey || undefined,
    mobile: Boolean(props.mobile),
    active: panel.isOpen.value,
}))

watch(
    [extensionTabs, () => panel.activeTab.value, manifestLoaded, manifestRefreshing, manifestError, () => chatState.currentSession, () => panel.isOpen.value],
    ([, tab, loaded, refreshing, err, currentSession, isOpen]) => {
        if (props.mobile && !isOpen) return
        if (!loaded || refreshing || Boolean(err)) return
        if (chatState.sessionKey && !currentSession) return
        if ((tab === 'settings' && !chatState.sessionKey) || (isExtensionWorkspaceTab(tab) && !activeExtTab.value)) {
            panel.setTab('files')
        }
    },
    { immediate: true },
)

// ─── Agent 切换隔离 ──────────────────────────────────────────────
// 数据所有权显式化：三个 store 各自记录 currentAgentId，调用 ensureAgent(id) 在跨 agent 访问
// 时主动 reset，不依赖 watch immediate / 其它实例。——这是唯一的清理路径。
//
// setup 同步调用：在子组件（:key=agentId）创建之前完成，子组件 onMounted 看到的总是属于
// 当前 agent 的 cache。这覆盖了“panel 关闭期间切 agent 后重开”场景（watch 未在场不会触发）。
tree.ensureAgent(props.agentId)
const gitRoots=()=>{ const a=useAgentsState().agentsList.find(a=>a.id===props.agentId); return {main:a?.workspaceDir,gateway:[settingsStore.activeGatewayId,settingsStore.apiBaseUrl,settingsStore.token] as [string|undefined,string|undefined,string|undefined],extras:(a?.additionalDirectories??[]).map(d=>({id:d.id,name:d.name,path:d.path}))} }
git.ensureAgent(props.agentId,gitRoots())
watch(gitRoots, roots=>git.ensureAgent(props.agentId,roots), {flush:"sync"})
agentFiles.ensureAgent(props.agentId)

// agent 切换（panel 仍挂载）时走同一路径。flush:'pre' 让 ensureAgent 在子组件 :key 驱动的
// remount 之前完成，避免新组件 onMounted 拉的数据被随后的 reset 清掉。
watch(() => props.agentId, (id) => {
    tree.ensureAgent(id)
    git.ensureAgent(id,gitRoots())
    agentFiles.ensureAgent(id)
}, { flush: 'pre' })

// ─── splitter 拖动 ───────────────────────────────────────────────
// 拖动期间用 dragWidth 驱动 UI，避免每帧 persist 到 localStorage。
// dragWidth 为 null 表示未在拖动，使用 store 里的 width。
const isDragging = ref(false)
const dragWidth = ref<number | null>(null)
let dragStartX = 0
let dragStartWidth = 0

const effectiveWidth = computed(() => dragWidth.value ?? panel.width.value)

function clamp(w: number): number {
    return Math.max(PANEL_MIN_WIDTH, Math.min(PANEL_MAX_WIDTH, Math.round(w)))
}

function detachDragListeners() {
    document.removeEventListener('mousemove', onMouseMove)
    document.removeEventListener('mouseup', onMouseUp)
}

function onSplitterMouseDown(e: MouseEvent) {
    isDragging.value = true
    dragStartX = e.clientX
    dragStartWidth = panel.width.value
    dragWidth.value = dragStartWidth
    document.body.style.cursor = 'col-resize'
    document.addEventListener('mousemove', onMouseMove)
    document.addEventListener('mouseup', onMouseUp)
    e.preventDefault()
}
function onMouseMove(e: MouseEvent) {
    if (!isDragging.value) return
    // panel 在右侧：鼠标向左 → 宽度增加
    const delta = dragStartX - e.clientX
    dragWidth.value = clamp(dragStartWidth + delta)
}
function onMouseUp() {
    if (!isDragging.value) return
    isDragging.value = false
    detachDragListeners()
    document.body.style.cursor = ''
    if (dragWidth.value !== null) {
        // 仅在拖动结束时 persist 一次
        panel.setWidth(dragWidth.value)
        dragWidth.value = null
    }
}
function onSplitterDblClick() {
    panel.resetWidth()
    dragWidth.value = null
}

onUnmounted(() => {
    detachDragListeners()
    // 防 mid-drag 时面板被退出（Ctrl+B / agent 删除）造成全局鼠标塑形残留
    document.body.style.cursor = ''
})

// ─── 面板刷新（原顶部 🔄 按钮已删：与悬浮窗口键重叠）───
// 全量刷新逻辑抽到 useWorkspaceRefresh（面板右键菜单 / Files tab 空白左键 / 文件行菜单「刷新」共用）
const { isRefreshing, refreshAll } = useWorkspaceRefresh()

// ─── 面板右键菜单 ───
// 文件树行自带右键菜单（行 handler 已 preventDefault），这里用 defaultPrevented
// 区分：只响应面板空白处/git 行的右键，不覆盖行菜单。
// Files tab 下补充根目录新建 / 上传入口；Git tab 下补充暂存所有 / 取消所有暂存 / 丢弃所有
// —— 全面板只有空白菜单 + 文件行菜单两种。
const { t } = useI18n()
const ctxMenu = useContextMenu()

const moreTabButton = ref<HTMLButtonElement | null>(null)
const allTabs = computed(() => [
    { tabId: 'files' as WorkspacePanelTab, label: t('workspace.tabFiles'), icon: FolderIcon, iconSvg: null },
    { tabId: 'git' as WorkspacePanelTab, label: t('workspace.tabGit'), icon: CodeBracketIcon, iconSvg: null },
    { tabId: 'agent' as WorkspacePanelTab, label: t('workspace.tabAgent'), icon: UserCircleIcon, iconSvg: null },
    ...(chatState.sessionKey ? [{ tabId: 'settings' as WorkspacePanelTab, label: t('workspace.tabSessionSettings'), icon: Cog6ToothIcon, iconSvg: null }] : []),
    ...extensionTabItems.value.map(item => ({ ...item, icon: PuzzlePieceIcon })),
])
const pinnedTabs = computed(() => panel.pinnedTabs.value.flatMap(id => {
    const item = allTabs.value.find(tab => tab.tabId === id)
    return item ? [item] : []
}))
const menuEntries = computed(() => allTabs.value.map(item => ({
    id: item.tabId, label: item.label, icon: item.icon, iconSvg: item.iconSvg || undefined,
    extension: isExtensionWorkspaceTab(item.tabId), active: panel.activeTab.value === item.tabId,
    open: () => panel.setTab(item.tabId),
})))
const moreTabsOpen = ref(false)
const menuPanel = ref<HTMLElement | null>(null)
const menuStyle = ref<Record<string, string>>({})
function updateMenuPosition() {
    const rect = moreTabButton.value?.getBoundingClientRect()
    if (!rect) return
    const width = Math.min(280, window.innerWidth - 16)
    menuStyle.value = {
        left: Math.max(8, Math.min(rect.right - width, window.innerWidth - width - 8)) + 'px',
        top: rect.bottom + 6 + 'px', width: width + 'px',
        maxHeight: Math.max(48, window.innerHeight - rect.bottom - 14) + 'px',
    }
}
function closeMoreTabs() {
    const returnFocus = menuPanel.value?.contains(document.activeElement)
    moreTabsOpen.value = false
    if (returnFocus) moreTabButton.value?.focus()
}
function openMoreTabs() {
    if (moreTabsOpen.value) return closeMoreTabs()
    updateMenuPosition()
    moreTabsOpen.value = true
}
useFloatingMenuDismiss(moreTabsOpen, closeMoreTabs, {
    isInside: target => Boolean(moreTabButton.value?.contains(target) || menuPanel.value?.contains(target)),
    onViewportChange: updateMenuPosition,
})
watch([() => props.agentId, () => chatState.sessionKey, () => panel.isOpen.value], closeMoreTabs)

// Git tab 空白菜单的三个批量动作与 WorkspaceTabGit 分组头按钮共用同一实现
//（useGitBulkActions 内含 discard 的树缓存失效 / viewer 重载副作用同步）。
const gitBulk = useGitBulkActions({
    agentId: () => props.agentId,
    repo: () => panel.getRepoForAgent(props.agentId),
})

// 根目录新建/上传后局部精准刷新（对齐 WorkspaceTabFiles.onMutatedWorkspace）：
// 只重载受影响的父目录并通知 git，不再触发整树全量 refreshAll。
async function onMutatedWorkspaceRoot(parent: string) {
    await tree.loadPath(props.agentId, parent, { force: true })
    void git.refreshWorktreeState(props.agentId)
}

function onPanelContextMenu(e: MouseEvent) {
    // Agent tab 与扩展 tab 由各自视图内部处理右键菜单：
    // 自定义菜单里的刷新/文件/git 动作仅属于 files/git tab。
    if (props.mobile || e.defaultPrevented || (panel.activeTab.value !== 'files' && panel.activeTab.value !== 'git')) return
    e.preventDefault()
    const items: ContextMenuItem[] = [{
        label: t('common.refresh'),
        icon: ArrowPathIcon,
        action: () => refreshAll(props.agentId, () => props.agentId),
    }]
    if (panel.activeTab.value === 'files') {
        // 空白处即 workspace 根：终端直接开在根目录；root 未加载时禁用（无法拼绝对路径）。
        // 与文件行菜单同一 gating（buildFileMenuItems 的 showLocalOpen）：仅 Tauri 桌面 + local
        // 网关展示——remote/浏览器下 root 是远端机器的路径，开本地终端无意义且必然报错。
        const rootDir = tree.entriesAt('')?.root ?? null
        if (shouldShowLocalOpenItems(isDesktopTauri, effectiveGatewayMode())) {
            items.push({
                label: t('workspace.menu.openInTerminal'),
                icon: CommandLineIcon,
                disabled: !rootDir,
                action: () => openInTerminalAt(rootDir),
            })
        }
        items.push(
            {
                label: t('workspace.menu.newFile'),
                icon: DocumentPlusIcon,
                separator: true,
                action: () => runNewFileFlow({
                    agentId: props.agentId, scope: 'workspace', parentPath: '',
                    onMutated: onMutatedWorkspaceRoot,
                }),
            },
            {
                label: t('workspace.menu.newDir'),
                icon: FolderPlusIcon,
                action: () => runNewDirFlow({
                    agentId: props.agentId, scope: 'workspace', parentPath: '',
                    onMutated: onMutatedWorkspaceRoot,
                }),
            },
            {
                label: t('workspace.menu.upload'),
                icon: ArrowUpOnSquareIcon,
                action: () => runUploadFlow({
                    agentId: props.agentId, scope: 'workspace', parentPath: '',
                    onMutated: onMutatedWorkspaceRoot,
                }),
            },
        )
    } else if (panel.activeTab.value === 'git') {
        items.push(
            {
                label: t('workspace.git.stageAll'),
                icon: PlusIcon,
                separator: true,
                action: () => gitBulk.stageAll(),
            },
            {
                label: t('workspace.git.unstageAll'),
                icon: MinusIcon,
                action: () => gitBulk.unstageAll(),
            },
            {
                label: t('workspace.git.discardAll'),
                icon: ArrowUturnLeftIcon,
                danger: true,
                action: () => gitBulk.discardAll(),
            },
        )
    }
    ctxMenu.openAt(items, { x: e.clientX, y: e.clientY })
}
</script>

<template>
    <!-- 单根 contents wrapper：让外部 class（如 hidden lg:flex）能正确 fallthrough，
         同时不破坏父级 flex 布局——splitter 与 aside 仍直接是 flex item。
         移动端 (mobile=true) 在 daisyUI drawer-side 内嵌套：不需 splitter，宽度由 drawer 控制。 -->
    <div :class="mobile ? 'flex h-full w-full bg-[var(--app-sidebar-bg)]' : 'contents'">
        <!-- splitter：仅 PC 布局需要 -->
        <div v-if="!mobile" class="w-1 cursor-col-resize hover:bg-primary/40 transition-colors shrink-0"
            :class="{ 'bg-primary/40': isDragging }" @mousedown="onSplitterMouseDown" @dblclick="onSplitterDblClick" />

        <!-- panel -->
        <aside class="bg-[var(--app-sidebar-bg)] flex flex-col shrink-0 overflow-hidden"
            :class="mobile ? 'flex-1 w-full' : 'border-l border-base-300'"
            :style="mobile ? undefined : { width: effectiveWidth + 'px' }"
            @contextmenu="onPanelContextMenu">
            <!-- header: tabs（智能体/文件/git）。
                 桌面右侧留白给悬浮窗口键（deep 拖拽使头部空白可拖动窗口/双击最大化）；
                 移动端 drawer 保留刷新/关闭按钮 -->
            <div class="flex items-center justify-between gap-2.5 border-b border-base-300 px-2 py-2 shrink-0"
                :class="!mobile && isDesktopTauri && 'pr-[144px]'"
                :data-tauri-drag-region="isDesktopTauri ? 'deep' : undefined">
                <div class="tabs tabs-sm flex flex-1 min-w-0 flex-nowrap items-center justify-start gap-1 overflow-x-auto overflow-y-hidden" role="tablist" :aria-label="$t('workspace.workspace')" data-testid="workspace-pinned-tabs" style="scrollbar-width: none">
                    <button v-for="item in pinnedTabs" :key="item.tabId" type="button" role="tab"
                        class="tab tab-bordered flex-none flex-nowrap gap-1 whitespace-nowrap px-2"
                        :class="{ 'tab-active': panel.activeTab.value === item.tabId }"
                        :aria-selected="panel.activeTab.value === item.tabId" :title="item.label" :aria-label="item.label"
                        @click="panel.setTab(item.tabId)">
                        <span v-if="item.iconSvg" class="h-4 w-4 shrink-0 inline-flex items-center justify-center [&>svg]:w-4 [&>svg]:h-4" v-html="item.iconSvg"></span>
                        <component v-else :is="item.icon" class="h-4 w-4 shrink-0" />
                        <span>{{ item.label }}</span>
                    </button>
                </div>
                <button ref="moreTabButton" type="button" class="btn btn-ghost btn-circle btn-sm shrink-0"
                    :title="$t('workspace.moreTabs')" :aria-label="$t('workspace.moreTabs')" aria-haspopup="true" :aria-expanded="moreTabsOpen"
                    @click.stop="openMoreTabs">
                    <EllipsisHorizontalIcon class="h-5 w-5" />
                </button>
                <Teleport to="body">
                    <div v-if="moreTabsOpen" ref="menuPanel" role="region" :aria-label="$t('workspace.moreTabs')" @click.stop
                        :style="menuStyle" class="fixed z-[160] rounded-xl border border-base-300 bg-base-100 p-1.5 shadow-xl overflow-y-auto">
                        <SidebarNavRow v-for="entry in menuEntries" :key="entry.id" :entry="entry"
                            :pinned="panel.pinnedTabs.value.includes(entry.id)" @open="entry.open(); closeMoreTabs()" @toggle="panel.toggleTabPin(entry.id)" />
                    </div>
                </Teleport>
                <!-- 仅移动端：桌面端该位置被悬浮窗口键占用 -->
                <div v-if="mobile" class="flex items-center gap-2.5 shrink-0">
                    <button v-if="panel.activeTab.value === 'files' || panel.activeTab.value === 'git'"
                        class="btn btn-ghost btn-xs btn-circle" :title="$t('common.refresh')"
                        :disabled="isRefreshing" @click="refreshAll(props.agentId, () => props.agentId)">
                        <ArrowPathIcon class="h-4 w-4" :class="{ 'animate-spin': isRefreshing }" />
                    </button>
                    <button class="btn btn-ghost btn-xs btn-circle" :title="$t('common.close')" @click="panel.close()">
                        <XMarkIcon class="h-4 w-4" />
                    </button>
                </div>
            </div>

            <!-- content: tab 切换重新挂载组件，但数据在模块级单例中缓存，
                 子组件 onMounted 会检查缓存后决定是否重拉（spec §6.4 “不刷新”）。
                 不用 KeepAlive：避免跨 agent reset 后旧实例 reactivate 读到新 agent 数据交叉污染。
                 滑动管控下放到 tab 内部：history / agent-files 等顶底区需要在 tab 内加 sticky，
                 所以外层不能走 overflow-y-auto。 -->
            <div class="flex-1 min-h-0 overflow-hidden">
                <AgentDetail v-if="panel.activeTab.value === 'agent'" :key="'agent-' + agentId"
                    :agent-id="agentId" :show-header="false" :compact="true" @back="panel.setTab('files')"
                    @deleted="panel.setTab('files')" />
                <WorkspaceTabFiles v-else-if="panel.activeTab.value === 'files'" :key="'files-' + agentId"
                    :agent-id="agentId" />
                <WorkspaceTabGit v-else-if="panel.activeTab.value === 'git'" :key="'git-' + agentId" :agent-id="agentId" />
                <WorkspaceTabSessionSettings v-else-if="panel.activeTab.value === 'settings' && chatState.sessionKey" :key="chatState.sessionKey" :session-id="chatState.sessionKey" :agent-id="agentId" />
                <ExtensionViewHost
                    v-else-if="activeExtTab"
                    :key="`${activeExtTab.extensionId}:${activeExtTab.id}:${agentId}:${activeExtTab.hash ?? ''}`"
                    :entry="activeExtTab"
                    :view-props="extTabViewProps"
                    class="h-full w-full flex flex-col min-h-0"
                />
                <div v-else-if="manifestError" class="flex h-full items-center justify-center p-4">
                    <div class="alert alert-error text-xs py-2 px-3">
                        <span>{{ manifestError }}</span>
                    </div>
                </div>
                <div v-else class="flex h-full items-center justify-center">
                    <span class="loading loading-spinner loading-sm opacity-50"></span>
                </div>
            </div>
        </aside>
    </div>
</template>
