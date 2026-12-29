import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const dir = path.dirname(fileURLToPath(import.meta.url))

function read(rel: string): string {
    return readFileSync(path.resolve(dir, '..', rel), 'utf8')
}

test('WorkspacePanel: 包含 tab 切换、splitter、close 与 width 应用', () => {
    const src = read('src/components/workspace/WorkspacePanel.vue')
    assert.match(src, /useWorkspacePanel/, 'WorkspacePanel must use the panel composable')
    assert.match(src, /WorkspaceTabFiles/, 'must render WorkspaceTabFiles')
    assert.match(src, /WorkspaceTabGit/, 'must render WorkspaceTabGit')
    assert.match(src, /role="tab"|tab-group|tab tab-/, 'must have tab UI')
    assert.match(src, /col-resize/, 'splitter must use col-resize cursor')
    assert.match(src, /:style=".*width/, 'panel width must bind from composable')
    // 移动端：接受 mobile prop，在移动模式下隐藏 splitter / 不用像素宽度
    assert.match(src, /mobile\??:\s*boolean/, 'must accept mobile prop')
    assert.match(src, /v-if="!mobile"/, 'splitter must be hidden in mobile drawer mode')
    // splitter 的 document mousemove/mouseup 仅在拖动期间按需挂载、mouseup/unmounted 卸载
    assert.doesNotMatch(src, /onMounted\s*\(/, 'must NOT permanently attach mousemove/mouseup on mount')
    assert.match(src, /function onSplitterMouseDown[\s\S]*?addEventListener\('mousemove'/, 'must attach mousemove on drag start')
    assert.match(src, /function onMouseUp[\s\S]*?detachDragListeners\(\)/, 'must detach drag listeners on mouseup')
    assert.match(src, /onUnmounted\([\s\S]*?detachDragListeners\(\)/, 'must detach drag listeners on unmount')
    // 扩展 workspace-tab 插槽、窗口键安全区与右键菜单放行
    assert.match(src, /getExtensionViewsBySlot\('workspace-tab'/, 'must query workspace-tab extension views')
    assert.match(src, /extensionTabItems/, 'must precompute extensionTabItems with sanitized iconSvg')
    assert.match(src, /manifestRefreshing/, 'must guard persisted ext tab reset against manifestRefreshing')
    assert.match(src, /manifestError/, 'must guard persisted ext tab reset and render manifestError')
    assert.match(src, /ExtensionViewHost/, 'must mount ExtensionViewHost for extension tabs')
    assert.match(src, /pr-\[144px\]/, 'must reserve desktop Tauri WindowControls space')
    assert.match(src, /panel\.activeTab\.value !== 'files' && panel\.activeTab\.value !== 'git'/, 'must skip panel context menu on agent and extension tabs')
})

test('WorkspaceTabFiles: 调用 tree composable + viewer.openFile', () => {
    const src = read('src/components/workspace/WorkspaceTabFiles.vue')
    assert.match(src, /useWorkspaceTree/)
    assert.match(src, /useWorkspaceViewer/)
    assert.match(src, /openFile\(entry\.path\)/, 'must call viewer.openFile with workspace-relative path')
    assert.match(src, /FileTreeNode/, 'must render recursive FileTreeNode component')
    // 底部 agent files 可折叠区
    assert.match(src, /useAgentFiles/, 'must use agent-files composable')
    assert.match(src, /CollapsibleSection/, 'must use shared CollapsibleSection')
    assert.match(src, /openAgentFile/, 'must dispatch viewer.openAgentFile for agent entries')
    assert.match(src, /<FileTreeNode[^>]*scope="agent"/, 'must render FileTreeNode with scope="agent" for agent dir')
    // 防回归：点击 tree 切文件前需要 dirty 确认
    assert.match(src, /useConfirm/, 'must import useConfirm to gate file switching when viewer is dirty')
    assert.match(src, /viewer\.dirty/, 'must read viewer.dirty before switching files')
    assert.match(src, /confirmIfDirty/, 'must guard openFile / openAgentFile with confirmIfDirty')
})

test('FileTreeNode: 递归、区分 file/dir/symlink、isGitRepo 徽章 + inject 共享上下文', () => {
    const src = read('src/components/workspace/FileTreeNode.vue')
    const tabSrc = read('src/components/workspace/WorkspaceTabFiles.vue')
    assert.match(src, /defineOptions\(\{ name: 'FileTreeNode'/, 'must declare name for self-recursion')
    assert.match(src, /isGitRepo/, 'must render git repo badge')
    assert.match(src, /symlink/, 'must handle symlink type')
    assert.match(src, /<FileTreeNode/, 'must self-recurse in template')
    assert.match(src, /onClick\(entry\)|onClick\(props\.entry\)/, 'must dispatch click to parent')
    // 上下文菜单与 store 经 provide/inject 上提到 WorkspaceTabFiles（每棵树 1 份，节点轻量化）
    assert.match(src, /props\.scope \?\? 'workspace'/, 'must default scope to workspace')
    assert.match(src, /inject\(FILE_TREE_CONTEXT_KEY\)/, 'node must inject shared tree context from WorkspaceTabFiles')
    assert.match(tabSrc, /provide\(FILE_TREE_CONTEXT_KEY/, 'WorkspaceTabFiles must provide shared tree context')
    assert.match(tabSrc, /buildFileMenuItems\(\{[\s\S]*?scope,/, 'WorkspaceTabFiles must build menu items with resolved scope')
    assert.match(src, /@contextmenu="onRowContextMenu"/, 'row must register contextmenu handler')
    assert.match(src, /lg:hidden[\s\S]{0,400}EllipsisVerticalIcon/,
        'kebab button must be mobile-only (lg:hidden + EllipsisVerticalIcon)')
    assert.match(src, /e\.stopPropagation\(\)/, 'kebab click must stop propagation to row click')
    assert.match(src, /e\.preventDefault\(\)/, 'contextmenu handler must preventDefault to suppress native menu')
    // a11y：kebab 作为菜单触发器必须被读屏器拍到
    assert.match(src, /aria-label="\$t\('workspace\.menu\.more'\)"/, 'kebab must have aria-label for screen readers')
    assert.match(src, /aria-haspopup="menu"/, 'kebab must declare aria-haspopup=menu')
})

test('WorkspaceTabFiles: toggleExpand 与 openFile 在父定义', () => {
    const src = read('src/components/workspace/WorkspaceTabFiles.vue')
    assert.match(src, /toggleExpand/, 'parent owns expand toggling')
    assert.match(src, /openFile/, 'parent owns viewer dispatch')
})

test('WorkspaceTabGit: 装配 RepoSelector + GitCommitBar + StatusGroup + HistoryList', () => {
    const src = read('src/components/workspace/WorkspaceTabGit.vue')
    const commitBar = read('src/components/workspace/git/GitCommitBar.vue')
    assert.match(src, /RepoSelector/)
    assert.match(src, /GitCommitBar/, 'must extract Commit Bar into GitCommitBar to isolate commitMessage reactivity')
    assert.match(src, /StatusGroup/)
    assert.match(src, /HistoryList/)
    assert.match(src, /useWorkspaceGit/)
    assert.match(src, /openDiff/, 'must call viewer.openDiff for status / commit clicks')
    // deleted 接线：openDiff 内二进制→预览分流靠它区分删除态（漏接 → 点已删
    // 二进制变成 404 预览而非维持 diff）
    assert.match(src, /deleted: change\.status === 'D'/, 'must pass deleted for binary diff routing')
    // 底部 history 被 CollapsibleSection 包裹
    assert.match(src, /CollapsibleSection/, 'must wrap HistoryList in CollapsibleSection')
    assert.match(src, /panel\.bottomSections/, 'must read history open state from panel composable')
    // Commit Bar（独立子组件隔离 commitMessage 响应式读，避免打字触发 StatusGroup 重渲）
    assert.doesNotMatch(src, /v-model="commitMessage"/, 'commitMessage input must live in GitCommitBar, not WorkspaceTabGit')
    assert.match(commitBar, /commitMessage/, 'GitCommitBar must bind a commit message via getCommitMessage/setCommitMessage')
    assert.match(commitBar, /git\.commit\(/, 'GitCommitBar must call git.commit')
    assert.match(src, /git\.stage\(/, 'must call git.stage for stage / stage all')
    assert.match(src, /git\.unstage\(/, 'must call git.unstage')
    assert.match(src, /git\.discard\(/, 'must call git.discard')
    // Ctrl/Cmd+Enter 提交
    assert.match(commitBar, /ctrlKey \|\| e\.metaKey/, 'must support Ctrl/Cmd+Enter to commit')
    // canCommit 门：需要 message + staged > 0 + 不在 mutation 中
    assert.match(commitBar, /canCommit/, 'must compute canCommit gating')
    assert.match(commitBar, /stagedCount/, 'must reflect staged count in UI')
    // 各组顶部 actions
    assert.match(src, /onStageAllChanges/, 'must expose stage-all for merged Changes group')
    assert.match(src, /onUnstageAll/, 'must expose unstage-all for staged group')
    assert.match(src, /onDiscardAllChanges/, 'must expose discard-all for merged Changes group')
    // 反面锁定：合并后不应再出现 untracked 专用的 handler
    assert.doesNotMatch(src, /onDiscardAllUntracked/, 'untracked-only handler removed after merge')
    // 行右键菜单工厂 & 声明式行内动作（仅点击时按稳定 key 分发，不在 v-for 逐行分配闭包、不按 i18n 译文反查）
    assert.match(src, /buildGitFileMenuItems/, 'must use buildGitFileMenuItems for per-row menus')
    assert.match(src, /buildGitInlineActionDescriptors/, 'must build declarative inline actions via single-source factory')
    assert.doesNotMatch(src, /\.find\(\(a\)\s*=>\s*a\.label\s*===\s*label\)/, 'must NOT look up inline actions by translated label')
    assert.match(src, /\.find\(\(a\)\s*=>\s*a\.key\s*===\s*key\)/, 'must dispatch inline actions by stable key')
    assert.match(src, /:inline-actions="stagedInlineActions"/, 'staged StatusGroup must use static inlineActions descriptor')
    assert.match(src, /:inline-actions="unstagedInlineActions"/, 'unstaged StatusGroup must use static inlineActions descriptor')
})

test('WorkspaceTabGit: 加载 workspaceRoot + 菜单传绝对路径 + HistoryList onOpenFile', () => {
    const src = read('src/components/workspace/WorkspaceTabGit.vue')
    // 加载工作区根目录绝对路径（拼 git 文件绝对路径用）
    assert.match(src, /git\.loadWorkspaceRoot/, 'must load workspaceRoot on mount')
    assert.match(src, /git\.workspaceRootFor\(/, 'must read workspaceRoot from the git store')
    // callbacksFor 给菜单工厂传 absolutePath（repoJoin 处理根仓库 "." 不产生 "./" 前缀）
    assert.match(src, /buildAbsolutePath\(git\.workspaceRootFor\(repo\), repoJoin\(repo, change\.path\)\)/, 'must compose absolute path as root + repoJoin(repo, change.path)')
    // commit 文件行也要打开工作区文件：透传 onOpenFile 给 HistoryList
    assert.match(src, /:on-open-file="openCommitFile"/, 'must pass onOpenFile to HistoryList for commit file open')
})

test('WorkspaceTabGit: 空白区点击刷新（无节流，每次点击都重拉）', () => {
    const src = read('src/components/workspace/WorkspaceTabGit.vue')
    // 滚动容器挂 @click.self：只有点到容器自身空白处才触发，
    // 列表行 / 按钮 / 输入框 / 下拉等子元素不受影响
    assert.match(src, /@click\.self="onBlankAreaClick"/, 'scroll container must bind click.self for blank-area refresh')
    // 复用 loadAll：status（refresh=1 顺带 fetch upstream）+ log，与切仓/顶部刷新同语义
    assert.match(src, /function onBlankAreaClick[\s\S]*?void loadAll\(repo\)/, 'blank click must reuse loadAll (status+log)')
    // 无选中仓库直接忽略
    assert.match(src, /function onBlankAreaClick[\s\S]*?if \(!repo\) return/, 'must ignore blank click when no repo selected')
    // 节流已按需求移除：不应再有时间窗口节流残留
    assert.doesNotMatch(src, /BLANK_AREA_REFRESH_INTERVAL_MS/, 'throttle was intentionally removed')
    // 拖拽选中文本松手在空白处：click 落在公共祖先（容器），.self 挡不住 →
    // pointerdown 起点位移 >4px 视为拖拽，不触发刷新
    assert.match(src, /@pointerdown="onBlankAreaPointerDown"/, 'must track pointerdown origin')
    assert.match(src, /Math\.hypot\(e\.clientX - down\.x, e\.clientY - down\.y\) > 4/, 'must ignore drag-release (>4px) as click')
})

test('WorkspaceTabGit: status 报 not_a_git_repo errorCode 时自动清除失效的持久化仓库选择', () => {
    const src = read('src/components/workspace/WorkspaceTabGit.vue')
    // 监听 statusError：仓库目录被删后 loadStatus 是唯一能证明选择失效的信号
    // （嵌套仓库不在 /repos 列表，不能按列表缺席误清）
    assert.match(src, /watch\(\s*\(\)\s*=>\s*git\.statusError/, 'must watch git.statusError for stale-repo errors')
    // 仅对后端 resolveRepo 的 errorCode === 'not_a_git_repo' 恢复；网络/5xx 瞬态错误不误清
    assert.match(src, /git\.statusErrorCode\.value !== 'not_a_git_repo'/, 'must match structured errorCode not_a_git_repo')
    assert.doesNotMatch(src, /not a git repository/i, 'must not sniff English error text')
    assert.match(src, /panel\.clearRepoForAgent/, 'must clear the persisted repo selection')
    assert.match(src, /git\.clearStatusView\(\)/, 'must clear the stale status view so the ghost entry disappears')
    // 回退仓库不得是已证实失效的那些（仅排除当前仓，≥2 仓被删时会乒乓循环重拉）
    assert.match(src, /failedRepos = new Set/, 'must track all failed repos per lifetime')
    assert.match(src, /failedRepos\.add\(repoKey\(repo\)\)/, 'must record the repo on each failure')
    assert.match(src, /\.find\(r\s*=>\s*!sameRepo\(repoRef\(r\),repo\) && !failedRepos\.has\(repoKey\(repoRef\(r\)\)\)\)/, 'fallback must skip the invalidated repo itself and all previously failed ones')
})

test('CollapsibleSection: header + body + maxHeight + count + actions slot', () => {
    const src = read('src/components/workspace/CollapsibleSection.vue')
    assert.match(src, /ChevronRightIcon/, 'must render collapsed chevron')
    assert.match(src, /ChevronDownIcon/, 'must render expanded chevron')
    assert.match(src, /maxHeight/, 'must accept maxHeight prop')
    assert.match(src, /toggle/, 'must emit toggle event')
    assert.match(src, /overflow-y-auto/, 'body must scroll internally')
    // actions slot：header 右侧可放额外按钮（如 + 文件 / + 目录）
    assert.match(src, /name="actions"/, 'must expose an actions slot for header buttons')
    // actions 不能嵌在 toggle button 内（否则点子按钮会触发折叠）
    assert.match(
        src,
        /<button[^>]+@click="onHeaderClick"[\s\S]*?<\/button>\s*<div[^>]+v-if="\$slots\.actions"/,
        'actions slot must be a sibling of the toggle button, not a child',
    )
    // 触摸/系统中断拖动时必须由 pointercancel 清理监听与全局光标
    assert.match(src, /addEventListener\('pointercancel', onPointerCancel\)/, 'must listen to pointercancel during resize drag')
    assert.match(src, /removeEventListener\('pointercancel', onPointerCancel\)/, 'must detach pointercancel listener on end/unmount')
})

test('FileTreeNode (scope=agent): 合并 AgentFileTreeNode，走 useAgentFiles 且不渲染 git 徽章', () => {
    const src = read('src/components/workspace/FileTreeNode.vue')
    const tabSrc = read('src/components/workspace/WorkspaceTabFiles.vue')
    assert.match(src, /defineOptions\(\{ name: 'FileTreeNode'/, 'must declare name for self-recursion')
    assert.match(src, /<FileTreeNode[\s\S]*?:scope="scope"/, 'must self-recurse and forward scope in template')
    assert.match(src, /!isAgent && entry\.isGitRepo/, 'must NOT render git badge in agent scope')
    assert.match(tabSrc, /useAgentFiles/, 'WorkspaceTabFiles must use agent-files composable for agent scope')
    assert.match(tabSrc, /scope === 'agent' \? 'agent-file' : 'file'/, 'agent scope onDeleted must match agent-file viewer type')
})

test('RepoSelector: 显示分支徽章 + ahead/behind + dropdown', () => {
    const src = read('src/components/workspace/git/RepoSelector.vue')
    // sticky 本身即为绝对定位后代提供包含块，不再与 relative 冲突叠写
    assert.match(src, /["' ]sticky["' ]/i, 'should use sticky positioning (which also establishes containing block for dropdown)')
    assert.doesNotMatch(src, /class="[^"]*\brelative\b[^"]*\bsticky\b|class="[^"]*\bsticky\b[^"]*\brelative\b/, 'must not combine conflicting relative + sticky classes')
    assert.match(src, /absolute/i, 'dropdown menu must be absolutely positioned')
    assert.match(src, /ahead/, 'should show ahead count')
    assert.match(src, /behind/, 'should show behind count')
    assert.match(src, /dirty/, 'should show dirty count')
})

test('StatusGroup: 三组渲染 + 状态字符 colorMap', () => {
    const src = read('src/components/workspace/git/StatusGroup.vue')
    assert.match(src, /statusClass/, 'must map status char to color class')
    assert.match(src, /text-warning|text-error|text-success/, 'must use semantic color classes')
    assert.match(src, /onClick/, 'click row should dispatch back to parent')
    assert.match(src, /oldPath/, 'must render rename arrow')
    // header actions slot + 行右键菜单
    assert.match(src, /name="actions"/, 'must expose actions slot for group-level buttons')
    assert.match(src, /buildItems/, 'must accept buildItems factory for per-row context menu')
    assert.match(src, /useContextMenu/, 'must wire contextmenu through useContextMenu')
    // 行内按钮：PC hover / mobile 始终可见（代替之前的 kebab），声明式描述避免 v-for 逐行分配闭包
    assert.match(src, /inlineActions\?:/, 'must accept declarative inlineActions prop for hover buttons')
    assert.doesNotMatch(src, /buildInlineActions\(/, 'must NOT call per-row buildInlineActions(change) inside v-for render')
    assert.match(src, /untrackedIcon/, 'must support untracked (?) icon override without per-row closure')
    assert.match(src, /act\.isDisabled\?\.\(change\)/, 'must evaluate deleted disabled state per row without closure allocation')
    assert.match(src, /lg:invisible lg:group-hover:visible/, 'inline buttons must use invisible/visible (no row jitter)')
    // 明确不再使用 kebab + EllipsisVerticalIcon
    assert.doesNotMatch(src, /EllipsisVerticalIcon/, 'must NOT use kebab anymore (replaced by inline action buttons)')
})

test('HistoryList: load more + 展开 commit 文件', () => {
    const src = read('src/components/workspace/git/HistoryList.vue')
    assert.match(src, /loadMoreLog/)
    assert.match(src, /loadCommitFiles/)
    assert.match(src, /onOpenDiff/, 'must dispatch diff open to parent')
    // deleted 接线：本提交内删除的文件不在盘上，openDiff 须维持 diff（同上）
    assert.match(src, /deleted: f\.status === 'D'/, 'commit file rows must pass deleted flag')
})

test('HistoryList: commit 行右键可复制完整提交信息', () => {
    const src = read('src/components/workspace/git/HistoryList.vue')
    assert.match(src, /useContextMenu/, 'history rows must use the shared workspace context menu')
    assert.match(src, /writeClipboard/, 'copy action must use the shared clipboard writer')
    assert.match(src, /formatCommitInfo\(commit\)/, 'copy action must format the full commit info')
    assert.match(src, /workspace\.git\.copyCommitInfo/, 'menu label must come from workspace git i18n')
    assert.match(src, /@contextmenu="onCommitContextMenu\(\$event, commit\)"/, 'commit row must open menu on right-click')
    assert.match(src, /catch \(err: any\)[\s\S]*toast\.error/, 'copy failures must show an error toast')
})

test('HistoryList: commit 文件行右键可打开文件/打开 diff/复制路径', () => {
    const src = read('src/components/workspace/git/HistoryList.vue')
    // commit 展开的文件行复用通用 buildGitFileMenu（与工作区/暂存区共用核心菜单）
    assert.match(src, /import \{ buildGitFileMenu[^}]*\} from ['"]\.\.\/\.\.\/\.\.\/composables\/useGitFileActions['"]/, 'must import buildGitFileMenu')
    assert.match(src, /buildAbsolutePath/, 'must import buildAbsolutePath to compose absolute path')
    // 拼绝对路径用 workspaceRoot + repo + file
    assert.match(src, /git\.workspaceRootFor\(/, 'must read workspaceRoot from the git store')
    // onOpenFile 打开工作区当前版本，由父组件透入
    assert.match(src, /onOpenFile/, 'must accept onOpenFile prop to open the working-tree version')
    // commit 文件行绑定 @contextmenu
    assert.match(src, /@contextmenu="onCommitFileContextMenu\(\$event, commit, f\)"/, 'commit file row must open menu on right-click')
})

test('WorkspaceViewer: 通过 type 切换 file vs diff', () => {
    const src = read('src/components/workspace/WorkspaceViewer.vue')
    assert.match(src, /useWorkspaceViewer/)
    assert.match(src, /WorkspaceFileView/, 'must use WorkspaceFileView for file mode')
    assert.match(src, /WorkspaceDiffEditor/, 'must use WorkspaceDiffEditor for diff mode')
    assert.match(src, /Escape/, 'must support Esc to close')
    // 防回归：全局 Ctrl/Cmd+S 快捷键（monaco addCommand 仅在编辑器获焦时生效，
    // 这里补充 viewer 范围内任意焦点都能响应）
    assert.match(src, /onSaveShortcut|ctrlKey.*metaKey|metaKey.*ctrlKey/,
        'must register a viewer-scoped Ctrl/Cmd+S handler')
    assert.match(src, /'keydown'/, 'must register keydown listener for shortcuts')
})

test('WorkspaceFileView: 默认可编辑 + 保存 + dirty 追踪，无 view/edit toggle', () => {
    const src = read('src/components/workspace/WorkspaceFileView.vue')
    assert.match(src, /fetchFile/, 'must fetch via agent-scoped API')
    assert.match(src, /saveFile/, 'must call saveFile')
    assert.match(src, /isDirty/, 'must track dirty state')
    assert.match(src, /KeyS/, 'must register Ctrl/Cmd+S save shortcut')
    assert.match(src, /defineExpose/, 'must expose state to parent (WorkspaceViewer)')
    // 明确不要 toggle 交互（VSCode 风格：默认就能编辑）
    assert.doesNotMatch(src, /toggleEdit/, 'must NOT expose toggleEdit (no view/edit mode toggle)')
    assert.doesNotMatch(src, /isEditing/, 'must NOT track isEditing flag')
    // scope=workspace|agent 双模式
    assert.match(src, /scope/, 'must accept scope prop for workspace/agent file routing')
    assert.match(src, /fetchAgentFile/, 'must support agent scope')
    assert.match(src, /saveAgentFile/, 'must save via agent scope endpoint')
    // 防回归：save() 必须带 loading guard，避免 load 窗口内写旧内容到新路径
    assert.match(src, /loading\.value/, 'save() must guard against in-flight load')
    // 防回归：props 变化必须同步重置 isDirty/baselineVersionId/content，避免 viewer.dirty 错挂新路径
    assert.match(
        src,
        /watch\(\(\) => \[props\.agentId, props\.path, scope\.value, props\.directoryId, isTextMode\.value\][^]+?isDirty\.value = false[^]+?baselineVersionId = 0[^]+?content\.value = ''/,
        'switching props must reset dirty/baseline/content before loadFile'
    )
    // O(1) dirty 判定（不每次击键 getValue() 拼接全文）与 Monaco 按需异步加载（共享 monaco-loader）
    assert.match(src, /getAlternativeVersionId\(\)/, 'must track dirty via O(1) model alternativeVersionId')
    assert.match(src, /loadMonacoSetup/, 'must lazy-load monaco-setup via shared monaco-loader')
    const loaderSrc = read('src/components/workspace/monaco-loader.ts')
    assert.match(loaderSrc, /import\('\.\/monaco-setup'\)/, 'monaco-loader must lazy-load monaco-setup on demand')
    assert.doesNotMatch(src, /^import\s+\{[^}]*monaco[^}]*\}\s+from\s+'\.\/monaco-setup'/m, 'must not statically value-import monaco from monaco-setup')
    // 防回归：fetch 期间 editor 临时只读（避免输入被 setValue 覆盖）
    assert.match(src, /editor\?\.updateOptions\(\{ readOnly: true \}\)/,
        'must temporarily set readOnly during load to avoid losing edits')
    // 媒体分支与二进制分支共用 clearEditorModel，防止大文本 buffer 滞留
    assert.match(src, /mediaKind\.value = kind[\s\S]{0,200}clearEditorModel\(\)/,
        'media branch must clear old Monaco model via clearEditorModel')
})

// PDF 预览：复用媒体管线（raw → blob → objectURL），交给 pdf.js 内嵌查看器（PdfJsViewer）。
// 桌面 / 安卓 WebView / 移动 Web 统一走同一组件：不再按 navigator.pdfViewerEnabled 分流，也没有
// iframe 原生查看器分支（安卓 WebView 没有原生查看器，iframe 只会空白）。
// 约束钉死：① 查看器是异步组件块（打开 PDF 才下载）；② blob 显式定型 application/pdf、64MB 预览上限不变；
// ③ 工具栏下载与 ⋮ 菜单走同一服务端通道；④ 已废弃的「环境不支持」提示不得残留。
test('WorkspaceFileView: PDF 统一走 PdfJsViewer 异步组件，无 iframe / pdfViewerEnabled 分流，blob 定型与 64MB 上限不变', () => {
    const src = read('src/components/workspace/WorkspaceFileView.vue')
    assert.match(src, /defineAsyncComponent\(\{\s*\n\s*loader: \(\) => import\('\.\/PdfJsViewer\.vue'\)/,
        'PdfJsViewer must be an async component chunk, downloaded only when a PDF opens')
    // 异步块加载失败 / 超时兜底：必须有用户可见的错误态（重试 + 下载），不能一直空白
    assert.match(src, /errorComponent: defineComponent\(\{\s*\n\s*inheritAttrs: false,\s*\n\s*props: \{ error: \{ type: Error, default: null \} \}/,
        'async viewer must define an error component')
    assert.match(src, /h\('p', t\('workspace\.pdf\.viewerLoadError'\)\)/)
    assert.match(src, /onClick: \(\) => \{ pdfViewerEpoch\.value\+\+ \} \}, t\('common\.retry'\)\)/, 'error state must offer a retry')
    assert.match(src, /onClick: downloadPdf \}, t\('workspace\.menu\.download'\)\)/, 'error state must keep the download escape hatch')
    assert.match(src, /timeout: 30_000,\s*\n\s*\}\)/, 'async chunk load must time out instead of spinning forever')
    assert.match(src, /<PdfJsViewer v-else-if="mediaKind === 'pdf' && mediaObjectUrl" :src="mediaObjectUrl" :key="pdfViewerEpoch"/,
        'retry re-mounts the async wrapper via its key')
    assert.match(src, /<PdfJsViewer v-else-if="mediaKind === 'pdf' && mediaObjectUrl" :src="mediaObjectUrl"/,
        'pdf branch must render PdfJsViewer bound to the object URL')
    assert.doesNotMatch(src, /<iframe v-else-if="mediaKind === 'pdf'/, 'native iframe viewer branch must be gone')
    assert.doesNotMatch(src, /pdfViewerEnabled|canEmbedPdf/, 'no platform split on navigator.pdfViewerEnabled')
    // ② blob 显式定型（同源 object URL，不依赖服务端 content-type）+ 预览大小硬顶
    assert.match(src, /new Blob\(\[blob\], \{ type: 'application\/pdf' \}\)/,
        'pdf blob must be re-typed as application/pdf before createObjectURL')
    assert.match(src, /fetchRawFile\(props\.agentId, path, scope\.value, abort\.signal, \{\s*\n\s*directoryId: props\.directoryId,\s*\n\s*maxBytes: 64 \* 1024 \* 1024,/,
        'preview must keep the 64MB cap (larger files go through the download channel)')
    // ③ 下载入口：工具栏下载按钮 → 与 ⋮ 菜单同一流程（服务端流式落盘）
    assert.match(src, /@download="downloadPdf"/, 'PdfJsViewer download must be wired')
    assert.match(src, /function downloadPdf\(\) \{\s*\n\s*downloadCurrentFile\(props\.agentId, props\.path, scope\.value, props\.directoryId\)/,
        'toolbar download must reuse the viewer menu download flow')
    assert.match(read('src/composables/useViewerActions.ts'),
        /export function downloadCurrentFile\(agentId: string, path: string, scope: 'workspace' \| 'agent' \| 'absolute', directoryId\?: string\): void \{\s*\n\s*void downloadFlow\(/,
        'downloadCurrentFile must delegate to the menu download flow')
    // ④ 旧提示键删除；新键由 i18n-keys 测试按字面量用法校验 zh / en 都存在
    for (const locale of ['zh', 'en']) {
        const messages = read(`src/i18n/${locale}.ts`)
        assert.doesNotMatch(messages, /pdfPreviewUnsupported/, `${locale} locale must drop the unused pdfPreviewUnsupported key`)
        assert.match(messages, /\n\s+pdf: \{\s*\n\s+toolbar:/, `${locale} locale must define the workspace.pdf toolbar group`)
    }
})

// PdfJsViewer + pdfjs-loader + vite 插件三者的契约：pdf.js 必须懒加载，CJK 文档所需的 CMap / 标准字体 /
// ICC / wasm 资源以稳定路径进产物，渲染处理设备像素比并限制 canvas 规模，文本层提供选择 / 复制。
test('PdfJsViewer / pdfjs-loader / vite 插件：pdf.js 懒加载 + CMap 与字体资源管线 + DPR 渲染 + 文本层', () => {
    const viewer = read('src/components/workspace/PdfJsViewer.vue')
    const loader = read('src/components/workspace/pdfjs-loader.ts')
    const vite = read('vite.config.ts')
    // 懒加载：查看器组件不静态引入 pdf.js（只允许 type-only 导入），核心库由 loader 动态 import 成独立 chunk
    assert.doesNotMatch(viewer, /import (?!type \{)[^\n]*from 'pdfjs-dist'/,
        'PdfJsViewer must not statically import pdf.js')
    assert.match(loader, /import\('pdfjs-dist\/legacy\/build\/pdf\.min\.mjs'\)/, 'pdf.js core must be a dynamic import')
    assert.match(loader, /import workerUrl from 'pdfjs-dist\/legacy\/build\/pdf\.worker\.min\.mjs\?url'/,
        'worker must be referenced as a URL asset instead of being bundled or eval-ed')
    assert.match(loader, /GlobalWorkerOptions\.workerSrc = absoluteUrl\(workerUrl\)/)
    assert.doesNotMatch(loader, /\beval\(|new Function\(|importScripts\(/, 'no eval-style code loading')
    // 运行期资源目录（日文 / 中文 PDF 必需）：四个目录齐全，地址解析成绝对 URL（seedui:// / tauri.localhost / 同源 http 都能请求），
    // 由谁取按协议判定：http(s) 交给 worker fetch（ICC 可用），自定义协议才由主线程代取——不得一刀切 useWorkerFetch: false
    assert.match(loader, /import \{ assetPath \} from 'virtual:seed-pdfjs-assets'/, 'asset path must come from the vite plugin (single source of truth)')
    assert.match(loader, /cMapUrl: `\$\{base\}cmaps\/`,\s*\n\s*cMapPacked: true,/)
    assert.match(loader, /standardFontDataUrl: `\$\{base\}standard_fonts\/`/)
    assert.match(loader, /iccUrl: `\$\{base\}iccs\/`/)
    assert.match(loader, /wasmUrl: `\$\{base\}wasm\/`/)
    assert.match(loader, /function absoluteUrl\(path: string\): string \{\s*\n\s*return new URL\(path, document\.baseURI\)\.href/,
        'runtime URLs must be resolved to absolute URLs against the document base (custom protocols)')
    assert.match(loader, /GlobalWorkerOptions\.workerSrc = absoluteUrl\(workerUrl\)/, 'worker URL must be absolute too')
    assert.match(loader, /const base = absoluteUrl\(`\$\{import\.meta\.env\.BASE_URL\}\$\{assetPath\}`\)/)
    assert.match(loader, /return \/\^https\?:\$\/\.test\(new URL\(baseUrl\)\.protocol\)/, 'worker fetch must be decided per protocol (http/https only)')
    assert.match(loader, /useWorkerFetch,\s*\n\s*\}\)/, 'useWorkerFetch must be the protocol-based value, not a hard-coded false (false disables ICC in pdf.js 5.x)')
    assert.doesNotMatch(loader, /useWorkerFetch: false/, 'blanket useWorkerFetch:false silently disables ICC color management')
    // vite 插件：带版本号的稳定路径发进 static/（immutable 长缓存下升级即换路径），文档脚本沙箱的 wasm 不进产物
    assert.match(vite, /const assetPath = `static\/pdfjs\/\$\{version\}\/`/)
    assert.match(vite, /export const assetPath = \$\{JSON\.stringify\(assetPath\)\}/)
    assert.match(vite, /this\.emitFile\(\{ type: 'asset', fileName: `\$\{assetPath\}\$\{entry\[0\]}\/\$\{file\}`/)
    assert.match(vite, /'wasm', file => file\.startsWith\('LICENSE'\) \|\| \(file\.endsWith\('\.wasm'\) && !file\.startsWith\('quickjs'\)\)/,
        'quickjs (document script sandbox) wasm must not ship')
    assert.match(read('package.json'), /"pdfjs-dist": "5\.7\.284"/, 'pdfjs-dist must be pinned to an exact version')
    // 渲染：object URL → ArrayBuffer → getDocument；DPR 清晰度 + canvas 像素上限
    assert.match(viewer, /fetch\(src\)\.then\(response => response\.arrayBuffer\(\)\)/)
    assert.match(viewer, /new pdfJs\.OutputScale\(\)\s*\n\s*output\.limitCanvas\(viewport\.width, viewport\.height, maxCanvasPixels, MAX_CANVAS_EDGE\)/,
        'canvas bitmap must follow devicePixelRatio but be capped for WebView limits')
    assert.match(viewer, /transform: output\.scaled \? \[output\.sx, 0, 0, output\.sy, 0, 0\] : undefined/,
        'render transform must scale PDF coordinates onto the device-pixel canvas')
    assert.match(viewer, /state\.canvas\.width = Math\.max\(1, Math\.floor\(viewport\.width \* output\.sx\)\)/)
    // 窗口化：只给视口附近的页建 canvas / 文本层，滚远即取消渲染并移除，并释放该页解码缓存（page.cleanup，pdf.js 官方
    // 查看器销毁页视图同口径）；取页途中离屏的也立刻 cleanup；卸载时销毁文档（连带 worker）
    assert.match(viewer, /if \(entry\.isIntersecting\) activate\(page\)\s*\n\s*else deactivate\(page\)/)
    assert.match(viewer, /state\.task\?\.cancel\(\)\s*\n\s*state\.text\?\.cancel\(\)\s*\n\s*state\.canvas\.remove\(\)\s*\n\s*state\.textLayer\?\.remove\(\)\s*\n\s*state\.page\?\.cleanup\(\)/,
        'offscreen pages must release their decoded image cache (page.cleanup) after cancelling the render')
    assert.match(viewer, /if \(!isLive\(page, state, token\)\) \{\s*\n\s*pdfPage\.cleanup\(\)/, 'a page fetched after it went offscreen must be cleaned up too')
    assert.match(viewer, /if \(opened\) void opened\.destroy\(\)/, 'closing the viewer must destroy the document and its worker')
    // 文本层缩放链逐页解析：--scale-factor 在页盒内联、--user-unit 由 renderPage 按该页写入文本层容器、--total-scale-factor 在
    // .textLayer 上求值（根节点读不到子页的变量），带 /Rotate 的页由 data-main-rotation 样式对齐
    assert.match(viewer, /'--scale-factor': scale \}/, 'each page box carries its own --scale-factor')
    assert.match(viewer, /container\.style\.setProperty\('--user-unit', String\(viewport\.userUnit \|\| 1\)\)/, 'text layer container must get the page user unit')
    assert.match(viewer, /\.pdf-js-viewer \.textLayer \{[\s\S]*?--total-scale-factor: calc\(var\(--scale-factor\) \* var\(--user-unit\)\)/,
        '--total-scale-factor must resolve on the text layer container, where --scale-factor is in scope')
    assert.doesNotMatch(viewer, /\.pdf-js-viewer \{\s*\n\s*--user-unit/, 'the root node cannot read per-page --scale-factor: no var chain there')
    for (const rotation of ['90', '180', '270']) {
        assert.match(viewer, new RegExp(`\\.pdf-js-viewer \\.textLayer\\[data-main-rotation="${rotation}"\\] \\{`), `rotated pages need the data-main-rotation=${rotation} transform`)
    }
    // 渲染失败可见：页上盖 role=alert 提示 + 重试，首屏失败也要揭开加载层；混排页尺寸回填按滚动锚点补偿
    assert.match(viewer, /failedPages\.value\.set\(page, error instanceof Error \? error\.message : String\(error\)\)\s*\n\s*firstRenderDone\.value = true/,
        'a failed page render must surface to the user (and lift the loading overlay)')
    assert.match(viewer, /class="pdf-page-error" role="alert"[\s\S]*?@click="retryPage\(index \+ 1\)"/)
    assert.match(viewer, /const anchor = scroller \? scrollAnchorAt\(pageSizes\.value, scroller\.scrollTop, scroller\.clientHeight, scale\.value\) : null[\s\S]*?size\.height = viewport\.height[\s\S]*?await nextTick\(\)[\s\S]*?scroller\.scrollTop = scrollTopForAnchor\(/,
        'page size backfill must compensate scrollTop by the viewport-centre anchor')
    // 文本层（选择 / 复制）+ 缩放手势 + 下载按钮
    assert.match(viewer, /new pdfJs\.TextLayer\(\{ textContentSource: pdfPage\.streamTextContent\(\), container, viewport \}\)/)
    assert.match(viewer, /@pointerdown="onPointerDown" @pointermove="onPointerMove" @pointerup="onPointerUp" @pointercancel="onPointerUp"/,
        'pinch zoom tracks two touch pointers')
    assert.match(viewer, /addEventListener\('wheel', onWheel, \{ passive: false \}\)/, 'ctrl+wheel zoom must be able to preventDefault')
    assert.match(viewer, /touch-action: pan-x pan-y;/, 'native panning stays with the browser; pinch events reach the script')
    assert.match(viewer, /@click="emit\('download'\)"/, 'toolbar must keep a download button')
})

// 防回归：SVG 预览必须走空 sandbox iframe——内嵌 <script>/事件处理器一律不执行，
// 且不得与主文档同源；将来不得“好心”加回 allow-scripts / allow-same-origin
test('WorkspacePreviewPane: SVG 预览走空 sandbox iframe，FileView 与 DiffEditor 共同复用', () => {
    const src = read('src/components/workspace/WorkspacePreviewPane.vue')
    assert.match(src, /kind === 'svg'/, 'must have svg preview branch')
    const m = src.match(/kind === 'svg'"[\s\S]{0,200}?sandbox="([^"]*)"/)
    assert.ok(m, 'svg preview iframe must declare a sandbox attribute')
    assert.ok(!m[1].includes('allow-scripts'), 'svg sandbox must NOT allow scripts')
    assert.ok(!m[1].includes('allow-same-origin'), 'svg sandbox must NOT share origin')
    assert.match(read('src/components/workspace/WorkspaceFileView.vue'), /WorkspacePreviewPane/, 'WorkspaceFileView must use WorkspacePreviewPane')
    assert.match(read('src/components/workspace/WorkspaceDiffEditor.vue'), /WorkspacePreviewPane/, 'WorkspaceDiffEditor must use WorkspacePreviewPane')
    const api = read('src/composables/workspace-api.ts')
    assert.match(api, /\\\.svg\$\/i/, 'previewableExt must match .svg')
})

test('WorkspaceDiffEditor: monaco diff editor + split/inline 切换 + 共享配置与耗时上限', () => {
    const src = read('src/components/workspace/WorkspaceDiffEditor.vue')
    assert.match(src, /createDiffEditor/, 'must use monaco.editor.createDiffEditor')
    assert.match(src, /fetchFileVersions/, 'must fetch both sides via file-versions endpoint')
    assert.match(src, /renderSideBySide/, 'must support side-by-side toggle')
    assert.match(src, /sideBySide/, 'must expose split/inline state')
    assert.match(src, /binary/, 'must show binary placeholder')
    assert.match(src, /truncated/, 'must show truncated banner')
    assert.match(src, /MONACO_FILE_EDITOR_OPTIONS/, 'must reuse shared MONACO_FILE_EDITOR_OPTIONS')
    assert.match(src, /maxComputationTime:\s*2500/, 'must configure diff maxComputationTime: 2500')
    assert.match(src, /loadMonacoSetup/, 'must use shared loadMonacoSetup loader')
    // 明确不走 hljs / unified-text fallback
    assert.doesNotMatch(src, /hljs/, 'must NOT fall back to hljs unified diff')
})

test('ChatHeader: 包含 SidebarToggleIcon (right) panel toggle，PC 与移动端共用', () => {
    const src = read('src/components/chat/ChatHeader.vue')
    assert.match(src, /SidebarToggleIcon/, 'must import SidebarToggleIcon for workspace toggle')
    assert.match(src, /<SidebarToggleIcon\s+side="right"\s+:open="panel\.isOpen\.value"/, 'must render right-side SidebarToggleIcon bound to panel.isOpen.value')
    assert.doesNotMatch(src, /RectangleGroupIcon/, 'must not reference legacy RectangleGroupIcon')
    assert.match(src, /useWorkspacePanel/, 'must call useWorkspacePanel')
    assert.match(src, /panel\.toggle/, 'toggle button must call panel.toggle')
    // 防回归：panel toggle 不能被限定为 PC only，移动端也需要能打开 right-drawer
    assert.match(src, /v-if="chatState\.agentsSelectedId && sessionCapabilities\.workspace"\s+@click="panel\.toggle\(\)"/,
        'panel toggle must live outside the PC-only `hidden lg:flex` block')
    // 该按钮在选中 agent 时才显示，避免点开空 drawer
    assert.match(src, /chatState\.agentsSelectedId/, 'must hide toggle when no agent selected')
    // 负向断言：该按钮不能再携 hidden lg:inline-flex（那是之前的 PC-only 状态）
    assert.doesNotMatch(
        src,
        /hidden lg:inline-flex[^"]*"[^>]*workspace\.toggle/,
        'workspace toggle must NOT carry the PC-only `hidden lg:inline-flex` class anymore'
    )
})

test('AppSidebar: 包含 SidebarToggleIcon (left) 折叠按钮，移除退出图标', () => {
    const src = read('src/components/AppSidebar.vue')
    assert.match(src, /SidebarToggleIcon/, 'must import SidebarToggleIcon for left sidebar toggle')
    assert.match(src, /<SidebarToggleIcon\s+side="left"\s+:open="!isCollapsed"/, 'must render left-side SidebarToggleIcon bound to !isCollapsed')
    assert.doesNotMatch(src, /ArrowLeftStartOnRectangleIcon/, 'must not reference legacy ArrowLeftStartOnRectangleIcon')
    assert.doesNotMatch(src, /ArrowRightStartOnRectangleIcon/, 'must not reference legacy ArrowRightStartOnRectangleIcon')
})

test('HomeView: 接入 WorkspacePanel + WorkspaceViewer + 快捷键', () => {
    const src = read('src/views/HomeView.vue')
    assert.match(src, /WorkspacePanel/)
    assert.match(src, /WorkspaceViewer/)
    assert.match(src, /useWorkspacePanel/)
    assert.match(src, /useWorkspaceViewer/)
    assert.match(src, /handleWorkspaceShortcut/, 'must register keyboard shortcut handler')
    assert.match(src, /metaKey|ctrlKey/, 'shortcut must accept Ctrl/Meta modifier')
    // session/agent 切换 → 关闭 viewer（带 dirty toast）
    assert.match(src, /chatState\.sessionKey/, 'must watch sessionKey')
    assert.match(src, /chatState\.agentsSelectedId/, 'must also watch agentsSelectedId (for /new agent dropdown)')
    assert.match(src, /wsViewer\.close\(\)/, 'session/agent switch must close viewer')
    assert.match(src, /discardedDirty/, 'must toast discardedDirty when closing dirty viewer')
    assert.doesNotMatch(src, /if \(!prev\)\s/, 'must NOT skip null→value transition with !prev guard on session watch')
    // 移动端 drawer
    assert.match(src, /workspace-drawer/, 'must mount mobile right-drawer (id=workspace-drawer)')
    assert.match(src, /drawer-end/, 'mobile workspace drawer must slide from the right')
    assert.match(src, /:mobile="true"/, 'mobile WorkspacePanel must receive mobile prop')
    assert.match(src, /useMediaQuery/, 'must use useMediaQuery to gate viewer-auto-close behaviour')
    assert.match(src, /wsViewer\.current/, 'must watch viewer.current to auto-close drawer on mobile')
    // 防回归：isMobile 进入时强制 wsPanel.close，避免跨会话持久化的 isOpen 在 mobile 上默认盖屏
    assert.match(src, /watch\(isMobile/, 'must watch isMobile to force-close drawer when entering mobile breakpoint')
    // 防回归：mobile drawer 内容懒加载，避免未访问者付出 fetch 代价
    assert.match(src, /mobilePanelMounted/, 'mobile drawer body must be lazy-mounted on first open')
    // 全局 context menu 挂在 HomeView 根，避免被 panel/drawer overflow 裁切
    assert.match(src, /WorkspaceContextMenu|ContextMenu/, 'must mount global workspace context menu at HomeView root')
})

test('WorkspaceFileView: 向 viewer 同步 dirty 状态', () => {
    const src = read('src/components/workspace/WorkspaceFileView.vue')
    assert.match(src, /useWorkspaceViewer/, 'must read viewer composable')
    assert.match(src, /viewer\.setDirty/, 'must propagate dirty state to viewer')
})

test('WorkspaceFileView: save()/loadText()/getContent()/togglePreview() 竞态与 loading 守卫', () => {
    const src = read('src/components/workspace/WorkspaceFileView.vue')
    assert.match(src, /const seqAtStart = loadSeq[\s\S]{0,120}const modelAtStart = model/)
    assert.match(src, /!unmounted[\s\S]{0,120}seqAtStart === loadSeq[\s\S]{0,120}!isTextMode\.value[\s\S]{0,120}editor\?\.getModel\(\) === modelAtStart/)
    assert.match(src, /async function loadText\(\)[\s\S]{0,160}loading\.value = !editor \|\| !monacoSetup[\s\S]*?try \{[\s\S]*?await ensureEditor\(seq\)[\s\S]*?\} catch \(e: any\) \{[\s\S]*?error\.value =[\s\S]*?\} finally \{[\s\S]*?seq === loadSeq[\s\S]*?loading\.value = false/)
    assert.match(src, /function getContent\(\): string \{\s*if \(loading\.value \|\|/)
    assert.match(src, /function togglePreview\(\)[\s\S]{0,160}if \(next && !loading\.value && editor\)/)
})

test('MarkdownRenderer: cancelScheduledRender 守卫 cancelAnimationFrame 并始终归零句柄', () => {
    const src = read('src/components/chat/MarkdownRenderer.vue')
    assert.match(src, /if \(pendingRenderRafId !== null\) \{\s*if \(typeof cancelAnimationFrame === 'function'\) \{\s*cancelAnimationFrame\(pendingRenderRafId\)\s*\}\s*pendingRenderRafId = null/)
    // LRU 驱逐前保活当前灯箱正在展示的 lightboxSrc，防止被提前 revoke 导致 Failed to fetch
    assert.match(src, /const activeLightboxSrc = useMediaPreview\(\)\.lightboxSrc\.value/)
    assert.match(src, /oldest\[1\] === activeLightboxSrc/)
})

test('WorkspaceFileView: text 模式接受 language prop 并在 loadText 优先使用', () => {
    const src = read('src/components/workspace/WorkspaceFileView.vue')
    // 接受可选 language prop（代码块全屏按 fence 语言高亮，而非内容猜）
    assert.match(src, /language\?:\s*string/, 'must accept an optional language prop for text mode')
    // loadText 必须优先用 props.language（而非仅 guessLanguageFromContent）
    assert.match(src, /props\.language/, 'loadText must prefer the language prop over content-based guess')
    // 复用共享的标签 → monaco id 解析（不内联映射表，避免与 monaco-setup 漂移）
    assert.match(src, /resolveLanguageId/, 'must resolve fence label via shared resolveLanguageId')
})

test('monaco-languages & monaco-setup: 导出 resolveLanguageId（代码块语言标签 → monaco id，未知回退 plaintext）且 monaco-setup 不再 re-export monaco-languages', async () => {
    const langSrc = read('src/components/workspace/monaco-languages.ts')
    assert.match(langSrc, /export function resolveLanguageId/, 'monaco-languages must export resolveLanguageId')
    assert.match(langSrc, /plaintext/, 'must fall back to plaintext for unknown labels')
    const setupSrc = read('src/components/workspace/monaco-setup.ts')
    assert.doesNotMatch(setupSrc, /from\s*'\.\/monaco-languages'/, 'monaco-setup must NOT re-export monaco-languages (avoid pulling 2MB Monaco into initial bundle)')
    assert.match(setupSrc, /typescriptDefaults\.setDiagnosticsOptions\(\{\s*noSemanticValidation:\s*true\s*\}\)/, 'monaco-setup must disable TS semantic validation')
    assert.match(setupSrc, /javascriptDefaults\.setDiagnosticsOptions\(\{\s*noSemanticValidation:\s*true\s*\}\)/, 'monaco-setup must disable JS semantic validation')
    assert.doesNotMatch(langSrc, /\bimport\b[\s\S]*?monaco-setup/, 'monaco-languages must NEVER import monaco-setup')
    // 零依赖纯模块可直接 import 做行为断言
    const { resolveLanguageId, languageFromPath, guessLanguageFromContent } = await import('../src/components/workspace/monaco-languages.ts')
    assert.equal(resolveLanguageId('typescript'), 'typescript')
    assert.equal(resolveLanguageId('py'), 'python')
    assert.equal(resolveLanguageId('c++'), 'cpp')
    assert.equal(resolveLanguageId('unknown-lang'), 'plaintext')
    assert.equal(languageFromPath('src/app.tsx'), 'typescript')
    assert.equal(languageFromPath('Dockerfile'), 'dockerfile')
    assert.equal(guessLanguageFromContent('{"a": 1}'), 'json')
    // 超长 JSON（>256KB）跳过 JSON.parse 防止主线程卡顿，回退 plaintext
    assert.equal(guessLanguageFromContent('{"a":"' + 'x'.repeat(260 * 1024) + '"}'), 'plaintext')
})

test('markdown: 代码块全屏读取 fence 语言并透传给 openText', () => {
    const src = read('src/composables/markdown.ts')
    // 必须从代码块头部 .code-language 取语言（否则全屏丢失高亮）
    assert.match(src, /code-language/, 'onFullscreen must read the language from the .code-language span')
    // 仍走统一的 openText（现在带语言参数）
    assert.match(src, /openText\(/, 'must dispatch fullscreen via openText')
})

// ── Mutation × 磁盘副作用同步（audit 回归点）──
// Files tab 的文件 mutation 与编辑器保存都会改 worktree → git status / repos 下拉
// 数据源必须同步；discard 会 revert/删文件 → 树缓存与 viewer 必须跟进。

test('WorkspaceTabGit/useGitBulkActions: discard 后同步磁盘副作用（树缓存失效 + viewer 重载/关闭）', () => {
    // 批量动作（stagedAddsSnapshot / afterDiscard / discardAll）已抽到 useGitBulkActions：
    // Git tab 分组头按钮（WorkspaceTabGit）与面板空白右键菜单（WorkspacePanel）共用同一实现
    const src = read('src/components/workspace/WorkspaceTabGit.vue')
    const bulk = read('src/composables/useGitBulkActions.ts')
    assert.match(bulk, /function afterDiscard/, 'must define afterDiscard for disk side-effects')
    // 单文件（WorkspaceTabGit 闭包）与全部丢弃（useGitBulkActions）两条路径都要走 afterDiscard；
    // stagedAdds 与 repo 同源闭包传入
    assert.match(
        src,
        /onDiscard: group === 'unstaged' && repo && git\.canMutate\.value\s*\?\s*async \(\) => \{[\s\S]*?afterDiscard\(\[change\], repo, stagedAdds,valid\)/,
        'single-file discard must run afterDiscard with the same repo as git.discard',
    )
    assert.match(
        bulk,
        /onConfirmed: async \(\) => \{[\s\S]*?afterDiscard\(list, repo, stagedAdds,current\)/,
        'discard-all must run afterDiscard with the same repo as git.discard',
    )
    // staged-add（'A'/'R'/'C'，不在 HEAD）的文件 discard 后被服务端删除：必须在
    // discard 前快照 staged（discard 后 'A' 行已消失），否则 AM 文件被当还原处理
    // → 树幽灵条目 + viewer 重开 404
    assert.match(
        bulk,
        /function stagedAddsSnapshot[\s\S]*?c\.status === 'A' \|\| c\.status === 'R' \|\| c\.status === 'C'/,
        'must snapshot staged A/R/C paths before discard for delete classification',
    )
    assert.match(
        bulk,
        /const stagedAdds = stagedAddsSnapshot\(\)[\s\S]*?await git\.discard/,
        'snapshot must be taken before git.discard (post-discard status no longer has the A rows)',
    )
    // discard 返回 stale（epoch 失配：切 agent / 改绑 workspace）→ 跳过 afterDiscard
    assert.match(
        bulk,
        /const r = await git\.discard\([\s\S]*?if \(r\.stale \|\| !(?:current|valid)\(\)\) return[\s\S]*?await afterDiscard/,
        'must skip afterDiscard when discard reports stale (rebind keeps currentAgentId, ownership check alone cannot block)',
    )
    // untracked 被删 / 目录增删 → 失效已缓存（展开过）的受影响目录**及祖先链**并重拉
    assert.match(bulk, /tree\.invalidate\(/, 'must invalidate tree cache of deleted parents')
    assert.match(bulk, /entriesAt\(dir\)[\s\S]*?isLoading\(dir\)/, 'must only reload already-cached dirs')
    assert.match(
        bulk,
        /for \(let dir = p; ; dir = dir\.includes\('\/'\) \? dir\.slice\(0, dir\.lastIndexOf\('\/'\)\) : ''\)/,
        'must walk the ancestor chain (dir itself may be uncached while the stale listing lives in the nearest cached ancestor)',
    )
    // viewer 正看着被删的 untracked 文件 → 关闭；看着被还原的 tracked 文件且无未保存改动 → close+nextTick+open 强制重载
    // （close 与 openFile 必须隔 nextTick：同 tick 批处理会让 v-if 保留实例、不重拉）
    assert.match(bulk, /deletedPaths\.has\(cur\.path\)[\s\S]*?viewer\.close\(\)/, 'must close viewer showing deleted untracked file')
    assert.match(bulk, /viewer\.close\(\)\s*await nextTick\(\)\s*if\(!current\(\) \|\| viewer\.current\.value\) return\s*viewer\.openFile\(cur\.path,false,cur\.directoryId\)/, 'must force-reload reverted file via close+nextTick+open')
    // discard await 期间切 agent → 续体不得污染新 agent 的缓存与 viewer（全局单槽）
    assert.match(bulk, /afterDiscard[\s\S]*?git\.currentAgentId !== args\.agentId\(\)/, 'afterDiscard must guard against agent switch during in-flight discard')
    // repo / stagedAdds 必须由调用方闭包传入（discard 用的同一时点），不得在 await 后重读
    // repo getter：用户可能已在在飞期间切了仓库，用新仓库算前缀会失效错目录/关错 viewer
    assert.match(bulk, /function afterDiscard\(changes: FileChange\[\], repo: WorkspaceRepoRef, stagedAdds: Set<string>, current: \(\) => boolean\)/, 'afterDiscard must take repo/stagedAdds from caller closure, not re-read the repo getter')
    // 分类逻辑必须走 classifyDiscardEffects（staged-add 删除判别不可内联重造）
    assert.match(bulk, /classifyDiscardEffects\(changes, repo, stagedAdds\)/, 'must classify via classifyDiscardEffects')
    const adStart = bulk.indexOf('function afterDiscard')
    // 边界须容忍 async function 与工厂内函数缩进（相邻函数可能是 async，如 stageAll）
    const adEnd = bulk.slice(adStart + 1).search(/\n[ \t]*(?:async )?function /)
    const adBody = bulk.slice(adStart, adEnd !== -1 ? adStart + 1 + adEnd : undefined)
    assert.ok(!adBody.includes('args.repo()'), 'afterDiscard body must NOT re-read the repo getter (stale after in-flight repo switch)')
    // tracked 'D'（工作区删除）discard = git restore 恢复文件回磁盘 → 父目录列表新增
    // 条目，需要失效父目录缓存，否则幽灵缺失
    // （分类已抽到 classifyDiscardEffects 纯函数，行为由 workspace-git.test.ts 锁死）
    // 被删 untracked 文件的 viewer 有未保存改动 → buffer 是唯一副本，先确认再关
    // （与 FileTreeNode.onDeleted 同语义）
    assert.match(
        bulk,
        /deletedPaths\.has\(cur\.path\)\)[\s\S]*?dirty\.value\?\.path === cur\.path[\s\S]*?confirm\([\s\S]*?viewer\.close\(\)/,
        'must confirm before closing dirty viewer of discarded untracked file',
    )
    // 首次 loadRepos 在飞时 tab 重挂载：不得因 reposLoading 跳过 await —— 在飞请求
    // 完成后无人补跑选仓逻辑，tab 会停在空壳（无选中无状态无历史）
    assert.doesNotMatch(src, /if \(!git\.reposLoading\.value\)/, 'onMounted must NOT skip loadRepos when one is in flight (blank-tab trap)')
    // await 后归属复查：旧实例续体不得用新 agent 的 repos[0] 写旧 agent 的持久化选择
    assert.match(
        src,
        /await git\.loadRepos\(props\.agentId,\s*\{\s*refresh:\s*true\s*\}\)[\s\S]*?git\.currentAgentId !== props\.agentId[\s\S]*?return/,
        'onMounted must re-check store ownership after loadRepos await',
    )
})

test('WorkspaceTabFiles: workspace 文件 mutation 后刷新 git（status + repos 下拉数据源）', () => {
    const src = read('src/components/workspace/WorkspaceTabFiles.vue')
    assert.match(src, /useWorkspaceGit/, 'must import git store')
    assert.match(
        src,
        /onMutatedWorkspace[\s\S]*?refreshWorktreeState/,
        'onMutatedWorkspace must refresh git store (worktree changed)',
    )
    // agent scope（agent 配置目录）不在 repos 扫描范围内，不该触发
    assert.doesNotMatch(src, /onMutatedAgent[\s\S]*?refreshWorktreeState/, 'agent-scope mutations must not touch git store')
})

test('WorkspaceTabFiles: 节点上下文复用 onMutatedWorkspace 刷新 git store', () => {
    const tabSrc = read('src/components/workspace/WorkspaceTabFiles.vue')
    const nodeSrc = read('src/components/workspace/FileTreeNode.vue')
    assert.match(tabSrc, /createScopeContext[\s\S]*?onMutatedWorkspace/, 'workspace tree context must reuse onMutatedWorkspace')
    assert.doesNotMatch(nodeSrc, /useWorkspaceGit/, 'FileTreeNode must not instantiate per-node git store')
})

test('WorkspaceFileView: workspace 保存后重拉 repos（下拉 dirty 徽标数据源）', () => {
    const src = read('src/components/workspace/WorkspaceFileView.vue')
    // 刷新逻辑抽到 utils/gitSaveRefresh（notifyGitFileSaved，行为有专属单测）；
    // 这里断言 workspace scope 的保存收尾确实调用了它。
    assert.match(
        src,
        /scopeAtStart === 'workspace'[\s\S]*?notifyGitFileSaved\(/,
        'save in workspace scope must refresh repos summary (via notifyGitFileSaved)',
    )
    // 保存网络往返期间可能已切 agent：组件卸载后 props 冻结、三联快照恒真，
    // 必须额外校验 store 归属，否则旧 agent 的刷新会写进新 agent 的 store
    assert.match(
        src,
        /scopeAtStart === 'workspace' && git\.currentAgentId === agentAtStart/,
        'save tail refresh must be gated by store ownership',
    )
})

// ── 二轮 audit 修复的回归点（嵌套仓库选择 / tab 后台刷新 / 改绑失效 / 双实例 / 保存竞态）──

test('WorkspaceTabGit: 显式仓库选择不被静默覆写 + tab 挂载后台刷新 + stale 不 toast', () => {
    const src = read('src/components/workspace/WorkspaceTabGit.vue')
    // 嵌套仓库（不在 /repos 列表）被徽章显式选中后，onMounted/refresh 不得回退 repos[0]
    assert.doesNotMatch(
        src,
        /!repo \|\| !git\.repos\.value\.find/,
        'must not clobber explicit (possibly nested) repo selection',
    )
    // 缓存命中也后台重拉：agent/终端可能已在面板外改过 git 状态
    assert.match(src, /void loadAll\(repo\)/, 'must background-refresh status+log on cache hit')
    // 挂载即用户主动打开 git 面板：repos 必须带 refresh=1（服务端刷 upstream 给真实 behind），
    // 且缓存命中时后台 loadAll 串行挂在 reposRefreshPromise 之后，避免并发旧 refs / 反覆写
    assert.match(src, /reposRefreshPromise = git\.loadRepos\(props\.agentId,\s*\{\s*refresh:\s*true\s*\}\)/, 'must background-refresh repos with upstream fetch on cache hit')
    assert.match(src, /reposRefreshPromise\.then\(/, 'must chain background loadAll after reposRefreshPromise on cache hit')
    // agent 切换后的迟到 mutation 返回 stale → 跳过成功 toast（误导归属）
    const commitBar = read('src/components/workspace/git/GitCommitBar.vue')
    const toastSkips = commitBar.match(/if \(!r\.stale && sameRepo\(props\.selectedRepo,repo\)\) toast\.success/g) || []
    assert.ok(toastSkips.length >= 2, `commit+sync 都要 stale 守卫，got ${toastSkips.length}`)
    // diff viewer 对着被丢弃文件：强制重开（commit diff 跳过）—— 逻辑在 useGitBulkActions.afterDiscard
    const bulk = read('src/composables/useGitBulkActions.ts')
    assert.match(
        bulk,
        /cur\?\.type === 'diff'[\s\S]*?cur\.mode !== 'commit'[\s\S]*?viewer\.openDiff/,
        'must force-reload unstaged/untracked diff of discarded file',
    )
})

test('RepoSelector: 嵌套仓库（不在 /repos 列表）合成仅名字的展示条目', () => {
    const src = read('src/components/workspace/git/RepoSelector.vue')
    assert.match(src, /lastIndexOf\('\/'\)/, 'must derive display name for nested repo selection')
})

test('WorkspacePanel: Git tab 空白右键菜单三个批量动作复用 useGitBulkActions', () => {
    const src = read('src/components/workspace/WorkspacePanel.vue')
    // git tab 分支下追加：暂存所有 / 取消所有暂存 / 丢弃所有
    assert.match(src, /panel\.activeTab\.value === 'git'/, 'git-tab branch must add bulk actions to the blank-area menu')
    assert.match(src, /useGitBulkActions/, 'must reuse the shared bulk-actions factory (not raw git API calls)')
    assert.match(src, /agentId: \(\) => props\.agentId/, 'must wire live agent getter')
    assert.match(src, /repo: \(\) => panel\.getRepoForAgent\(props\.agentId\)/, 'must read the selected repo at action time')
    // 顺序：暂存所有 → 取消所有暂存 → 丢弃所有；丢弃为危险操作（红字），确认由 factory 内 runDiscardAllFlow 负责
    const iStage = src.indexOf("t('workspace.git.stageAll')")
    const iUnstage = src.indexOf("t('workspace.git.unstageAll')")
    const iDiscard = src.indexOf("t('workspace.git.discardAll')")
    assert.ok(iStage !== -1 && iUnstage !== -1 && iDiscard !== -1, 'menu must include stageAll / unstageAll / discardAll')
    assert.ok(iStage < iUnstage && iUnstage < iDiscard, 'menu order must be stageAll → unstageAll → discardAll')
    const discardBlock = src.slice(iDiscard, src.indexOf('ctxMenu.openAt', iDiscard))
    assert.match(discardBlock, /danger: true/, 'discardAll must be marked as danger (red)')
})

test('useWorkspaceRefresh: refreshAll 快照 agentId + 手动刷新带 refresh=1', () => {
    // 刷新逻辑已从 WorkspacePanel 抽到 useWorkspaceRefresh（面板右键菜单 / Files 空白左键 / 文件行菜单共用）
    const src = read('src/composables/useWorkspaceRefresh.ts')
    // agentId 以参数快照传入；stale() 实时复查 = 防刷新中途切 agent 造成跨 agent 写串
    assert.match(src, /async function refreshAll\(agentId: string, getLiveAgentId\?: \(\) => string\)/,
        'refreshAll must snapshot agentId and accept live-agent getter')
    assert.match(src, /const stale = \(\) => !!getLiveAgentId && getLiveAgentId\(\) !== agentId/,
        'refreshAll must detect agent switch via stale()')
    assert.match(src, /refresh: true/, 'manual refresh must ask server to fetch upstream')
    // 树重展开 runWithConcurrency 之后也必须复查：期间切 agent 时 agentFiles 已被
    // ensureAgent(reset) 归属新 agent，新 tab 的 immediate watch 已建好在飞占位；
    // 继续走 agentFiles.pruneCollapsed() / loadPath 会误动新 agent 状态
    // 源码为 CRLF 行尾：归一化后再做位置断言
    const norm = src.replace(/\r\n/g, '\n')
    const iAll = norm.indexOf('await runWithConcurrency(\n                    expandedPaths')
    const iRecheck = norm.indexOf('if (stale()) return', iAll)
    const iAgentPrune = norm.indexOf('agentFiles.pruneCollapsed(agentId)\n', iAll)
    assert.ok(iAll !== -1, 'refresh must re-expand tree paths via concurrency pool')
    assert.ok(iRecheck !== -1 && iAgentPrune !== -1 && iRecheck < iAgentPrune,
        'refresh must re-check agent ownership after tree re-expand await, BEFORE agentFiles refresh touches new agent state')
    assert.match(norm, /tree\.pruneCollapsed\(agentId\)/, 'tree.pruneCollapsed must pass agentId for ownership guard')
    // 并发两次 refreshAll 时 isRefreshing 由引用计数守护，先结束者不得提前复位
    assert.match(src, /inFlightCount/, 'isRefreshing must use inFlightCount ref-counting for concurrent refreshAll')
    // 调用方必须接线 live getter（等价于旧实现的 props.agentId !== agentId 实时比较）
    const panelSrc = read('src/components/workspace/WorkspacePanel.vue')
    assert.match(panelSrc, /refreshAll\(props\.agentId, \(\) => props\.agentId\)/,
        'panel must wire live agent getter so refresh bails out on agent switch')
    // 根目录右键新建/上传复用局部精准刷新，不走整树 refreshAll
    assert.match(panelSrc, /async function onMutatedWorkspaceRoot\(parent: string\)/,
        'panel root context menu mutations should use targeted root reload')
    // 共享工作区改绑清理 helper（供 AgentOverview 等调用方复用）
    assert.match(src, /export function resetWorkspaceStateForAgent/,
        'useWorkspaceRefresh must export shared resetWorkspaceStateForAgent helper')
    // SWR 刷新无闪白：有缓存时仅后台刷新不销毁树节点、子节点也不插入 loading... 引起整树抖动
    const filesSrc = read('src/components/workspace/WorkspaceTabFiles.vue')
    assert.match(filesSrc, /v-if="tree\.isLoading\(''\) && !rootResult"/,
        'WorkspaceTabFiles must only show root loading spinner when no cached rootResult')
    assert.match(filesSrc, /v-if="agentFiles\.isLoading\(''\) && !agentRootResult"/,
        'WorkspaceTabFiles must only show agent root loading spinner when no cached agentRootResult')
    const nodeSrc = read('src/components/workspace/FileTreeNode.vue')
    assert.match(nodeSrc, /v-if="entry\.type === 'dir' && expanded && isLoadingChildren && !cachedResult"/,
        'FileTreeNode must only show loading... row when no cached result exists (avoid SWR jitter)')
})

test('WorkspaceViewer: close 等待保存落地后再走丢弃确认', () => {
    const src = read('src/components/workspace/WorkspaceViewer.vue')
    assert.match(
        src,
        /isSaving === true[\s\S]*?confirmDiscardIfDirty/,
        'close must wait for in-flight save before discard-confirm (否则确认丢弃的其实是已落盘的改动)',
    )
    // 等待期间用户已从树点开新文件 → 关闭意图已被取代，不能把新文件关掉
    assert.match(src, /const startTarget = viewer\.current\.value/, 'close must snapshot the target it was invoked for')
    assert.match(
        src,
        /viewer\.current\.value !== startTarget[\s\S]*?return/,
        'close must give up when the user opened a new file during the wait',
    )
})

test('WorkspaceTabFiles: 删除改名级联失效 + dirty 确认后才关 viewer（workspace 与 agent 共用）', () => {
    const src = read('src/components/workspace/WorkspaceTabFiles.vue')
    assert.match(src, /invalidatePrefix\(deletedPath\)/, 'WorkspaceTabFiles must cascade-invalidate subtree cache')
    assert.match(
        src,
        /viewer\.dirty\.value\?\.path === cur\.path[\s\S]*?confirm\(/,
        'WorkspaceTabFiles must confirm before closing viewer with unsaved changes',
    )
})

test('HomeView: PC panel 与 drawer panel 双实例互斥', () => {
    const src = read('src/views/HomeView.vue')
    assert.match(src, /showWorkspacePanel && !isMobile/, 'PC panel must not mount on mobile')
    assert.match(src, /if \(!mobile\) mobilePanelMounted\.value = false/, 'drawer instance must unmount on desktop')
    // TDZ：isMobile watch 带 immediate:true，回调在注册点同步执行；
    // mobilePanelMounted 声明必须在 watch 之前，否则桌面首屏抛 ReferenceError
    const declIdx = src.indexOf('const mobilePanelMounted = ref(false)')
    const watchIdx = src.indexOf('watch(isMobile')
    assert.ok(declIdx !== -1 && watchIdx !== -1 && declIdx < watchIdx,
        'mobilePanelMounted must be declared BEFORE the immediate isMobile watch (TDZ ReferenceError on desktop load)')
    // 桌面端打开 panel（isOpen→true）不得置位 mobilePanelMounted：那会把 lg:hidden
    // 仅 CSS 隐藏的 drawer 实例也挂出来（双份 onMounted/订阅/请求）
    assert.match(src, /if \(open && isMobile\.value\) mobilePanelMounted\.value = true/, 'drawer lazy-mount must be gated by isMobile')
})

test('AgentDetail: 改绑 workspace 后通过 resetWorkspaceStateForAgent 完成 6 步清理', () => {
    const overviewSrc = read('src/components/agents/tabs/AgentOverview.vue')
    const detailSrc = read('src/components/agents/AgentDetail.vue')
    const refreshSrc = read('src/composables/useWorkspaceRefresh.ts')

    assert.doesNotMatch(overviewSrc, /WorkspaceBindDialog|resetWorkspaceStateForAgent|useWorkspaceTree|useWorkspaceGit|useAgentFiles|useWorkspaceViewer|useWorkspacePanel|clearWorkspacePathCaches/, 'AgentOverview does not provide duplicate workspace settings')
    assert.match(detailSrc, /resetWorkspaceStateForAgent\(next\.id/, 'AgentDetail must delegate workspace rebind cleanup to resetWorkspaceStateForAgent')
    assert.match(detailSrc, /onDirtyViewer:\s*\(path\)\s*=>\s*toast\.warning\(t\('workspace\.discardedDirty'/, 'AgentDetail must pass dirty viewer warning callback')

    const fnMatch = refreshSrc.match(/export function resetWorkspaceStateForAgent[\s\S]*?\n\}/)
    assert.ok(fnMatch, 'useWorkspaceRefresh must define resetWorkspaceStateForAgent')
    const fnBody = fnMatch[0]
    // 6 步清理：1) 关 viewer（含 dirty 提示） 2) git.reset 3) tree.reset 4) agentFiles.reset 5) clearRepoForAgent 6) clearWorkspacePathCaches
    assert.match(fnBody, /viewer\.close\(\)/, 'resetWorkspaceStateForAgent must close global viewer')
    assert.match(fnBody, /opts\?\.onDirtyViewer\?\.\(viewer\.dirty\.value\.path\)/, 'resetWorkspaceStateForAgent must notify dirty viewer before closing')
    assert.match(fnBody, /if \(git\.currentAgentId === agentId\) git\.reset\(\)/, 'resetWorkspaceStateForAgent must reset git store')
    assert.match(fnBody, /if \(tree\.currentAgentId === agentId\) tree\.reset\(\)/, 'resetWorkspaceStateForAgent must reset tree store')
    assert.match(fnBody, /if \(agentFiles\.currentAgentId === agentId\) agentFiles\.reset\(\)/, 'resetWorkspaceStateForAgent must reset agent-files store')
    assert.match(fnBody, /panel\.clearRepoForAgent\(agentId\)/, 'resetWorkspaceStateForAgent must clear remembered repo selection')
    assert.match(fnBody, /clearWorkspacePathCaches\(\)/, 'resetWorkspaceStateForAgent must clear shared workspace path caches')
})

// ── 三轮审核回归点（store 守护强化 + useConfirm 单槽语义）──

test('useWorkspaceGit: 三重防护（epoch + repo 门控 + seq）与同步归属守护', () => {
    const src = read('src/composables/useWorkspaceGit.ts')
    // 同 key 并发「后发起者胜」：慢旧响应（refresh=1 / 多仓 repos）不得覆盖已落地的新数据
    assert.match(src, /reposSeq/, 'loadRepos must have seq guard (later-issued wins)')
    assert.match(src, /statusSeq/, 'loadStatus must have seq guard (later-issued wins)')
    assert.match(src, /logSeq/, 'loadLog must have seq guard (later-issued wins)')
    // 翻页也要参与 logSeq：翻页在飞时 log 重拉（commit/sync 触发）换血第一页，
    // 旧翻页响应后到不得 append（边界重复条目）
    const lmStart = src.indexOf('async loadMoreLog(')
    const lmEnd = src.indexOf('async loadCommitFiles(', lmStart)
    const lmBody = src.slice(lmStart, lmEnd !== -1 ? lmEnd : undefined)
    assert.ok(lmBody.includes('mySeq = ++logSeq'), 'loadMoreLog (pagination) must also participate in logSeq')
    // 同步归属守护：旧组件的迟到续体（save 收尾等）在 agent 切换后调用时，
    // epoch 拦不住（起头才捕获，已是新值），必须同步拦
    assert.match(src, /function ownedBy/, 'loads must have sync ownership guard')
    // mutation 共享互斥锁与后置刷新 helper：含仓库门控且被 stage/unstage/discard/commit/sync 五处调用
    const lockMatch = src.match(/async function withMutationLock[\s\S]*?\n\}/)
    assert.ok(lockMatch, 'must extract shared withMutationLock helper')
    assert.match(lockMatch[0], /state\._mutating/, 'withMutationLock must guard _mutating')
    assert.match(lockMatch[0], /myEpoch === agentEpoch/, 'withMutationLock must guard unlock by epoch')
    const refreshMatch = src.match(/async function refreshAfterMutation[\s\S]*?\n\}/)
    assert.ok(refreshMatch, 'must extract shared refreshAfterMutation helper')
    assert.match(refreshMatch[0], /state\.statusRepo === null \|\| sameRepo\(state\.statusRepo, repo\)/, 'refreshAfterMutation must gate loadStatus by statusRepo')
    assert.match(refreshMatch[0], /state\.commitsRepo === null \|\| sameRepo\(state\.commitsRepo, repo\)/, 'refreshAfterMutation must gate loadLog by commitsRepo')
    for (const method of ['stage', 'unstage', 'discard', 'commit', 'sync']) {
        const m = src.match(new RegExp(`async ${method}\\([\\s\\S]*?\\n    \\},`))
        assert.ok(m, `${method} mutation must exist`)
        assert.match(m[0], /withMutationLock\(/, `${method} must use shared withMutationLock`)
        assert.match(m[0], /refreshAfterMutation\(/, `${method} must use shared refreshAfterMutation`)
        if (method === 'commit' || method === 'sync') {
            assert.match(m[0], /reloadLog:\s*true/, `${method} must request log reload via refreshAfterMutation`)
        }
    }
    // loadLog 只在切仓库时清列表：同仓库后台重拉保留旧数据（History 不闪空）
    assert.match(src, /if \(!sameRepo\(state\.commitsRepo, repo\)\)\s*\{[\s\S]*?state\.commitsData = \[\]/, 'loadLog must only clear commitsData when repo changes')
})

test('useConfirm: 单槽位移旧确认按「取消」结清（不 reject）', async () => {
    const { useConfirm } = await import('../src/composables/useConfirm.ts')
    const c = useConfirm() as any
    // 复位到干净状态（防止单例被前序测试污染）
    c.cancel()
    const first = c.confirm('旧确认')
    const second = c.confirm('新确认')
    // 旧 promise 被位移：必须以 false（取消）结清而非 reject（reject 会让调用方
    // catch 出无参 rejection → toast「删除: undefined」）
    const firstResult = await first
    assert.equal(firstResult, false, 'displaced confirm must resolve(false), not reject')
    // 新确认正常工作
    c.ok()
    assert.equal(await second, true)
})


test('WorkspaceViewer: back navigates history while close and session clicks discard the entire viewer', () => {
    const viewer = read('src/components/workspace/WorkspaceViewer.vue')
    const sidebar = read('src/components/AppSidebar.vue')
    assert.match(viewer, /@click="close\(true\)"/)
    assert.match(viewer, /:aria-label="\$t\('common\.close'\)"[^>]*@click="close\(\)"/)
    assert.match(viewer, /viewer\.registerCloseHandler\(close\)/)
    assert.match(viewer, /if \(ctxMenu\.visible \|\| confirmation\.show\) return/)
    assert.match(viewer, /onUnmounted\(\(\) => \{\s*unregisterCloseHandler\(\)/)
    const select = sidebar.match(/const selectSession = async [\s\S]*?\n\}/)
    assert.ok(select)
    assert.match(select[0], /if \(!await useWorkspaceViewer\(\)\.requestClose\(\) \|\| !stillCurrent\(\)\) return\s*await router\.push/)
    assert.doesNotMatch(select[0].split('await router.push')[0], /activeSessionKey|route\.params/)
    assert.match(sidebar, /@click="selectSession\(session\.key\)"/)
})

test('AdditionalDirectorySection captures viewer target before dirty confirmation', () => {
    const src = read('src/components/workspace/AdditionalDirectorySection.vue')
    assert.match(src, /async function onClickEntry[\s\S]*?const current=viewer\.current\.value[\s\S]*?await confirm[\s\S]*?isCurrent\(\)&&viewer\.current\.value===current\)viewer\.openFile/)
    assert.match(src, /async function onDeleted[\s\S]*?const current=viewer\.current\.value[\s\S]*?await confirm[\s\S]*?isCurrent\(\)&&viewer\.current\.value===current\)viewer\.close/)
})
test('invalidated extra-root viewer disables both file and diff Save', () => {
    const src = read('src/components/workspace/WorkspaceViewer.vue')
    assert.match(src, /const fileSaveDisabled = computed\(\(\) =>\s*viewer\.invalidated\.value \|\|/)
    assert.match(src, /const diffSaveDisabled = computed\(\(\) =>\s*viewer\.invalidated\.value \|\|/)
})
test('Files tab exposes three independent foldable sections in workspace, related directories, agent config order', () => {
    const src = read('src/components/workspace/WorkspaceTabFiles.vue')
    const workspace = src.indexOf('aria-expanded="workspaceOpen"')
    const related = src.indexOf('data-testid="workspace-related-section"')
    const agent = src.indexOf('data-testid="workspace-agent-section"')
    assert.ok(workspace >= 0 && related > workspace && agent > related)
    assert.match(src, /v-show="workspaceOpen"/)
    assert.match(src, /data-testid="workspace-files-layout" class="flex flex-col h-full min-h-0 overflow-hidden/)
    assert.match(src, /agentResizeMax[\s\S]*?heights\.value\.agent \+ heights\.value\.related - minimums\.value\.related/)
    assert.match(src, /:open="additionalOpen"[\s\S]*?resizable keep-mounted/)
    assert.match(src, /setAdditionalDirectoriesHeight\(height\)/)
    assert.match(read('src/components/workspace/CollapsibleSection.vue'), /v-if="open \|\| keepMounted" v-show="open"/)
    assert.match(src, /setBottomSection\('workspaceFiles', !workspaceOpen\)/)
    assert.match(src, /setBottomSection\('additionalDirectories', o\)/)
    assert.match(read('src/stores/setting.ts'), /workspaceFiles: true,\s*additionalDirectories: true,/)
    assert.match(read('src/components/workspace/CollapsibleSection.vue'), /:aria-expanded="open"/)
})
