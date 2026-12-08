# 设置页「输入框」分组 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 设置页新增「输入框」分组：「排队消息」（排队等待 / 立即插入）与「发送快捷键」（Enter / Ctrl+Enter，默认 Ctrl+Enter）两项 daisyUI join radio 分段设置，发送键判定改为读取设置。

**Architecture:** 发送键判定放进零依赖纯函数 `isSendShortcut(event, shortcut)`（带 IME 守卫），`useChatInput.handleKeydown` 末段改为读设置调用它；store 新增 `sendShortcut` 并在加载时规范化；设置页两行各放一组 daisyUI `join` radio（aria-label 即可见文字、选中项自动主色，零自定义样式）；文案收进 `settings.inputBox.*`，旧 `busySendBehavior*` 四键删除。

**Tech Stack:** Vue 3、TypeScript、Pinia、Tailwind CSS 4 / daisyUI 5（已装 5.5.18）、vue-i18n、node:test。

**Spec:** `docs/superpowers/specs/2026-12-08-input-box-settings-design.md`

## Global Constraints

- 默认发送快捷键恒为 `ctrl-enter`；现有用户升级后发送行为不变。
- IME 组合期（`isComposing` 或 `keyCode === 229`）的 Enter 任何模式都不发送。
- 不改 steer / follow 语义、聊天框旁「插入 / 排队」胶囊、长按编辑消息编辑框（仍 Ctrl+Enter）。
- 分段控件只用 daisyUI `join` radio（`<div class="join">` + `<input class="join-item btn btn-sm" type="radio">`），**不自写组件、不自写样式**；已装 daisyUI 5.5.18 自带所需能力，**不升级依赖**。两组 radio 的 `name` 必须不同；写回用 `@change`（方向键组内切换不触发 click）。
- 中英文 i18n 同步；`settings.busySendBehavior` / `…Desc` / `…Steer` / `…Follow` 四键从 zh、en 删除，不得残留。
- **未经用户允许不提交 git**（工作区索引里已有他人暂存的无关改动，不得一并提交）；每个任务以单测通过为门槛，最后一个任务跑全量 `npm test` + `npm run tcs`。
- 单文件测试命令：`node --experimental-strip-types --test tests/input-box-settings.test.ts`

## Review Focus

1. **中文输入法选词 Enter**：Enter 模式下按 Enter 确认候选词不能把消息发出去 → Task 1 的 IME 用例。
2. **补全面板可见时的 Enter**：命令补全 / `#` 文件 / `@` 成员面板打开时，Enter 模式必须是「确认选中项」而不是发送 → Task 3 的顺序断言（发送判定位于 `handleKeydown` 末段，晚于两处面板分支）。
3. **旧配置缺字段 / 手改坏值**：`sendShortcut` 缺失或为 `'alt-enter'` 时回落默认并回写 → Task 2。
4. **两组 radio 被浏览器算成同一组 / 方向键切换不落盘**：`name` 必须不同，写回必须挂 `@change` → Task 5 的分组断言。
5. **Android 软键盘不派发 keydown Enter**：Enter 模式在部分设备无法发送——属已知限制，靠默认值兜底 → Task 1 的默认值用例钉住 `DEFAULT_SEND_SHORTCUT === 'ctrl-enter'`。

---

### Task 1: 发送键判定纯函数

**Files:**
- Create: `src/utils/send-shortcut.ts`
- Create: `tests/input-box-settings.test.ts`

**Interfaces:**
- Produces:
  - `type SendShortcut = 'ctrl-enter' | 'enter'`
  - `const DEFAULT_SEND_SHORTCUT: SendShortcut = 'ctrl-enter'`
  - `function normalizeSendShortcut(value: unknown): SendShortcut`
  - `interface SendKeyEvent { key: string; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean; altKey: boolean; isComposing?: boolean; keyCode?: number }`（`KeyboardEvent` 结构上可直接传入）
  - `function isSendShortcut(event: SendKeyEvent, shortcut: SendShortcut): boolean`

- [ ] **Step 1: 写失败测试**（`tests/input-box-settings.test.ts` 顶部只放纯函数用例；store harness 与接线断言由后续任务追加）

```ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import {
    DEFAULT_SEND_SHORTCUT,
    isSendShortcut,
    normalizeSendShortcut,
    type SendKeyEvent,
} from '../src/utils/send-shortcut.ts'

const root = path.resolve(import.meta.dirname, '..')
const read = (rel: string) => readFileSync(path.join(root, rel), 'utf8')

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
```

- [ ] **Step 2: 跑测试确认失败**

Run: `node --experimental-strip-types --test tests/input-box-settings.test.ts`
Expected: FAIL —— `Cannot find module '.../src/utils/send-shortcut.ts'`

- [ ] **Step 3: 实现 `src/utils/send-shortcut.ts`**

按 Interfaces 的签名导出。`isSendShortcut` 判定顺序：`key !== 'Enter'` → false；`isComposing || keyCode === 229` → false；`shortcut === 'enter'` → `!shiftKey && !altKey`；否则 `ctrlKey || metaKey`。文件头用一段注释说明两种模式与 IME 守卫（中文，同仓库风格）。

- [ ] **Step 4: 跑测试确认通过**

Run: `node --experimental-strip-types --test tests/input-box-settings.test.ts`
Expected: PASS，6 个用例

---

### Task 2: store 持久化 `sendShortcut`

**Files:**
- Modify: `src/stores/setting.ts`（import 区、`UiSettings`、`loadConfig`、`getDefaultSettings`）
- Test: `tests/input-box-settings.test.ts`（追加）

**Interfaces:**
- Consumes: Task 1 的 `SendShortcut`、`DEFAULT_SEND_SHORTCUT`、`normalizeSendShortcut`（import 路径带 `.ts` 后缀，同 `'../utils/gateway-url.ts'`）
- Produces: `useUiSettingsStore().sendShortcut: SendShortcut`；`save({ sendShortcut })` 落盘

- [ ] **Step 1: 追加失败测试**（文件末尾；harness 与 `tests/gateway-profiles-store.test.ts` 同款）

```ts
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
```

- [ ] **Step 2: 跑测试确认失败**

Run: `node --experimental-strip-types --test tests/input-box-settings.test.ts`
Expected: FAIL —— `sendShortcut` 为 `undefined`、源码断言不匹配

- [ ] **Step 3: 改 `src/stores/setting.ts`**

- import：`import { type SendShortcut, DEFAULT_SEND_SHORTCUT, normalizeSendShortcut } from '../utils/send-shortcut.ts'`
- `UiSettings`：`busySendBehavior` 下一行加 `sendShortcut: SendShortcut`（带一行注释：输入框发送键，默认 Ctrl+Enter）。
- `getDefaultSettings`：`busySendBehavior: 'follow',` 下一行 `sendShortcut: DEFAULT_SEND_SHORTCUT,`
- `loadConfig`：`const normalized = migrateLegacyVoiceSettings(parsed, merged)` 之后紧接 `normalized.sendShortcut = normalizeSendShortcut(normalized.sendShortcut)`（老配置缺字段 / 手改坏值回落默认，随下方「规范化后回写」落盘）。

- [ ] **Step 4: 跑测试确认通过**

Run: `node --experimental-strip-types --test tests/input-box-settings.test.ts`
Expected: PASS，9 个用例

---

### Task 3: `useChatInput` 接入设置

**Files:**
- Modify: `src/composables/useChatInput.ts`（import 区；`handleKeydown` 末段）
- Test: `tests/input-box-settings.test.ts`（追加）

**Interfaces:**
- Consumes: Task 1 `isSendShortcut`、Task 2 `store.sendShortcut`
- Produces: 主输入框按设置发送；`handleKeydown` 签名不变

- [ ] **Step 1: 追加失败测试**

