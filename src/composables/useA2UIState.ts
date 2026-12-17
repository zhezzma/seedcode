/**
 * A2UI 动态值解析、校验与工具函数
 * （Surface 生命周期注册表已收敛至 useA2UISurfaces.ts）
 */

import type {
  A2UIComponent,
  DynamicString,
  DynamicNumber,
  DynamicBoolean,
  DynamicValue,
  DynamicStringList,
  DataBinding,
  FunctionCall,
  Action,
  ChildList,
  CheckRule,
} from '../components/a2ui/types'

// ==================== JSON Pointer 工具 ====================

// 实现已抽到零依赖 util：路径/value 来自 AI 输出，防污染写入逻辑
// 必须被所有写入方（含 useA2UISurfaces 的 updateDataModel 活路径）共用，
// 不得在本文件内另起炉灶（详见代码审核 #2）。
import { getByPath, setByPath } from '../utils/json-pointer.ts'
export { getByPath, setByPath }

// ==================== 动态值解析 ====================

/** 判断是否为 DataBinding */
export function isDataBinding(v: any): v is DataBinding {
  return v != null && typeof v === 'object' && 'path' in v && typeof v.path === 'string' && !('call' in v)
}

/** 判断是否为 FunctionCall */
export function isFunctionCall(v: any): v is FunctionCall {
  return v != null && typeof v === 'object' && 'call' in v && typeof v.call === 'string'
}

/** 解析动态字符串 */
export function resolveDynamicString(value: DynamicString | undefined, dataModel: Record<string, any>): string {
  if (value === undefined || value === null) return ''
  if (typeof value === 'string') return value
  if (isDataBinding(value)) return String(getByPath(dataModel, value.path) ?? '')
  if (isFunctionCall(value)) return String(executeFunctionCall(value, dataModel) ?? '')
  return String(value)
}

/** 解析动态数字 */
export function resolveDynamicNumber(value: DynamicNumber | undefined, dataModel: Record<string, any>): number {
  if (value === undefined || value === null) return 0
  if (typeof value === 'number') return value
  if (isDataBinding(value)) return Number(getByPath(dataModel, value.path) ?? 0)
  if (isFunctionCall(value)) return Number(executeFunctionCall(value, dataModel)) || 0
  return Number(value) || 0
}

/** 求值动态布尔原始结果（不解包 ValidationResult，供 evaluateChecks 提取结构化 message） */
function resolveConditionRaw(value: DynamicBoolean | undefined, dataModel: Record<string, any>): unknown {
  if (value === undefined || value === null) return false
  if (typeof value === 'boolean') return value
  if (isDataBinding(value)) return getByPath(dataModel, value.path)
  if (isFunctionCall(value)) return executeFunctionCall(value, dataModel)
  return false
}

/** 解析动态布尔；v1.0：求值结果可为 ValidationResult（{valid} 解包，布尔返回值兼容） */
export function resolveDynamicBoolean(value: DynamicBoolean | undefined, dataModel: Record<string, any>): boolean {
  return unwrapValidationResult(resolveConditionRaw(value, dataModel))
}

/** v1.0 ValidationResult 解包：{valid: boolean} 取 valid，其余原样布尔化 */
function unwrapValidationResult(resolved: any): boolean {
  if (resolved != null && typeof resolved === 'object' && typeof resolved.valid === 'boolean') {
    return resolved.valid
  }
  return Boolean(resolved)
}

/** 解析动态值字典（action context / functionCall args）：每个条目经 resolveDynamicValue
 *  绑定解析后上送——服务端不解析渲染端数据模型，未解析的 {path} 绑定会导致 rpc 参数失配。 */
export function resolveDynamicRecord(
  record: Record<string, DynamicValue> | undefined,
  dataModel: Record<string, any>
): Record<string, unknown> {
  if (!record) return {}
  const resolved: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(record)) {
    resolved[key] = resolveDynamicValue(value, dataModel)
  }
  return resolved
}

/** 解析动态值 */
export function resolveDynamicValue(value: DynamicValue | undefined, dataModel: Record<string, any>): any {
  if (value === undefined || value === null) return undefined
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value
  if (Array.isArray(value)) return value
  if (isDataBinding(value)) return getByPath(dataModel, value.path)
  if (isFunctionCall(value)) return executeFunctionCall(value, dataModel)
  return value
}

