import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import {
    DEFAULT_SEND_SHORTCUT,
    IME_COMMIT_WINDOW_MS,
    isImeCommitEnter,
    isSendShortcut,
    isWithinImeCommitWindow,
    normalizeSendShortcut,
    type SendKeyEvent,
} from '../src/utils/send-shortcut.ts'

const root = path.resolve(import.meta.dirname, '..')
// 源码锚点按 LF 书写；Windows autocrlf 检出为 CRLF，读取时统一归一化
const read = (rel: string) => readFileSync(path.join(root, rel), 'utf8').replace(/\r\n/g, '\n')

// ---------- 发送键判定（纯函数） ----------

const enter = (over: Partial<SendKeyEvent> = {}): SendKeyEvent => ({
    key: 'Enter', ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, ...over,
})

test('默认发送快捷键是 Ctrl+Enter（升级不改变现有行为）', () => {
    assert.equal(DEFAULT_SEND_SHORTCUT, 'ctrl-enter')
})

test('ctrl-enter 模式：Ctrl/Cmd+Enter 发送，Enter 与 Shift+Enter 换行', () => {
    assert.equal(isSendShortcut(enter(), 'ctrl-enter'), false)
    assert.equal(isSendShortcut(enter({ ctrlKey: true }), 'ctrl-enter'), true)
    assert.equal(isSendShortcut(enter({ metaKey: true }), 'ctrl-enter'), true)
    assert.equal(isSendShortcut(enter({ shiftKey: true }), 'ctrl-enter'), false)
    assert.equal(isSendShortcut(enter({ shiftKey: true, ctrlKey: true }), 'ctrl-enter'), true)
})

test('enter 模式：Enter / Ctrl+Enter 发送，Shift+Enter 与 Alt+Enter 换行', () => {
    assert.equal(isSendShortcut(enter(), 'enter'), true)
    assert.equal(isSendShortcut(enter({ ctrlKey: true }), 'enter'), true)
    assert.equal(isSendShortcut(enter({ metaKey: true }), 'enter'), true)
    assert.equal(isSendShortcut(enter({ shiftKey: true }), 'enter'), false)
    assert.equal(isSendShortcut(enter({ altKey: true }), 'enter'), false)
})

test('IME 组合期的 Enter 是确认候选词，两种模式都不发送', () => {
    assert.equal(isSendShortcut(enter({ isComposing: true }), 'enter'), false)
    assert.equal(isSendShortcut(enter({ keyCode: 229 }), 'enter'), false)
    assert.equal(isSendShortcut(enter({ ctrlKey: true, isComposing: true }), 'ctrl-enter'), false)
})

test('非 Enter 键不发送', () => {
    assert.equal(isSendShortcut(enter({ key: 'a', ctrlKey: true }), 'ctrl-enter'), false)
})

test('normalizeSendShortcut：合法值原样，缺省 / 坏值回落默认', () => {
    assert.equal(normalizeSendShortcut('enter'), 'enter')
    assert.equal(normalizeSendShortcut('ctrl-enter'), 'ctrl-enter')
    assert.equal(normalizeSendShortcut(undefined), DEFAULT_SEND_SHORTCUT)
    assert.equal(normalizeSendShortcut('Enter'), DEFAULT_SEND_SHORTCUT)
    assert.equal(normalizeSendShortcut(null), DEFAULT_SEND_SHORTCUT)
})

// ---------- store 持久化 ----------
import { createPinia, setActivePinia } from 'pinia'

class MemoryStorage implements Storage {
    private data = new Map<string, string>()
    get length() { return this.data.size }
    clear(): void { this.data.clear() }
    getItem(key: string): string | null { return this.data.has(key) ? this.data.get(key)! : null }
    key(index: number): string | null { return Array.from(this.data.keys())[index] ?? null }
    removeItem(key: string): void { this.data.delete(key) }
    setItem(key: string, value: string): void { this.data.set(key, value) }
}

const originalLocalStorage = globalThis.localStorage
const storage = new MemoryStorage()
Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true })
test.after(() => {
    Object.defineProperty(globalThis, 'localStorage', { value: originalLocalStorage, configurable: true })
})

const createStore = async () => {
    setActivePinia(createPinia())
    const mod = await import('../src/stores/setting.ts')
    return mod.useUiSettingsStore()
}
const persisted = () => JSON.parse(storage.getItem('openclaw_config')!)