```ts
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
    assert.match(source, /import \{ isSendShortcut \} from '\.\.\/utils\/send-shortcut\.ts'/)
    assert.match(source, /if \(isSendShortcut\(e, useUiSettingsStore\(\)\.sendShortcut\)\) \{\s*e\.preventDefault\(\)/)
    assert.doesNotMatch(source, /e\.key === 'Enter' && e\.ctrlKey/)
})

test('useChatInput: 发送判定位于 handleKeydown 末段——补全面板与命令建议的 Enter 确认先于发送（Enter 模式下面板可见不发送）', () => {
    const fn = extractFn(read('src/composables/useChatInput.ts'), 'handleKeydown')
    const sendAt = fn.lastIndexOf('isSendShortcut(')
    assert.ok(sendAt > 0)
    assert.ok(fn.indexOf('pathMentionVisible.value || memberPanelOpen') < sendAt, '#/@ 面板分支应先于发送')
    assert.ok(fn.indexOf('if (commandSuggestionsVisible.value)') < sendAt, '命令建议分支应先于发送')
    assert.equal(fn.indexOf('onSend()', sendAt) > 0, true, '发送判定命中后调用 onSend')
})
```

- [ ] **Step 2: 跑测试确认失败**

Run: `node --experimental-strip-types --test tests/input-box-settings.test.ts`
Expected: FAIL —— 两个新用例（import 不存在、仍写死 Ctrl+Enter）

- [ ] **Step 3: 改 `src/composables/useChatInput.ts`**

- import 区加 `import { isSendShortcut } from '../utils/send-shortcut.ts'`
- `handleKeydown` 末段，把 `// Ctrl+Enter 发送消息` + `if (e.key === 'Enter' && e.ctrlKey) {` 换成 `if (isSendShortcut(e, useUiSettingsStore().sendShortcut)) {`，注释改为「发送键由设置决定（设置 › 输入框 › 发送快捷键），IME 组合期不发送；必须留在末段：补全面板 / 命令建议的 Enter 确认先于此」。函数体其余不动。

- [ ] **Step 4: 跑测试确认通过**

Run: `node --experimental-strip-types --test tests/input-box-settings.test.ts`
Expected: PASS，11 个用例；同时跑 `node --experimental-strip-types --test tests/busy-send-pills.test.ts` PASS（未被误伤）

- [ ] **Step 5: WebKit IME 提交守卫（代码审核 should-fix）**

WebKit 下 IME 提交候选词的 Enter 在 `compositionend` 之后才派发，到达时 `isComposing === false`、`keyCode === 13`，Step 3 的事件内守卫拦不住 → Enter 模式选词即发送。处理：
- `send-shortcut.ts` 加 `IME_COMMIT_WINDOW_MS = 500` 与 `isWithinImeCommitWindow(lastCompositionEndAt, now?)`（`lastCompositionEndAt > 0 && now - lastCompositionEndAt < IME_COMMIT_WINDOW_MS`）。
- `useChatInput.ts`：`const lastCompositionEndAt = ref(0)`、`handleCompositionEnd = () => { lastCompositionEndAt.value = performance.now() }` 并导出；`handleKeydown` **首行**加 `if (e.key === 'Enter' && isWithinImeCommitWindow(lastCompositionEndAt.value)) return`（同时覆盖面板确认分支）。
- `ChatInput.vue` textarea 挂 `@compositionend="handleCompositionEnd"`。
- 顺带：面板 / 命令建议的 Enter 确认条件补 `!e.metaKey`，Cmd+Enter 不被面板吞掉。
- 测试：纯函数窗口边界用例（固定 `now`，避免 `performance.now()` 漂移）+ 源码接线断言。

---

### Task 4: i18n 文案

**Files:**
- Modify: `src/i18n/zh.ts`（`settings` 段：替换 `busySendBehavior` 四键）
- Modify: `src/i18n/en.ts`（同上）
- Test: `tests/input-box-settings.test.ts`（追加）

**Interfaces:**
- Produces（供 Task 5 消费）：`settings.inputBox.{title,queueMessage,queueMessageDesc,queueWait,insert,sendShortcut,sendShortcutDesc,enter,ctrlEnter}` 九键，zh / en 同形

- [ ] **Step 1: 追加失败测试**

```ts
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
```

- [ ] **Step 2: 跑测试确认失败**

