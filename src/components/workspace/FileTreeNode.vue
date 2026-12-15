<script setup lang="ts">
/**
 * 单个目录/文件节点；目录展开时递归渲染自身。
 *
 * 通过 defineOptions({ name }) 显式声明组件名，使模板里能直接 `<FileTreeNode>` 自引用。
 *
 * 上下文菜单：
 * - PC：行 @contextmenu.prevent → openAt(鼠标位置)
 * - 移动端：行尾 kebab 按钮（lg:hidden）@click → openAtElement(按钮)
 *   PC 上不显示 kebab，避免每行多一个图标污染密度。
 */
import { computed } from 'vue'
import {
    ChevronRightIcon, ChevronDownIcon,
    FolderIcon, DocumentIcon, LinkIcon,
    EllipsisVerticalIcon,
} from '@heroicons/vue/24/outline'
import { useWorkspaceTree } from '../../composables/useWorkspaceTree'
import { useAgentFiles } from '../../composables/useAgentFiles'
import { useWorkspaceGit } from '../../composables/useWorkspaceGit'
import { useContextMenu } from '../../composables/useContextMenu'
import { buildFileMenuItems } from '../../composables/useFileActions'
import { useWorkspaceViewer } from '../../composables/useWorkspaceViewer'
import { useConfirm } from '../../composables/useConfirm'
import { useI18n } from 'vue-i18n'
import type { TreeEntry } from '../../composables/workspace-api'

defineOptions({ name: 'FileTreeNode' })

const props = defineProps<{
    entry: TreeEntry
    agentId: string
    onClick: (entry: TreeEntry) => void
    onClickRepoBadge?: (entry: TreeEntry) => void
    /** 默认 workspace（走 useWorkspaceTree、显示 git 徽章、mutation 刷新 git）；
     *  agent 走 useAgentFiles、不渲染 git 徽章、不触发 git 刷新。 */
    scope?: 'workspace' | 'agent'
    depth?: number
}>()

const scope = computed<'workspace' | 'agent'>(() => props.scope ?? 'workspace')
const isAgent = computed(() => scope.value === 'agent')
const workspaceTree = useWorkspaceTree()
const agentFiles = useAgentFiles()
const tree = computed(() => isAgent.value ? agentFiles : workspaceTree)
const git = useWorkspaceGit()
const ctxMenu = useContextMenu()
const viewer = useWorkspaceViewer()
const { confirm } = useConfirm()
const { t } = useI18n()
const expanded = computed(() => tree.value.isExpanded(props.entry.path))
const children = computed(() => tree.value.entriesAt(props.entry.path)?.entries || [])
const isLoadingChildren = computed(() => tree.value.isLoading(props.entry.path))
/** root 从本组件使用的 tree composable 实例拿，透入菜单工厂。
 *  不要让 useFileActions 去 cross-module import composable—HMR 下会出现 singleton 分裂。 */
const rootDir = computed(() => tree.value.entriesAt('')?.root ?? null)

const padding = computed(() => `${(props.depth ?? 0) * 12 + 8}px`)
const childPadding = computed(() => `${((props.depth ?? 0) + 1) * 12 + 8}px`)

function onBadgeClick(e: MouseEvent) {
    e.stopPropagation()
    props.onClickRepoBadge?.(props.entry)
}

function onRowContextMenu(e: MouseEvent) {
    e.preventDefault()
    ctxMenu.openAt(
        buildFileMenuItems({
            agentId: props.agentId, entry: props.entry, scope: scope.value,
            root: rootDir.value, onMutated, onDeleted,
        }),
        { x: e.clientX, y: e.clientY },
    )
}

function onKebabClick(e: MouseEvent) {
    e.stopPropagation()
    ctxMenu.openAtElement(
        buildFileMenuItems({
            agentId: props.agentId, entry: props.entry, scope: scope.value,
            root: rootDir.value, onMutated, onDeleted,
        }),
        e.currentTarget as HTMLElement,
    )
}

