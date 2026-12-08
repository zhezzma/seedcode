# 设置页「输入框」分组：排队消息分段 + 发送快捷键

## 意图

设置页缺一块集中管理聊天输入框行为的地方：「回复中发送行为」埋在基本设置里，是个下拉框，文案又长（「Steer：插入当前回复 / Follow：排队为后续追问」）。同时发送键写死为 Ctrl+Enter，想用 Enter 直接发送的用户没有入口。新增「输入框」分组收编这两项，换成 daisyUI `join` radio 分段控件，文案改短。

## 目标

- 新增「输入框」分组，放在「基本设置」之后、「语音设置」之前。
- 「回复中发送行为」迁入该组并改名「排队消息」，说明一句话；控件从下拉框换成两段 radio：**排队等待**（follow，等当前回复结束再发）/ **立即插入**（steer，立即注入当前回复）。顺序同截图，默认值不变（follow）。
- 新增「发送快捷键」：两段 radio **Enter** / **Ctrl+Enter**，默认 **Ctrl+Enter**（与现状一致，升级无感知）。
- Enter 模式下 Shift+Enter 换行；命令补全、`#` 文件 / `@` 成员面板可见时 Enter 仍是「确认选中项」而不是发送（沿用现有路由顺序）。
- 中文输入法组合期按 Enter 是确认候选词，两种模式都不发送。WebKit（macOS 桌面端 / Safari）下该 Enter 在 `compositionend` 之后才派发、事件内无组合标记，靠 `compositionend` 时间戳窗口（500ms）兜底。
- 中英文文案同步；老的 `settings.busySendBehavior*` 四条文案删除，不留死键。

## 非目标

- 不改 steer / follow 的服务端语义与聊天框旁的「插入 / 排队」胶囊按钮。
- 不改长按编辑消息的编辑框（仍固定 Ctrl+Enter 提交）。
- 不做自定义录键（只提供 Enter / Ctrl+Enter 两档）。
- 不自写分段控件、不逐像素复刻截图的白底胶囊：外观取 daisyUI `join` radio 的默认样式（选中项主色），与 CronView / McpView 现有同款控件一致。
- 不为「输入框」分组的行加左侧图标——按截图，标题 + 说明 + 右侧控件。

## 反目标

- 不能让现有用户升级后发送键行为变化：默认必须是 Ctrl+Enter。
- Enter 模式下中文输入法选词不能把半截消息发出去。
- 不能在设置页留下两种控件风格混用于同一个设置（旧下拉框必须删干净）。

## 方案比较

### 采用：纯函数判定 + 设置项 + daisyUI `join` radio

发送键判定抽成零依赖纯函数 `isSendShortcut(event, shortcut)`，带 IME 守卫；`useChatInput.handleKeydown` 末段改为读设置调用它。分段控件直接用 daisyUI：`<div class="join">` 内放 `<input class="join-item btn btn-sm" type="radio">`。daisyUI 5 自带两件事——radio 的 `aria-label` 渲染成可见文字、选中的 radio 自动主色——所以不用写一行样式，`aria-label` 绑 `$t()` 即跟随语言。

### 未采用：自写 `SegmentedControl.vue`（纯 Tailwind 胶囊）

能贴近截图，但多一套要维护的样式，且和项目里 CronView / McpView 的同款控件（join radio）风格不一。

### 未采用：在 `useChatInput` 里内联 if 分支

改动最小，但 IME 守卫、Cmd 同效、Shift/Alt 换行这些规则散在 600 行的 composable 里没法单测，后续再加档位要改流程。

## 设计

