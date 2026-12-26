import type {
    AvailableModel,
    ThinkingLevelMap,
    ModelCost,
} from '../../composables/useModelsState'

export type ModelTypeOption = 'chat' | 'image' | 'classifier'

/** 非 chat 模型的 api 选项（与 pi-ai 1.8.0 KnownImageApi / KnownClassifierApi 及服务端
 * model-bridge 的 IMAGE_APIS/CLASSIFIER_APIS 注册表对齐——服务端写入口校验同源清单，
 * 扩面时三处同步）。 */
export const IMAGE_API_OPTIONS = ['openrouter-images', 'openrouter-chat-images', 'pi-image'] as const
export const CLASSIFIER_API_OPTIONS = ['typesafe-system-one', 'cloudflare-workers-ai-system-one', 'llama-cpp-classify', 'openai-decisions', 'pi-decision'] as const

export interface ModelFormState {
    id: string
    name: string
    /** 模型类型：chat 对话 / image 生图 / classifier 决策裁判。 */
    type: ModelTypeOption
    /** 协议适配器：chat 留空继承 provider 级 api；image/classifier 必须显式选
     * （服务端 1.8.0 起 model-bridge 对非 chat 缺 api 抛错隔离，写入前校验拦截）。 */
    api: string
    contextWindow: number
    maxTokens: number
    cost: ModelCost
    reasoning: boolean
    input: string[]
    thinkingLevelMap: ThinkingLevelMap
}

export function createDefaultModelFormData(): ModelFormState {
    return {
        id: '',
        name: '',
        type: 'chat',
        api: '',
        contextWindow: 128000,
        maxTokens: 4096,
        cost: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
        },
        reasoning: false,
        input: ['text', 'image'],
        thinkingLevelMap: {},
    }
}

/** 提交时 api 字段的取值：非 chat 带当前值；chat 新增/普通编辑省略（PATCH merge
 * 保留 chat 自己的独立协议配置，不能无条件 null 删掉）；仅当非 chat 显式切回
 * chat 时才发 null 清除旧类型的 api（服务端 PATCH 省略无法清除）。 */
export function apiValueForSave(
    type: ModelTypeOption,
    api: string,
    mode: 'add' | 'edit',
    initialType?: ModelTypeOption,
): string | null | undefined {
    if (type !== 'chat') return api
    if (mode === 'add') return undefined
    return initialType && initialType !== 'chat' ? null : undefined
}

/** 提交用 cost：浅拷贝基础费率 + 深拷 tiers，避免把表单 reactive 引用直接写回 state。 */
export function buildModelCostForSave(cost: ModelCost): ModelCost {
    return {
        input: cost.input,
        output: cost.output,
        // imageOutput 表单不展示，但 PATCH 会整对象替换 cost，缺省即丢；0 也需保真。
        ...(cost.imageOutput !== undefined ? { imageOutput: cost.imageOutput } : {}),
        cacheRead: cost.cacheRead,
        cacheWrite: cost.cacheWrite,
        // 表单不编辑 tiers，但 PATCH 会整对象替换 cost，必须原样带回（含 tier 内 imageOutput）。
        ...(cost.tiers !== undefined ? { tiers: cost.tiers.map((tier) => ({ ...tier })) } : {}),
    }
}

export function applyModelFormData(target: ModelFormState, initialData?: AvailableModel): ModelFormState {
    const defaults = createDefaultModelFormData()

    // 先回到完整默认值，再覆写已有字段，避免上一次编辑残留在当前表单中。
    target.id = initialData?.id ?? defaults.id
    target.name = initialData?.name ?? defaults.name
    target.type = initialData?.type ?? defaults.type
    // 编辑回填：仅非 chat 采信已有 api——服务端 GET 对 chat 模型也回传继承的
    // provider 级 api（openai-completions 等），无条件回填会暗藏残留值，
    // 一切换到 image/classifier 即成非法选项（select 空白+校验放行→服务端 400）
    target.api = initialData?.type && initialData.type !== 'chat'
        ? ((initialData as { api?: string }).api ?? defaults.api)
        : defaults.api
    target.contextWindow = initialData?.contextWindow ?? defaults.contextWindow
    target.maxTokens = initialData?.maxTokens ?? defaults.maxTokens
    target.cost = buildModelCostForSave({
        input: initialData?.cost?.input ?? defaults.cost.input,
        output: initialData?.cost?.output ?? defaults.cost.output,
        ...(initialData?.cost?.imageOutput !== undefined ? { imageOutput: initialData.cost.imageOutput } : {}),
        cacheRead: initialData?.cost?.cacheRead ?? defaults.cost.cacheRead,
        cacheWrite: initialData?.cost?.cacheWrite ?? defaults.cost.cacheWrite,
        ...(initialData?.cost?.tiers !== undefined ? { tiers: initialData.cost.tiers } : {}),
    })
    target.reasoning = initialData?.reasoning ?? defaults.reasoning
    target.input = initialData
        ? [...(initialData.input?.length ? initialData.input : ['text'])]
        : [...defaults.input]
    // 深拷避免表单编辑直接窜改到 state.providers 里的原始对象。
    target.thinkingLevelMap = { ...(initialData?.thinkingLevelMap ?? {}) }

    return target
}
