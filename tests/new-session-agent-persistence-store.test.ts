import test from 'node:test'
import assert from 'node:assert/strict'
import { createPinia, setActivePinia } from 'pinia'

class MemoryStorage implements Storage {
    private data = new Map<string, string>()

    get length() {
        return this.data.size
    }

    clear(): void {
        this.data.clear()
    }

    getItem(key: string): string | null {
        return this.data.has(key) ? this.data.get(key)! : null
    }

    key(index: number): string | null {
        return Array.from(this.data.keys())[index] ?? null
    }

    removeItem(key: string): void {
        this.data.delete(key)
    }

    setItem(key: string, value: string): void {
        this.data.set(key, value)
    }
}

const originalLocalStorage = globalThis.localStorage
const storage = new MemoryStorage()
Object.defineProperty(globalThis, 'localStorage', {
    value: storage,
    configurable: true,
})

const createStore = async () => {
    setActivePinia(createPinia())
    const mod = await import('../src/stores/setting.ts')
    return mod.useUiSettingsStore()
}

test.after(() => {
    Object.defineProperty(globalThis, 'localStorage', {
        value: originalLocalStorage,
        configurable: true,
    })
})

test.beforeEach(() => {
    storage.clear()
})

test('setLastNewSessionAgentId persists into the active gateway entry only', async () => {
    const store = await createStore()
    const a = store.addGateway({ type: 'remote', name: 'a', apiBaseUrl: 'http://a', token: 'ta' })
    store.setActiveGateway(a.id)

    store.setLastNewSessionAgentId('agent-a')

    assert.equal(store.gateways.find((g) => g.id === a.id)!.lastNewSessionAgentId, 'agent-a')
    const saved = JSON.parse(storage.getItem('openclaw_config')!)
    const savedA = saved.gateways.find((g: any) => g.id === a.id)
    assert.equal(savedA.lastNewSessionAgentId, 'agent-a')
})

test('per-gateway agent choices do not overwrite each other across gateway switches', async () => {
    // 窜台回归测试：客户端在多台服务器间切换时，各服务器 agent id 命名空间
    // 互不相通，各自记住的选择必须独立保存
    const store = await createStore()
    const a = store.addGateway({ type: 'remote', name: 'a', apiBaseUrl: 'http://a', token: 'ta' })
    const b = store.addGateway({ type: 'remote', name: 'b', apiBaseUrl: 'http://b', token: 'tb' })

    store.setActiveGateway(a.id)
    store.setLastNewSessionAgentId('agent-a-1')
    store.setActiveGateway(b.id)
    store.setLastNewSessionAgentId('agent-b-1')
    store.setActiveGateway(a.id)
    store.setLastNewSessionAgentId('agent-a-2')

    assert.equal(store.gateways.find((g) => g.id === a.id)!.lastNewSessionAgentId, 'agent-a-2')
    assert.equal(store.gateways.find((g) => g.id === b.id)!.lastNewSessionAgentId, 'agent-b-1')

    // 模拟应用重启：新 pinia 实例从 localStorage 重建 state，两侧各自还原
    const reloaded = await createStore()
    assert.equal(reloaded.gateways.find((g) => g.id === a.id)!.lastNewSessionAgentId, 'agent-a-2')
    assert.equal(reloaded.gateways.find((g) => g.id === b.id)!.lastNewSessionAgentId, 'agent-b-1')
})

test('gateway entries default to empty agent memory for legacy configs', async () => {
    // 旧版本保存的 config 没有这些字段：loadConfig 用默认值补齐，不能是 undefined
    storage.setItem('openclaw_config', JSON.stringify({ apiBaseUrl: 'http://x', token: 't' }))

    const store = await createStore()

    for (const g of store.gateways) {
        assert.equal(typeof g.lastNewSessionAgentId, 'string')
        assert.equal(g.lastNewSessionAgentId, '')
    }
})
