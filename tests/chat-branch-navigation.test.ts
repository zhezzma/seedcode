import test from 'node:test'
import assert from 'node:assert/strict'

import {
    buildBranchIndexes,
    findLeafId,
    getBranchInfo,
    type BranchMessageLike,
} from '../src/utils/chatBranchNavigation.ts'
import type { SessionTreeEntry } from '../src/types/chat.ts'

const getInfo = (tree: SessionTreeEntry[], msg: BranchMessageLike) =>
    getBranchInfo(msg, buildBranchIndexes(tree))

test('fork-at-user 形态：user 分叉点下原回复与重新发问互为分支（跨 role 归一，真实载荷顶层 role）', () => {
    // 产生路径：n/m 切到裸 user 分支（或树面板点 user 条目）→ 服务端 navigate 在
    // 该 user 处 fork own 副本（严格停点含该条）→ 重新发问。树形：2 下挂原回复
    // 3（assistant）与新追问 4（user），二者是同一分叉点的两条路。
    const tree: SessionTreeEntry[] = [
        { id: '1', parentId: null, type: 'root' },
        { id: '2', parentId: '1', type: 'message', role: 'user' },
        { id: '3', parentId: '2', type: 'message', role: 'assistant' },
        { id: '4', parentId: '2', type: 'message', role: 'user' },
    ]

    // user 侧（重新发问分支的尾锚）：兄弟含跨 role 的原回复 3
    const userInfo = getInfo(tree, { role: 'user', entryId: '4', parentEntryId: '2' })
    assert.deepEqual(userInfo, { siblings: ['3', '4'], currentIndex: 1 })

    // assistant 侧（原回复分支）：直系兄弟含跨 role 的重新发问 4，可互切
    const aInfo = getInfo(tree, { role: 'assistant', entryId: '3', parentEntryId: '2' })
    assert.deepEqual(aInfo, { siblings: ['3', '4'], currentIndex: 0 })
})

test('assistant branch navigation keeps bare-user siblings switchable（严格停点 fork 后可从活分支切回裸 user 分支）', () => {
    const tree: SessionTreeEntry[] = [
        { id: '1', parentId: null, type: 'root' },
        { id: '2', parentId: '1', type: 'message', role: 'user' },
        { id: '3', parentId: '1', type: 'message', role: 'user' },
        { id: '4', parentId: '3', type: 'message', role: 'assistant' },
    ]

    const info = getInfo(tree, {
        role: 'assistant',
        entryId: '4',
        parentEntryId: '3',
    })

    // 裸 user 分支（无任何后代）是合法停靠点，可切入切回
    assert.deepEqual(info, {
        siblings: ['2', '3'],
        currentIndex: 1,
    })
})

test('assistant branch navigation keeps sibling user branches that both resolve to assistant replies', () => {
    const tree: SessionTreeEntry[] = [
        { id: '1', parentId: null, type: 'root' },
        { id: '2', parentId: '1', type: 'message', role: 'user' },
        { id: '3', parentId: '2', type: 'session_info' },
        { id: '4', parentId: '3', type: 'message', role: 'assistant' },
        { id: '5', parentId: '1', type: 'message', role: 'user' },
        { id: '6', parentId: '5', type: 'message', role: 'assistant' },
    ]

    const indexes = buildBranchIndexes(tree)
    const info = getBranchInfo(
        {
            role: 'assistant',
            entryId: '6',
            parentEntryId: '5',
        },
        indexes,
    )

    assert.deepEqual(info, {
        siblings: ['2', '5'],
        currentIndex: 1,
    })
    assert.equal(findLeafId('2', indexes), '4')
    assert.equal(findLeafId('5', indexes), '6')
})

test('direct assistant siblings still produce branch navigation', () => {
    const tree: SessionTreeEntry[] = [
        { id: '1', parentId: null, type: 'root' },
        { id: '2', parentId: '1', type: 'message', role: 'user' },
        { id: '3', parentId: '2', type: 'message', role: 'assistant' },
        { id: '4', parentId: '2', type: 'message', role: 'assistant' },
    ]

    const info = getInfo(tree, {
        role: 'assistant',
        entryId: '4',
        parentEntryId: '2',
    })

    assert.deepEqual(info, {
        siblings: ['3', '4'],
        currentIndex: 1,
    })
})

