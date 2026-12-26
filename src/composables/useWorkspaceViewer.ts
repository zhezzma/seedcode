/**
 * Workspace Viewer 模式状态：决定聊天区是显示聊天还是显示 file/diff。
 *
 * 通过 useWorkspaceViewer().openFile() / openDiff() 进入；close() 退出。
 *
 * 路径语义：openFile(path) 传的是**相对于当前 agent workspace** 的路径；agentId 从
 * WorkspaceViewer 组件 props 接入，不编码进 target。
 */
import { computed, ref } from 'vue'
import { isBinaryExt } from './workspace-api.ts'
import type { DiffMode, ViewerTarget } from '../types/workspace.ts'

const current = ref<ViewerTarget | null>(null)
// 文件查看器覆盖在当前聊天上，独立导航历史，不切换会话路由或重建消息列表。
const history: ViewerTarget[] = []
// 查看器异步挂载，编辑器的保存/丢弃确认由实际挂载的组件负责。
let closeHandler: (() => Promise<void>) | null = null

function sameTarget(a: ViewerTarget, b: ViewerTarget): boolean {
    if (a.type !== b.type) return false
    if ('path' in a && 'path' in b) return a.path === b.path && (a.type !== 'file' || b.type !== 'file' || a.directoryId === b.directoryId)
    if (a.type === 'diff' && b.type === 'diff') return a.repo === b.repo && a.directoryId === b.directoryId && a.file === b.file && a.mode === b.mode && a.ref === b.ref
    if (a.type === 'text' && b.type === 'text') return a.content === b.content && a.title === b.title && a.language === b.language
    return false
}

function navigate(target: ViewerTarget) {
    const previous = current.value
    if (previous && sameTarget(previous, target) && previous !== invalidatedTarget.value) {
        navigateSeq.value += 1
        return
    }
    if (previous && previous !== invalidatedTarget.value) {
        history.push({ ...previous })
        if (history.length > 50) history.shift()
    }
    current.value = target
    navigateSeq.value += 1
}

/**
 * 全局 dirty 状态：WorkspaceFileView 在自己内容与 baseline 不一致时写入路径，清净时写 null。
 * 供跨组件（如 HomeView session 切换）检查有无未保存改动 + 提示丢弃。
 * 取 ref（而非仅依赖 fileView ref 链）是为了跨路由/跨 view 都能读到。
 */
const dirty = ref<{ path: string } | null>(null)
const invalidatedTarget = ref<ViewerTarget | null>(null)
/** 每次 open* 触发递增（含同目标重开），用于感知“从扩展弹层内打开文件”的时机。 */
const navigateSeq = ref(0)
/** 是否由扩展弹层（如 TraceDrawer）内打开而提升为全视口高阶浮层（z-[135]）。 */
const elevated = ref(false)

