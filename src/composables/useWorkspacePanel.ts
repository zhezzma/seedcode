import { validRepoRef, type WorkspaceRepoRef } from "../utils/workspace-repo.ts"
/**
 * Workspace 面板的全局状态：开关、宽度、tab 选中、每个 agent 最近一次选中的仓库。
 *
 * 持久化通过 useUiSettingsStore，重启/刷新后状态保留。
 *
 * 实现说明（factory 模式）：
 * - 每次 useWorkspacePanel() 都创建新一组 computed，绑定到当前 active pinia。
 * - 这与 useToast / useChatInput 的"模块级 Object.assign"不同——后者不依赖 pinia
 *   的 reactive proxy，可以单例；本 composable 必须每次创建以避免跨 setActivePinia
 *   生命周期的依赖陷阱（旧 computed 仍跟踪旧 store 实例）。
 */
import { computed } from 'vue'
import {
    useUiSettingsStore,
    WORKSPACE_HISTORY_DEFAULT_HEIGHT,
    WORKSPACE_HISTORY_MIN_HEIGHT,
    WORKSPACE_AGENT_FILES_DEFAULT_HEIGHT,
    WORKSPACE_AGENT_FILES_MIN_HEIGHT,
    WORKSPACE_ADDITIONAL_DIRECTORIES_DEFAULT_HEIGHT,
    WORKSPACE_ADDITIONAL_DIRECTORIES_MIN_HEIGHT,
    type BuiltinWorkspacePanelTab,
    type ExtensionWorkspacePanelTab,
    type WorkspacePanelTab,
} from '../stores/setting.ts'

export type { BuiltinWorkspacePanelTab, ExtensionWorkspacePanelTab, WorkspacePanelTab }

const EXT_TAB_ID_RE = /^ext:[a-z0-9][a-z0-9_-]*:[^\0\s](?:[^\0]*[^\0\s])?$/

export function isExtensionWorkspaceTab(tab: string): tab is ExtensionWorkspacePanelTab {
    return EXT_TAB_ID_RE.test(tab)
}

export function makeExtensionWorkspaceTabId(extensionId: string, viewId: string): ExtensionWorkspacePanelTab {
    return `ext:${extensionId}:${viewId}`
}

export function isValidWorkspaceTab(tab: unknown): tab is WorkspacePanelTab {
    return tab === 'files' || tab === 'git' || tab === 'agent' || (typeof tab === 'string' && isExtensionWorkspaceTab(tab))
}

/** Keep the active tab visible without letting extensions crowd the panel header. */
export function partitionWorkspaceTabs<T extends { tabId: WorkspacePanelTab }>(
    tabs: readonly T[], active: WorkspacePanelTab, width: number,
): { visible: T[]; overflow: T[]; compact: boolean } {
    const available = width > 0 ? width : 240
    const minTab = 34
    const moreWidth = 32
    const gap = 2 // tabstrip gap-0.5
    // Agent settings are accessible from More, but never consume a default shortcut.
    // Extension tabs keep their declared manifest order; the host does not know extension IDs.
    const candidates = tabs.filter(item => item.tabId !== 'agent')
    const selected = tabs.find(item => item.tabId === active)
    if (selected?.tabId === 'agent') candidates.push(selected)
    const max = Math.min(5, candidates.length)
    const count = tabs.length === max && available >= max * minTab + Math.max(0, max - 1) * gap
        ? max
        : Math.min(max, Math.max(1, Math.floor((available - moreWidth) / (minTab + gap))))
    const visible = candidates.slice(0, count)
    if (selected && !visible.includes(selected) && visible.length > 0) visible[visible.length - 1] = selected
    const overflow = tabs.filter(item => !visible.includes(item))
    // Compact single-line buttons use a 16px icon, short label, gap and small horizontal padding.
    const gapCount = Math.max(0, visible.length - 1 + Number(overflow.length > 0))
    const labelWidth = Math.max(0, visible.length * 56 - 8 + (visible.some(item => item.tabId === 'agent') ? 14 : 0))
    return { visible, overflow, compact: available - (overflow.length ? moreWidth : 0) - gapCount * gap < labelWidth }
}

export const PANEL_MIN_WIDTH = 240
export const PANEL_MAX_WIDTH = 1000
export const PANEL_DEFAULT_WIDTH = 360
/** Git tab 提交历史区高度的可拖动下限；上限由 CollapsibleSection 按父容器高度动态 clamp。 */
export const HISTORY_MIN_HEIGHT = WORKSPACE_HISTORY_MIN_HEIGHT
export const HISTORY_DEFAULT_HEIGHT = WORKSPACE_HISTORY_DEFAULT_HEIGHT
export const AGENT_FILES_MIN_HEIGHT = WORKSPACE_AGENT_FILES_MIN_HEIGHT
export const AGENT_FILES_DEFAULT_HEIGHT = WORKSPACE_AGENT_FILES_DEFAULT_HEIGHT
export const ADDITIONAL_DIRECTORIES_MIN_HEIGHT = WORKSPACE_ADDITIONAL_DIRECTORIES_MIN_HEIGHT
export const ADDITIONAL_DIRECTORIES_DEFAULT_HEIGHT = WORKSPACE_ADDITIONAL_DIRECTORIES_DEFAULT_HEIGHT

/** 持久化高度的恢复/写入 clamp：除下限外还按视口 clamp 上限——大屏持久化的高度
 *  到小窗恢复时不应撑爆面板（拖动时的动态上限在组件内按父容器算，恢复时无 DOM
 *  可量，视口是父容器的安全上界近似）。上方 UI（repo 选择 + commit bar / workspace
 *  header）约 200px。 */