/** 解析动态字符串列表 */
export function resolveDynamicStringList(value: DynamicStringList | undefined, dataModel: Record<string, any>): string[] {
  if (value === undefined || value === null) return []
  if (Array.isArray(value)) return value
  if (isDataBinding(value)) {
    const resolved = getByPath(dataModel, value.path)
    return Array.isArray(resolved) ? resolved : []
  }
  if (isFunctionCall(value)) {
    const resolved = executeFunctionCall(value, dataModel)
    return Array.isArray(resolved) ? resolved : []
  }
  return []
}

// ==================== 表单 RPC 调度 ====================

/**
 * a2ui 设置表单的 rpc 调度器：快操作（ChoicePicker 级联）串行、慢操作（安装类）旁路。
 *
 * 为什么需要分道：串行链本意是防级联响应先发后至乱序覆盖 dataModel；但安装类
 * rpc 是分钟级请求，入链会把 await 链的 save()（防半更新 dataModel 落盘）与后续
 * 级联全部卡到安装结束（实测：安装中点保存永久卡死，三个扩展全中）。
 *
 * 快慢的判定约定 = 服务端 pendingPath/pendingText 标记（“慢操作反馈”机制，
 * 快级联不声明）。慢操作只写状态行路径，与级联变更的字段不相交，并行安全；
 * 完成回包的 updateDataModel 照常就地刷新，保存落盘的是配置键，两不相干。
 */
export function createA2uiRpcScheduler() {
  let chain: Promise<void> = Promise.resolve()
  return {
    /** 快操作串行链落地Promise（save 落盘前 await 它，防半更新 dataModel 被保存） */
    get settled(): Promise<void> {
      return chain
    },
    /**
     * 调度一个 rpc 执行体。
     * @param slow true = 安装类慢操作，旁路串行链独立执行；false = 快级联，入链串行
     */
    schedule(run: () => Promise<void>, slow: boolean): Promise<void> {
      if (slow) {
        // 旁路：失败静默（api-client 已弹全局 toast），不占用链、不让链等待
        return run().catch(() => {})
      }
      const link = chain.then(run, run) // 前序失败已就地消化，此处恒运行
      chain = link.catch(() => {}) // 链不携带 rejection，防后续级联被毒化
      return link
    },
  }
}

