<script setup lang="ts">
import { computed, onBeforeUnmount, provide, ref } from 'vue'
import { ChevronDownIcon, ChevronRightIcon, DocumentPlusIcon, FolderPlusIcon, ArrowUpOnSquareIcon, ArrowPathIcon } from '@heroicons/vue/24/outline'
import { useI18n } from 'vue-i18n'
import { createTreeStore } from '../../composables/useWorkspaceTree'
import { fetchTree, type TreeEntry } from '../../composables/workspace-api'
import { useWorkspacePanel } from '../../composables/useWorkspacePanel'
import { useWorkspaceViewer } from '../../composables/useWorkspaceViewer'
import { useContextMenu } from '../../composables/useContextMenu'
import { useToast } from '../../composables/useToast'
import { useConfirm } from '../../composables/useConfirm'
import { buildFileMenuItems, runNewFileFlow, runNewDirFlow, runUploadFlow } from '../../composables/useFileActions'
import { useAgentsState, type AdditionalDirectory } from '../../composables/useAgentsState'
import { useUiSettingsStore } from '../../stores/setting'
import { FILE_TREE_CONTEXT_KEY, type FileTreeScopeContext } from './file-tree-context'
import FileTreeNode from './FileTreeNode.vue'

const props=defineProps<{agentId:string;directory:AdditionalDirectory}>()
const {t}=useI18n(),viewer=useWorkspaceViewer(),menu=useContextMenu(),toast=useToast(),{confirm}=useConfirm()
const settings=useUiSettingsStore()
const rootId=props.directory.id,rootPath=props.directory.path,agentId=props.agentId
const gateway=settings.activeGatewayId,base=settings.apiBaseUrl,token=settings.token
let disposed=false
const isCurrent=()=>!disposed&&settings.activeGatewayId===gateway&&settings.apiBaseUrl===base&&settings.token===token&&
    useAgentsState().agentsList.find(a=>a.id===agentId)?.additionalDirectories?.some(d=>d.id===rootId&&d.path===rootPath)===true
const panel=useWorkspacePanel()
const tree=createTreeStore((id,path)=>fetchTree(id,path,rootId))
tree.ensureAgent(agentId)
const open=ref(false)
const root=computed(()=>tree.entriesAt(''))
onBeforeUnmount(()=>{disposed=true;tree.reset()})
async function toggle(){
    open.value=!open.value
    if(open.value&&isCurrent())await tree.loadPath(agentId,'')
}
async function refresh(){
    if(!isCurrent())return
    await Promise.all(['',...tree.expandedPaths()].map(path=>tree.loadPath(agentId,path,{force:true})))
}
async function onClickEntry(entry:TreeEntry){
    if(!isCurrent())return
    if(entry.type==='symlink'){toast.warning(t('workspace.symlinkBlocked'));return}
    if(entry.type==='dir'){
        tree.toggleExpand(entry.path)
        if(tree.isExpanded(entry.path))await tree.loadPath(agentId,entry.path)
        return
    }
    const current=viewer.current.value
    if(viewer.dirty.value&&!await confirm(t('workspace.unsavedChanges'),t('common.confirm')))return
    if(isCurrent()&&viewer.current.value===current)viewer.openFile(entry.path,false,rootId)
}
async function onMutated(parent:string){
    if(isCurrent())await tree.loadPath(agentId,parent,{force:true})
}
async function onDeleted(path:string){
    if(!isCurrent())return
    tree.invalidatePrefix(path)
    const current=viewer.current.value
    if(current?.type!=='file'||current.directoryId!==rootId||
        (current.path!==path&&!current.path.startsWith(path+'/')))return
    if(viewer.dirty.value&&!await confirm(t('workspace.unsavedChanges'),t('common.confirm')))return
    if(isCurrent()&&viewer.current.value===current)viewer.close()
}
const rootArgs=()=>({agentId,scope:'workspace' as const,directoryId:rootId,isCurrent,parentPath:'',onMutated})
const items=(entry:TreeEntry)=>buildFileMenuItems({
    ...rootArgs(),entry,root:root.value?.root??rootPath,onDeleted,
})
function onClickRepoBadge(entry:TreeEntry){
    if(!isCurrent())return
    panel.setRepoForAgent(agentId,{directoryId:rootId,path:entry.path})
    panel.setTab('git')
}
const context:FileTreeScopeContext={
    isExpanded:tree.isExpanded,entriesAt:tree.entriesAt,isLoading:tree.isLoading,
    openRowContextMenu:(event,entry)=>menu.openAt(items(entry),{x:event.clientX,y:event.clientY}),
    openRowKebabMenu:(event,entry)=>menu.openAtElement(items(entry),event.currentTarget as HTMLElement),
}
provide(FILE_TREE_CONTEXT_KEY,{workspace:context,agent:context})
</script>
<template>
    <section :aria-label="directory.name" :data-testid="'additional-directory-'+directory.id" class="border-b border-base-300/60">
        <div class="flex items-center min-w-0">
            <button type="button" :aria-expanded="open" :title="directory.path" class="flex items-center gap-1 px-2 py-1.5 min-w-0 flex-1 text-left hover:bg-base-300" @click="toggle">
                <ChevronDownIcon v-if="open" class="size-3.5 shrink-0 text-base-content/50"/>
                <ChevronRightIcon v-else class="size-3.5 shrink-0 text-base-content/50"/>
                <span class="truncate font-medium">{{ directory.name }}</span>
            </button>
            <div v-if="open" class="flex gap-0.5 pr-1 shrink-0">
                <button type="button" class="btn btn-ghost btn-xs btn-square" :aria-label="$t('workspace.menu.newFile')" :title="$t('workspace.menu.newFile')" @click="runNewFileFlow(rootArgs())"><DocumentPlusIcon class="size-4"/></button>
                <button type="button" class="btn btn-ghost btn-xs btn-square" :aria-label="$t('workspace.menu.newDir')" :title="$t('workspace.menu.newDir')" @click="runNewDirFlow(rootArgs())"><FolderPlusIcon class="size-4"/></button>
                <button type="button" class="btn btn-ghost btn-xs btn-square" :aria-label="$t('workspace.menu.upload')" :title="$t('workspace.menu.upload')" @click="runUploadFlow(rootArgs())"><ArrowUpOnSquareIcon class="size-4"/></button>
                <button type="button" class="btn btn-ghost btn-xs btn-square" :aria-label="$t('common.refresh')" :title="$t('common.refresh')" @click="refresh"><ArrowPathIcon class="size-4"/></button>
            </div>
        </div>
        <div v-if="open">
            <div v-if="tree.isLoading('')&&!root" class="p-2 text-base-content/60"><span class="loading loading-spinner loading-xs mr-1"/>{{ $t('common.loading') }}</div>
            <div v-else-if="tree.errorAt('')" class="p-2 text-error text-xs break-words">{{ tree.errorAt('') }}</div>
            <template v-else-if="root">
                <FileTreeNode v-for="entry in root.entries" :key="entry.path" :entry="entry" :on-click="onClickEntry" :on-click-repo-badge="onClickRepoBadge" :depth="0"/>
                <div v-if="root.truncated" class="p-2 text-xs text-warning">{{ $t('workspace.truncated') }}</div>
            </template>
        </div>
    </section>
</template>