Run: `node --experimental-strip-types --test tests/input-box-settings.test.ts`
Expected: FAIL —— `Cannot read properties of undefined (reading 'queueWait')`、旧键仍存在

- [ ] **Step 3: 改文案**

两文件都在 `silenceDurationDesc` 之后、`asrEngine` 之前：删除四条 `busySendBehavior*`，原位放入嵌套块 `inputBox: { … }`，九个键的值逐字取自 spec 的文案表（zh / en 各自一列）。

- [ ] **Step 4: 跑测试确认通过**

Run: `node --experimental-strip-types --test tests/input-box-settings.test.ts tests/i18n-keys.test.ts`
Expected: PASS —— 13 个用例 + i18n 通用缺键 / 可编译测试 PASS

---

### Task 5: 设置页「输入框」分组（daisyUI join radio）

**Files:**
- Modify: `src/views/SettingsView.vue`（import 区；脚本 `saveBusySendBehavior` → 两个 setter；模板：删基本设置里的下拉行，新增分组）
- Test: `tests/input-box-settings.test.ts`（追加）

**Interfaces:**
- Consumes: Task 4 的九个 i18n 键、Task 1 `normalizeSendShortcut`
- Produces: 设置页「输入框」分组

- [ ] **Step 1: 追加失败测试**

```ts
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
    assert.ok(busy.indexOf('value="follow"') < busy.indexOf('value="steer"'), '排队等待在前、插入在后')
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
    assert.doesNotMatch(source.slice(inputBoxAt, voiceAt), /@click="set(?:BusySendBehavior|SendShortcut)/)
})

test('SettingsView: 写回走 store.save（sendShortcut 经 normalize 免断言）', () => {
    const source = read('src/views/SettingsView.vue')
    assert.match(extractFn(source, 'setBusySendBehavior'), /configStore\.save\(\{\s*busySendBehavior: value as BusySendBehavior,?\s*\}\)/)
    assert.match(extractFn(source, 'setSendShortcut'), /configStore\.save\(\{\s*sendShortcut: normalizeSendShortcut\(value\),?\s*\}\)/)
})
```

- [ ] **Step 2: 跑测试确认失败**

Run: `node --experimental-strip-types --test tests/input-box-settings.test.ts`
Expected: FAIL —— 三个新用例（分组不存在、旧键仍在）

- [ ] **Step 3: 改 `src/views/SettingsView.vue`**

脚本：
- import 加 `normalizeSendShortcut`（`'../utils/send-shortcut.ts'`）；`ChatBubbleLeftRightIcon` 不再使用则从 heroicons import 中删除。
- 删 `saveBusySendBehavior(event)`，换成 `const setBusySendBehavior = (value: string) => configStore.save({ busySendBehavior: value as BusySendBehavior })` 与 `const setSendShortcut = (value: string) => configStore.save({ sendShortcut: normalizeSendShortcut(value) })`。

模板：
- 基本设置 `<ul>` 里删掉「回复中发送行为」那个 `<li>`（含其 `<select>`）。
- 在「基本设置」分组的 `</div>` 之后、「语音设置」分组之前插入新分组，结构与其他分组一致（`space-y-2` → `h4` 标题 + `card bg-base-200 shadow-sm` → `ul.divide-y divide-base-300`），两行 `li.flex.items-center.justify-between.gap-4.p-4`：左侧 `<div>` 内 `span.font-medium` 标题 + `p.text-xs.text-base-content/50` 说明（无图标，按截图）；右侧 `<div class="join shrink-0">` 内两个 `<input class="join-item btn btn-sm" type="radio" name="…" value="…" :aria-label="$t(...)" :checked="…" @change="set…('…')" />`，`name` 分别 `busy-send-behavior` / `send-shortcut`，选项顺序与 aria-label 键名见 Step 1 断言。

- [ ] **Step 4: 跑测试确认通过**

Run: `node --experimental-strip-types --test tests/input-box-settings.test.ts`
Expected: PASS，16 个用例

- [ ] **Step 5: 全量门槛**

Run: `npm test && npm run tcs`
Expected: 全部 PASS；`vue-tsc` / `tsc` 无报错。
