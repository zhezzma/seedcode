import { fetchRepos, fetchStatus, fetchTree } from './workspace-api.ts'
import type { DiffMode } from '../types/workspace.ts'
import { useConfirm } from './useConfirm.ts'
import { i18n } from '../i18n/index.ts'
import { matchAdditionalDirectory } from '../utils/markdown-file-path.ts'
import {
    findRepoFor,
    isAbsolutePath,
    isAssetUrl,
    joinPath,
    pickDiffMode,
    toRepoRelative,
    toSlash,
    toWorkspaceRelative,
} from '../utils/tool-file-paths.ts'

export interface WorkspacePathViewer {
    current?: { readonly value: unknown }
    dirty?: { readonly value: { path: string } | null }
    openAbsolute(path: string): void
    openFile(path: string, preview?: boolean, directoryId?: string): void
    openDiff(opts: { repo: string; directoryId?: string; mode: DiffMode; file: string; deleted?: boolean }): void
}

// 模块级缓存：跨工具卡与扩展调用共享并做并发去重
const wsRootCache = new Map<string, Promise<string>>()
const reposCache = new Map<string, Promise<{ path: string }[]>>()
// 并发点击单调序列号（后发起者胜）：避免慢请求晚到覆写新打开的 viewer.current
let openSeq = 0

export function clearWorkspacePathCaches(): void {
    wsRootCache.clear()
    reposCache.clear()
}

function tr(key: string): string {
    return (i18n.global as any).t(key)
}

/** 切目标前统一拦截未保存改动（对齐 WorkspaceTabFiles / WorkspaceTabGit 的 useConfirm 契约）。 */
async function confirmIfDirty(viewer: WorkspacePathViewer): Promise<boolean> {
    if (!viewer.dirty?.value) return true
    return await useConfirm().confirm(tr('workspace.unsavedChanges'), tr('common.confirm'))
}

/** 入口路径归一：trim + 统一 / + 剥离相对路径前导 ./（如扩展传入 ./src/a.ts）。 */
export function normalizeWorkspaceInputPath(rawPath: string): string {
    const trimmed = rawPath.trim()
    if (!trimmed) return ''
    const slashed = toSlash(trimmed)
    if (isAbsolutePath(slashed) || isAssetUrl(slashed)) return slashed
    return slashed.replace(/^(?:\.\/)+/, '')
}

function hasParentTraversal(rel: string): boolean {
    return rel.split('/').includes('..')
}

function ensureWorkspaceRoot(agentId: string): Promise<string> {
    let p = wsRootCache.get(agentId)
    if (!p) {
        p = fetchTree(agentId, '').then((t) => {
            const root = t.root || ''
            if (!root) throw new Error('workspace root unavailable')
            return root
        })
        wsRootCache.set(agentId, p)
        p.catch(() => {
            if (wsRootCache.get(agentId) === p) wsRootCache.delete(agentId)
        })
    }
    return p
}

function ensureRepos(agentId: string): Promise<{ path: string }[]> {
    let p = reposCache.get(agentId)
    if (!p) {
        p = fetchRepos(agentId).then((r) => r.repos || [])
        reposCache.set(agentId, p)
        p.catch(() => {
            if (reposCache.get(agentId) === p) reposCache.delete(agentId)
        })
    }
    return p
}

/**
 * 优先打开工作区文件的 git diff（工作区外 / /assets URL 走 openAbsolute；工作区内非 git 仓或文件干净走 openFile）。
 * `getActiveAgentId` 用于跨 await 校验用户是否已切换 agent，`openSeq` 防止并发点击乱序覆写。
 */
