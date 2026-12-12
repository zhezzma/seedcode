import test from 'node:test'
import assert from 'node:assert/strict'
import { findToolCardView, manifestViews } from '../src/extensions/extension-registry.ts'

test('findToolCardView matches toolNamePrefixes before detailsKey and honors excludeToolNames (R-03)', () => {
    const prev = manifestViews.value
    try {
        manifestViews.value = [
            {
                extensionId: 'subagents',
                extensionName: 'Subagents',
                id: 'subagent-tool-card',
                slot: 'tool-card',
                mode: 'bundle',
                order: 10,
                match: { toolNames: ['subagent'], detailsKey: 'agentTrace' },
            },
            {
                extensionId: 'acp-agents',
                extensionName: 'ACP Agents',
                id: 'acp-tool-card',
                slot: 'tool-card',
                mode: 'bundle',
                order: 20,
                match: { toolNamePrefixes: ['acp_'], excludeToolNames: ['acp_status', 'acp_login'] },
            },
        ]

        // Calling phase before details arrives: acp_codex matches acp-agents via prefix
        assert.equal(findToolCardView('acp_codex', undefined)?.extensionId, 'acp-agents')
        // With agentTrace details: acp_fanout still prefers acp-agents over subagents detailsKey fallback
        assert.equal(findToolCardView('acp_fanout', { agentTrace: true })?.extensionId, 'acp-agents')
        // Excluded tools do NOT match acp-agents
        assert.equal(findToolCardView('acp_status', undefined), undefined)
        assert.equal(findToolCardView('acp_login', undefined), undefined)
        // subagent matches subagents
        assert.equal(findToolCardView('subagent', undefined)?.extensionId, 'subagents')
        // Unknown tool with detailsKey still falls back to subagents
        assert.equal(findToolCardView('custom_delegate', { agentTrace: true })?.extensionId, 'subagents')
    } finally {
        manifestViews.value = prev
    }
})