function clampPersistedHeight(h: number, min: number): number {
    const rounded = Math.round(h)
    if (typeof window === 'undefined') return Math.max(min, rounded)
    const max = Math.max(min, window.innerHeight - 200)
    return Math.max(min, Math.min(max, rounded))
}

function resolvePersistedHeight(raw: unknown, fallback: number, min: number): number {
    return clampPersistedHeight(typeof raw === 'number' && Number.isFinite(raw) ? raw : fallback, min)
}

function persistPanel(patch: Partial<{
    open: boolean
    width: number
    tab: WorkspacePanelTab
    historyHeight: number
    agentFilesHeight: number
    additionalDirectoriesHeight: number
    bottomSections: Partial<{ history: boolean; agentFiles: boolean; workspaceFiles: boolean; additionalDirectories: boolean }>
    statusGroups: Partial<{ staged: boolean; unstaged: boolean }>
}>) {
    const store = useUiSettingsStore()
    // 先从 patch 中抽出子对象（Partial），才能合并为完整类型。
    const { bottomSections: bsPatch, statusGroups: sgPatch, ...rest } = patch
    const next = {
        ...store.workspacePanel,
        ...rest,
        bottomSections: bsPatch
            ? { ...store.workspacePanel.bottomSections, ...bsPatch }
            : store.workspacePanel.bottomSections,
        statusGroups: sgPatch
            ? { ...store.workspacePanel.statusGroups, ...sgPatch }
            : store.workspacePanel.statusGroups,
    }
    store.workspacePanel = next
    store.persist()
}

export function useWorkspacePanel() {
    const store = useUiSettingsStore()
    return {
        isOpen: computed(() => store.workspacePanel.open),
        width: computed(() => {
            const w = store.workspacePanel.width
            return Math.max(PANEL_MIN_WIDTH, Math.min(PANEL_MAX_WIDTH, w))
        }),
        activeTab: computed<WorkspacePanelTab>(() => {
            const tab = store.workspacePanel.tab
            return isValidWorkspaceTab(tab) ? tab : 'files'
        }),

        open() { persistPanel({ open: true }) },
        close() { persistPanel({ open: false }) },
        toggle() { persistPanel({ open: !store.workspacePanel.open }) },

        setWidth(w: number) {
            const clamped = Math.max(PANEL_MIN_WIDTH, Math.min(PANEL_MAX_WIDTH, Math.round(w)))
            persistPanel({ width: clamped })
        },
        resetWidth() { persistPanel({ width: PANEL_DEFAULT_WIDTH }) },

        setTab(tab: WorkspacePanelTab) { persistPanel({ tab }) },

        // 提交历史区 / Files tab Agent 配置区高度：getter clamp 兼底旧持久化数据里的非法值（缺键/null 走默认）。
        historyHeight: computed(() =>
            resolvePersistedHeight(store.workspacePanel.historyHeight, HISTORY_DEFAULT_HEIGHT, HISTORY_MIN_HEIGHT)),
        setHistoryHeight(h: number) {
            persistPanel({ historyHeight: clampPersistedHeight(h, HISTORY_MIN_HEIGHT) })
        },

        agentFilesHeight: computed(() =>
            resolvePersistedHeight(store.workspacePanel.agentFilesHeight, AGENT_FILES_DEFAULT_HEIGHT, AGENT_FILES_MIN_HEIGHT)),
        setAgentFilesHeight(h: number) {
            persistPanel({ agentFilesHeight: clampPersistedHeight(h, AGENT_FILES_MIN_HEIGHT) })
        },

        additionalDirectoriesHeight: computed(() =>
            resolvePersistedHeight(store.workspacePanel.additionalDirectoriesHeight, ADDITIONAL_DIRECTORIES_DEFAULT_HEIGHT, ADDITIONAL_DIRECTORIES_MIN_HEIGHT)),
        setAdditionalDirectoriesHeight(h: number) {
            persistPanel({ additionalDirectoriesHeight: clampPersistedHeight(h, ADDITIONAL_DIRECTORIES_MIN_HEIGHT) })
        },

        setRepoForAgent(agentId: string, repo: WorkspaceRepoRef) {
            const repoByAgent = { ...store.workspacePanel.repoByAgent, [agentId]: repo }
            store.workspacePanel = { ...store.workspacePanel, repoByAgent }
            store.persist()
        },
        getRepoForAgent(agentId: string): WorkspaceRepoRef | null {
            const ref = store.workspacePanel.repoByAgent[agentId]
            return validRepoRef(ref) ? ref : null
        },
        /** 清除 agent 记住的仓库选择：改绑 workspace 后旧选择指向的是旧 workspace
         *  里的仓库，已无意义，不清会让 Git tab 对着旧路径报错。 */
        clearRepoForAgent(agentId: string) {
            if (!(agentId in store.workspacePanel.repoByAgent)) return
            const repoByAgent = { ...store.workspacePanel.repoByAgent }
            delete repoByAgent[agentId]
            store.workspacePanel = { ...store.workspacePanel, repoByAgent }
            store.persist()
        },

        // 跳出可折叠区域的开关状态与 setter，供 WorkspaceTabFiles / WorkspaceTabGit 使用。
        // 快照为 computed，避免组件直接依赖 store 实例的 reactive proxy。
        bottomSections: computed(() => store.workspacePanel.bottomSections),
        setBottomSection(key: 'history' | 'agentFiles' | 'workspaceFiles' | 'additionalDirectories', open: boolean) {
            persistPanel({ bottomSections: { [key]: open } })
        },

        statusGroups: computed(() => store.workspacePanel.statusGroups),
        setStatusGroup(key: 'staged' | 'unstaged', open: boolean) {
            persistPanel({ statusGroups: { [key]: open } })
        },
    }
}