/** 执行函数调用 */
export function executeFunctionCall(fn: FunctionCall, dataModel: Record<string, any>): any {
  const args = fn.args || {}
  const resolveArg = (val: any) => resolveDynamicValue(val, dataModel)

  switch (fn.call) {
    case 'required': {
      const val = resolveArg(args.value)
      if (val == null) return false
      if (typeof val === 'string' && val.trim() === '') return false
      if (Array.isArray(val) && val.length === 0) return false
      return true
    }
    case 'regex': {
      const val = String(resolveArg(args.value) ?? '')
      const pattern = String(args.pattern)
      try {
        return new RegExp(pattern).test(val)
      } catch (e) {
        return false
      }
    }
    case 'length': {
      const val = String(resolveArg(args.value) ?? '')
      const len = val.length
      if (args.min != null && len < Number(resolveArg(args.min))) return false
      if (args.max != null && len > Number(resolveArg(args.max))) return false
      return true
    }
    case 'numeric': {
      const val = Number(resolveArg(args.value))
      if (isNaN(val)) return false
      if (args.min != null && val < Number(resolveArg(args.min))) return false
      if (args.max != null && val > Number(resolveArg(args.max))) return false
      return true
    }
    case 'email': {
      const val = String(resolveArg(args.value) ?? '')
      return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(val)
    }
    case 'and': {
      const values = args.values as any[]
      if (!Array.isArray(values)) return false
      return values.every(v => resolveDynamicBoolean(v, dataModel))
    }
    case 'or': {
      const values = args.values as any[]
      if (!Array.isArray(values)) return false
      return values.some(v => resolveDynamicBoolean(v, dataModel))
    }
    case 'not': {
      return !resolveDynamicBoolean(args.value, dataModel)
    }
    case 'equals': {
      // 值相等比较（宽松 ==："18799" == 18799）；与 resolveVisibility 简写共用 looseEquals，
      // 保证两种写法语义一致（ChoicePicker 单选数组同样取首元素）
      return looseEquals(resolveArg(args.value), resolveArg(args.other))
    }
    case 'formatString': {
      const template = String(resolveArg(args.value) || '')
      return template.replace(/\$\{([^}]+)\}/g, (match, expr) => {
        if (expr.startsWith('/')) return String(getByPath(dataModel, expr) ?? '')
        return match // Function interpolation requires full parser, skipping for now
      })
    }
    case 'formatNumber': {
      const val = Number(resolveArg(args.value))
      if (isNaN(val)) return ''
      const decimals = resolveArg(args.decimals)
      const grouping = resolveArg(args.grouping) !== false
      return new Intl.NumberFormat(undefined, {
        minimumFractionDigits: decimals,
        maximumFractionDigits: decimals,
        useGrouping: grouping
      }).format(val)
    }
    case 'formatCurrency': {
      const val = Number(resolveArg(args.value))
      if (isNaN(val)) return ''
      const currency = String(resolveArg(args.currency) || 'USD')
      const decimals = resolveArg(args.decimals)
      const grouping = resolveArg(args.grouping) !== false
      return new Intl.NumberFormat(undefined, {
        style: 'currency',
        currency,
        minimumFractionDigits: decimals,
        maximumFractionDigits: decimals,
        useGrouping: grouping
      }).format(val)
    }
    case 'formatDate': {
      const val = resolveArg(args.value)
      if (!val) return ''
      const date = new Date(val)
      if (isNaN(date.getTime())) return ''
      const formatStr = String(resolveArg(args.format) || 'yyyy-MM-dd')
      const yyyy = date.getFullYear().toString()
      const MM = (date.getMonth() + 1).toString().padStart(2, '0')
      const dd = date.getDate().toString().padStart(2, '0')
      const HH = date.getHours().toString().padStart(2, '0')
      const mm = date.getMinutes().toString().padStart(2, '0')
      const ss = date.getSeconds().toString().padStart(2, '0')
      return formatStr
        .replace(/yyyy/g, yyyy)
        .replace(/MM/g, MM)
        .replace(/dd/g, dd)
        .replace(/HH/g, HH)
        .replace(/mm/g, mm)
        .replace(/ss/g, ss)
    }
    case 'pluralize': {
      const val = Number(resolveArg(args.value))
      if (isNaN(val)) return ''
      const category = new Intl.PluralRules().select(val)
      return resolveArg(args[category]) || resolveArg(args.other) || ''
    }
    case 'openUrl': {
      const url = String(resolveArg(args.url) || '')
      if (!url) return undefined
      // A2UI 内容来自模型/服务端：仅放行 http(s)，防 javascript: 等 scheme 在应用内执行
      let parsed: URL
      try {
        parsed = new URL(url)
      } catch {
        console.warn('[A2UI] openUrl ignored invalid url:', url)
        return undefined
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        console.warn('[A2UI] openUrl blocked non-http(s) url:', url)
        return undefined
      }
      // 用 <a target="_blank"> 同路径（WebView 新窗口机制），window.open 在 Tauri WebView 内不可靠
      const a = document.createElement('a')
      a.href = url
      a.target = '_blank'
      a.rel = 'noopener noreferrer'
      document.body.appendChild(a)
      a.click()
      a.remove()
      return undefined
    }
    default:
      console.warn('[A2UI] Unknown function call:', fn.call)
      return undefined
  }
}

/** 获取 DataBinding 的写入路径（如果值是 DataBinding） */
export function getWritePath(value: any): string | null {
  if (isDataBinding(value)) return value.path
  return null
}

// ==================== 子组件解析 ====================

/** 宽松相等（两侧数组取首元素）：resolveVisibility 简写与 equals FunctionCall 共用，保证语义一致。
 *  多选数组仅首元素参与匹配，其余元素不可达；DSL 无 contains 算子，「包含」语义当前无法表达。 */