export async function openWorkspacePathWithDiff(
    rawPath: string,
    getActiveAgentId: () => string,
    viewer: WorkspacePathViewer,
    isCurrent: () => boolean = () => true,
    getDirectories: (agentId:string) => readonly {id:string;path:string}[] = () => [],
): Promise<boolean> {
    const targetAtStart = viewer.current?.value
    const stillCurrent = () => isCurrent() && viewer.current?.value === targetAtStart
    const normalized = normalizeWorkspaceInputPath(rawPath)
    if (!normalized || !stillCurrent()) return false

    const agentId = getActiveAgentId()
    const isAsset = isAssetUrl(normalized)
    const isAbs = isAbsolutePath(normalized)
    // 无活跃 agent 时无法解析工作区相对路径，绝不把相对路径错喂给 openAbsolute
    if (!isAsset && !agentId && !isAbs) return false

    const confirmedDirtyAtStart = Boolean(viewer.dirty?.value)
    if (!await confirmIfDirty(viewer)) return false
    if (!stillCurrent() || (!isAsset && agentId && getActiveAgentId() !== agentId)) return false

    const seq = ++openSeq

    if (isAsset || !agentId) {
        viewer.openAbsolute(normalized)
        return true
    }

    const canCommit = async (): Promise<boolean> => {
        if (!stillCurrent() || seq !== openSeq || getActiveAgentId() !== agentId) return false
        if (!confirmedDirtyAtStart && viewer.dirty?.value) {
            if (!await confirmIfDirty(viewer)) return false
            if (!stillCurrent() || seq !== openSeq || getActiveAgentId() !== agentId) return false
        }
        return true
    }

    if(isAbs){
        const extras=getDirectories(agentId)
        const match=matchAdditionalDirectory(normalized,extras)
        if(match){
            const currentRoot = () => {
                const current=matchAdditionalDirectory(normalized,getDirectories(agentId))
                return current?.directoryId===match.directoryId && current.path===match.path
            }
            try {
                const {repos}=await fetchRepos(agentId,{directoryId:match.directoryId})
                if(!currentRoot())return false
                const repo=findRepoFor(match.path,repos)
                if(repo){
                    const file=toRepoRelative(repo,match.path)
                    const status=await fetchStatus(agentId,{directoryId:match.directoryId,path:repo})
                    const mode=pickDiffMode(status,file)
                    if(mode){
                        if(!await canCommit()||!currentRoot())return false
                        viewer.openDiff({repo,directoryId:match.directoryId,mode,file,deleted:mode!=='untracked'&&status[mode].some(c=>c.path===file&&c.status==='D')})
                        return true
                    }
                }
            }catch{/* Keep the authorized directory file scope, never fall back to absolute. */}
            if(!await canCommit()||!currentRoot())return false
            viewer.openFile(match.path,false,match.directoryId)
            return true
        }
    }
    try {
        const [root, repos] = await Promise.all([ensureWorkspaceRoot(agentId), ensureRepos(agentId)])
        if (!stillCurrent() || seq !== openSeq || getActiveAgentId() !== agentId) return false
        const abs = isAbs ? normalized : joinPath(root, normalized)
        const wsRel = toWorkspaceRelative(root, abs)
        if (!wsRel || hasParentTraversal(wsRel)) {
            if (!await canCommit()) return false
            viewer.openAbsolute(abs)
            return true
        }
        const repo = findRepoFor(wsRel, repos)
        if (!repo) {
            if (!await canCommit()) return false
            viewer.openFile(wsRel)
            return true
        }
        const repoRel = toRepoRelative(repo, wsRel)
        const status = await fetchStatus(agentId, repo)
        if (!stillCurrent() || seq !== openSeq || getActiveAgentId() !== agentId) return false
        const mode = pickDiffMode(status, repoRel)
        if (!mode) {
            if (!await canCommit()) return false
            viewer.openFile(wsRel)
            return true
        }
        const deleted =
            mode !== 'untracked' &&
            status[mode].some((c) => c.path === repoRel && c.status === 'D')
        if (!await canCommit()) return false
        viewer.openDiff({ repo, mode, file: repoRel, deleted })
        return true
    } catch {
        if (!await canCommit()) return false
        if (isAbs) viewer.openAbsolute(normalized)
        else viewer.openFile(normalized)
        return true
    }
}
