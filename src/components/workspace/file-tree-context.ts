import type { InjectionKey } from 'vue'
import type { TreeEntry, TreeResult } from '../../composables/workspace-api'

export type FileTreeScope = 'workspace' | 'agent'

export interface FileTreeScopeContext {
    isExpanded: (path: string) => boolean
    entriesAt: (path: string) => TreeResult | null
    isLoading: (path: string) => boolean
    openRowContextMenu: (e: MouseEvent, entry: TreeEntry) => void
    openRowKebabMenu: (e: MouseEvent, entry: TreeEntry) => void
}

export interface FileTreeContext {
    workspace: FileTreeScopeContext
    agent: FileTreeScopeContext
}

export const FILE_TREE_CONTEXT_KEY: InjectionKey<FileTreeContext> = Symbol('FileTreeContext')
