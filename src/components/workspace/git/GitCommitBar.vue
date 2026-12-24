<script setup lang="ts">
import { sameRepo, type WorkspaceRepoRef } from "../../../utils/workspace-repo.ts"
/**
 * Git Tab 顶部 Commit Bar（VSCode Source Control 风格）：
 * - 消息 textarea 在上，主按钮（提交 / 同步）与快捷同步按钮在下方一行。
 * - 独立子组件用于隔离 `commitMessage` 与 `syncing` 的响应式作用域：
 *   输入提交信息时仅重渲本组件，避免触发父级 WorkspaceTabGit 与两个 StatusGroup 全量重渲。
 */
import { computed, ref, nextTick } from 'vue'
import { useI18n } from 'vue-i18n'
import { CheckIcon, ArrowPathRoundedSquareIcon } from '@heroicons/vue/24/outline'
import { useWorkspaceGit } from '../../../composables/useWorkspaceGit'
import { useToast } from '../../../composables/useToast'

const props = defineProps<{
    agentId: string
    selectedRepo: WorkspaceRepoRef
}>()

const git = useWorkspaceGit()
const toast = useToast()
const { t } = useI18n()

const commitMessage = computed({
    get: () => git.getCommitMessage(props.selectedRepo),
    set: (v: string) => { git.setCommitMessage(props.selectedRepo, v) },
})
const stagedCount = computed(() => sameRepo(git.statusRepo,props.selectedRepo) ? git.status.value?.staged.length ?? 0 : 0)
const aheadCount = computed(() => sameRepo(git.statusRepo,props.selectedRepo) ? git.status.value?.ahead ?? 0 : 0)
const canCommit = computed(() => {
    if (git.mutating.value || !git.canMutate.value) return false
    if (!props.selectedRepo) return false
    if (commitMessage.value.trim().length === 0) return false
    return stagedCount.value > 0
})

/** 主按钮三态：暂存有文件→提交；暂存空且有未推送提交→同步；其余禁用。 */
const primaryMode = computed<'commit' | 'sync' | 'disabled'>(() => {
    if (stagedCount.value > 0) return 'commit'
    if (aheadCount.value > 0) return 'sync'
    return 'disabled'
})

/** 主按钮是否可点：commit 模式需 message 非空；sync 模式只需非 mutating。 */
const canPrimary = computed(() => {
    if (git.mutating.value || !git.canMutate.value) return false
    if (!props.selectedRepo) return false
    if (primaryMode.value === 'disabled') return false
    if (primaryMode.value === 'commit' && commitMessage.value.trim().length === 0) return false
    return true
})

const textareaRef = ref<HTMLTextAreaElement | null>(null)

async function onCommit() {
    const repo = props.selectedRepo
    if (!repo) return
    if (!canCommit.value) return
    const msg = commitMessage.value
    try {
        const r = await git.commit(props.agentId, repo, msg)
        // agent 中途切换时 store 返回 stale：提交确实发生在旧 agent，
        // 但在新 agent 的界面里弹「已提交」会误导归属，跳过。
        if (!r.stale && sameRepo(props.selectedRepo,repo)) toast.success(t('workspace.git.committed', { sha: r.head?.slice(0, 7) ?? '' }))
        await nextTick()
        textareaRef.value?.focus()
    } catch (e: any) {
        toast.error(`${t('workspace.git.commit')}: ${e?.message || e}`)
    }
}

function onCommitKeydown(e: KeyboardEvent) {
    // VSCode: Ctrl/Cmd+Enter 提交
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault()
        onCommit()
    }
}

const syncing = ref(false)

async function onSync() {
    const repo = props.selectedRepo
    if (!repo || git.mutating.value || !git.canMutate.value) return
    syncing.value = true
    try {
        const r = await git.sync(props.agentId, repo)
        if (!r.stale && sameRepo(props.selectedRepo,repo)) toast.success(r.pushed ? t('workspace.git.syncedPushed') : t('workspace.git.synced'))
    } catch (e: any) {
        toast.error(`${t('workspace.git.sync')}: ${e?.message || e}`)
    } finally {
        syncing.value = false
    }
}

/** 主按钮点击：按当前模式分流到提交或同步。 */
async function onPrimary() {
    if (primaryMode.value === 'commit') {
        await onCommit()
    } else if (primaryMode.value === 'sync') {
        await onSync()
    }
}
</script>

<template>
    <div class="px-2 pt-2 pb-1 border-b border-base-300">
        <textarea ref="textareaRef" v-model="commitMessage" rows="2"
            class="textarea textarea-bordered textarea-xs w-full min-h-[2.5rem] resize-y leading-snug font-mono"
            :aria-label="$t('workspace.git.messagePlaceholder')"
            :placeholder="$t('workspace.git.messagePlaceholder')" :disabled="git.mutating.value || !git.canMutate.value"
            @keydown="onCommitKeydown" @contextmenu.stop />
        <div class="flex gap-1 mt-1">
            <button type="button" class="btn btn-primary btn-sm flex-1 gap-1"
                :class="{ 'btn-disabled': !canPrimary }" :disabled="!canPrimary"
                :title="primaryMode === 'sync' ? $t('workspace.git.syncTip') : $t('workspace.git.commitTip')"
                @click="onPrimary">
                <template v-if="primaryMode === 'commit'">
                    <CheckIcon class="h-4 w-4" />
                    <span>
                        {{ $t('workspace.git.commit') }}
                        <span class="opacity-70">({{ stagedCount }})</span>
                    </span>
                </template>
                <template v-else-if="primaryMode === 'sync'">
                    <ArrowPathRoundedSquareIcon class="h-4 w-4" :class="{ 'animate-spin': syncing }" />
                    <span>{{ $t('workspace.git.syncChanges') }} {{ aheadCount }}↑</span>
                </template>
                <template v-else>
                    <CheckIcon class="h-4 w-4" />
                    <span>{{ $t('workspace.git.commit') }}</span>
                </template>
            </button>
            <button type="button" class="btn btn-sm px-2 gap-1"
                :class="{ 'btn-disabled': git.mutating.value || !selectedRepo }"
                :disabled="git.mutating.value || !selectedRepo"
                :title="$t('workspace.git.syncTip')" @click="onSync">
                <ArrowPathRoundedSquareIcon class="h-4 w-4" :class="{ 'animate-spin': syncing }" />
            </button>
        </div>
    </div>
</template>
