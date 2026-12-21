/**
 * 模型展示标签与可用性纯函数（供 ModelSelectDropdown / 测试共享，无 Vue/DOM 依赖）。
 */

export interface ModelOption {
    id: string
    name: string
}

export interface ModelGroup {
    provider: string
    models: ModelOption[]
}

export interface ResolveModelLabelOptions {
    /** true → `${provider} / ${name}`（表单场景）；false → `${name}`（概览页紧凑展示） */
    includeProvider?: boolean
    /** modelValue 为空时的回退文案 */
    emptyLabel?: string
    /** 未命中可用列表时附加的后缀（如 `未知模型`）；不传则返回原 modelValue */
    unknownSuffix?: string
}

/** 按 composite id (`provider/modelId`) 从分组列表解析模型展示文案。 */
export function resolveModelLabel(
    groups: readonly ModelGroup[],
    modelValue: string,
    opts: ResolveModelLabelOptions = {},
): string {
    if (!modelValue) return opts.emptyLabel ?? ''
    for (const group of groups) {
        const prefix = `${group.provider}/`
        if (!modelValue.startsWith(prefix)) continue
        const targetId = modelValue.slice(prefix.length)
        const matched = group.models.find((m) => m.id === targetId)
        if (matched) {
            return opts.includeProvider ? `${group.provider} / ${matched.name}` : matched.name
        }
    }
    return opts.unknownSuffix ? `${modelValue} (${opts.unknownSuffix})` : modelValue
}

/** 判断 composite id 是否存在于当前可用模型列表中（空串视为未选/合法）。 */
export function isModelAvailable(groups: readonly ModelGroup[], modelValue: string): boolean {
    if (!modelValue) return true
    for (const group of groups) {
        const prefix = `${group.provider}/`
        if (!modelValue.startsWith(prefix)) continue
        const targetId = modelValue.slice(prefix.length)
        if (group.models.some((m) => m.id === targetId)) return true
    }
    return false
}
