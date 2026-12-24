import { repoRef,sameRepo } from "../utils/workspace-repo.ts"
/**
 * Workspace 面板全量刷新（原面板顶部 🔄 按钮的逻辑；按钮已删，入口改为：
 * 面板右键菜单「刷新」 / Files tab 空白左键 / 文件行菜单「刷新」）。
 *
 * 独立成模块的原因：useWorkspaceTree / useWorkspaceGit / useAgentFiles 都依赖
 * useWorkspacePanel，把本逻辑塞进 useWorkspacePanel 会形成 import 环；
 * 单独一个文件对它们只有单向依赖。
 */
import { ref } from 'vue'
import { useWorkspacePanel } from './useWorkspacePanel'
import { useWorkspaceTree } from './useWorkspaceTree'
import { useWorkspaceGit } from './useWorkspaceGit'
import { useAgentFiles } from './useAgentFiles'
import { useWorkspaceViewer } from './useWorkspaceViewer'
import { clearWorkspacePathCaches } from './open-workspace-path'

const REFRESH_CONCURRENCY = 6

// isRefreshing 仅作 UI 状态（移动端 🔄 转圈）：模块级共享，确保面板菜单 / Files 空白区 / 文件行菜单
// 任一入口触发刷新时均同步反映到 spinner；不去重、不拦截 ——
// 连点即连发，并发安全由各 store 的 seq「后发者胜」保证（旧响应丢弃）；
// 引用计数保证并发两次 refreshAll 时先结束者不提前把 spinner 复位。
let inFlightCount = 0
const isRefreshing = ref(false)

/**
 * 改绑工作区后的共享清理入口（供 AgentOverview 等调用方复用）：
 * 1) 若 viewer 打开则先通知脏 buffer（可选回调）并关闭全局 viewer；
 * 2) 仅重置归属该 agentId 的 git / tree / agentFiles 三个 store；
 * 3) 清除该 agent 记住的仓库选择；
 * 4) 清空工具卡与扩展共享的 workspace root / repos 路径缓存。
 */
export function resetWorkspaceStateForAgent(
    agentId: string,
    opts?: { onDirtyViewer?: (dirtyPath: string) => void },
): void {
    if (!agentId) return
    const viewer = useWorkspaceViewer()
    const git = useWorkspaceGit()
    const tree = useWorkspaceTree()
    const agentFiles = useAgentFiles()
    const panel = useWorkspacePanel()

    if (viewer.current.value) {
        if (viewer.dirty.value) {
            opts?.onDirtyViewer?.(viewer.dirty.value.path)
        }
        viewer.close()
    }
    if (git.currentAgentId === agentId) git.reset()
    if (tree.currentAgentId === agentId) tree.reset()
    if (agentFiles.currentAgentId === agentId) agentFiles.reset()
    panel.clearRepoForAgent(agentId)
    clearWorkspacePathCaches()
}

/** 固定并发池：避免深层展开目录在 refreshAll 时一次性发出大量并发请求。 */
async function runWithConcurrency<T>(
    items: readonly T[],
    limit: number,
    worker: (item: T) => Promise<void>,
    shouldStop?: () => boolean,
): Promise<void> {
    if (items.length === 0) return
    let cursor = 0
    const runners = Math.min(limit, items.length)
    await Promise.all(Array.from({ length: runners }, async () => {
        while (cursor < items.length) {
            if (shouldStop?.()) return
            const item = items[cursor++]!
            await worker(item)
        }
    }))
}

export function useWorkspaceRefresh() {
    /**
     * 全量刷新。spec §6.4:
     * - Files tab 下：保留 expanded 路径，采用 SWR（force 重拉）原地更新已展开目录并清理已折叠缓存，
     *   避免整树销毁闪白与滚动位置丢失
     * - Git tab 下：先 await loadRepos 拿最新列表，再决定当前 repo 是否还有效（避免对外部已删除的 repo 拉数据）
     *
     * @param agentId        快照：本次刷新归属的 agent
     * @param getLiveAgentId 调用方持有响应式 agentId 时传入，用于检测刷新中途切 agent
     *                       （loadPath 自带归属守护兜底，这里只是提前止损）
     */
    async function refreshAll(agentId: string, getLiveAgentId?: () => string) {
        // 按需获取 panel（兼容测试中跨 setActivePinia 生命周期）与各 workspace store
        const panel = useWorkspacePanel()
        const tree = useWorkspaceTree()
        const git = useWorkspaceGit()
        const agentFiles = useAgentFiles()
        const activeTab = panel.activeTab.value
        if (activeTab !== 'files' && activeTab !== 'git') return
        inFlightCount++
        isRefreshing.value = true
        // 手动刷新时清掉共享 workspace root / repos 缓存（如工作区内新增/删除 git 仓库）
        clearWorkspacePathCaches()
        const stale = () => !!getLiveAgentId && getLiveAgentId() !== agentId
        try {
            if (activeTab === 'files') {
                const expandedPaths = tree.expandedPaths()
                tree.pruneCollapsed(agentId)
                await tree.loadPath(agentId, '', { force: true })
                if (stale()) return
                await runWithConcurrency(
                    expandedPaths,
                    REFRESH_CONCURRENCY,
                    p => tree.loadPath(agentId, p, { force: true }),
                    stale,
                )
                if (stale()) return
                // 底部 agent 文件区只在展开时才重拉，避免隐式快照过鲜
                if (panel.bottomSections.value.agentFiles) {
                    const agentExpanded = agentFiles.expandedPaths()
                    agentFiles.pruneCollapsed(agentId)
                    await agentFiles.loadPath(agentId, '', { force: true })
                    if (stale()) return
                    await runWithConcurrency(
                        agentExpanded,
                        REFRESH_CONCURRENCY,
                        p => agentFiles.loadPath(agentId, p, { force: true }),
                        stale,
                    )
                }
            } else if (activeTab === 'git') {
                // 手动刷新是用户显式要最新状态：repos 带 refresh=1 让服务端刷各仓 upstream
                await git.loadRepos(agentId, { refresh: true })
                if (stale()) return
                let repo = panel.getRepoForAgent(agentId)
                // 只在没有选择时回退 repos[0]；显式选过的仓库即使不在列表（嵌套仓库）
                // 也保留 —— 与 WorkspaceTabGit.onMounted 同语义。
                if (!repo) {
                    repo = git.repos.value[0] ? repoRef(git.repos.value[0]) : null
                    if (repo) panel.setRepoForAgent(agentId, repo)
                }
                if (repo) {
                    // loadRepos({ refresh: true }) 已刚对 /repos 列表内各仓做过 git fetch，
                    // 命中列表时跳过 loadStatus 的重复 refresh: true；嵌套仓仍带 refresh: true。
                    const alreadyFetched = !git.reposError.value && !git.hasAdditionalRoots.value && git.repos.value.some(r => sameRepo(repoRef(r),repo))
                    await Promise.all([
                        git.loadStatus(agentId, repo, alreadyFetched ? undefined : { refresh: true }),
                        git.loadLog(agentId, repo),
                    ])
                }
            }
        } finally {
            inFlightCount = Math.max(0, inFlightCount - 1)
            isRefreshing.value = inFlightCount > 0
        }
    }

    return { isRefreshing, refreshAll }
}
