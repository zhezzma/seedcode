import { repoPath, repoDirectoryId, type WorkspaceRepoRef } from "../utils/workspace-repo.ts"
/**
 * Workspace 面板专用的强类型 API wrapper。
 *
 * 后端契约见：docs/superpowers/specs/2026-05-17-workspace-panel-design.md
 *
 * 设计考量：
 * - 不复用 ./api-client 是为了让 node:test 跳过测试时不依赖上游的 toast/store 链，
 *   也避免 workspace 面板的错误会被默认 toast 提醒污染。错误让上层 composable 自己
 *   决定如何呈现（内联在 panel 区域中）。
 */
import { useUiSettingsStore } from '../stores/setting.ts'
import { saveUrlToSystemFile } from '../utils/fileDownload.ts'

export class WorkspaceApiError extends Error {
    code: number
    readonly errorCode?: string
    constructor(message: string, code: number, errorCode?: string) {
        super(message)
        this.name = 'WorkspaceApiError'
        this.code = code
        this.errorCode = errorCode
    }
}

function baseUrl(): string {
    const settings = useUiSettingsStore()
    const url = settings.apiBaseUrl?.trim() || ''
    return url.replace(/\/+$/, '')
}

function authHeaders(): Record<string, string> {
    const settings = useUiSettingsStore()
    const headers: Record<string, string> = {}
    if (settings.token?.trim()) {
        headers['Authorization'] = `Bearer ${settings.token.trim()}`
    }
    return headers
}

async function wsGet<T>(path: string): Promise<T> {
    const url = `${baseUrl()}${path}`
    const response = await fetch(url, { method: 'GET', headers: authHeaders() })
    return await readResponse<T>(response)
}

async function wsPut<T>(path: string, body: unknown): Promise<T> {
    const url = `${baseUrl()}${path}`
    const response = await fetch(url, {
        method: 'PUT',
        headers: { ...authHeaders(), 'content-type': 'application/json' },
        body: JSON.stringify(body),
    })
    return await readResponse<T>(response)
}

async function wsPost<T>(path: string, body?: unknown): Promise<T> {
    const url = `${baseUrl()}${path}`
    const init: RequestInit = { method: 'POST', headers: { ...authHeaders() } }
    if (body !== undefined) {
        init.headers = { ...init.headers, 'content-type': 'application/json' }
        init.body = JSON.stringify(body)
    }
    const response = await fetch(url, init)
    return await readResponse<T>(response)
}

async function wsDelete<T>(path: string): Promise<T> {
    const url = `${baseUrl()}${path}`
    const response = await fetch(url, { method: 'DELETE', headers: authHeaders() })
    return await readResponse<T>(response)
}

async function assertOk(response: Response): Promise<void> {
    if (response.ok) return
    let msg = `HTTP ${response.status}`
    let errorCode: string | undefined
    try {
        const body = await response.json()
        if (body?.error) msg = body.error
        if (typeof body?.errorCode === 'string' && body.errorCode) {
            errorCode = body.errorCode
        }
    } catch { /* 非 JSON / 二进制错误体，保留 HTTP 状态文案 */ }
    throw new WorkspaceApiError(msg, response.status, errorCode)
}

async function readResponse<T>(response: Response): Promise<T> {
    await assertOk(response)
    const body = await response.json()
    // 严格信封：非对象 / ok !== true 一律抛错；payload 允许缺省（{ ok: true } = 合法空载荷 → undefined）
    if (!body || typeof body !== 'object' || body.ok !== true) {
        const msg = (body && typeof body === 'object' && typeof body.error === 'string' && body.error)
            ? body.error
            : 'Invalid API response envelope'
        const code = (body && typeof body === 'object' && typeof body.code === 'number')
            ? body.code
            : 500
        const errorCode = (body && typeof body === 'object' && typeof body.errorCode === 'string' && body.errorCode)
            ? body.errorCode
            : undefined
        throw new WorkspaceApiError(msg, code, errorCode)
    }
    return body.payload as T
}

export type EntryType = 'dir' | 'file' | 'symlink'

export interface TreeEntry {
    name: string
    path: string
    type: EntryType
    size: number
    mtimeMs: number
    isGitRepo?: boolean
}

export interface TreeResult {
    root: string
    path: string
    entries: TreeEntry[]
    truncated?: true
}