const _viewerState = {
    current,
    isActive: computed(() => current.value !== null),
    dirty,
    invalidated: computed(() => !!current.value && current.value === invalidatedTarget.value),
    navigateSeq,
    elevated,
    setElevated(value: boolean) {
        elevated.value = Boolean(value && current.value)
    },
    openFile(path: string, preview = false, directoryId?: string) {
        navigate({ type: 'file', path, ...(preview ? { preview } : {}), ...(directoryId !== undefined ? { directoryId } : {}) })
    },
    /** 打开 agent 配置目录下的文件（agent-tree 点击）。 */
    openAgentFile(path: string, preview = false) {
        navigate(preview ? { type: 'agent-file', path, preview } : { type: 'agent-file', path })
    },
    /** 打开任意绝对路径文件（工具调用返回的真实文件系统路径，或 /assets/ 开头的
     *  公开静态端点 URL）。与 openFile 的 workspace 相对路径不同：文本文件走
     *  /api/files/open（无 resolveSafe 越界保护），图片由 fetchRawFile 按前缀分流。 */
    openAbsolute(path: string, preview = false) {
        navigate(preview ? { type: 'absolute', path, preview } : { type: 'absolute', path })
    },
    /** 打开纯文本预览（工具结果 / 代码块全屏），只读展示，不落盘。
     *  language 可选：代码块全屏时传 markdown fence 的语言标签，让 monaco 按语言高亮
     *  （工具结果预览通常不传，回退到内容猜）。 */
    openText(content: string, title?: string, language?: string) {
        navigate(language !== undefined
            ? { type: 'text', content, title, language }
            : { type: 'text', content, title })
    },
    /** 打开 git diff 视图。所有 diff 入口（交付物面板 / git 面板 / 工具卡路径 /
     *  批量动作重开）都经此分流：
     *  仅工作区模式（mode === 'unstaged' || mode === 'untracked'）且非删除态的
     *  二进制文件（按扩展名，isBinaryExt）改开文件预览——git 对二进制的 diff
     *  只有「binary files differ」占位，无信息量；openFile 里媒体走原生
     *  <img>/<audio>/<video>，其余二进制走 fetchFile 的 binary banner（与树上
     *  直接点开同一体验）。deleted 例外：文件已不在盘上，预览必 404，维持 diff
     *  至少可见删除事实（调用方知情时传入）。
     *  mode === 'commit' || mode === 'staged' 的二进制文件禁止静默打开当前工作区
     *  最新版（盘上文件可能已变更或被删，会误导用户），改为进入 type: 'diff' 如实
     *  展示 binaryFile 提示。 */
    openDiff(args: { repo: string; directoryId?: string; mode: DiffMode; file: string; ref?: string; deleted?: boolean }) {
        if ((args.mode === 'unstaged' || args.mode === 'untracked') && !args.deleted && isBinaryExt(args.file)) {
            // 根仓库（"."）不产生 "./" 前缀（repoJoin 同语义）
            this.openFile(args.repo === '.' ? args.file : `${args.repo}/${args.file}`,false,args.directoryId)
            return
        }
        navigate({ type: 'diff', repo: args.repo, ...(args.directoryId !== undefined ? {directoryId:args.directoryId} : {}), mode: args.mode, file: args.file, ref: args.ref })
    },
    /** WorkspaceFileView 专用：跟随自身 isDirty + path 同步。 */
    setDirty(path: string | null) {
        dirty.value = path ? { path } : null
    },
    /** 记录用户手动切换的预览模式，以便返回时恢复。 */
    setPreviewMode(preview: boolean | 'visual' | undefined) {
        const target = current.value
        if (target && 'path' in target) {
            if (preview === undefined) delete target.preview
            else if (preview || /\.(md|markdown)$/i.test(target.path)) target.preview = preview
            else delete target.preview
        }
    },
    /** 返回上一文件；首个文件返回原会话，不动其滚动状态。 */
    back() {
        current.value = history.pop() ?? null
        dirty.value = null
        if (current.value === null) elevated.value = false
    },
    /** 挂载中的查看器提供唯一的保存等待与丢弃确认入口。 */
    registerCloseHandler(handler: () => Promise<void>) {
        closeHandler = handler
        return () => {
            if (closeHandler === handler) closeHandler = null
        }
    },
    /** 用户主动离开（包括重复点击当前会话），关闭整个查看器而非逐级返回。 */
    async requestClose(): Promise<boolean> {
        if (!current.value) return true
        if (closeHandler) await closeHandler()
        else this.close() // 异步组件尚未挂载，没有编辑器内容需要确认。
        return current.value === null
    },
    invalidateDirectory(directoryId: string) {
        for (let index=history.length-1;index>=0;index--) {
            const target=history[index]
            if((target.type==='file'||target.type==='diff')&&target.directoryId===directoryId)history.splice(index,1)
        }
        if((current.value?.type==='file'||current.value?.type==='diff')&&current.value.directoryId===directoryId){
            if (dirty.value) invalidatedTarget.value = current.value
            else {current.value=null; dirty.value=null; elevated.value=false}
        }
    },
    close() {
        history.length = 0
        // 关闭仅清状态，不刷 git status：单纯查看（含 diff / agent-file）不会改磁盘，
        // 重拉是纯浪费。真正会改磁盘的入口（WorkspaceFileView.save）自己负责通知 git store。
        current.value = null
        invalidatedTarget.value = null
        dirty.value = null
        elevated.value = false
    },
}

export const useWorkspaceViewer = () => _viewerState
