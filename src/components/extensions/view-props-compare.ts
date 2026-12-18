export const VIEW_PROPS_COMPARE_DEPTH = 2

export function isPlainObject(v: unknown): v is Record<string, unknown> {
    if (!v || typeof v !== 'object') return false
    const proto = Object.getPrototypeOf(v)
    return proto === Object.prototype || proto === null
}

/** 轻量 2 层对比：Object.is 优先短路，未变更的深层对象同引用 O(1) 命中，避免流式渲染时因嵌套深度退化为每帧全量克隆与重渲染。 */
export function shallowPropsEqual(a: unknown, b: unknown, depth: number): boolean {
    if (Object.is(a, b)) return true
    if (depth <= 0 || !a || !b || typeof a !== 'object' || typeof b !== 'object') return false
    if (Array.isArray(a) && Array.isArray(b)) {
        if (a.length !== b.length) return false
        for (let i = 0; i < a.length; i++) {
            if (!shallowPropsEqual(a[i], b[i], depth - 1)) return false
        }
        return true
    }
    if (isPlainObject(a) && isPlainObject(b)) {
        const ka = Object.keys(a)
        const kb = Object.keys(b)
        if (ka.length !== kb.length) return false
        for (const k of ka) {
            if (!Object.prototype.hasOwnProperty.call(b, k)) return false
            if (!shallowPropsEqual(a[k], b[k], depth - 1)) return false
        }
        return true
    }
    return false
}

function snapshotValue(v: unknown, depth: number): unknown {
    if (depth <= 0 || !v || typeof v !== 'object') return v
    if (Array.isArray(v)) {
        if (depth === 1) return v.slice()
        return v.map((item) => snapshotValue(item, depth - 1))
    }
    if (isPlainObject(v)) {
        if (depth === 1) return { ...v }
        const out: Record<string, unknown> = {}
        for (const k of Object.keys(v)) {
            out[k] = snapshotValue(v[k], depth - 1)
        }
        return out
    }
    return v
}

/**
 * 与 VIEW_PROPS_COMPARE_DEPTH 对齐的浅快照：
 * 顶层 + 第 2 层普通对象/数组各拷贝 1 层，防止第 2 层被原地修改时 shallowPropsEqual 因 Object.is 同引用短路漏掉 update()；
 * 非普通对象（Date/Map/Set/函数/类实例等）保持原引用透传；仅在真正 mount/update 时调用，跳过帧零额外分配。
 */
export function snapshotViewProps(propsObj: Record<string, unknown>): Record<string, unknown> {
    const out: Record<string, unknown> = {}
    for (const k of Object.keys(propsObj)) {
        out[k] = snapshotValue(propsObj[k], VIEW_PROPS_COMPARE_DEPTH - 1)
    }
    return out
}

export function areViewPropsEqual(
    a: Record<string, unknown> | undefined,
    b: Record<string, unknown> | undefined,
): boolean {
    if (a === b) return true
    if (!a || !b) return false
    return shallowPropsEqual(a, b, VIEW_PROPS_COMPARE_DEPTH)
}
