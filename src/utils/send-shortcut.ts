/**
 * 输入框「发送快捷键」（设置 › 输入框 › 发送快捷键）的取值与按键判定。
 *
 * 零依赖纯函数：useChatInput 的 handleKeydown 只读这里的判定，规则可单测。
 */
export type SendShortcut = 'ctrl-enter' | 'enter'

/** 默认 Ctrl+Enter：与引入该设置前的写死行为一致，升级后发送行为不变。 */
export const DEFAULT_SEND_SHORTCUT: SendShortcut = 'ctrl-enter'

/** 持久化值的规范化：老配置缺字段 / 手改坏值回落默认。 */
export function normalizeSendShortcut(value: unknown): SendShortcut {
    return value === 'ctrl-enter' || value === 'enter' ? value : DEFAULT_SEND_SHORTCUT
}

/**
 * WebKit（macOS 桌面端 / Safari）下，IME 提交候选词的 Enter keydown 在 compositionend **之后**才派发，
 * 到达时 isComposing 已为 false、keyCode 为 13（非 229），isSendShortcut 的事件内守卫拦不住。
 * 因此调用方记录 compositionend 时刻，无修饰键 Enter 落在下面这个窗口内就视为仍是组合期。
 * 晚到 keydown 与 compositionend 源于同一次按键派发（毫秒级间隙）；取 100ms 足以覆盖主线程抖动，
 * 同时避免过长窗口吞掉「上屏后立刻按 Enter 发送」的正常操作。
 */
export const IME_COMMIT_WINDOW_MS = 100

/** 从未发生过组合（lastCompositionEndAt === 0）不算组合期。 */
export function isWithinImeCommitWindow(lastCompositionEndAt: number, now: number = performance.now()): boolean {
    return lastCompositionEndAt > 0 && now - lastCompositionEndAt < IME_COMMIT_WINDOW_MS
}

/**
 * 判断 keydown 是否为 WebKit 下紧随 compositionend 到达的 IME 候选词确认 Enter。
 * 只有无修饰键的纯 Enter 才可能是 IME 选词；带 Ctrl / Cmd / Shift / Alt 的组合键
 * （例如 Ctrl+Enter / Cmd+Enter 发送、Shift+Enter 换行）绝不是 IME 选词，不得被窗口吞掉。
 */
export function isImeCommitEnter(
    event: SendKeyEvent,
    lastCompositionEndAt: number,
    now: number = performance.now(),
): boolean {
    if (event.key !== 'Enter') return false
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return false
    return isWithinImeCommitWindow(lastCompositionEndAt, now)
}

/** isSendShortcut 只读 KeyboardEvent 的这几个字段（KeyboardEvent 可直接传入，便于纯函数测试）。 */
export interface SendKeyEvent {
    key: string
    ctrlKey: boolean
    metaKey: boolean
    shiftKey: boolean
    altKey: boolean
    isComposing?: boolean
    keyCode?: number
}

/**
 * 输入框 keydown 是否触发「发送」。
 * - 'ctrl-enter'：Ctrl / Cmd+Enter 发送，Enter 与 Shift+Enter 换行。
 * - 'enter'：Enter 发送，Shift+Enter / Alt+Enter 换行（Ctrl / Cmd+Enter 同样发送）。
 * IME 组合期的 Enter 是确认候选词，两种模式下都不发送。
 */
export function isSendShortcut(event: SendKeyEvent, shortcut: SendShortcut): boolean {
    if (event.key !== 'Enter') return false
    // keyCode 229 = IME 处理中（部分平台组合期不置 isComposing，沿用项目内其他输入处理的双保险）
    if (event.isComposing || event.keyCode === 229) return false
    if (shortcut === 'enter') return !event.shiftKey && !event.altKey
    return event.ctrlKey || event.metaKey
}