test('store: 新装默认 ctrl-enter，save 落盘后重载恢复', async () => {
    storage.clear()
    const store = await createStore()
    assert.equal(store.sendShortcut, 'ctrl-enter')
    store.save({ sendShortcut: 'enter' })
    assert.equal(persisted().sendShortcut, 'enter')
    const reloaded = await createStore()
    assert.equal(reloaded.sendShortcut, 'enter')
})

test('store: 老配置缺字段 / 坏值 → 默认 ctrl-enter 并回写', async () => {
    storage.clear()
    storage.setItem('openclaw_config', JSON.stringify({ apiBaseUrl: 'http://x', token: 't', sendShortcut: 'alt-enter' }))
    const store = await createStore()
    assert.equal(store.sendShortcut, 'ctrl-enter')
    assert.equal(persisted().sendShortcut, 'ctrl-enter')
    storage.clear()
    storage.setItem('openclaw_config', JSON.stringify({ apiBaseUrl: 'http://x', token: 't' }))
    assert.equal((await createStore()).sendShortcut, 'ctrl-enter')
})

test('设置 store 声明：sendShortcut 紧随 busySendBehavior，默认值取自 DEFAULT_SEND_SHORTCUT，loadConfig 做规范化', () => {
    const source = read('src/stores/setting.ts')
    assert.match(source, /import \{[^}]*normalizeSendShortcut[^}]*\} from '\.\.\/utils\/send-shortcut\.ts'/)
    assert.match(source, /busySendBehavior: BusySendBehavior\n\s+sendShortcut: SendShortcut/)
    assert.match(source, /sendShortcut: DEFAULT_SEND_SHORTCUT,/)
    const loadFn = source.slice(source.indexOf('const loadConfig = '), source.indexOf('\nexport const useUiSettingsStore'))
    assert.match(loadFn, /normalized\.sendShortcut = normalizeSendShortcut\(normalized\.sendShortcut\)/)
    assert.match(loadFn, /migrateLegacyVoiceSettings\(parsed, merged\)[\s\S]*normalizeSendShortcut/, '规范化必须在 merged/normalized 产出之后')
})

// ---------- 主输入框接线 ----------
/** 截取 `const <name> = ...` 到下一个顶层 `\nconst ` */
function extractFn(source: string, name: string): string {
    const start = source.indexOf(`const ${name} = `)
    assert.ok(start >= 0, `function ${name} not found`)
    const end = source.indexOf('\nconst ', start + 1)
    return source.slice(start, end === -1 ? undefined : end)
}

test('useChatInput: 发送键判定读设置，不再写死 Ctrl+Enter', () => {
    const source = read('src/composables/useChatInput.ts')
    assert.match(source, /import \{[^}]*\bisSendShortcut\b[^}]*\} from '\.\.\/utils\/send-shortcut\.ts'/)
    assert.match(source, /if \(isSendShortcut\(e, useUiSettingsStore\(\)\.sendShortcut\)\) \{\s*e\.preventDefault\(\)/)
    assert.doesNotMatch(source, /e\.key === 'Enter' && e\.ctrlKey/)
})

test('useChatInput: 发送判定位于 handleKeydown 末段——补全面板与命令建议的 Enter 确认先于发送（Enter 模式下面板可见不发送）', () => {
    const fn = extractFn(read('src/composables/useChatInput.ts'), 'handleKeydown')
    const sendAt = fn.lastIndexOf('isSendShortcut(')
    assert.ok(sendAt > 0)
    assert.ok(fn.indexOf('pathMentionVisible.value || triggerPanelOpen') < sendAt, '补全面板分支应先于发送')
    assert.ok(fn.indexOf('if (commandSuggestionsVisible.value)') < sendAt, '命令建议分支应先于发送')
    assert.equal(fn.indexOf('onSend()', sendAt) > 0, true, '发送判定命中后调用 onSend')
})

