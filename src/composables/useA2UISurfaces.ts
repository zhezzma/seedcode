/**
 * A2UI Surface 注册表（全局单例）
 *
 * A2UI 协议中，Surface 是有状态的生命周期对象（通过 surfaceId 标识）：
 * - createSurface → 创建
 * - updateComponents → 更新组件树
 * - updateDataModel → 更新数据模型
 * - deleteSurface → 销毁
 *
 * 在聊天场景中，一个 Surface 的创建（消息A）和后续更新（消息B）可能跨越多条消息。
 * 本注册表为每个 surfaceId 维护一个 reactive 的数据模型引用，
 * 使得后续消息中的 updateDataModel 能够更新到已渲染的 Surface 上。
 */

import { reactive } from 'vue'
import { setByPath } from '../utils/json-pointer.ts'

export interface SurfaceEntry {
  /** Surface ID */
  surfaceId: string
  /** 响应式数据模型（所有引用此 surface 的组件共享同一个 reactive 对象） */
  dataModel: Record<string, any>
  /** 已处理过的消息内容哈希集合（防止 computed 重算时重复初始化） */
  processedHashes: Set<string>
}

/** 全局 Surface 注册表（按 Map 插入/访问序维护 LRU 上限） */
export const MAX_SURFACES = 200
const surfaces = new Map<string, SurfaceEntry>()

function touchSurface(surfaceId: string, entry: SurfaceEntry): SurfaceEntry {
  surfaces.delete(surfaceId)
  surfaces.set(surfaceId, entry)
  return entry
}

/**
 * 获取或创建 Surface 的数据模型
 * - 如果 surfaceId 已存在，刷新 LRU 活跃序并返回已有的 reactive 数据模型（保留用户输入状态）
 * - 如果不存在，创建新的并注册；超过 MAX_SURFACES 时淘汰最久未访问条目
 */
export function getOrCreateSurface(surfaceId: string): SurfaceEntry {
  let entry = surfaces.get(surfaceId)
  if (entry) {
    return touchSurface(surfaceId, entry)
  }
  entry = {
    surfaceId,
    dataModel: reactive<Record<string, any>>({}),
    processedHashes: new Set(),
  }
  surfaces.set(surfaceId, entry)
  while (surfaces.size > MAX_SURFACES) {
    const oldestKey = surfaces.keys().next().value
    if (oldestKey === undefined || oldestKey === surfaceId) break
    surfaces.delete(oldestKey)
  }
  return entry
}

const MAX_PROCESSED_HASHES = 256
/** 不可变原始值快速跳过缓存：同一 (surface, path, primitiveValue) 在非 force 路径下跳过重复 JSON.stringify（对象/数组走 makeHash 防原地 mutate 漏更） */
const lastProcessedValueBySurface = new WeakMap<SurfaceEntry, Map<string, unknown>>()

/** 清理受本次写入影响的原始值快路径缓存：
 *  - 写入根路径 '/' 清整表；
 *  - 写入子路径时清除自身、所有后代路径 `${targetPath}/...` 以及祖先路径（防止父/根路径覆写后子路径快路径脏命中）。 */
function clearAffectedRefCache(cache: Map<string, unknown> | undefined, targetPath: string): void {
  if (!cache || cache.size === 0) return
  if (targetPath === '/') {
    cache.clear()
    return
  }
  const childPrefix = `${targetPath}/`
  for (const key of cache.keys()) {
    if (key === targetPath || key.startsWith(childPrefix) || key === '/' || targetPath.startsWith(`${key}/`)) {
      cache.delete(key)
    }
  }
}

/** 双 32-bit FNV-1a + 长度定长指纹：避免 processedHashes 存储整段大 JSON 原文 */
function hashString64(input: string): string {
  let h1 = 0x811c9dc5
  let h2 = 0x811c9dc5 ^ 0x9e3779b9
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i)
    h1 ^= code
    h1 = Math.imul(h1, 0x01000193)
    h2 ^= code ^ ((i & 0xff) + 1)
    h2 = Math.imul(h2, 0x01000193)
  }
  return `${(h1 >>> 0).toString(36)}:${(h2 >>> 0).toString(36)}:${input.length}`
}

/**
 * 生成定长内容哈希（用于非 force 路径去重）；JSON.stringify 异常（如循环引用/BigInt）时返回 null
 */
function makeHash(surfaceId: string, path: string | undefined, value: any): string | null {
  try {
    const serialized = JSON.stringify(value)
    return hashString64(`${surfaceId}\0${path || '/'}\0${serialized ?? 'undefined'}`)
  } catch {
    return null
  }
}