test('branch navigation still works when entries API omits message payloads', () => {
    const tree: SessionTreeEntry[] = [
        { id: '1', parentId: null, type: 'root' },
        { id: '2', parentId: '1', type: 'message' },
        { id: '3', parentId: '2', type: 'message' },
        { id: '4', parentId: '1', type: 'message' },
        { id: '5', parentId: '4', type: 'message' },
    ]

    const info = getInfo(tree, {
        role: 'assistant',
        entryId: '5',
        parentEntryId: '4',
    })

    assert.deepEqual(info, {
        siblings: ['2', '4'],
        currentIndex: 1,
    })
})

test('branch lookup skips empty non-message child paths and finds assistant on later child path', () => {
    const tree: SessionTreeEntry[] = [
        { id: '1', parentId: null, type: 'root' },
        { id: '2', parentId: '1', type: 'message', role: 'user' },
        { id: '3', parentId: '2', type: 'session_info' },
        { id: '4', parentId: '2', type: 'session_info' },
        { id: '5', parentId: '4', type: 'message', role: 'assistant' },
        { id: '6', parentId: '1', type: 'message', role: 'user' },
        { id: '7', parentId: '6', type: 'message', role: 'assistant' },
    ]

    const indexes = buildBranchIndexes(tree)
    const info = getBranchInfo(
        {
            role: 'assistant',
            entryId: '7',
            parentEntryId: '6',
        },
        indexes,
    )

    assert.deepEqual(info, {
        siblings: ['2', '6'],
        currentIndex: 1,
    })
    assert.equal(findLeafId('2', indexes), '5')
})

// 回归钉子（2026-09-20 session 01a0bf01）：用户在收到回复前点停止 → 空 aborted
// assistant 消息落盘（content=[]），该分支唯一可见锚点是 user 消息。
// user 角色消息必须能拿到与 assistant 侧一致的兄弟分支列表，否则该分支
// 没有任何导航挂载点，切进去就是死胡同。
test('user message on aborted-branch resolves sibling navigation and leaf through meta entries', () => {
    const tree: SessionTreeEntry[] = [
        { id: '1', parentId: null, type: 'root' },
        { id: '2', parentId: '1', type: 'model_change' },
        { id: '3', parentId: '2', type: 'thinking_level_change' },
        { id: '4', parentId: '3', type: 'message', role: 'user' },
        { id: '5', parentId: '4', type: 'custom' },
        { id: '6', parentId: '5', type: 'session_info' },
        { id: '7', parentId: '6', type: 'message', role: 'assistant' },
        { id: '8', parentId: '7', type: 'branch_summary' },
        { id: '9', parentId: '3', type: 'message', role: 'user' },
        { id: '10', parentId: '9', type: 'custom' },
        { id: '11', parentId: '10', type: 'message', role: 'assistant' },
    ]

    const indexes = buildBranchIndexes(tree)

    // user 气泡上的导航：ownSiblings 即分支列表
    assert.deepEqual(
        getBranchInfo({ role: 'user', entryId: '4', parentEntryId: '3' }, indexes),
        { siblings: ['4', '9'], currentIndex: 0 },
    )
    // 与 assistant 气泡侧（分支2）的 parentSiblings 是同一批 user id
    assert.deepEqual(
        getBranchInfo({ role: 'assistant', entryId: '11', parentEntryId: '10' }, indexes),
        { siblings: ['4', '9'], currentIndex: 1 },
    )
    // 叶子解析穿过 custom/session_info 到达子树最大数字 id
    assert.equal(findLeafId('4', indexes), '8')
})

