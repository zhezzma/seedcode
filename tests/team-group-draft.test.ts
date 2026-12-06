import test from 'node:test'
import assert from 'node:assert/strict'

import { newTeamMemberRow, type TeamMemberRow } from '../src/utils/team-member-core.ts'
import {
    addAgentToMembers,
    hasDuplicateAgentMembers,
    makeMemberOwner,
    memberFromAgent,
    removeDraftMember,
} from '../src/utils/team-group-draft.ts'

const agents = [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }]
const agentRow = (id: string): TeamMemberRow => ({
    ...newTeamMemberRow(),
    type: 'agent',
    agentId: id,
    name: id.toUpperCase(),
})

test('memberFromAgent creates a valid named agent reference', () => {
    const member = memberFromAgent(agents[0])
    assert.equal(member.type, 'agent')
    assert.equal(member.agentId, 'a')
    assert.equal(member.name, 'A')
    assert.equal(typeof member._rowId, 'number')
    assert.equal(memberFromAgent({ id: 'a', name: ' ' }).name, 'a')
    assert.equal(memberFromAgent({ id: 'a', name: undefined }).name, 'a')
})

test('addAgentToMembers appends once and ignores duplicate references', () => {
    const withA = addAgentToMembers([], agents[0])
    assert.equal(withA.length, 1)
    assert.strictEqual(addAgentToMembers(withA, agents[0]), withA)
    const withBoth = addAgentToMembers(withA, agents[1])
    assert.deepEqual(withBoth.map(member => member.agentId), ['a', 'b'])
    assert.equal(withA.length, 1, 'input array is not mutated')
})

test('makeMemberOwner moves exactly the requested member to the front', () => {
    const members = [memberFromAgent(agents[0]), memberFromAgent(agents[1])]
    const next = makeMemberOwner(members, members[1]._rowId!)
    assert.deepEqual(next.map(member => member.agentId), ['b', 'a'])
    assert.deepEqual(members.map(member => member.agentId), ['a', 'b'], 'input order is unchanged')
    assert.strictEqual(makeMemberOwner(next, next[0]._rowId!), next)
    assert.strictEqual(makeMemberOwner(next, -1), next)
})

test('removeDraftMember promotes the next owner and protects the last member', () => {
    const members = [memberFromAgent(agents[0]), memberFromAgent(agents[1])]
    const next = removeDraftMember(members, members[0]._rowId!)
    assert.deepEqual(next.map(member => member.agentId), ['b'])
    assert.strictEqual(removeDraftMember(next, next[0]._rowId!), next)
    assert.strictEqual(removeDraftMember(members, -1), members)
})

test('hasDuplicateAgentMembers only compares concrete agent references', () => {
    assert.equal(hasDuplicateAgentMembers([agentRow('a'), agentRow('a')]), true)
    assert.equal(hasDuplicateAgentMembers([agentRow('a'), agentRow('b')]), false)
    assert.equal(hasDuplicateAgentMembers([newTeamMemberRow(), newTeamMemberRow()]), false)
})