function looseEquals(a: unknown, b: unknown): boolean {
  if (Array.isArray(a)) a = a[0]
  if (Array.isArray(b)) b = b[0]
  // 布尔规范化：CheckBox 等组件写入布尔 true，而 DSL 里 equals:"true" 是字符串——
  // 直接 == 会永久失配（true == "true" 为 false），字段静默隐藏；布尔与字符串比较时统一转字符串
  if (typeof a === 'boolean' && typeof b === 'string') return String(a) === b
  if (typeof b === 'boolean' && typeof a === 'string') return a === String(b)
  // eslint-disable-next-line eqeqeq
  return a == b
}

/** A2UI 组件树最大渲染深度上限（防恶意/异常深嵌套引发调用栈溢出） */
export const A2UI_MAX_RENDER_DEPTH = 32

export type A2uiRenderGuardResult =
  | { ok: true; nextAncestors: ReadonlySet<string>; nextDepth: number }
  | { ok: false; reason: 'cycle' | 'max-depth' }

/**
 * A2UI 递归渲染环检测与深度守卫：
 * - `depth > A2UI_MAX_RENDER_DEPTH`（仅允许 depth <= 32）→ 短路拒渲；
 * - `componentId` 已存在于 `ancestors` 祖先链路 → 环引用短路拒渲；
 * - 通过时返回追加当前节点 ID 的新 `ReadonlySet` 与 `depth + 1`（同级兄弟共享同一父级 ancestors，不误报 DAG）。
 */
export function checkA2uiRenderGuard(
  componentId: string | undefined,
  ancestors: ReadonlySet<string>,
  depth: number,
  maxDepth = A2UI_MAX_RENDER_DEPTH,
): A2uiRenderGuardResult {
  if (depth > maxDepth) {
    return { ok: false, reason: 'max-depth' }
  }
  if (componentId && ancestors.has(componentId)) {
    return { ok: false, reason: 'cycle' }
  }
  let nextAncestors: ReadonlySet<string> = ancestors
  if (componentId) {
    const next = new Set(ancestors)
    next.add(componentId)
    nextAncestors = next
  }
  return { ok: true, nextAncestors, nextDepth: depth + 1 }
}

/**
 * 解析组件的 visible 条件（DynamicBoolean 或 {path, equals} 值比较）；缺省可见。
 * 由 A2UINode（覆盖根组件及全部容器单子/多子路径）与 resolveChildList 共用。
 */
export function resolveVisibility(comp: A2UIComponent | undefined, dataModel: Record<string, any>): boolean {
  if (!comp || comp.visible === undefined || comp.visible === null) return true
  const v = comp.visible
  if (typeof v === 'boolean') return v
  // {path, equals}：值比较简写（looseEquals：ChoicePicker 等单选数组取首元素）
  if (v != null && typeof v === 'object' && 'equals' in v) {
    return looseEquals(getByPath(dataModel, v.path), v.equals)
  }
  return resolveDynamicBoolean(v, dataModel)
}

/** 解析 ChildList 为组件 ID 数组（应用 visible 条件过滤） */
export function resolveChildList(
  children: ChildList | undefined,
  dataModel: Record<string, any>,
  allComponents: Map<string, A2UIComponent>
): string[] {
  if (!Array.isArray(children)) return []
  // visible 条件过滤：不满足的子组件不渲染（Row/Column/List 的 children 统一经此处过滤）
  return children.filter((id) => resolveVisibility(allComponents.get(id), dataModel))
}

/**
 * 校验组件 checks 规则：返回首条未通过规则的错误消息；全部通过返回 null。
 * 优先取 ValidationResult.message（v1.0），缺省再回退 check.message ?? ''。
 * （A2UIButton 判 !== null，输入组件取 || ''，避免未声明 message 的校验被误判为通过。）
 */
export function evaluateChecks(
  checks: CheckRule[] | undefined,
  dataModel: Record<string, any>
): string | null {
  if (!checks || checks.length === 0) return null
  for (const check of checks) {
    const raw = resolveConditionRaw(check.condition, dataModel)
    if (!unwrapValidationResult(raw)) {
      const resultMsg =
        raw != null &&
        typeof raw === 'object' &&
        typeof (raw as { message?: unknown }).message === 'string' &&
        (raw as { message: string }).message.length > 0
          ? (raw as { message: string }).message
          : undefined
      return resultMsg ?? check.message ?? ''
    }
  }
  return null
}

// ==================== Action 执行 ====================

export type ActionHandler = (action: Action, dataModel: Record<string, any>) => void
