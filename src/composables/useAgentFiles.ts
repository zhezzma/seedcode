/**
 * Agent 配置目录的树缓存（与 useWorkspaceTree 同构）。
 *
 * 与 useWorkspaceTree 的差异：
 * - 后端走 /workspace/agent-tree（顶层会过滤 workspace/sessions），保证不与主树重复
 * - 用于 Files tab 底部的 "Agent Files" 折叠区
 *
 * agent 切换由 WorkspacePanel 调用 reset()；session 切换不动（与主树一致）。
 */
import { fetchAgentTree } from './workspace-api.ts'
import { createTreeStore } from './useWorkspaceTree.ts'

const _agentFilesState = createTreeStore(fetchAgentTree)

export const useAgentFiles = () => _agentFilesState
