import { i18n } from '../i18n/index.ts'
import type { CommandInfo } from './useCommandState'
import { filterByCommandQuery } from '../utils/command-name-match.ts'
import { registeredExtensionCommands } from '../extensions/extension-registry.ts'
import { resolveLocalizedLabel } from '../extensions/types.ts'

// ==================== 客户端命令统一注册表 ====================
// 客户端命令 = 核心内置本地命令（/tree 等） ∪ 扩展通过 ctx.commands.register 动态注册的本地命令。
export interface ClientCommand extends CommandInfo {
    /** 「命令」下拉显示文案（如 '/tree (会话树)'）；缺省用 `/${name}` */
    dropdownLabel?: string
    /** 下拉选中后是否自动发送；缺省跟随全局 autoSendCommands 设置 */
    autoSend?: boolean
    /** busy 期间的客户端拦截语义：'exact' 仅裸命令名；'prefix' 允许带参数 */
    intercept?: 'exact' | 'prefix'
}

export const CLIENT_COMMANDS: ClientCommand[] = [
    { name: 'tree', description: '会话树', source: 'client', dropdownLabel: '/tree (会话树)', intercept: 'exact', requiredCapability: 'branching' },
]

/** 合并核心本地命令与扩展动态注册命令（同名时扩展覆盖核心，平滑迁移）。 */
export function getAllClientCommands(): ClientCommand[] {
    const locale = i18n.global.locale.value
    const map = new Map<string, ClientCommand>()
    for (const cmd of CLIENT_COMMANDS) {
        map.set(cmd.name.toLowerCase(), cmd)
    }
    for (const extCmd of registeredExtensionCommands.value) {
        map.set(extCmd.name.toLowerCase(), {
            name: extCmd.name,
            description: resolveLocalizedLabel(extCmd.description, locale, extCmd.name),
            source: 'client',
            dropdownLabel: extCmd.dropdownLabel !== undefined
                ? resolveLocalizedLabel(extCmd.dropdownLabel, locale, `/${extCmd.name}`)
                : undefined,
            autoSend: extCmd.autoSend,
            intercept: extCmd.intercept ?? 'prefix',
        })
    }
    return [...map.values()]
}

function matchesCommand(trimmed: string, name: string, intercept?: 'exact' | 'prefix'): boolean {
    if (!intercept) return false
    if (intercept === 'exact') return trimmed.toLowerCase() === `/${name.toLowerCase()}`
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    return new RegExp(`^\\/${escaped}(?:\\s|$)`, 'i').test(trimmed)
}

/** busy UI 谓词：文本是否命中客户端拦截命令。 */
export const isClientInterceptedCommand = (text: string): boolean => {
    const trimmed = text.trim()
    return getAllClientCommands().some((cmd) => matchesCommand(trimmed, cmd.name, cmd.intercept))
}

/** 尝试命中并执行扩展动态注册的本地斜杠命令（后注册覆盖先注册，与 getAllClientCommands 同序）；命中返回 true。 */
export async function tryExecuteExtensionCommand(text: string): Promise<boolean> {
    const trimmed = text.trim()
    if (trimmed[0] !== '/') return false
    const list = registeredExtensionCommands.value
    for (let i = list.length - 1; i >= 0; i--) {
        const extCmd = list[i]
        const mode = extCmd.intercept ?? 'prefix'
        if (matchesCommand(trimmed, extCmd.name, mode)) {
            const args = trimmed.slice(extCmd.name.length + 1).trim()
            await extCmd.handler(args)
            return true
        }
    }
    return false
}

/** 按输入过滤客户端命令 → 纯 CommandInfo（供 / 补全合并）。 */
export const filterClientCommands = (query: string): CommandInfo[] =>
    filterByCommandQuery(getAllClientCommands(), query).map((cmd) => ({
        name: cmd.name,
        description: cmd.description,
        source: cmd.source,
        requiredCapability: cmd.requiredCapability,
    }))