export interface RepoSummary {
    directoryId?: string
    directoryName?: string
    repoIdentity?: string
    name: string
    path: string
    branch: string | null
    head: string | null
    dirty: number
    ahead: number
    behind: number
    error?: string
}

export type FileStatus = 'M' | 'A' | 'D' | 'R' | 'C' | 'U' | 'T' | '?'

export interface FileChange {
    path: string
    status: FileStatus
    oldPath?: string
}

export interface RepoStatus {
    repoIdentity?:string
    branch: string | null
    upstream: string | null
    head: string | null
    ahead: number
    behind: number
    staged: FileChange[]
    unstaged: FileChange[]
    untracked: FileChange[]
}

export interface CommitMeta {
    sha: string
    shortSha: string
    author: string
    authorDate: string
    subject: string
    /** 提交正文（不含标题）；单行提交时为空。 */
    body?: string
}

export type DiffMode = 'unstaged' | 'staged' | 'commit' | 'untracked'

export interface DiffResult {
    mode: DiffMode
    file: string
    binary: boolean
    truncated: boolean
    diff: string
}

export interface CommitFile {
    path: string
    status: 'M' | 'A' | 'D' | 'R' | 'C' | 'T'
    oldPath?: string
}

export interface FileContent {
    path: string
    sourcePath?: string
    binary: boolean
    truncated: boolean
    content: string
}

export interface FileVersions {
    mode: DiffMode
    file: string
    sourcePath: string
    binary: boolean
    truncated: boolean
    /** before/after 为 null 表示该侧不存在（新增/删除）。binary=true 时两侧均为 null。 */
    before: string | null
    after: string | null
}

const base = (agentId: string) => `/api/agents/${encodeURIComponent(agentId)}/workspace`
/** Additional roots use only the configured stable directory id. */
function directoryQuery(directoryId?: string, existing = true): string {
    return directoryId === undefined ? '' : `${existing ? '&' : '?'}directoryId=${encodeURIComponent(directoryId)}`
}


export function fetchTree(agentId: string, path: string, directoryId?: string): Promise<TreeResult> {
    const qs = path ? `?path=${encodeURIComponent(path)}` : ''
    return wsGet<TreeResult>(`${base(agentId)}/tree${qs}${directoryQuery(directoryId, !!qs)}`)
}

export function fetchRepos(
    agentId: string,
    opts?: { refresh?: boolean; directoryId?: string },
): Promise<{ repos: RepoSummary[] }> {
    // refresh=1：服务端先对各仓 git fetch 刷 upstream 再返回（走网络）。仅 git 面板
    // 挂载/手动刷新传；工具卡点击链路只用它做仓库发现，保持纯本地不碰网络。
    const qs = opts?.refresh ? "?refresh=1" : ""
    return wsGet(`${base(agentId)}/repos${qs}${directoryQuery(opts?.directoryId, !!qs)}`)
}

export function fetchStatus(
    agentId: string,
    repo: WorkspaceRepoRef,
    opts?: { refresh?: boolean; expectedRepoIdentity?:string },
): Promise<RepoStatus> {
    const params = new URLSearchParams({ repo: repoPath(repo) })
    // refresh=1：服务端先 git fetch 刷 upstream 再返回（走网络）。仅手动刷新时传，
    // 否则 ↓behind 永远基于上次 fetch 的本地 remote-tracking ref，恒为旧值。
    if (repoDirectoryId(repo) !== undefined) params.set('directoryId', repoDirectoryId(repo)!)
    if (opts?.refresh) params.set('refresh', '1')
    if(opts?.expectedRepoIdentity)params.set('expectedRepoIdentity',opts.expectedRepoIdentity)
    return wsGet(`${base(agentId)}/repo/status?${params.toString()}`)
}

export function fetchLog(
    agentId: string,
    repo: WorkspaceRepoRef,
    opts?: { limit?: number; skip?: number },
): Promise<{ commits: CommitMeta[] }> {
    const params = new URLSearchParams({ repo: repoPath(repo) })
    if (repoDirectoryId(repo) !== undefined) params.set('directoryId', repoDirectoryId(repo)!)
    if (opts?.limit !== undefined) params.set('limit', String(opts.limit))
    if (opts?.skip !== undefined) params.set('skip', String(opts.skip))
    return wsGet(`${base(agentId)}/repo/log?${params.toString()}`)
}

export interface DiffArgs {
    repo: WorkspaceRepoRef
    mode: DiffMode
    file: string
    ref?: string
}