test('useChatInput: WebKit 下 IME 提交候选词的纯 Enter 以 isComposing=false/keyCode=13 到达——用 isImeCommitEnter 兜底，守卫位于 handleKeydown 顶部且不拦截 Ctrl/Cmd+Enter', () => {
    const source = read('src/composables/useChatInput.ts')
    // 1) 记录组合结束时刻（Safari 先派发 compositionend 再派发提交候选的 Enter keydown）
    assert.match(source, /const lastCompositionEndAt = ref\(0\)/)
    const endFn = extractFn(source, 'handleCompositionEnd')
    assert.match(endFn, /lastCompositionEndAt\.value = performance\.now\(\)/)
    // 2) 纯函数可单测：只拦截窗口内的无修饰键 Enter（放行 Ctrl/Cmd+Enter 等组合键）
    assert.match(source, /import \{[^}]*isImeCommitEnter[^}]*\} from '\.\.\/utils\/send-shortcut\.ts'/)
    // 3) 守卫在 handleKeydown 第一行，面板确认 / 命令建议 / 发送都在它之后
    const fn = extractFn(source, 'handleKeydown')
    const guardAt = fn.indexOf('isImeCommitEnter(')
    assert.ok(guardAt > 0 && guardAt < fn.indexOf('pathMentionVisible.value || triggerPanelOpen'), '守卫应先于面板分支')
    assert.ok(guardAt < fn.lastIndexOf('isSendShortcut('), '守卫应先于发送判定')
    assert.match(fn.slice(guardAt, guardAt + 120), /^isImeCommitEnter\(e,\s*lastCompositionEndAt\.value\)\)\s*return/)
})

test('isWithinImeCommitWindow：compositionend 后 IME_COMMIT_WINDOW_MS 内视为组合期（WebKit 提交候选的 Enter 紧随 compositionend 到达）', () => {
    const now = 10_000 // 固定 now，避免边界样本因 performance.now() 漂移越过窗口
    assert.equal(isWithinImeCommitWindow(now - 1, now), true)
    assert.equal(isWithinImeCommitWindow(now - IME_COMMIT_WINDOW_MS + 1, now), true)
    assert.equal(isWithinImeCommitWindow(now - IME_COMMIT_WINDOW_MS, now), false, '窗口边界为开区间')
    assert.equal(isWithinImeCommitWindow(now - IME_COMMIT_WINDOW_MS - 1, now), false)
    assert.equal(isWithinImeCommitWindow(0, now), false, '从未组合过（0）不算组合期')
    assert.ok(IME_COMMIT_WINDOW_MS >= 50 && IME_COMMIT_WINDOW_MS <= 200, '阈值应在毫秒级短窗口（50~200ms），避免误伤正常快速发送')
})

test('isImeCommitEnter：只拦截窗口内无修饰键的纯 Enter，Ctrl/Cmd/Shift/Alt+Enter 绝不被 IME 窗口吞掉', () => {
    const now = 10_000
    const justCommitted = now - 20 // 刚按空格上屏 20ms 后
    assert.equal(isImeCommitEnter(enter(), justCommitted, now), true, '窗口内纯 Enter 视为 WebKit 晚到的选词确认')
    assert.equal(isImeCommitEnter(enter({ ctrlKey: true }), justCommitted, now), false, '上屏后立刻按 Ctrl+Enter 不得被吞')
    assert.equal(isImeCommitEnter(enter({ metaKey: true }), justCommitted, now), false, '上屏后立刻按 Cmd+Enter 不得被吞')
    assert.equal(isImeCommitEnter(enter({ shiftKey: true }), justCommitted, now), false, 'Shift+Enter 不是 IME 选词')
    assert.equal(isImeCommitEnter(enter({ altKey: true }), justCommitted, now), false, 'Alt+Enter 不是 IME 选词')
    assert.equal(isImeCommitEnter(enter({ key: 'a' }), justCommitted, now), false, '非 Enter 键不拦截')
    assert.equal(isImeCommitEnter(enter(), now - IME_COMMIT_WINDOW_MS, now), false, '超出窗口后纯 Enter 正常放行')
    assert.equal(isImeCommitEnter(enter(), 0, now), false, '从未发生过组合时不拦截')
})

// ---------- i18n ----------
import zhMessages from '../src/i18n/zh.ts'
import enMessages from '../src/i18n/en.ts'

const INPUT_BOX_KEYS = ['title', 'queueMessage', 'queueMessageDesc', 'queueWait', 'insert', 'sendShortcut', 'sendShortcutDesc', 'enter', 'ctrlEnter']

test('i18n: settings.inputBox 九键 zh/en 同形；标签用词与聊天框胶囊一致', () => {
    const zh = (zhMessages as any).settings.inputBox
    const en = (enMessages as any).settings.inputBox
    assert.deepEqual(Object.keys(zh).sort(), [...INPUT_BOX_KEYS].sort())
    assert.deepEqual(Object.keys(en).sort(), [...INPUT_BOX_KEYS].sort())
    assert.equal(zh.queueWait, '排队等待')
    assert.equal(zh.insert, '立即插入')
    assert.equal(zh.ctrlEnter, 'Ctrl+Enter')
    assert.equal(en.queueWait, 'Queue & wait')
    assert.equal(en.insert, 'Steer now')
})

