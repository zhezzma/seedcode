/** 树根哨兵键：root 级消息（parentId 为 null/undefined，root 重试/编辑产生）在
 * childrenMap/allChildrenMap 中归入空串组；查询侧 null/undefined/'' 归一到此键。
 * 既有「合成 root entry」形状（消息 parentId 指向 type:'root' 条目）不受影响——
 * 那种消息的 parentId 是真实 id，仍按原键分组。 */
const ROOT_PARENT_KEY = ''

export interface BranchInfo {
    siblings: string[]
    currentIndex: number
}

export interface BranchMessageLike {
    role: 'user' | 'assistant' | 'system'
    entryId?: string
    parentEntryId?: string | null
}

export interface SessionTreeEntry {
    id: string
    parentId: string | null
    type: string
    message?: {
        role?: string
        [key: string]: any
    } | null
    [key: string]: any
}

export interface BranchIndexes {
    childrenMap: Map<string, string[]>
    allChildrenMap: Map<string, string[]>
    entryMap: Map<string, SessionTreeEntry>
    branchInfoCache: Map<string, BranchInfo | null>
}

const findFirstDescendantMessageId = (startId: string, indexes: BranchIndexes): string | null => {
    for (const childId of indexes.allChildrenMap.get(startId) ?? []) {
        const entry = indexes.entryMap.get(childId)
        if (!entry) continue

        if (entry.type === 'message') {
            return childId
        }

        const descendant = findFirstDescendantMessageId(childId, indexes)
        if (descendant) {
            return descendant
        }
    }

    return null
}

const findNearestMessageAncestor = (entryId: string | null | undefined, indexes: BranchIndexes): SessionTreeEntry | null => {
    let current = entryId ? indexes.entryMap.get(entryId) ?? null : null

    while (current && current.type !== 'message' && current.parentId) {
        current = indexes.entryMap.get(current.parentId) ?? null
    }

    return current?.type === 'message' ? current : null
}

/** 同一父键下的活跃消息兄弟。
 *
 * 跨 role 归一是设计行为（产品确认）：user 分叉点下「原回复 assistant」与
 * 「重新发问 user」互为分支（切到裸 user 分支重新发问 = 严格停点 fork 的正常形态），
 * user/assistant 两侧导航都能互切。历史代码此处曾按 entry.message?.role 过滤——
 * 但 durable /entries 的条目 role 是顶层字段（无 message 包装），过滤从未生效，
 * 恰好保住了 fork-at-user 形态的导航；显式移除过滤以免「修好」它反而全灭导航
 *（复现验证见 chat-branch-navigation.test.ts 的 fork-at-user 用例）。 */
const getMessageSiblings = (parentId: string | null | undefined, indexes: BranchIndexes): string[] => {
    return indexes.childrenMap.get(parentId || ROOT_PARENT_KEY) ?? []
}

export const buildBranchIndexes = (tree: SessionTreeEntry[] | null | undefined): BranchIndexes => {
    const childrenMap = new Map<string, string[]>()
    const allChildrenMap = new Map<string, string[]>()
    const entryMap = new Map<string, SessionTreeEntry>()

    for (const entry of tree ?? []) {
        entryMap.set(entry.id, entry)
        const parentKey = entry.parentId || ROOT_PARENT_KEY

        const allChildren = allChildrenMap.get(parentKey)
        if (allChildren) allChildren.push(entry.id)
        else allChildrenMap.set(parentKey, [entry.id])

        if (entry.type === 'message') {
            const children = childrenMap.get(parentKey)
            if (children) children.push(entry.id)
            else childrenMap.set(parentKey, [entry.id])
        }
    }

    return {
        childrenMap,
        allChildrenMap,
        entryMap,
        branchInfoCache: new Map<string, BranchInfo | null>(),
    }
}

/**
 * startId 子树的「停靠叶子」：子树内 id 最大（最新写入）的条目。
 *
 * id 在 durable 全局单调递增，最大 id = 该分支最近活跃的位置；且其祖先链必经
 * startId，导航到它后 startId 仍可见。
 */
