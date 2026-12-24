<script setup lang="ts">
import { useAgentsState } from "../../composables/useAgentsState.ts"
import { useUiSettingsStore } from "../../stores/setting.ts"
import { repoRef, repoPath, repoDirectoryId, repoKey, sameRepo, type WorkspaceRepoRef } from "../../utils/workspace-repo.ts"
/**
 * Git Tab 容器（VSCode Source Control 风格）：
 * - 顶部：RepoSelector + Commit Bar（textarea 一行 + 提交按钮另起一行）
 * - 中部：Status (Changes / Staged / Untracked) — 每组 header 带分组级 actions，
 *         每行有 hover 行内按钮 (PC) / 始终可见 (mobile)，右键弹完整菜单
 * - 底部：可折叠 History 区
 */
import { onMounted, onUnmounted, computed, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import {
    PlusIcon, MinusIcon,
    ArrowUturnLeftIcon,
} from '@heroicons/vue/24/outline'
import RepoSelector from './git/RepoSelector.vue'
import GitCommitBar from './git/GitCommitBar.vue'
import StatusGroup, { type StatusInlineAction } from './git/StatusGroup.vue'
import HistoryList from './git/HistoryList.vue'
import CollapsibleSection from './CollapsibleSection.vue'
import { useWorkspaceGit, repoJoin } from '../../composables/useWorkspaceGit'
import { useWorkspacePanel, HISTORY_MIN_HEIGHT } from '../../composables/useWorkspacePanel'
import { useWorkspaceViewer } from '../../composables/useWorkspaceViewer'
import { useConfirm } from '../../composables/useConfirm'
import {
    buildGitFileMenuItems, buildGitInlineActions, buildGitInlineActionDescriptors,
    type GitGroup, type GitInlineActionKey,
} from '../../composables/useGitFileActions'
import { useGitBulkActions } from '../../composables/useGitBulkActions'
import { buildAbsolutePath } from '../../composables/useFileActions'
import type { FileChange } from '../../composables/workspace-api'

const props = defineProps<{ agentId: string }>()
const git = useWorkspaceGit()
const panel = useWorkspacePanel()
const viewer = useWorkspaceViewer()
const { confirm } = useConfirm()
const { t, locale } = useI18n()

const settings=useUiSettingsStore()
const selectedRepo = computed(() => panel.getRepoForAgent(props.agentId))

async function loadAll(repo: WorkspaceRepoRef, opts?: { refresh?: boolean }) {
    const refresh = opts?.refresh ?? true
    await Promise.all([
        // 带 refresh=1 同步真实远程 behind/ahead（主人拍板：tab 打开/切仓即自动 fetch）；
        // 若刚通过 await loadRepos({ refresh: true }) 对该仓做过 upstream fetch，可传 refresh: false 跳过重复网络 fetch；
        // 服务端 upstream fetch 已降级容错，离线不会 500，只返回过期值
        git.loadStatus(props.agentId, repo, refresh ? { refresh: true } : undefined),
        git.loadLog(props.agentId, repo),
    ])
}

let unmounted = false
onUnmounted(() => { unmounted = true })

onMounted(async () => {
    // workspaceRoot 用于拼 git 文件的绝对路径（右键复制路径）；有缓存则跳过。
    void git.loadWorkspaceRoot(props.agentId)
    let reposJustRefreshed = false
    let reposRefreshPromise: Promise<void> | null = null
    if (git.repos.value.length === 0) {
        // 不跳过在飞请求：前一次挂载发起的 loadRepos 完成后没有任何代码补跑选仓
        // 逻辑（onMounted 不会重跑），tab 会停在「只有下拉、无选中无状态无历史」
        // 的空壳直到用户手动点一次仓库。重发一次请求的代价可接受（store 的 seq
        // 保证后发者胜，旧响应不会覆盖新数据）。
        await git.loadRepos(props.agentId, { refresh: true })
        reposJustRefreshed = true
    } else {
        // 缓存命中也后台重拉：agent / 终端可能已在面板外改过 git 状态，
        // tab 切换是用户最自然的「看一眼最新」时机（首屏仍用缓存零等待）。
        // 挂载即用户主动打开 git 面板：带 refresh=1 让服务端刷 upstream，
        // 下拉徽章直接给真实 behind（fetch 失败降级过期值，不阻塞整表）。
        reposRefreshPromise = git.loadRepos(props.agentId, { refresh: true })
    }
    // 归属守护：await 期间可能已切 agent（store 被 ensureAgent 接管、repos 里是
    // 新 agent 的数据）。旧实例的续体不得用新 agent 的 repos[0] 写旧 agent 的
    // 持久化仓库选择（panel.setRepoForAgent），否则切回旧 agent 时对着不存在
    // 路径报错且不自动回退（嵌套仓保留策略）。
    if (unmounted || git.currentAgentId !== props.agentId) return
    let repo = selectedRepo.value
    if (!repo) {
        repo = git.repos.value[0] ? repoRef(git.repos.value[0]) : null
        if (repo) panel.setRepoForAgent(props.agentId, repo)
    }
    // 显式选过的仓库即使不在 /repos 列表里也保留：后端只扫顶层 + .worktrees，
    // 而嵌套仓库（Files 树徽章对任意含 .git 的目录显示）是有效选择；若在这里
    // 静默回退 repos[0]，嵌套仓库永远选不中。真正失效的选择（目录被删）由
    // loadStatus 返回 errorCode='not_a_git_repo' 暴露，下方的 statusError watcher 自动恢复。
    if (!repo) return
    const inRepoList = git.repos.value.some(r => sameRepo(repoRef(r),repo))
    const alreadyFetched = reposJustRefreshed && !git.reposError.value && inRepoList && !git.hasAdditionalRoots.value
    const needStatus = !git.status.value || !sameRepo(git.statusRepo,repo)
    const needLog = git.commits.value.length === 0 || !sameRepo(git.commitsRepo,repo)
    if (needStatus || needLog) {
        // 仅在冷启动刚 await loadRepos({ refresh: true }) 成功且命中列表时跳过重复 fetch；
        // 缓存命中分支切到尚未拉过 status/log 的仓库时保留 refresh: true，保证首屏即拿最新远程状态。
        await loadAll(repo, alreadyFetched ? { refresh: false } : undefined)
    } else if (reposRefreshPromise && inRepoList) {
        // 缓存命中且当前仓已有缓存可展示：将后台 loadAll 串在 reposRefreshPromise 之后，
        // 既消除同仓并发双 git fetch，又杜绝并发 loadStatus 读旧远程引用和反覆写新鲜 reposData。
        void reposRefreshPromise.then(() => {
            if (unmounted || git.currentAgentId !== props.agentId || !sameRepo(selectedRepo.value,repo)) return
            void loadAll(repo, git.reposError.value ? undefined : { refresh: false })
        })
    } else {
        // 嵌套仓或冷启动已有缓存：直接后台重拉 status + log
        void loadAll(repo, alreadyFetched ? { refresh: false } : undefined)
    }
})

// 注意：viewer.close() 不再触发 status 重拉。真正会改动磁盘的入口
//   （WorkspaceFileView.save / stage / unstage / discard / commit）自己重拉。

watch(() => {
    const agent=useAgentsState().agentsList.find(a=>a.id===props.agentId)
    return {gateway:[settings.activeGatewayId,settings.apiBaseUrl,settings.token],main:agent?.workspaceDir,extras:agent?.additionalDirectories?.map(d=>({id:d.id,path:d.path}))??[]}
}, async (next,prev)=>{
    if(JSON.stringify(next)===JSON.stringify(prev))return
    const selected=selectedRepo.value
    const id=selected ? repoDirectoryId(selected) : undefined
    if(JSON.stringify(next.gateway)!==JSON.stringify(prev.gateway) || (id ? prev.extras.find(d=>d.id===id)?.path!==next.extras.find(d=>d.id===id)?.path : prev.main!==next.main))
        panel.clearRepoForAgent(props.agentId)
    git.ensureAgent(props.agentId)
    await git.loadRepos(props.agentId)
    if(unmounted || git.currentAgentId!==props.agentId)return
    const repo=selectedRepo.value ?? (git.repos.value[0] ? repoRef(git.repos.value[0]) : null)
    if(repo){ panel.setRepoForAgent(props.agentId,repo); await loadAll(repo) }
},{flush:'post'})

function onPickRepo(repo: WorkspaceRepoRef) {
    panel.setRepoForAgent(props.agentId, repo)
    loadAll(repo)
}

// ── 失效仓库自动恢复 ──
// 选中仓库目录被删后（/repos 返回空但持久化选择仍在，嵌套仓库设计要求不能按列表
// 缺席误清），loadStatus 报 400 且 errorCode === 'not_a_git_repo' 是唯一能证明失效的信号。
// 命中即清持久化选择 + 丢弃 status 视图（幽灵条目与错误条同时消失），并回退
// repos[0]（跳过本生命周期内所有已失效仓：仅排除当前仓的话，≥2 仓同批被删
// 时会 A↔B 乒乓循环重拉；列表刷新后自愈）；网络/5xx 瞬态错误不动。
// 归属校验 statusRepo === selectedRepo：error 写入时 store 保证其归属仓仍是当前
// statusRepo；若用户已切到别的仓库（选择已换新）则不动新选择。
const failedRepos = new Set<string>()
watch(() => git.statusError.value, async (err) => {
    if (!err || git.statusErrorCode.value !== 'not_a_git_repo') return
    const repo = git.statusRepo
    if (!repo || !sameRepo(repo,selectedRepo.value)) return
    failedRepos.add(repoKey(repo))
    panel.clearRepoForAgent(props.agentId)
    git.clearStatusView()
    const fallbackRow = git.repos.value.find(r => !sameRepo(repoRef(r),repo) && !failedRepos.has(repoKey(repoRef(r))))
    const fallback = fallbackRow ? repoRef(fallbackRow) : null
    if (!fallback) return
    panel.setRepoForAgent(props.agentId, fallback)
    await loadAll(fallback)
})

// ── 空白区点击刷新（点状态列表下方的空白 = “看一眼最新”）──
// 每次点击都会重拉（loadStatus 带 refresh=1 会 git fetch）。
// @click.self 只响应容器自身的空白点击，列表行/按钮/输入框不受影响。
// 拖拽选中文本时 mousedown 在子元素、mouseup 在空白处 → click 落在公共祖先（本容器），
// .self 挡不住；记录 pointerdown 起点，位移超过阈值视为拖拽，不触发刷新。
let blankPointerDownAt: { x: number; y: number } | null = null
function onBlankAreaPointerDown(e: PointerEvent) {
    blankPointerDownAt = { x: e.clientX, y: e.clientY }
}
function onBlankAreaClick(e: MouseEvent) {
    const down = blankPointerDownAt
    if (down && Math.hypot(e.clientX - down.x, e.clientY - down.y) > 4) return
    const repo = selectedRepo.value
    if (!repo) return
    void loadAll(repo)
}

/** 换 diff/file 目标前统一拦截：viewer 有未保存改动（含可编辑 diff 的脏 buffer）时拦
 *  confirm，同 WorkspaceTabFiles.confirmIfDirty—— diff 可编辑后，静默换目标 = 丢编辑。 */
async function confirmIfDirty(): Promise<boolean> {
    if (!viewer.dirty.value) return true
    return await confirm(t('workspace.unsavedChanges'), t('common.confirm'))
}

async function openDiff(group: GitGroup, change: FileChange) {
    const repo = selectedRepo.value
    if (!repo) return
    const current=git.captureRepo(props.agentId,repo)
    if (!await confirmIfDirty() || !sameRepo(selectedRepo.value,repo) || !current()) return
    // deleted：openDiff 内二进制→预览分流用（删除态文件不在盘上须维持 diff）
    viewer.openDiff({ repo: repoPath(repo), directoryId:repoDirectoryId(repo), mode: group, file: change.path, deleted: change.status === 'D' })
}

/** 在 unstaged 与 untracked 合并后，单文件 diff 需要看 file.status 决定 mode：
 *  '?' → untracked（服务端走 git diff --no-index）；其余 → unstaged（git diff）。 */
async function openUnstagedDiff(change: FileChange) {
    const repo = selectedRepo.value
    if (!repo) return
    const current=git.captureRepo(props.agentId,repo)
    if (!await confirmIfDirty() || !sameRepo(selectedRepo.value,repo) || !current()) return
    const mode = change.status === '?' ? 'untracked' : 'unstaged'
    viewer.openDiff({ repo: repoPath(repo), directoryId:repoDirectoryId(repo), mode, file: change.path, deleted: change.status === 'D' })
}

/** 在 viewer 里打开"工作区当前文件"（VSCode 风格 Open File）。
 *  路径需要 workspace 相对路径：repoPath + '/' + entry.path（根仓库 relPath "." 时
 *  由 repoJoin 直接用 entry.path，避免 "./" 前缀）。
 *  staged 模式 + deleted 状态：文件可能不在 worktree，调用方靠 disabledFor 屏蔽。 */
async function openFile(change: FileChange) {
    const repo = selectedRepo.value
    if (!repo) return
    const current=git.captureRepo(props.agentId,repo)
    if (!await confirmIfDirty() || !sameRepo(selectedRepo.value,repo) || !current()) return
    const wsRelPath = repoJoin(repo, change.path)
    viewer.openFile(wsRelPath,false,repoDirectoryId(repo))
}

async function openCommitDiff(args: { ref: string; file: string; deleted?: boolean }) {
    const repo = selectedRepo.value
    if (!repo) return
    const current=git.captureRepo(props.agentId,repo)
    if (!await confirmIfDirty() || !sameRepo(selectedRepo.value,repo) || !current()) return
    // deleted 由 HistoryList 按提交文件状态字母传入（该提交里被删除的文件不在盘上）
    viewer.openDiff({ repo: repoPath(repo), directoryId:repoDirectoryId(repo), mode: 'commit', ref: args.ref, file: args.file, deleted: args.deleted })
}

/** commit 文件行右键"打开文件"：打开工作区当前版本（workspace 相对路径 repo/file）。 */
async function openCommitFile(file: string) {
    const repo = selectedRepo.value
    if (!repo) return
    const current=git.captureRepo(props.agentId,repo)
    if (!await confirmIfDirty() || !sameRepo(selectedRepo.value,repo) || !current()) return
    viewer.openFile(repoJoin(repo, file),false,repoDirectoryId(repo))
}

const commitsCount = computed(() => git.commits.value.length || null)

// ── 分组级批量动作（stage all / unstage all / discard all）与面板空白右键菜单共用 ──
// 实现在 useGitBulkActions（含 discard 的树缓存失效 / viewer 重载副作用同步）。
// 解构重命名保持模板绑定不变；单行 onDiscard 闭包也复用这里的 stagedAddsSnapshot / afterDiscard。
const {
    unstagedAndUntracked,
    stagedAddsSnapshot,
    afterDiscard,
    stageAll: onStageAllChanges,
    unstageAll: onUnstageAll,
    discardAll: onDiscardAllChanges,
} = useGitBulkActions({
    agentId: () => props.agentId,
    repo: () => selectedRepo.value,
})

// ── 共用：构造单行的 callback 集合（行内按钮和右键菜单都拿同一份） ──
function callbacksFor(group: GitGroup, change: FileChange) {
    // 调用方（buildItemsFor / buildInlineFor）已在 repo 为空时返回 []；?? '' 仅兜底类型
    const repo = selectedRepo.value ?? ''
    const current=git.captureRepo(props.agentId,repo)
    const valid=()=>current()&&sameRepo(selectedRepo.value,repo)
    return {
        file: change,
        group,
        // unstaged 组：diff 按 status 选 mode；staged 组依然走 staged mode。
        onOpenDiff: () => { if(valid()) return group === 'unstaged' ? openUnstagedDiff(change) : openDiff(group, change) },
        onOpenFile: () => { if(valid())return openFile(change) },
        // 绝对路径 = workspaceRoot + repoJoin(repo, change.path)；root 未就绪时退回相对路径。
        absolutePath: buildAbsolutePath(git.workspaceRootFor(repo), repoJoin(repo, change.path)),
        // git 服务端会区分 tracked / untracked，这里一起传就行。
        onStage: group === 'unstaged' && repo && git.canMutate.value
            ? async () => { if(valid()) await git.stage(props.agentId,repo,[change.path]) }
            : undefined,
        onUnstage: group === 'staged' && repo && git.canMutate.value
            ? async () => { if(valid()) await git.unstage(props.agentId,repo,[change.path]) }
            : undefined,
        onDiscard: group === 'unstaged' && repo && git.canMutate.value
            ? async () => {
                if(!valid())return
                const stagedAdds = stagedAddsSnapshot()
                const r = await git.discard(props.agentId, repo, [change.path])
                // epoch 失配（切 agent / 改绑 workspace）：树与 viewer 已指向新世界，
                // 旧 workspace 的路径表不能拿来失效目录 / 关 viewer。
                if (r.stale || !valid()) return
                await afterDiscard([change], repo, stagedAdds,valid)
            }
            : undefined,
        // 右键菜单「刷新」：与空白左键刷新同语义（status+log，带 refresh=1）
        onRefresh: repo ? () => { if(valid()) void loadAll(repo) } : undefined,
    }
}

function buildItemsFor(group: GitGroup, change: FileChange) {
    const repo = selectedRepo.value
    if (!repo) return []
    return buildGitFileMenuItems(callbacksFor(group, change))
}

/** 仅在点击行内按钮时按稳定 key 调用 buildGitInlineActions（复用 confirm 门控 / 错误 toast 单一真源），
 *  避免 v-for 渲染期逐行分配闭包与重复调用 useToast/useConfirm。 */
async function runInlineAction(group: GitGroup, change: FileChange, key: GitInlineActionKey) {
    const repo = selectedRepo.value
    if (!repo) return
    const action = buildGitInlineActions(callbacksFor(group, change)).find((a) => a.key === key)
    if (action && !action.disabled) await action.action()
}

const stagedInlineActions = computed<StatusInlineAction[]>(() => {
    void locale.value
    if (!selectedRepo.value) return []
    return buildGitInlineActionDescriptors('staged', (key, c) => runInlineAction('staged', c, key))
})

const unstagedInlineActions = computed<StatusInlineAction[]>(() => {
    void locale.value
    if (!selectedRepo.value) return []
    return buildGitInlineActionDescriptors('unstaged', (key, c) => runInlineAction('unstaged', c, key))
})

// 稳定回调引用传给 StatusGroup，避免父组件重渲时因内联箭头函数引用变化触发子组件不必要更新。
const onClickStagedChange = (c: FileChange) => openDiff('staged', c)
const buildStagedItems = (c: FileChange) => buildItemsFor('staged', c)
const onToggleStagedGroup = (o: boolean) => panel.setStatusGroup('staged', o)
const buildUnstagedItems = (c: FileChange) => buildItemsFor('unstaged', c)
const onToggleUnstagedGroup = (o: boolean) => panel.setStatusGroup('unstaged', o)
</script>

<template>
    <div class="flex flex-col h-full">
        <!-- 顶部：RepoSelector + Commit Bar — flex-1 内部滚动；点空白处刷新 -->
        <div class="flex-1 min-h-0 overflow-y-auto" @pointerdown="onBlankAreaPointerDown"
            @click.self="onBlankAreaClick">
            <RepoSelector :selected-repo="selectedRepo" @select="onPickRepo" />

            <!-- Commit bar：独立子组件隔离 commitMessage 响应式读，避免打字触发下方两个 StatusGroup 重渲 -->
            <GitCommitBar v-if="selectedRepo" :agent-id="agentId" :selected-repo="selectedRepo" />

            <div v-if="git.statusLoading.value && !git.status.value" class="px-3 py-2 text-xs text-base-content/50">
                <span class="loading loading-spinner loading-xs mr-2" />{{ $t('common.loading') }}
            </div>
            <div v-else-if="git.statusError.value" class="px-3 py-2 text-xs text-error">
                {{ git.statusError.value }}
                <button v-if="git.statusErrorCode.value === 'repo_identity_changed' && selectedRepo" type="button" class="btn btn-xs btn-ghost ml-2" @click="loadAll(selectedRepo)">{{ $t('common.refresh') }}</button>
            </div>
            <template v-else-if="git.status.value && sameRepo(git.statusRepo,selectedRepo)">
                <!-- Staged 在最上面（VSCode 顺序：暂存区 → 工作区改动 → 未跟踪）。
                     unstage all。受控展开状态 跳出到 panel.statusGroups。 -->
                <StatusGroup :title="$t('workspace.staged')" :changes="git.status.value.staged"
                    :open="panel.statusGroups.value.staged"
                    :on-click="onClickStagedChange"
                    :build-items="buildStagedItems"
                    :inline-actions="stagedInlineActions"
                    @toggle="onToggleStagedGroup">
                    <template #actions>
                        <button type="button" class="btn btn-ghost btn-xs btn-square"
                            :disabled="git.mutating.value || !git.canMutate.value" :aria-label="$t('workspace.git.unstageAll')"
                            :title="$t('workspace.git.unstageAll')" @click="onUnstageAll">
                            <MinusIcon class="h-3.5 w-3.5" />
                        </button>
                    </template>
                </StatusGroup>
                <!-- Changes：合并 unstaged + untracked（VSCode 风格），始终显示。
                     discard all (撤销/删) / stage all。 -->
                <StatusGroup :title="$t('workspace.changes')" :changes="unstagedAndUntracked"
                    :always-show="true"
                    :open="panel.statusGroups.value.unstaged"
                    :on-click="openUnstagedDiff"
                    :build-items="buildUnstagedItems"
                    :inline-actions="unstagedInlineActions"
                    @toggle="onToggleUnstagedGroup">
                    <template #actions>
                        <button type="button" class="btn btn-ghost btn-xs btn-square"
                            :disabled="git.mutating.value || unstagedAndUntracked.length === 0"
                            :aria-label="$t('workspace.git.discardAll')"
                            :title="$t('workspace.git.discardAll')" @click="onDiscardAllChanges">
                            <ArrowUturnLeftIcon class="h-3.5 w-3.5" />
                        </button>
                        <button type="button" class="btn btn-ghost btn-xs btn-square"
                            :disabled="git.mutating.value || unstagedAndUntracked.length === 0"
                            :aria-label="$t('workspace.git.stageAll')"
                            :title="$t('workspace.git.stageAll')" @click="onStageAllChanges">
                            <PlusIcon class="h-3.5 w-3.5" />
                        </button>
                    </template>
                </StatusGroup>
                <div v-if="!git.status.value.staged.length && unstagedAndUntracked.length === 0"
                    class="px-3 py-3 text-xs text-base-content/50">
                    {{ $t('workspace.workingTreeClean') }}
                </div>
            </template>
        </div>

        <!-- 底部：History 折叠区；resizable = 顶部 handle 可拖动调整高度（持久化到 settings store） -->
        <CollapsibleSection v-if="selectedRepo" :title="$t('workspace.history')"
            :open="panel.bottomSections.value.history" :count="commitsCount"
            :height="panel.historyHeight.value" :min-height="HISTORY_MIN_HEIGHT" resizable
            @toggle="(o: boolean) => panel.setBottomSection('history', o)"
            @resize="(h: number) => panel.setHistoryHeight(h)">
            <HistoryList :agent-id="agentId" :repo="selectedRepo" :on-open-diff="openCommitDiff"
                :on-open-file="openCommitFile" />
        </CollapsibleSection>
    </div>
</template>
