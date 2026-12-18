/**
 * A2UI v1.0 协议类型定义
 * 基于 https://github.com/a2ui-project/a2ui 规范（specification/v1_0）
 */

// ==================== 协议常量 ====================

/** envelope 版本（v1.0 schema const，硬切：非此版本消息一律丢弃） */
export const A2UI_VERSION = 'v1.0' as const

/** 本渲染端组件 registry 对应的私有 catalog；服务端 createSurface 的默认 catalogId */
export const SEEDCODE_BASIC_CATALOG_ID = 'dev.seedcode/basic'

// ==================== v1.0 纯谓词（零依赖，可测） ====================

/** 硬切：非 v1.0 envelope 一律拒绝 */
export function isSupportedA2uiMessage(msg: any): boolean {
    return msg != null && typeof msg === 'object' && msg.version === A2UI_VERSION
}

/** v1.0 catalogId 解析：surface 默认 catalog 缺省视为本渲染端 catalog；显式声明其它值 → 拒绝 */
export function isSurfaceCatalogAllowed(catalogId: unknown): boolean {
    return catalogId === undefined || catalogId === SEEDCODE_BASIC_CATALOG_ID
}

/** 组件级 catalogId：非对象（null/undefined/标量）或非本渲染端 catalog → 不渲染 */
export function isComponentCatalogAllowed(component: unknown): boolean {
    if (component == null || typeof component !== 'object') return false
    const catalogId = (component as { catalogId?: unknown }).catalogId
    return catalogId === undefined || catalogId === SEEDCODE_BASIC_CATALOG_ID
}

// ==================== 动态值类型 ====================

/** 数据绑定 - JSON Pointer 路径 */
export interface DataBinding {
  path: string
}

/** 函数调用 */
export interface FunctionCall {
  call: string
  args: Record<string, any>
  returnType?: 'string' | 'number' | 'boolean' | 'array' | 'object' | 'any' | 'void'
  /** v1.0：函数源 catalog（组件/函数级声明优先于 surface 默认） */
  catalogId?: string
}

/** 动态字符串：字面值 | 数据绑定 | 函数调用 */
export type DynamicString = string | DataBinding | FunctionCall

/** 动态数字 */
export type DynamicNumber = number | DataBinding | FunctionCall

/** 动态布尔 */
export type DynamicBoolean = boolean | DataBinding | FunctionCall

/** 动态字符串列表 */
export type DynamicStringList = string[] | DataBinding | FunctionCall

/** 动态值 */
export type DynamicValue = string | number | boolean | any[] | DataBinding | FunctionCall

// ==================== 子组件与动作 ====================

/** 子组件列表：静态 ID 数组 或 动态模板 */
export type ChildList = string[] | { componentId: string; path: string }

/** 动作 */
export type Action =
  | { event: { name: string; context?: Record<string, DynamicValue>; userMessage?: DynamicString } }
  | { functionCall: FunctionCall }

/** 验证规则（v1.0：message 降级为 fallback，优先取 ValidationResult.message） */
export interface CheckRule {
  condition: DynamicBoolean
  message?: string
}

export const ICON_NAMES = [
  'accountCircle', 'add', 'arrowBack', 'arrowForward', 'attachFile',
  'calendarToday', 'call', 'camera', 'check', 'close', 'delete',
  'download', 'edit', 'event', 'error', 'fastForward', 'favorite',
  'favoriteOff', 'folder', 'help', 'home', 'info', 'locationOn',
  'lock', 'lockOpen', 'mail', 'menu', 'moreVert', 'moreHoriz',
  'notificationsOff', 'notifications', 'pause', 'payment', 'person',
  'phone', 'photo', 'play', 'print', 'refresh', 'rewind', 'search',
  'send', 'settings', 'share', 'shoppingCart', 'skipNext',
  'skipPrevious', 'star', 'starHalf', 'starOff', 'stop', 'upload',
  'visibility', 'visibilityOff', 'volumeDown', 'volumeMute',
  'volumeOff', 'volumeUp', 'warning'
] as const

export type IconName = (typeof ICON_NAMES)[number]

/** 通用 A2UI 组件（松散类型，用于解析时） */
export interface A2UIComponent {
  component: string
  id?: string
  weight?: number
  [key: string]: any
}

// ==================== 消息类型（agent→renderer，v1.0） ====================

/** v1.0：agent 调渲染端本地函数（聊天流下行；响应经 a2uiClient 回 rendererFunctionResponse） */
export interface CallRendererFunctionMessage {
  version: typeof A2UI_VERSION
  callRendererFunction: {
    functionCallId: string
    callFunction: { function: string; args?: Record<string, any>; catalogId: string }
  }
}