/**
 * 更新 Surface 的数据模型（幂等）
 * 相同内容不会重复应用，防止 computed 重算时覆盖用户输入
 * @param opts.force 跳过去重与哈希计算（HTTP 响应的服务端权威重写，需压过本地输入与重放去重）
 * @param opts.createIfMissing false 时不自动建面（会话切换后晚到的响应不产生幽灵 surface）
 * @returns 是否实际执行了更新
 */
export function updateSurfaceDataModel(
  surfaceId: string,
  path: string | undefined,
  value: any,
  opts?: { force?: boolean; createIfMissing?: boolean }
): boolean {
  // 先检后建：createIfMissing=false 时不因检查本身建出幽灵 surface
  if (opts?.createIfMissing === false && !surfaces.has(surfaceId)) {
    return false
  }
  const entry = getOrCreateSurface(surfaceId)

  // 去重：force 路径直接跳过 makeHash 与 processedHashes 读写；非 force 路径仅对不可变原始值走 Object.is 快路径，对象/数组始终走定长指纹防原地 mutate 绕过
  const normPath = path || '/'
  const isPrimitive = value === null || typeof value !== 'object'
  if (!opts?.force) {
    let refCache = lastProcessedValueBySurface.get(entry)
    if (isPrimitive && refCache && refCache.has(normPath) && Object.is(refCache.get(normPath), value)) {
      return false
    }
    const hash = makeHash(surfaceId, path, value)
    if (hash !== null) {
      if (entry.processedHashes.has(hash)) {
        if (isPrimitive) {
          if (!refCache) {
            refCache = new Map()
            lastProcessedValueBySurface.set(entry, refCache)
          }
          clearAffectedRefCache(refCache, normPath)
          refCache.set(normPath, value)
        } else {
          clearAffectedRefCache(refCache, normPath)
        }
        return false
      }
      entry.processedHashes.add(hash)
      if (entry.processedHashes.size > MAX_PROCESSED_HASHES) {
        const oldest = entry.processedHashes.values().next().value
        if (oldest !== undefined) entry.processedHashes.delete(oldest)
      }
      if (isPrimitive) {
        if (!refCache) {
          refCache = new Map()
          lastProcessedValueBySurface.set(entry, refCache)
        }
        clearAffectedRefCache(refCache, normPath)
        refCache.set(normPath, value)
        if (refCache.size > MAX_PROCESSED_HASHES) {
          const oldestPath = refCache.keys().next().value
          if (oldestPath !== undefined) refCache.delete(oldestPath)
        }
      } else {
        clearAffectedRefCache(refCache, normPath)
      }
    } else {
      clearAffectedRefCache(refCache, normPath)
    }
  } else {
    clearAffectedRefCache(lastProcessedValueBySurface.get(entry), normPath)
  }

  // 写入必须走防护版 setByPath：这里的 path/value 都是 AI 输出，
  // 裸遍历（in 检查沿原型链）与 Object.assign 都可被 /__proto__、/constructor/prototype 污染
  // （代码审核 #2，与 useA2UIState 共用同一实现，勿在本文件复制逻辑）
  if (!path || path === '/') {
    // 根路径：合并到 reactive 对象
    if (typeof value === 'object' && value !== null) {
      setByPath(entry.dataModel, '/', value)
    }
  } else {
    // 子路径：按 JSON Pointer 设置（防原型污染）
    setByPath(entry.dataModel, path, value)
  }

  return true
}

/**
 * 删除 Surface
 */
export function deleteSurface(surfaceId: string): void {
  surfaces.delete(surfaceId)
}

/**
 * 获取已有 Surface（不创建；命中时刷新 LRU 活跃序，确保渲染中活跃 surface 不被淘汰）
 */
export function getSurface(surfaceId: string): SurfaceEntry | undefined {
  const entry = surfaces.get(surfaceId)
  if (!entry) return undefined
  return touchSurface(surfaceId, entry)
}

/**
 * 按命名空间前缀清理 Surface（如 TraceDrawer 关闭/切换 Tab 时回收 trace: 前缀条目，防止内存泄漏）
 */
export function clearSurfacesByPrefix(prefix: string): void {
  for (const key of surfaces.keys()) {
    if (key.startsWith(prefix)) {
      surfaces.delete(key)
    }
  }
}

/**
 * 清理不带指定命名空间前缀的 Surface（如主聊天切换会话时保留全局 TraceDrawer 的 trace: 条目）
 */
export function clearSurfacesExceptPrefix(prefix: string): void {
  for (const key of surfaces.keys()) {
    if (!key.startsWith(prefix)) {
      surfaces.delete(key)
    }
  }
}
