export type SessionCategory = string

export interface SessionRouteState {
    sessionCategory?: SessionCategory
    archived?: boolean
    /** 软删（回收站）：优先级高于 archived（归档过再删的恢复后仍回归档桶） */
    deleted?: boolean
}

export interface SessionRouteRow extends SessionRouteState {
    id: string
}

export interface SessionRouteResult<TSession extends SessionRouteRow> {
    sessions: TSession[]
    total?: number
    page?: number
    pageSize?: number
}

export interface SessionRouteBuckets<TSession extends SessionRouteRow> {
    sessionsResult: SessionRouteResult<TSession> | null
    archivedSessionsResult: SessionRouteResult<TSession> | null
    deletedSessionsResult: SessionRouteResult<TSession> | null
    /** 扩展声明式会话桶（sidebar-session-bucket，按 bucketKey 索引） */
    extensionBuckets?: Record<string, SessionRouteResult<TSession> | null>
}

export type CoreSessionBucketKey = 'sessionsResult' | 'archivedSessionsResult' | 'deletedSessionsResult'

export type SessionBucketTarget =
    | { kind: 'core'; key: CoreSessionBucketKey }
    | { kind: 'extension'; bucketKey: string }

export const normalizeSessionRouteState = (routeState?: SessionRouteState): Required<SessionRouteState> => {
    const rawCategory = typeof routeState?.sessionCategory === 'string' ? routeState.sessionCategory.trim() : ''
    return {
        sessionCategory: rawCategory || 'default',
        archived: Boolean(routeState?.archived),
        deleted: Boolean(routeState?.deleted),
    }
}

export const getSessionBucketTarget = (
    routeState?: SessionRouteState,
    categoryBuckets?: Record<string, string>,
): SessionBucketTarget => {
    const normalized = normalizeSessionRouteState(routeState)
    // 优先级：回收站 > 扩展专属声明式桶（由 manifest.category 映射，不可归档）> 归档 > 对话。
    // 未声明独立桶的分类（如群聊）自然归入对话/归档桶，核心零扩展分类硬编码。
    if (normalized.deleted) return { kind: 'core', key: 'deletedSessionsResult' }
    const extBucketKey = categoryBuckets?.[normalized.sessionCategory]
    if (extBucketKey) return { kind: 'extension', bucketKey: extBucketKey }
    if (normalized.archived) return { kind: 'core', key: 'archivedSessionsResult' }
    return { kind: 'core', key: 'sessionsResult' }
}

export const removeSessionFromResult = <TSession extends SessionRouteRow>(
    result: SessionRouteResult<TSession> | null,
    id: string,
): SessionRouteResult<TSession> | null => {
    if (!result?.sessions) return result
    const nextSessions = result.sessions.filter(session => session.id !== id)
    if (nextSessions.length === result.sessions.length) return result
    const nextTotal = typeof result.total === 'number'
        ? Math.max(0, result.total - (result.sessions.length - nextSessions.length))
        : nextSessions.length
    return {
        ...result,
        sessions: nextSessions,
        total: nextTotal,
    }
}

export const removeSessionFromExtensionBuckets = <TSession extends SessionRouteRow>(
    buckets: Record<string, SessionRouteResult<TSession> | null> | undefined,
    id: string,
): Record<string, SessionRouteResult<TSession> | null> => {
    const next: Record<string, SessionRouteResult<TSession> | null> = {}
    if (!buckets) return next
    for (const [key, bucket] of Object.entries(buckets)) {
        next[key] = removeSessionFromResult(bucket, id)
    }
    return next
}

export const prependSessionToResult = <TSession extends SessionRouteRow>(
    result: SessionRouteResult<TSession> | null,
    session: TSession,
): SessionRouteResult<TSession> => {
    const existing = result?.sessions || []
    const deduped = existing.filter(item => item.id !== session.id)
    const alreadyPresent = deduped.length !== existing.length
    const nextTotal = typeof result?.total === 'number'
        ? (alreadyPresent ? result.total : result.total + 1)
        : deduped.length + 1
    return {
        ...(result || {}),
        sessions: [session, ...deduped],
        total: nextTotal,
    }
}

