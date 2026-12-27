// tests/client-command-suggestions.test.ts
// 客户端命令统一注册表（clientCommands.ts）的 wiring 断言。
//
// 背景：/taskbar、/tree 是前端本地拦截的客户端命令，不在服务端 /api/commands
// 命令表里，`/` 补全与「命令」按钮下拉都看不到。方案：clientCommands.ts
// 作为唯一注册表，useChatInput 的 watch 合并进 / 补全（按 name 去重），
// ChatInput 下拉渲染「本地指令」分区；/tree 从静态 COMMANDS 移入注册表防重复。
//
// clientCommands.ts 是纯模块（仅 type 依赖 useCommandState），可直接单测；
// useChatInput / ChatInput 依赖 vue，沿用 Vue composable 测试的
// 源码结构断言模式。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { CLIENT_COMMANDS, filterClientCommands, getAllClientCommands } from '../src/composables/clientCommands.ts'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

const repoRoot = path.resolve(__dirname, '..')
const chatInputSource = readFileSync(path.join(repoRoot, 'src/composables/useChatInput.ts'), 'utf8')
const chatInputVueSource = readFileSync(path.join(repoRoot, 'src/components/chat/ChatInput.vue'), 'utf8')
const commandStateSource = readFileSync(path.join(repoRoot, 'src/composables/useCommandState.ts'), 'utf8')

test('注册表：/tree 已登记，带下拉文案与 client 来源', () => {
    const names = CLIENT_COMMANDS.map(cmd => cmd.name)
    assert.ok(names.includes('tree'), '注册表必须包含 /tree')
    for (const cmd of CLIENT_COMMANDS) {
        assert.equal(cmd.source, 'client', `${cmd.name} 必须标记 source: 'client'`)
        assert.ok(cmd.dropdownLabel, `${cmd.name} 必须提供下拉文案 dropdownLabel`)
    }
})

test('注册表：filterClientCommands 按统一匹配规则过滤，输出纯 CommandInfo（无下拉元数据）', () => {
    assert.deepEqual(filterClientCommands('').map(cmd => cmd.name), ['tree'])
    assert.deepEqual(filterClientCommands('TREE').map(cmd => cmd.name), ['tree'], '匹配须大小写不敏感')
    assert.deepEqual(filterClientCommands('zzz'), [])
    assert.equal(filterClientCommands('tree')[0]?.requiredCapability, 'branching')
    for (const cmd of filterClientCommands('')) {
        assert.ok(!('dropdownLabel' in cmd), '补全条目不得携带 dropdownLabel')
        assert.ok(!('autoSend' in cmd), '补全条目不得携带 autoSend')
        assert.ok(!('intercept' in cmd), '补全条目不得携带 intercept')
    }
})

test('补全合并：useChatInput watch 合并 filterClientCommands 且按 name 大小写不敏感去重', () => {
    assert.match(chatInputSource, /const serverNames = new Set\(serverMatches\.map\(cmd => cmd\.name\.toLowerCase\(\)\)\)/)
    assert.match(
        chatInputSource,
        /filterClientCommands\(query\)\.filter\(cmd => isSessionCommandAllowed\(caps, cmd\) && !serverNames\.has\(cmd\.name\.toLowerCase\(\)\)\)/,
        '客户端命令必须按 name 去重后再合并，防服务端未来同名下发（大小写同口径）',
    )
})

test('下拉分区：ChatInput 渲染本地指令分区，且 /tree 不再留在静态 COMMANDS', () => {
    assert.match(chatInputVueSource, /\$t\('chat\.clientCommands'\)/)
    assert.match(chatInputVueSource, /v-for="cmd in clientCommandItems"/)
    // /tree 已由注册表分区提供，静态列表里不得残留（否则下拉出现两次）
    assert.ok(!chatInputSource.includes("value: '/tree'"), '/tree 必须从静态 COMMANDS 移除，改由注册表提供')
})

test('徽章：CommandInfo source 联合类型含 client，SOURCE_BADGES 补本地徽章', () => {
    assert.match(commandStateSource, /'builtin' \| 'extension' \| 'prompt' \| 'skill' \| 'client'/)
    assert.match(chatInputVueSource, /client: \{ cls: 'badge-ghost', label: '本地' \}/)
})


test('extension command labels share the initialized and updated application locale', async () => {
    const { createPinia, setActivePinia } = await import('pinia')
    const { useUiSettingsStore } = await import('../src/stores/setting.ts')
    const { i18n } = await import('../src/i18n/index.ts')
    const { registerExtensionCommand } = await import('../src/extensions/extension-registry.ts')
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
    const memory = new Map<string, string>()
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
        getItem: (key: string) => memory.get(key) ?? null,
        setItem: (key: string, value: string) => memory.set(key, value),
    } })
    setActivePinia(createPinia())
    const previousLocale = i18n.global.locale.value
    const unregister = registerExtensionCommand('test-localized', {
        name: 'localized-test', description: { zh: 'zh label', en: 'en label' },
        dropdownLabel: { zh: 'zh dropdown', en: 'en dropdown' }, handler: () => {},
    })
    const command = () => getAllClientCommands().find(cmd => cmd.name === 'localized-test')
    try {
        const settings = useUiSettingsStore()
        settings.language = 'zh'
        settings.initLanguage()
        assert.equal(i18n.global.locale.value, 'zh')
        assert.equal(command()?.description, 'zh label')
        assert.equal(command()?.dropdownLabel, 'zh dropdown')
        settings.setLanguage('en')
        assert.equal(i18n.global.locale.value, 'en')
        assert.equal(command()?.description, 'en label')
        assert.equal(command()?.dropdownLabel, 'en dropdown')
        setActivePinia(createPinia())
        const restored = useUiSettingsStore()
        restored.initLanguage()
        assert.equal(restored.language, 'en')
        assert.equal(command()?.description, 'en label')
    } finally {
        unregister()
        i18n.global.locale.value = previousLocale
        if (descriptor) Object.defineProperty(globalThis, 'localStorage', descriptor)
        else Reflect.deleteProperty(globalThis, 'localStorage')
    }
})