// 复审钉子（3eea829 发现 B）：user 尾锚的兄弟列表必须与 assistant 侧 parentSiblings
// 同口径（isSwitchableSibling）——只数「自己 + 有消息后代的兄弟 + 无任何后代的裸 user 兄弟」。
// 有非消息后代但无任何消息后代不占计数、不从活分支跳入；自身恒保留；
// 完全无后代的裸 user 是合法停靠点（严格停点 fork / 分支导航停在 user 消息），可切入切出。
test('user branch-tail navigation filters meta-only dead siblings but keeps self and bare-user siblings', () => {
    const tree: SessionTreeEntry[] = [
        { id: '1', parentId: null, type: 'root' },
        // 分支1：尾部 user 消息，其下是零渲染的空 aborted assistant（真实 message entry）
        { id: '2', parentId: '1', type: 'message', role: 'user' },
        { id: '3', parentId: '2', type: 'message', role: 'assistant' },
        // 分支2：只有非消息后代的死分支
        { id: '4', parentId: '1', type: 'message', role: 'user' },
        { id: '5', parentId: '4', type: 'session_info' },
        // 分支3：有活跃回复的活分支
        { id: '6', parentId: '1', type: 'message', role: 'user' },
        { id: '7', parentId: '6', type: 'message', role: 'assistant' },
        // 分支4：裸 user 停靠点（严格停点 fork 产物，无任何后代）
        { id: '8', parentId: '1', type: 'message', role: 'user' },
    ]

    const indexes = buildBranchIndexes(tree)

    // 从死分支尾锚出发：自身 + 活分支 + 裸 user 保留 → 可逃逸
    assert.deepEqual(
        getBranchInfo({ role: 'user', entryId: '4', parentEntryId: '1' }, indexes),
        { siblings: ['2', '4', '6', '8'], currentIndex: 1 },
    )
    // 从空 aborted 尾锚出发：自身保留（真实 entry 计为消息后代），死分支 4 过滤
    assert.deepEqual(
        getBranchInfo({ role: 'user', entryId: '2', parentEntryId: '1' }, indexes),
        { siblings: ['2', '6', '8'], currentIndex: 0 },
    )
    // 从活分支 user 消息出发：与 assistant 侧 parentSiblings 完全同口径（死分支不占计数）
    assert.deepEqual(
        getBranchInfo({ role: 'user', entryId: '6', parentEntryId: '1' }, indexes),
        { siblings: ['2', '6', '8'], currentIndex: 1 },
    )
    assert.deepEqual(
        getBranchInfo({ role: 'assistant', entryId: '7', parentEntryId: '6' }, indexes),
        { siblings: ['2', '6', '8'], currentIndex: 1 },
    )
    // 从活分支切到裸 user 分支后，从裸 user 分支自身也能看到全部可切分支
    assert.deepEqual(
        getBranchInfo({ role: 'user', entryId: '8', parentEntryId: '1' }, indexes),
        { siblings: ['2', '6', '8'], currentIndex: 2 },
    )
})

test('findLeafId returns the highest durable numeric ID across nested branches and caches getBranchInfo', () => {
    const tree: SessionTreeEntry[] = [
        { id: '1', parentId: null, type: 'message', role: 'user' },
        { id: '2', parentId: '1', type: 'message', role: 'assistant' },
        { id: '10', parentId: '2', type: 'message', role: 'user' },
        { id: '3', parentId: '1', type: 'message', role: 'assistant' },
        { id: '12', parentId: '3', type: 'message', role: 'user' },
    ]
    const indexes = buildBranchIndexes(tree)
    assert.equal(findLeafId('1', indexes), '12')
    assert.equal(findLeafId('2', indexes), '10')

    const msg: BranchMessageLike = { role: 'assistant', entryId: '3', parentEntryId: '1' }
    const first = getBranchInfo(msg, indexes)
    const second = getBranchInfo(msg, indexes)
    assert.deepEqual(first, { siblings: ['2', '3'], currentIndex: 1 })
    assert.equal(first, second, 'BranchIndexes 应缓存同一查询的 BranchInfo 引用')
})