export function fetchDiff(agentId: string, args: DiffArgs): Promise<DiffResult> {
    const params = new URLSearchParams({
        repo: repoPath(args.repo),
        mode: args.mode,
        file: args.file,
    })
    if (repoDirectoryId(args.repo) !== undefined) params.set('directoryId', repoDirectoryId(args.repo)!)
    if (args.ref) params.set('ref', args.ref)
    return wsGet(`${base(agentId)}/repo/diff?${params.toString()}`)
}

export function fetchCommitFiles(
    agentId: string,
    repo: WorkspaceRepoRef,
    ref: string,
): Promise<{ ref: string; files: CommitFile[] }> {
    return wsGet(`${base(agentId)}/repo/commit/files?repo=${encodeURIComponent(repoPath(repo))}&ref=${encodeURIComponent(ref)}${directoryQuery(repoDirectoryId(repo))}`)
}

/** 读取单个文件内容（agent-scoped，resolveSafe 保护）。 */
export function fetchFile(agentId: string, path: string, directoryId?: string): Promise<FileContent> {
    return wsGet<FileContent>(`${base(agentId)}/file?path=${encodeURIComponent(path)}${directoryQuery(directoryId)}`)
}

type FileScope = 'workspace' | 'agent' | 'absolute'

/** raw / download 端点的 URL 与鉴权头构造（fetchRawFile / downloadToFile 共用）：
 *  - workspace → /raw 或 /download
 *  - agent → /agent-raw 或 /agent-download（后端带 workspace/sessions 顶层过滤）
 *  - absolute → /assets/ 前缀直连服务端公开静态端点（image-gen 等 session 图片地址，无需 auth），
 *    真实文件系统绝对路径走 /api/files/raw 或 /api/files/download（无沙箱）。 */
function rawRequestTarget(
    agentId: string,
    path: string,
    scope: FileScope,
    kind: 'raw' | 'download',
    directoryId?: string,
): { url: string; headers: Record<string, string> | undefined } {
    if (scope === 'absolute') {
        const isAssetUrl = path.startsWith('/assets/')
        return {
            url: isAssetUrl
                ? `${baseUrl()}${path}`
                : `${baseUrl()}/api/files/${kind}?path=${encodeURIComponent(path)}`,
            headers: isAssetUrl ? undefined : authHeaders(),
        }
    }
    const endpoint = scope === 'agent' ? `agent-${kind}` : kind
    return {
        url: `${baseUrl()}${base(agentId)}/${endpoint}?path=${encodeURIComponent(path)}${directoryQuery(scope === "workspace" ? directoryId : undefined)}`,
        headers: authHeaders(),
    }
}

/** 拉取媒体文件的原始字节（raw 端点白名单内的图片/音频/视频）。返回 Blob，调用方负责转为
 *  object URL 并在不用时 revokeObjectURL。signal 用于中止下载（切文件/卸载时，
 *  避免下载完成后创建无人 revoke 的 objectURL）。 */
export async function fetchRawFile(
    agentId: string,
    path: string,
    scope: FileScope = 'workspace',
    signal?: AbortSignal,
    options?: { maxBytes?: number; directoryId?: string },
): Promise<Blob> {
    const { url, headers } = rawRequestTarget(agentId, path, scope, 'raw', options?.directoryId)
    const response = await fetch(url, { method: 'GET', headers, signal })
    await assertOk(response)
    // content-length 预检：大文件不整段 blob() 进 WebView 内存（移动端 OOM/长白屏）。
    const maxBytes = options?.maxBytes
    rejectIfTooLarge(response, maxBytes)
    // 缺或非法 content-length 且设置了 maxBytes 时（代理剥离 / chunked 传输 / 空串或非数字头）：
    // 流式读取并累计字节，超限即 cancel reader 并抛 413，防止无界缓冲导致 WebView OOM。
    const rawContentLength = response.headers.get('content-length')?.trim()
    const hasContentLength = rawContentLength !== undefined && /^\d+$/.test(rawContentLength)
    if (maxBytes !== undefined && !hasContentLength && response.body?.getReader) {
        const reader = response.body.getReader()
        const chunks: BlobPart[] = []
        let total = 0
        try {
            while (true) {
                const { done, value } = await reader.read()
                if (done) break
                if (!value || value.byteLength === 0) continue
                total += value.byteLength
                if (total > maxBytes) {
                    await reader.cancel().catch(() => { /* ignore */ })
                    throw new WorkspaceApiError(
                        `文件过大（超过 ${(maxBytes / 1024 / 1024).toFixed(1)} MB），请改用下载`,
                        413,
                    )
                }
                chunks.push(value)
            }
        } finally {
            reader.releaseLock()
        }
        const type = response.headers.get('content-type') || ''
        return new Blob(chunks, type ? { type } : undefined)
    }
    return await response.blob()
}

