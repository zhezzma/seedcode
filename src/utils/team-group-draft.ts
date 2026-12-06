import type { AgentInfo } from '../composables/useAgentsState'
import { newTeamMemberRow, type TeamMemberRow } from './team-member-core.ts'

type AgentIdentity = Pick<AgentInfo, 'id' | 'name'>

/** Agent 引用成员的默认草稿：高级配置保持继承，只有身份与显示名落入行。 */
export const memberFromAgent = (agent: AgentIdentity): TeamMemberRow => ({
    ...newTeamMemberRow(),
    type: 'agent',
    agentId: agent.id,
    name: agent.name?.trim() || agent.id,
})

export const addAgentToMembers = (
    members: TeamMemberRow[],
    agent: AgentIdentity,
): TeamMemberRow[] => {
    if (members.some(member => member.type === 'agent' && member.agentId === agent.id)) return members
    return [...members, memberFromAgent(agent)]
}

export const makeMemberOwner = (members: TeamMemberRow[], rowId: number): TeamMemberRow[] => {
    const index = members.findIndex(member => member._rowId === rowId)
    if (index <= 0) return members
    return [members[index], ...members.slice(0, index), ...members.slice(index + 1)]
}

export const removeDraftMember = (members: TeamMemberRow[], rowId: number): TeamMemberRow[] => {
    if (members.length <= 1 || !members.some(member => member._rowId === rowId)) return members
    return members.filter(member => member._rowId !== rowId)
}

export const hasDuplicateAgentMembers = (members: TeamMemberRow[]): boolean => {
    const ids = members
        .filter(member => member.type === 'agent' && member.agentId)
        .map(member => member.agentId)
    return new Set(ids).size !== ids.length
}
