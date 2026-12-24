import { isAbsolutePath, isAssetUrl, isServerSideAbsolutePath, toSlash } from './tool-file-paths.ts'

export interface MarkdownFileSource {
    path: string
    scope: 'workspace' | 'agent' | 'absolute'
    agentId: string
    directoryId?: string
    /** 会话工作目录是目录而不是 Markdown 文件。 */
    directory?: boolean
}

export interface MarkdownFileTarget {
    path: string
    scope: MarkdownFileSource['scope']
    directoryId?: string
}

/** 保留 URL 的 fragment/query 语义，再解码文件名（包括中文、空格、%23）。 */
function diskReference(href: string): string {
    const value = href.split(/[?#]/, 1)[0]
    try { return decodeURIComponent(value) } catch { return value }
}

/** 只在拥有源文件上下文时，把相对引用解释成文件，而非 API URL。 */
export function isMarkdownFileReference(href: string): boolean {
    const path = diskReference(href)
    if (!path || /^(?:\/assets\/|\/api\/|\/static\/|\/\/)/.test(path)) return false
    return isServerSideAbsolutePath(path) || !/^[a-z][a-z\d+.-]*:/i.test(path)
}

/** 归一化路径段，拒绝相对链接越出当前 scope；绝不自动提升为 absolute。 */
export function resolveMarkdownFilePath(href: string, source: MarkdownFileSource, directories: readonly {id:string;path:string}[] = []): MarkdownFileTarget | null {
    if (!isMarkdownFileReference(href)) return null
    const raw = diskReference(href)
    if (raw.includes('\0')) return null
    const explicitAbsolute = isServerSideAbsolutePath(raw)
    const scope = explicitAbsolute ? 'absolute' : source.scope
    if (!explicitAbsolute && !source.path && !source.directory) return null
    // 源文档路径已由查看器确定；正斜杠 UNC 是合法磁盘路径，不重新按 URL 猜测。
    if (scope === 'absolute' && !explicitAbsolute && (!isAbsolutePath(source.path) || isAssetUrl(source.path))) return null
    const base = source.directory ? toSlash(source.path).replace(/\/+$/, '')
        : toSlash(source.path).split('/').slice(0, -1).join('/')
    const candidate = explicitAbsolute ? toSlash(raw)
        : (base ? base + '/' : scope === 'absolute' ? '/' : '') + toSlash(raw)
    // 保留 Windows 盘符、UNC 共享根和 Unix 根；作用域相对路径没有根前缀。
    const root = scope === 'absolute'
        ? candidate.match(/^(?:[a-z]:\/|\/\/[^/]+\/[^/]+\/?|\/)/i)?.[0] ?? ''
        : ''
    if (scope === 'absolute' && !root) return null
    const parts: string[] = []
    for (const part of candidate.slice(root.length).split('/')) {
        if (!part || part === '.') continue
        if (part === '..') {
            if (!parts.length) return null
            parts.pop()
        } else {
            parts.push(part)
        }
    }
    if (!parts.length) return null
    const path=root + parts.join('/')
    if(explicitAbsolute){
        const extra=matchAdditionalDirectory(path,directories)
        if(extra)return {path:extra.path,scope:'workspace',directoryId:extra.directoryId}
    }
    return { path, scope, ...(!explicitAbsolute&&scope==='workspace'&&source.directoryId ? {directoryId:source.directoryId} : {}) }
}

/** 会话 cwd 优先；位于 agent 工作区内时仍走受范围约束的 workspace API。 */
export function sessionMarkdownSource(agentId: string, cwd?: string, workspaceDir?: string): MarkdownFileSource | undefined {
    if (!agentId) return undefined
    if (!cwd) return { path: '', scope: 'workspace', agentId, directory: true }
    if (!isAbsolutePath(cwd) || isAssetUrl(cwd)) return undefined
    if (workspaceDir && isAbsolutePath(workspaceDir) && !isAssetUrl(workspaceDir)) {
        const workspace = toSlash(workspaceDir).replace(/\/+$/, '')
        const directory = toSlash(cwd).replace(/\/+$/, '')
        const windows = /^[a-z]:|^\/\//i.test(workspace)
        const base = windows ? workspace.toLowerCase() : workspace
        const current = windows ? directory.toLowerCase() : directory
        if (current === base || current.startsWith(base + '/')) {
            return { path: current === base ? '' : directory.slice(workspace.length + 1), scope: 'workspace', agentId, directory: true }
        }
    }
    return { path: cwd, scope: 'absolute', agentId, directory: true }
}

/** Resolve explicit absolute references from the most specific configured root.
 * Never guess a basename or accept parent traversal in an unnormalized path. */
export function matchAdditionalDirectory(absolute:string,directories:readonly {id:string;path:string}[],allowRoot=false):{path:string;directoryId:string}|null{
    // Removing trailing separators must not turn a volume root into a
    // relative or empty path (C:/ -> C:, / -> '').
    const normalized = (path:string) => {
        const trimmed=toSlash(path).replace(/\/+$/,'')
        return !trimmed ? '/' : /^[a-z]:$/i.test(trimmed) ? trimmed+'/' : trimmed
    }
    const slashPath=toSlash(absolute)
    if(!isAbsolutePath(slashPath)||isAssetUrl(slashPath))return null
    const candidate=normalized(absolute)
    if(candidate.split('/').includes('..'))return null
    let match:{path:string;directoryId:string;length:number}|undefined
    for(const dir of directories){
        if(!isAbsolutePath(dir.path))continue
        const root=normalized(dir.path)
        if(root==='/'&&candidate.startsWith('//'))continue
        const windows=/^[a-z]:|^\/\//i.test(root)
        const base=windows?root.toLowerCase():root, target=windows?candidate.toLowerCase():candidate
        const prefix=root.endsWith('/')?root:root+'/'
        const comparisonPrefix=windows?prefix.toLowerCase():prefix
        const sameRoot=target===base
        if(!(allowRoot&&sameRoot)&&(!target.startsWith(comparisonPrefix)||candidate.length<=prefix.length))continue
        if(!match||root.length>match.length)match={path:sameRoot?'':candidate.slice(prefix.length),directoryId:dir.id,length:root.length}
    }
    return match?{path:match.path,directoryId:match.directoryId}:null
}