/** 媒体预览的大小预检：超限抛错引导走下载（下载通道无此限制） */
function rejectIfTooLarge(response: Response, maxBytes: number | undefined): void {
    if (maxBytes === undefined) return
    const raw = response.headers.get('content-length')?.trim()
    if (!raw || !/^\d+$/.test(raw)) return
    const declared = Number(raw)
    if (declared > maxBytes) {
        throw new WorkspaceApiError(
            `文件过大（${(declared / 1024 / 1024).toFixed(1)} MB），请改用下载`,
            413,
        )
    }
}

/** 流式下载文件到系统下载目录，返回落盘路径（供 toast）。大文件（百 MB 级，
 *  如打包产物 APK）必须走这条通道：整块 blob + base64 + IPC 副本（~3.7×）会在 Android
 *  WebView 直接 OOM 崩溃；本通道 fetch 流式读取、4MB 分块中转 Rust 落盘，
 *  内存峰值与文件大小无关（见 fileDownload.saveUrlToSystemFile）。 */
export async function downloadToFile(
    agentId: string,
    path: string,
    fileName: string,
    scope: FileScope = 'workspace',
    directoryId?: string,
): Promise<string> {
    const { url, headers } = rawRequestTarget(agentId, path, scope, 'download', directoryId)
    return saveUrlToSystemFile(url, headers, fileName)
}

/** 上传单个文件到 workspace 下指定父目录（multipart `file` 字段）。
 *  parentPath 为相对 workspace 根的目录路径（"" 表示根）。name 取自 file.name，
 *  目标已存在则服务端返回 409（不静默覆写）。
 *  与 fetchRawFile 一样绕过 wsPost：multipart 不走 JSON。 */
export async function uploadFile(
    agentId: string,
    parentPath: string,
    file: File,
    directoryId?: string,
): Promise<{ path: string; bytes: number }> {
    const qs = parentPath ? `?path=${encodeURIComponent(parentPath)}` : ''
    const url = `${baseUrl()}${base(agentId)}/upload${qs}${directoryQuery(directoryId, !!qs)}`
    const form = new FormData()
    form.append('file', file)
    const response = await fetch(url, { method: 'POST', headers: authHeaders(), body: form })
    return await readResponse<{ path: string; bytes: number }>(response)
}

export {
    type MediaKind,
    IMAGE_EXTS,
    AUDIO_EXTS,
    VIDEO_EXTS,
    BINARY_EXTS,
    mediaKindFromPath,
    isBinaryExt,
} from '../utils/media-kind.ts'

/** 按扩展名判断是否为可预览文件。返回类型供调用方区分 html / md / svg 各预览分支；
 *  null 表示不可预览。父子组件共同的唯一权威源，避免两处各写一份正则失同。 */
export function previewableExt(path: string): 'html' | 'md' | 'svg' | null {
    if (/\.html?$/i.test(path)) return 'html'
    if (/\.(md|markdown)$/i.test(path)) return 'md'
    if (/\.svg$/i.test(path)) return 'svg'
    return null
}

/** 覆写已存在的文件（agent-scoped，拒绝创建、拒绝写目录/越界）。 */
export function saveFile(
    agentId: string,
    path: string,
    content: string,
    expectedSourcePath?: string,
    directoryId?: string,
): Promise<{ path: string; bytes: number }> {
    return wsPut(`${base(agentId)}/file?path=${encodeURIComponent(path)}${directoryQuery(directoryId)}`, { content, expectedSourcePath })
}

/** 创建新文件（workspace scope）。content 默认 ""，路径已存在 → 409。 */
export function createFile(
    agentId: string,
    path: string,
    content?: string,
    directoryId?: string,
): Promise<{ path: string; bytes: number }> {
    return wsPost(`${base(agentId)}/file?path=${encodeURIComponent(path)}${directoryQuery(directoryId)}`, { content: content ?? '' })
}

/** 创建目录（workspace scope）。mkdir -p 语义，已存在 idempotent。 */
export function createDir(
    agentId: string,
    path: string,
    directoryId?: string,
): Promise<{ path: string; alreadyExists: boolean }> {
    return wsPost(`${base(agentId)}/dir?path=${encodeURIComponent(path)}${directoryQuery(directoryId)}`)
}

