<script setup lang="ts">
import { repoRef, repoPath, repoDirectoryId, repoKey, sameRepo, type WorkspaceRepoRef } from "../../../utils/workspace-repo.ts"
/**
 * Git Tab 顶部的仓库选择器：sticky 顶栏 + 下拉。
 *
 * 显示当前选中仓库的 branch / dirty / ahead / behind 摘要；
 * 点击下拉选择别的仓库，错误仓库灰色降级 + tooltip 显示原因。
 */
import { ref, computed } from 'vue'
import { onClickOutside } from '@vueuse/core'
import {
    ChevronDownIcon, ExclamationTriangleIcon, CheckIcon,
} from '@heroicons/vue/24/outline'
import { useWorkspaceGit } from '../../../composables/useWorkspaceGit'

const props = defineProps<{ selectedRepo: WorkspaceRepoRef | null }>()
const emit = defineEmits<{ (e: 'select', repo: WorkspaceRepoRef): void }>()
const git = useWorkspaceGit()

const open = ref(false)
const root = ref<HTMLElement | null>(null)
// 点击下拉以外的任意区域自动收起（触发按钮在容器内，toggle 行为不受影响）
onClickOutside(root, () => { open.value = false })
const current = computed(() => {
    const found = git.repos.value.find(r => sameRepo(repoRef(r),props.selectedRepo))
    if (found || !props.selectedRepo) return found ?? null
    // 嵌套仓库不在 /repos 列表（后端只扫顶层 + .worktrees），但仍可被 Files 树徽章
    // 显式选中：合成一个仅含名字的展示条目，branch/dirty 摘要拿不到就不显示。
    const path = repoPath(props.selectedRepo)
    const i = path.lastIndexOf('/')
    const name = i === -1 ? path : path.slice(i + 1)
    return { name, path, directoryId:repoDirectoryId(props.selectedRepo),directoryName:repoDirectoryId(props.selectedRepo), branch: null, head: null, dirty: 0, ahead: 0, behind: 0 }
})

function onPick(repo: WorkspaceRepoRef) {
    open.value = false
    emit('select', repo)
}
</script>

<template>
    <div ref="root" class="sticky top-0 z-10 bg-base-300">
        <button class="flex items-center gap-2 w-full text-left text-sm  cursor-pointer  rounded p-2  "
            :title="current?.path" :aria-label="$t('workspace.selectRepository')" @click="open = !open">
            <span class="font-mono text-xs">⎇</span>
            <span class="font-medium truncate flex-1">
                {{ current ? `${current.directoryName ?? $t('workspace.workspace')} / ${current.name}` : $t('workspace.noRepoSelected') }}
            </span>
            <span v-if="current && current.branch" class="text-xs text-base-content/70">
                {{ current.branch }}
            </span>
            <span v-if="current && current.dirty > 0" class="badge badge-xs badge-warning">●{{ current.dirty }}</span>
            <span v-if="current && current.ahead > 0" class="text-xs text-info">↑{{ current.ahead }}</span>
            <span v-if="current && current.behind > 0" class="text-xs text-info">↓{{ current.behind }}</span>
            <ChevronDownIcon class="h-3.5 w-3.5 text-base-content/50" />
        </button>

        <div v-if="open"
            class="absolute left-0 right-0 bg-base-300  rounded-b-lg shadow-lg max-h-64 overflow-y-auto z-20">
            <button v-for="repo in git.repos.value" :key="repoKey(repoRef(repo))"
                class="flex items-center gap-2 w-full text-left text-sm hover:bg-base-200/50 px-3 py-1.5  border-t border-base-200/50"
                :class="{ 'bg-base-200/50': sameRepo(props.selectedRepo,repoRef(repo)) }" @click="onPick(repoRef(repo))" :aria-label="`${repo.directoryName ?? $t('workspace.workspace')} / ${repo.name}`">
                <ExclamationTriangleIcon v-if="repo.error" class="h-3.5 w-3.5 text-warning shrink-0" :title="repo.error" />
                <span v-else class="font-mono text-xs">⎇</span>
                <span class="truncate flex-1" :class="repo.error ? 'text-base-content/40' : ''">{{ repo.directoryName ?? $t('workspace.workspace') }} / {{ repo.name }}</span>
                <span v-if="repo.branch" class="text-xs text-base-content/60">{{ repo.branch }}</span>
                <span v-if="repo.dirty > 0" class="badge badge-xs badge-warning">●{{ repo.dirty }}</span>
                <!-- 服务端 /repos 列表即刷新 upstream：这里能一眼扫出哪个仓库待同步 -->
                <span v-if="!repo.error && repo.behind > 0" class="text-xs text-info shrink-0">↓{{ repo.behind }}</span>
                <span v-if="!repo.error && repo.ahead > 0" class="text-xs text-info shrink-0">↑{{ repo.ahead }}</span>
                <CheckIcon v-if="sameRepo(props.selectedRepo,repoRef(repo))" class="h-3.5 w-3.5" />
            </button>
            <div v-if="git.repos.value.length === 0" class="px-3 py-2 text-xs text-base-content/50">
                {{ $t('workspace.noRepos') }}
            </div>
        </div>
    </div>
</template>