test('i18n: 旧 settings.busySendBehavior* 四键在 zh/en 均已移除（无死键）', () => {
    for (const key of ['busySendBehavior', 'busySendBehaviorDesc', 'busySendBehaviorSteer', 'busySendBehaviorFollow']) {
        assert.equal(key in (zhMessages as any).settings, false, `zh.${key}`)
        assert.equal(key in (enMessages as any).settings, false, `en.${key}`)
    }
})

// ---------- 设置页接线 ----------
test('SettingsView: 「输入框」分组位于「基本设置」与「语音设置」之间；旧下拉、旧文案键、自写分段组件均不残留', () => {
    const source = read('src/views/SettingsView.vue')
    const basicAt = source.indexOf("$t('settings.basic')")
    const inputBoxAt = source.indexOf("$t('settings.inputBox.title')")
    const voiceAt = source.indexOf("$t('settings.voice')")
    assert.ok(basicAt > 0 && inputBoxAt > basicAt && voiceAt > inputBoxAt, '分组顺序应为 基本 → 输入框 → 语音')
    assert.doesNotMatch(source, /settings\.busySendBehavior/)
    assert.doesNotMatch(source, /<select[^>]*busySendBehavior/)
    assert.doesNotMatch(source, /SegmentedControl/)
})

test('SettingsView: 两组 daisyUI join radio——name 互不相同、join-item btn btn-sm、顺序同截图、:checked 跟设置值、@change 写回', () => {
    const source = read('src/views/SettingsView.vue')
    const group = (name: string) => {
        const at = source.indexOf(`name="${name}"`)
        assert.ok(at > 0, `缺少 name="${name}" 的 radio 组`)
        return source.slice(source.lastIndexOf('<div class="join', at), source.indexOf('</div>', at))
    }
    const busy = group('busy-send-behavior')
    assert.equal((busy.match(/class="join-item btn btn-sm"/g) || []).length, 2)
    assert.ok(busy.indexOf('value="follow"') < busy.indexOf('value="steer"'), '排队等待在前、立即插入在后')
    assert.match(busy, /:checked="configStore\.busySendBehavior === 'follow'"/)
    assert.match(busy, /:checked="configStore\.busySendBehavior === 'steer'"/)
    assert.match(busy, /:aria-label="\$t\('settings\.inputBox\.queueWait'\)"/)
    assert.match(busy, /:aria-label="\$t\('settings\.inputBox\.insert'\)"/)
    assert.match(busy, /@change="setBusySendBehavior\('follow'\)"/)
    assert.match(busy, /@change="setBusySendBehavior\('steer'\)"/)

    const shortcut = group('send-shortcut')
    assert.equal((shortcut.match(/class="join-item btn btn-sm"/g) || []).length, 2)
    assert.ok(shortcut.indexOf('value="enter"') < shortcut.indexOf('value="ctrl-enter"'), 'Enter 在前、Ctrl+Enter 在后')
    assert.match(shortcut, /:checked="configStore\.sendShortcut === 'enter'"/)
    assert.match(shortcut, /:checked="configStore\.sendShortcut === 'ctrl-enter'"/)
    assert.match(shortcut, /:aria-label="\$t\('settings\.inputBox\.enter'\)"/)
    assert.match(shortcut, /:aria-label="\$t\('settings\.inputBox\.ctrlEnter'\)"/)
    assert.match(shortcut, /@change="setSendShortcut\('enter'\)"/)
    assert.match(shortcut, /@change="setSendShortcut\('ctrl-enter'\)"/)
    // 方向键组内切换只触发 change：不得退回 CronView 的 @click 写法
    const section = source.slice(source.indexOf("$t('settings.inputBox.title')"), source.indexOf("$t('settings.voice')"))
    assert.ok(section.length > 0)
    assert.doesNotMatch(section, /@click="set(?:BusySendBehavior|SendShortcut)/)
})

test('SettingsView: 写回走 store.save（sendShortcut 经 normalize 免断言）', () => {
    const source = read('src/views/SettingsView.vue')
    assert.match(extractFn(source, 'setBusySendBehavior'), /configStore\.save\(\{\s*busySendBehavior: value as BusySendBehavior,?\s*\}\)/)
    assert.match(extractFn(source, 'setSendShortcut'), /configStore\.save\(\{\s*sendShortcut: normalizeSendShortcut\(value\),?\s*\}\)/)
})
