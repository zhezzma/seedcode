import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'

const root = path.resolve(import.meta.dirname, '..')
const appInitSource = readFileSync(path.join(root, 'src/composables/useAppInit.ts'), 'utf8')

test('app init reuses the remembered welcome agent before falling back to the first agent', () => {
    // 冷启动时路由 watcher 已跑过但列表为空，init() 是真正的选人处：
    // ?agent= query 之后必须先看持久化的记住 agent（校验存在性），
    // 否则重启应用总会静默回到第一个 agent，用户上次的选择丢失。
    // 记住值按激活网关条目读：各服务器 agent id 互不相通，单值会在切换账号时窜台
    assert.match(
        appInitSource,
        /isNewSession\(route\)[\s\S]*?route\.query\.agent[\s\S]*?settingsStore\.activeGateway\?\.lastNewSessionAgentId[\s\S]*?agentsState\.agentsList\.some\(a => a\.id === rememberedAgent\)[\s\S]*?agentsState\.agentsList\[0\]\.id/,
        'agent fallback in init() must consult the gateway-scoped remembered agent before falling back to the first agent',
    )
})

test('app init honors ?agent=<id> on cold load of the new-session route', () => {
    // 冷刷新/书签直接落在 /new?agent=x 时，路由 watcher 先于 loadAgents() 执行
    // （列表为空无法命中），若 init() 兜底不认 query，会静默用第一个 agent 建会话。
    // init 的首个 agent 兜底分支必须先查询 route.query.agent 并校验存在性，再回落 agentsList[0]
    assert.match(
        appInitSource,
        /if \(!chatState\.agentsSelectedId && agentsState\.agentsList\.length > 0\) \{[\s\S]*?isNewSession\(route\)[\s\S]*?route\.query\.agent[\s\S]*?agentsState\.agentsList\.some\(a => a\.id === requestedAgent\)[\s\S]*?agentsState\.agentsList\[0\]\.id/,
        'agent fallback in init() must consult ?agent=<id> on the new-session route before falling back to the first agent',
    )
})

test('app init aligns early-return guard with router for bundled local setup and supports forced reinit from SetupView', () => {
    const setupViewSource = readFileSync(path.join(root, 'src/views/SetupView.vue'), 'utf8')
    assert.match(
        appInitSource,
        /if \(!configStore\.isConfigured \|\| \(effectiveGatewayMode\(\) === 'local' && !configStore\.setupDone\)\)/,
        'useAppInit early-return must guard bundled local mode before setupDone',
    )
    assert.match(
        appInitSource,
        /const init = \(options\?: \{ force\?: boolean \}\)/,
        'useAppInit.init must accept { force?: boolean } option',
    )
    assert.match(
        appInitSource,
        /pendingReinit = true/,
        'useAppInit.init({ force: true }) must queue a pending reinit when an init is already in flight',
    )
    assert.equal(
        setupViewSource.split('appInit.init({ force: true })').length - 1,
        2,
        'both SetupView wizard completion exits must invoke appInit.init({ force: true })',
    )
})