/** 删除普通文件（workspace scope）。 */
export function deleteFile(agentId: string, path: string, directoryId?: string): Promise<{ path: string }> {
    return wsDelete(`${base(agentId)}/file?path=${encodeURIComponent(path)}${directoryQuery(directoryId)}`)
}

/** 递归删除目录（workspace scope）。 */
export function deleteDir(agentId: string, path: string, directoryId?: string): Promise<{ path: string }> {
    return wsDelete(`${base(agentId)}/dir?path=${encodeURIComponent(path)}${directoryQuery(directoryId)}`)
}

/** 同目录内重命名文件或目录（workspace scope）。newName 须为单个路径段。
 *  返回新旧相对路径，调用方据此刷新树 / 关闭旧 viewer。 */
export function renameEntry(
    agentId: string,
    path: string,
    newName: string,
    directoryId?: string,
): Promise<{ path: string; oldPath: string }> {
    return wsPost(`${base(agentId)}/rename?path=${encodeURIComponent(path)}${directoryQuery(directoryId)}`, { newName })
}

/** 读 agent 配置目录子项 (workspace/sessions 在顶层被后端过滤)。 */
export function fetchAgentTree(agentId: string, path: string): Promise<TreeResult> {
    const qs = path ? `?path=${encodeURIComponent(path)}` : ''
    return wsGet<TreeResult>(`${base(agentId)}/agent-tree${qs}`)
}

/** 读任意绝对路径目录的子项列表（输入框 @ 路径补全的 absolute 分支）。
 *  走 /api/files/tree，无沙箱限制——与 /api/files/open 同一信任级别（认证用户）。
 *  契约与 workspace tree 同形（listDirTreeEntries 共用），entry.path 为绝对路径。 */
export function fetchAbsoluteTree(path: string): Promise<TreeResult> {
    return wsGet<TreeResult>(`/api/files/tree?path=${encodeURIComponent(path)}`)
}

/** 读任意绝对路径文件（工具调用返回的真实文件系统路径，不属于任何 agent 沙箱）。
 *  走 /api/files/open，无 resolveSafe 越界保护（与 workspace scope 的语义不同）。
 *  后端已复用 workspace 的二进制检测 / 5MB 截断，返回完整 FileContent 契约，这里直接透传。 */
export function fetchAbsoluteFile(path: string): Promise<FileContent> {
    return wsPost<FileContent>(`/api/files/open`, { path })
}

/** 覆写任意绝对路径文件。走 /api/files/save。 */
export function saveAbsoluteFile(
    path: string,
    content: string,
): Promise<{ success: true }> {
    return wsPost(`/api/files/save`, { path, content })
}

/** 读 agent 配置目录下的文件。 */
export function fetchAgentFile(agentId: string, path: string): Promise<FileContent> {
    return wsGet<FileContent>(`${base(agentId)}/agent-file?path=${encodeURIComponent(path)}`)
}

/** 覆写 agent 配置目录下已存在的文件。 */
export function saveAgentFile(
    agentId: string,
    path: string,
    content: string,
    expectedSourcePath?: string,
): Promise<{ path: string; bytes: number }> {
    return wsPut(`${base(agentId)}/agent-file?path=${encodeURIComponent(path)}`, { content, expectedSourcePath })
}

/** 创建新文件（agent scope）。顶层拒 workspace/ 与 sessions/。 */
export function createAgentFile(
    agentId: string,
    path: string,
    content?: string,
): Promise<{ path: string; bytes: number }> {
    return wsPost(`${base(agentId)}/agent-file?path=${encodeURIComponent(path)}`, { content: content ?? '' })
}

/** 创建目录（agent scope）。 */
export function createAgentDir(
    agentId: string,
    path: string,
): Promise<{ path: string; alreadyExists: boolean }> {
    return wsPost(`${base(agentId)}/agent-dir?path=${encodeURIComponent(path)}`)
}

/** 删除普通文件（agent scope）。 */
export function deleteAgentFile(agentId: string, path: string): Promise<{ path: string }> {
    return wsDelete(`${base(agentId)}/agent-file?path=${encodeURIComponent(path)}`)
}

/** 递归删除目录（agent scope）。 */
export function deleteAgentDir(agentId: string, path: string): Promise<{ path: string }> {
    return wsDelete(`${base(agentId)}/agent-dir?path=${encodeURIComponent(path)}`)
}