- `src/utils/send-shortcut.ts`：`SendShortcut = 'ctrl-enter' | 'enter'`，`DEFAULT_SEND_SHORTCUT = 'ctrl-enter'`，`normalizeSendShortcut(unknown)` 坏值回落默认，`isSendShortcut(event, shortcut)`：
  - `ctrl-enter`：`ctrlKey || metaKey`（Cmd 同效，与项目里 Ctrl/Cmd+S、Ctrl/Cmd+Enter 提交惯例一致）→ 发送；否则换行。
  - `enter`：`!shiftKey && !altKey` → 发送（Ctrl/Cmd+Enter 也发送）；否则换行。
  - 任意模式下 `isComposing || keyCode === 229` 不发送。
  - `IME_COMMIT_WINDOW_MS = 500` + `isWithinImeCommitWindow(lastCompositionEndAt, now)`：WebKit 的 IME 提交 Enter 到达时 `isComposing` 已为 false、`keyCode` 为 13，事件内守卫拦不住，由 `useChatInput` 记录 `compositionend` 时刻并在 `handleKeydown` **首行**用该窗口兜底（同时保护面板确认分支）。
- `src/stores/setting.ts`：`UiSettings.sendShortcut: SendShortcut`，默认 `DEFAULT_SEND_SHORTCUT`；`loadConfig` 里对读出的值 `normalizeSendShortcut`，坏值随既有「规范化后回写」逻辑落盘。
- `src/composables/useChatInput.ts`：`handleKeydown` 首行 `if (e.key === 'Enter' && isWithinImeCommitWindow(lastCompositionEndAt.value)) return`；末段 `if (isSendShortcut(e, useUiSettingsStore().sendShortcut))`，其余路由（补全面板、命令建议、历史翻阅）不动，保持先于发送判定。面板/命令建议的 Enter 确认只认无修饰键（排除 Ctrl / Cmd / Shift），Cmd+Enter 不会被面板吞掉。
- `src/components/chat/ChatInput.vue`：textarea 挂 `@compositionend="handleCompositionEnd"`。
- `src/views/SettingsView.vue`：新分组两行，每行右侧一组 daisyUI join radio：
  - `<div class="join">` 内两个 `<input class="join-item btn btn-sm" type="radio">`；
  - `name` 分别为 `busy-send-behavior` / `send-shortcut`（同页不同名才不会被算成同一组）；
  - `:checked` 对应设置值；`@change` 写回 `configStore.save`（用 change 不用 click：方向键在组内切换只触发 change）；
  - 可见文字即 `:aria-label="$t('settings.inputBox.*')"`；
  - `sendShortcut` 经 `normalizeSendShortcut` 免断言。
- 文案（zh / en）：

  | 键 | zh | en |
  |---|---|---|
  | `settings.inputBox.title` | 输入框 | Input Box |
  | `queueMessage` | 排队消息 | Queued Messages |
  | `queueMessageDesc` | AI 回复中发送新消息时的默认处理方式。 | What happens by default when you send while the AI is replying. |
  | `queueWait` | 排队等待 | Queue & wait |
  | `insert` | 立即插入 | Steer now |
  | `sendShortcut` | 发送快捷键 | Send Shortcut |
  | `sendShortcutDesc` | 选择在输入框中按哪个键发送消息。 | Choose which key sends the message in the input box. |
  | `enter` / `ctrlEnter` | Enter / Ctrl+Enter | Enter / Ctrl+Enter |

  英文沿用聊天框胶囊的既有用词（Queue / Steer），插入一档加 now 与「立即」对应。

## 留给实现者

- radio 的尺寸档位（对齐设置页现有 `select-sm` / `btn-sm` 的 2rem 高度即可）。

## 已知限制

- 部分 Android 软键盘不派发 `keydown` Enter（只插入换行），Enter 模式在这类设备上可能无法发送；默认 Ctrl+Enter 保证不选该项的用户不受影响。
- IME 提交窗口 500ms 内的 Enter 一律视为选词：在 WebKit 上刚选完词立刻（<500ms）按 Enter 发送会被忽略，需要再按一次——这是对 Safari 时序缺陷的取舍，选词后立刻发送的场景极少。