export const findLeafId = (startId: string, indexes: BranchIndexes): string => {
    const queue = [startId]
    let head = 0
    let leafId = startId
    let leafNum = Number(startId)

    while (head < queue.length) {
        const current = queue[head++]
        for (const childId of indexes.allChildrenMap.get(current) ?? []) {
            queue.push(childId)
            const childNum = Number(childId)
            if (Number.isFinite(childNum) && (!Number.isFinite(leafNum) || childNum > leafNum)) {
                leafNum = childNum
                leafId = childId
            }
        }
    }
    return leafId
}

/** 可切换兄弟分支：自己恒可停靠；其它兄弟「有消息后代」或「完全无后代」时可切换——
 * 无后代的裸 user 是合法停靠点（严格停点 fork / 分支导航停在 user 消息的正常态，
 * 切过去即可重新发问）；仅「有非消息后代但无任何消息后代」不占计数、不从活分支跳入。 */
const isSwitchableSibling = (selfId: string, id: string, indexes: BranchIndexes): boolean => {
    if (id === selfId) return true
    if (findFirstDescendantMessageId(id, indexes) !== null) return true
    return (indexes.allChildrenMap.get(id) ?? []).length === 0
}

const computeBranchInfo = (msg: BranchMessageLike, indexes: BranchIndexes): BranchInfo | null => {
    if (!msg.entryId) return null

    // user 直接路径的父键优先用树链父（/entries parentId）：消息链父（/messages
    // parentEntryId）在 compaction/reset 等形态下与树链父分叉（compaction 占树链
    // 不占消息链），用消息链父查 childrenMap（键 = 树链父）会查空组——分支导航静默
    // 丢失；两链一致时两者相同。仅在消息不在树里（get 未命中 = undefined）时回退
    // 消息链父——树内 parentId===null（root 段首条）是有效键，不能用 ?? 回退
    const treeParent = indexes.entryMap.get(msg.entryId)?.parentId
    const parentKey = (treeParent !== undefined ? treeParent : msg.parentEntryId) || ROOT_PARENT_KEY
    const siblings = getMessageSiblings(parentKey, indexes)
    // user 角色的兄弟列表即分支列表（user 尾锚的导航目标，见 MessageBubble user
    // footer），跨 role 归一（见 getMessageSiblings 注释）后含同分叉点的回复
    // 分支。与下方 assistant 回退路径的 parentSiblings 保持同口径
    //（isSwitchableSibling）。assistant 直系兄弟不走此过滤：那批 sibling 本身就是
    // 回复级分支，契约见 chat-branch-navigation.test.ts 的既有钉子。
    const ownSiblings = msg.role === 'user'
        ? siblings.filter(id => isSwitchableSibling(msg.entryId!, id, indexes))
        : siblings
    if (ownSiblings.length > 1) {
        const currentIndex = ownSiblings.indexOf(msg.entryId)
        if (currentIndex >= 0) {
            return { siblings: ownSiblings, currentIndex }
        }
    }

    if (msg.role !== 'assistant') return null

    const parentMessage = findNearestMessageAncestor(msg.parentEntryId, indexes)
    if (!parentMessage) {
        return null
    }

    const parentSiblings = getMessageSiblings(parentMessage.parentId || ROOT_PARENT_KEY, indexes)
        .filter(id => isSwitchableSibling(parentMessage.id, id, indexes))

    if (parentSiblings.length <= 1) {
        return null
    }

    const parentIndex = parentSiblings.indexOf(parentMessage.id)
    if (parentIndex < 0) {
        return null
    }

    return {
        siblings: parentSiblings,
        currentIndex: parentIndex,
    }
}

export const getBranchInfo = (msg: BranchMessageLike, indexes: BranchIndexes): BranchInfo | null => {
    if (!msg.entryId) return null
    const cacheKey = `${msg.role}:${msg.entryId}:${msg.parentEntryId ?? ''}`
    if (indexes.branchInfoCache.has(cacheKey)) {
        return indexes.branchInfoCache.get(cacheKey) ?? null
    }
    const result = computeBranchInfo(msg, indexes)
    indexes.branchInfoCache.set(cacheKey, result)
    return result
}