/** 同目录内重命名文件或目录（agent scope）。顶层拒 workspace/ 与 sessions/。 */
export function renameAgentEntry(
    agentId: string,
    path: string,
    newName: string,
): Promise<{ path: string; oldPath: string }> {
    return wsPost(`${base(agentId)}/agent-rename?path=${encodeURIComponent(path)}`, { newName })
}

// ── Git 仓库 mutation: stage / unstage / discard / commit ──
// files 缺省 = 全部；discard 是危险操作，调用者负责 confirm。

/** git add -A。files 为空指全部（unstaged + untracked + deleted）。 */
export function stageFiles(agentId: string, repo: WorkspaceRepoRef, files?: string[], expectedRepoIdentity?:string): Promise<{ ok: true }> {
    return wsPost(
        `${base(agentId)}/repo/stage?repo=${encodeURIComponent(repoPath(repo))}${directoryQuery(repoDirectoryId(repo))}${expectedRepoIdentity ? "&expectedRepoIdentity="+encodeURIComponent(expectedRepoIdentity) : ""}`,
        files === undefined ? undefined : { files },
    )
}

/** git reset HEAD --。files 为空指取消全部暂存。 */
export function unstageFiles(agentId: string, repo: WorkspaceRepoRef, files?: string[], expectedRepoIdentity?:string): Promise<{ ok: true }> {
    return wsPost(
        `${base(agentId)}/repo/unstage?repo=${encodeURIComponent(repoPath(repo))}${directoryQuery(repoDirectoryId(repo))}${expectedRepoIdentity ? "&expectedRepoIdentity="+encodeURIComponent(expectedRepoIdentity) : ""}`,
        files === undefined ? undefined : { files },
    )
}

/** 丢弃修改。全部：chekout -- . + clean -fd；指定：tracked 走 restore，untracked 删文件。 */
export function discardFiles(agentId: string, repo: WorkspaceRepoRef, files?: string[], expectedRepoIdentity?:string): Promise<{ ok: true }> {
    return wsPost(
        `${base(agentId)}/repo/discard?repo=${encodeURIComponent(repoPath(repo))}${directoryQuery(repoDirectoryId(repo))}${expectedRepoIdentity ? "&expectedRepoIdentity="+encodeURIComponent(expectedRepoIdentity) : ""}`,
        files === undefined ? undefined : { files },
    )
}

/** git commit -m。message 为空 / 空白 → 400；nothing-to-commit 等错误 → 400 + 消息透明。 */
export function commitChanges(
    agentId: string,
    repo: WorkspaceRepoRef,
    message: string,
    expectedRepoIdentity?:string,
): Promise<{ ok: true; head: string | null; output: string }> {
    return wsPost(
        `${base(agentId)}/repo/commit?repo=${encodeURIComponent(repoPath(repo))}${directoryQuery(repoDirectoryId(repo))}${expectedRepoIdentity ? "&expectedRepoIdentity="+encodeURIComponent(expectedRepoIdentity) : ""}`,
        { message },
    )
}

/** 同步仓库：git pull 整合远程更改 + 本地领先则 git push。
 *  无上游分支 → 400；pull 冲突 → stderr 首行透明返回。 */
export function syncRepo(
    agentId: string,
    repo: WorkspaceRepoRef,
    expectedRepoIdentity?:string,
): Promise<{ ok: true; head: string | null; pulled: string; pushed: boolean; pushOutput: string }> {
    return wsPost(`${base(agentId)}/repo/sync?repo=${encodeURIComponent(repoPath(repo))}${directoryQuery(repoDirectoryId(repo))}${expectedRepoIdentity ? "&expectedRepoIdentity="+encodeURIComponent(expectedRepoIdentity) : ""}`)
}

/** 拉 diff 两侧完整文本，供 monaco diff editor 使用。 */
export function fetchFileVersions(agentId: string, args: DiffArgs): Promise<FileVersions> {
    const params = new URLSearchParams({
        repo: repoPath(args.repo),
        mode: args.mode,
        file: args.file,
    })
    if (repoDirectoryId(args.repo) !== undefined) params.set('directoryId', repoDirectoryId(args.repo)!)
    if (args.ref) params.set('ref', args.ref)
    return wsGet<FileVersions>(`${base(agentId)}/repo/file-versions?${params.toString()}`)
}