/** mutation 后重拉受影响的父目录。root='' 代表根。
 *  走 invalidate + loadPath、不走全量 refresh，保留其他已展开路径的缓存。
 *  workspace 磁盘变了 → git status / repos 摘要可能变（新建=untracked、
 *  删除/改名=条目消失）；agent 配置目录与 git 无关，不刷新 git。 */
async function onMutated(parent: string) {
    tree.value.invalidate(parent)
    await tree.value.loadPath(props.agentId, parent)
    if (!isAgent.value) {
        void git.refreshWorktreeState(props.agentId)
    }
}

/** 删除与改名共用的收尾（useFileActions 对两个流程都会调 onDeleted(旧路径)）：
 *  1) 级联失效旧路径前缀下的树缓存与展开态 —— 否则同路径复用（重建同名目录 /
 *     改回原名）时 loadPath 缓存命中 → 幽灵文件；
 *  2) viewer 正看着该 scope 下匹配路径时关闭；有未保存改动先确认，避免 buffer 静默丢失。 */
async function onDeleted(deletedPath: string) {
    tree.value.invalidatePrefix(deletedPath)
    const cur = viewer.current.value
    const expectedType = isAgent.value ? 'agent-file' : 'file'
    if (!cur || cur.type !== expectedType) return
    if (cur.path !== deletedPath && !cur.path.startsWith(deletedPath + '/')) return
    if (viewer.dirty.value?.path === cur.path) {
        const ok = await confirm(t('workspace.unsavedChanges'), t('common.confirm'))
        if (!ok) return
    }
    viewer.close()
}
</script>

<template>
    <div>
        <div class="flex items-center gap-1.5 hover:bg-base-300 cursor-pointer py-0.5 truncate"
            :style="{ paddingLeft: padding }" :title="entry.path" @click="onClick(entry)"
            @contextmenu="onRowContextMenu">
            <ChevronDownIcon v-if="entry.type === 'dir' && expanded" class="h-3.5 w-3.5 shrink-0 text-base-content/40" />
            <ChevronRightIcon v-else-if="entry.type === 'dir'" class="h-3.5 w-3.5 shrink-0 text-base-content/40" />
            <span v-else class="w-3.5 shrink-0" />

            <LinkIcon v-if="entry.type === 'symlink'" class="h-3.5 w-3.5 shrink-0 text-base-content/40" />
            <FolderIcon v-else-if="entry.type === 'dir'" class="h-3.5 w-3.5 shrink-0 text-warning" />
            <DocumentIcon v-else class="h-3.5 w-3.5 shrink-0 text-base-content/60" />

            <span class="truncate flex-1">{{ entry.name }}</span>

            <span v-if="!isAgent && entry.isGitRepo && onClickRepoBadge" class="badge badge-sm badge-ghost shrink-0 cursor-pointer"
                @click="onBadgeClick">⎇ git</span>

            <!-- kebab：仅移动端可见（lg:hidden）；PC 走右键菜单避免每行图标污染。
                 a11y：aria-label 让读屏器能拍出 “更多操作”；aria-haspopup=menu 提示这是菜单触发。 -->
            <button type="button"
                class="lg:hidden btn btn-ghost btn-xs btn-square shrink-0 opacity-60 hover:opacity-100"
                :aria-label="$t('workspace.menu.more')" :title="$t('workspace.menu.more')"
                aria-haspopup="menu" @click="onKebabClick">
                <EllipsisVerticalIcon class="h-4 w-4" />
            </button>
        </div>

        <div v-if="entry.type === 'dir' && expanded && isLoadingChildren"
            class="text-xs text-base-content/40" :style="{ paddingLeft: childPadding }">
            loading...
        </div>

        <template v-if="entry.type === 'dir' && expanded">
            <FileTreeNode v-for="child in children" :key="child.path" :entry="child" :agent-id="agentId"
                :scope="scope" :on-click="onClick" :on-click-repo-badge="onClickRepoBadge" :depth="(depth ?? 0) + 1" />
        </template>
    </div>
</template>