test('root 级兄弟分支：root 重试产生的首层分支可导航', () => {
    const tree: SessionTreeEntry[] = [
        { id: '1', parentId: null, type: 'message', role: 'user' },
        { id: '2', parentId: '1', type: 'message', role: 'assistant' },
        { id: '3', parentId: null, type: 'message', role: 'user' },
        { id: '4', parentId: '3', type: 'message', role: 'assistant' },
    ]
    // 新分支尾（3）与旧分支（1）互为 root 兄弟
    assert.deepEqual(getInfo(tree, { role: 'user', entryId: '3', parentEntryId: null }), {
        siblings: ['1', '3'],
        currentIndex: 1,
    })
    assert.deepEqual(getInfo(tree, { role: 'user', entryId: '1', parentEntryId: null }), {
        siblings: ['1', '3'],
        currentIndex: 0,
    })
})

test('root 级 assistant 兄弟：直系回复级分支计数不衰减', () => {
    const tree: SessionTreeEntry[] = [
        { id: '1', parentId: null, type: 'message', role: 'user' },
        { id: '2', parentId: '1', type: 'message', role: 'assistant' },
        { id: '3', parentId: '1', type: 'message', role: 'assistant' },
    ]
    assert.deepEqual(getInfo(tree, { role: 'assistant', entryId: '3', parentEntryId: '1' }), {
        siblings: ['2', '3'],
        currentIndex: 1,
    })
})

test('root 唯一首层消息（无 root 重试发生）：不出现分支导航', () => {
    const tree: SessionTreeEntry[] = [
        { id: '1', parentId: null, type: 'message', role: 'user' },
        { id: '2', parentId: '1', type: 'message', role: 'assistant' },
    ]
    assert.equal(getInfo(tree, { role: 'user', entryId: '1', parentEntryId: null }), null)
})

test('既有合成 root entry 形状（parentId 指向 type:root 条目）回归不变', () => {
    const tree: SessionTreeEntry[] = [
        { id: '1', parentId: null, type: 'root' },
        { id: '2', parentId: '1', type: 'message', role: 'user' },
        { id: '3', parentId: '2', type: 'message', role: 'assistant' },
        { id: '4', parentId: '1', type: 'message', role: 'user' },
        { id: '5', parentId: '4', type: 'message', role: 'assistant' },
    ]
    assert.deepEqual(getInfo(tree, { role: 'user', entryId: '2', parentEntryId: '1' }), {
        siblings: ['2', '4'],
        currentIndex: 0,
    })
})

test('两个裸 user 首层分支互可导航（严格停点 fork 的正常态）', () => {
    const tree: SessionTreeEntry[] = [
        { id: '1', parentId: null, type: 'message', role: 'user' },
        { id: '2', parentId: null, type: 'message', role: 'user' },
    ]
    assert.deepEqual(getInfo(tree, { role: 'user', entryId: '2', parentEntryId: null }), {
        siblings: ['1', '2'],
        currentIndex: 1,
    })
})

test('root 分支的 assistant 回复经回退路径获得 user 锚点导航（root 重试后唯一可见锚点）', () => {
    const tree: SessionTreeEntry[] = [
        { id: '1', parentId: null, type: 'message', role: 'user' },
        { id: '2', parentId: '1', type: 'message', role: 'assistant' },
        { id: '3', parentId: null, type: 'message', role: 'user' },
        { id: '4', parentId: '3', type: 'message', role: 'assistant' },
    ]
    assert.deepEqual(getInfo(tree, { role: 'assistant', entryId: '4', parentEntryId: '3' }), {
        siblings: ['1', '3'],
        currentIndex: 1,
    })
})

test('root 唯一分支的 assistant 无导航（语义钉：单分支不渲染 n/n）', () => {
    const tree: SessionTreeEntry[] = [
        { id: '1', parentId: null, type: 'message', role: 'user' },
        { id: '2', parentId: '1', type: 'message', role: 'assistant' },
    ]
    assert.equal(getInfo(tree, { role: 'assistant', entryId: '2', parentEntryId: '1' }), null)
})