export const moveSessionToRouteState = <TSession extends SessionRouteRow>(
    sessionsState: SessionRouteBuckets<TSession>,
    session: TSession,
    routeState?: SessionRouteState,
    categoryBuckets?: Record<string, string>,
): SessionRouteBuckets<TSession> => {
    const normalized = normalizeSessionRouteState(routeState ?? session)
    const target = getSessionBucketTarget(normalized, categoryBuckets)
    const nextSession = {
        ...session,
        sessionCategory: normalized.sessionCategory,
        archived: normalized.archived,
        deleted: normalized.deleted,
    } as TSession

    const nextExtensionBuckets = removeSessionFromExtensionBuckets(sessionsState.extensionBuckets, session.id)
    const nextState: SessionRouteBuckets<TSession> = {
        sessionsResult: removeSessionFromResult(sessionsState.sessionsResult, session.id),
        archivedSessionsResult: removeSessionFromResult(sessionsState.archivedSessionsResult, session.id),
        deletedSessionsResult: removeSessionFromResult(sessionsState.deletedSessionsResult, session.id),
        extensionBuckets: nextExtensionBuckets,
    }

    if (target.kind === 'extension') {
        nextExtensionBuckets[target.bucketKey] = prependSessionToResult(
            nextExtensionBuckets[target.bucketKey] ?? null,
            nextSession,
        )
    } else {
        nextState[target.key] = prependSessionToResult(nextState[target.key], nextSession)
    }
    return nextState
}

/** modified 的毫秒值（缺失/非法按 0 = 最旧）。 */
const modifiedTime = (value: unknown): number => {
    const time = new Date(String(value ?? 0)).getTime()
    return Number.isFinite(time) ? time : 0
}

/** 按 modified 降序定位插入（去重、不扰动既有顺序）：列表排序权威在服务端
 *  （modified 降序、置顶优先），单查回填不得把行顶到最前。置顶行保持在前，
 *  插入位置不越过它们。 */
export const insertSessionByModified = <TSession extends SessionRouteRow & { modified?: unknown; pinned?: boolean }>(
    result: SessionRouteResult<TSession> | null,
    session: TSession,
): SessionRouteResult<TSession> => {
    const existing = result?.sessions || []
    const deduped = existing.filter(item => item.id !== session.id)
    const alreadyPresent = deduped.length !== existing.length
    const target = modifiedTime(session.modified)
    let index = 0
    while (index < deduped.length) {
        const row = deduped[index] as { pinned?: boolean, modified?: unknown }
        if (!row.pinned && modifiedTime(row.modified) <= target) break
        index++
    }
    const nextSessions = [...deduped.slice(0, index), session, ...deduped.slice(index)]
    const nextTotal = typeof result?.total === 'number'
        ? (alreadyPresent ? result.total : result.total + 1)
        : nextSessions.length
    return {
        ...(result || {}),
        sessions: nextSessions,
        total: nextTotal,
    }
}

/** 与 moveSessionToRouteState 同构（桶间互斥 + 字段归一），但目标桶按 modified
 *  定位插入而非置顶：用于单查回填（点击会话 / 信息刷新）——点击查看不改变
 *  列表排序，与服务端刷新后的顺序一致。 */
export const mergeSessionToRouteState = <TSession extends SessionRouteRow & { modified?: unknown; pinned?: boolean }>(
    sessionsState: SessionRouteBuckets<TSession>,
    session: TSession,
    routeState?: SessionRouteState,
    categoryBuckets?: Record<string, string>,
): SessionRouteBuckets<TSession> => {
    const normalized = normalizeSessionRouteState(routeState ?? session)
    const target = getSessionBucketTarget(normalized, categoryBuckets)
    const nextSession = {
        ...session,
        sessionCategory: normalized.sessionCategory,
        archived: normalized.archived,
        deleted: normalized.deleted,
    } as TSession

    const nextExtensionBuckets = removeSessionFromExtensionBuckets(sessionsState.extensionBuckets, session.id)
    const nextState: SessionRouteBuckets<TSession> = {
        sessionsResult: removeSessionFromResult(sessionsState.sessionsResult, session.id),
        archivedSessionsResult: removeSessionFromResult(sessionsState.archivedSessionsResult, session.id),
        deletedSessionsResult: removeSessionFromResult(sessionsState.deletedSessionsResult, session.id),
        extensionBuckets: nextExtensionBuckets,
    }

    if (target.kind === 'extension') {
        nextExtensionBuckets[target.bucketKey] = insertSessionByModified(
            nextExtensionBuckets[target.bucketKey] ?? null,
            nextSession,
        )
    } else {
        nextState[target.key] = insertSessionByModified(nextState[target.key], nextSession)
    }
    return nextState
}
