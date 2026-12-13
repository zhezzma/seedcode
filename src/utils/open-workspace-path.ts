import { fetchRepos, fetchStatus, fetchTree } from '../composables/workspace-api'
import {
    findRepoFor,
    isAbsolutePath,
    isAssetUrl,
    joinPath,
    pickDiffMode,
    toRepoRelative,
    toSlash,
    toWorkspaceRelative,
} from './tool-file-paths'

export interface WorkspacePathViewer {
    openAbsolute(path: string): void
    openFile(path: string): void
    openDiff(opts: { repo: string; mode: 'working' | 'staged' | 'unstaged' | 'untracked' | 'commit'; file: string; deleted?: boolean }): void
}

// 模块级缓存：跨工具卡与扩展调用共享并做并发去重
const wsRootCache = new Map<string, Promise<string>>()
const reposCache = new Map<string, Promise<{ path: string }[]>>()

export function clearWorkspacePathCaches(): void {
    wsRootCache.clear()
    reposCache.clear()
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
 * 优先打开工作区文件的 git diff（工作区外 / 非 git 仓库 / 文件干净 / /assets URL 时回退直接打开）。
 * `getActiveAgentId` 用于跨 await 校验用户是否已切换 agent，避免旧 agent 解析结果张冠李戴。
 */
export async function openWorkspacePathWithDiff(
    rawPath: string,
    getActiveAgentId: () => string,
    viewer: WorkspacePathViewer,
): Promise<void> {
    const agentId = getActiveAgentId()
    if (isAssetUrl(rawPath) || !agentId) {
        viewer.openAbsolute(toSlash(rawPath))
        return
    }
    try {
        const [root, repos] = await Promise.all([ensureWorkspaceRoot(agentId), ensureRepos(agentId)])
        if (getActiveAgentId() !== agentId) return
        const abs = isAbsolutePath(rawPath) ? toSlash(rawPath) : joinPath(root, rawPath)
        const wsRel = toWorkspaceRelative(root, abs)
        if (!wsRel) {
            viewer.openAbsolute(abs)
            return
        }
        const repo = findRepoFor(wsRel, repos)
        if (!repo) {
            viewer.openAbsolute(abs)
            return
        }
        const repoRel = toRepoRelative(repo, wsRel)
        const status = await fetchStatus(agentId, repo)
        if (getActiveAgentId() !== agentId) return
        const mode = pickDiffMode(status, repoRel)
        if (!mode) {
            viewer.openAbsolute(abs)
            return
        }
        const deleted =
            mode !== 'untracked' &&
            status[mode].some((c) => c.path === repoRel && c.status === 'D')
        viewer.openDiff({ repo, mode, file: repoRel, deleted })
    } catch {
        if (getActiveAgentId() !== agentId) return
        if (isAbsolutePath(rawPath)) viewer.openAbsolute(toSlash(rawPath))
        else viewer.openFile(toSlash(rawPath))
    }
}
