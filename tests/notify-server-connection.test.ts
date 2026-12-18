import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const testDir = dirname(fileURLToPath(import.meta.url))
const repoRoot = join(testDir, '..')

interface Harness {
    mod: {
        isTauri: boolean
        isConnected: { value: boolean }
        connectServer: () => void
        checkConnection: () => void
        onServerMessage: (h: (msg: any) => void) => void
    }
    state: {
        apiBaseUrl: string
        token: string
        notifyCheckActive: boolean
        invokes: Array<{ cmd: string; args: any }>
        listeners: Map<string, (event: { payload: any }) => void>
        onInvoke?: (cmd: string, args: any) => Promise<any> | any
    }
    advanceTime: (ms: number) => void
    flush: () => Promise<void>
    cleanup: () => void
}

async function createTauriHarness(): Promise<Harness> {
    const state: Harness['state'] = {
        apiBaseUrl: 'http://127.0.0.1:18789',
        token: 'bad-token',
        notifyCheckActive: false,
        invokes: [],
        listeners: new Map(),
    }

    ;(globalThis as any).__notifyTestState = state
    const origWindow = (globalThis as any).window
    ;(globalThis as any).window = { __TAURI_INTERNALS__: {}, location: { origin: 'http://localhost' } }

    let now = 100_000
    const origDateNow = Date.now
    Date.now = () => now

    const bundle = await build({
        entryPoints: [join(repoRoot, 'src/composables/notify-server-connection.ts')],
        bundle: true,
        write: false,
        format: 'esm',
        platform: 'neutral',
        mainFields: ['module', 'main'],
        plugins: [
            {
                name: 'notify-test-stubs',
                setup(b) {
                    b.onResolve({ filter: /^vue$/ }, () => ({ path: 'vue', namespace: 'stub' }))
                    b.onResolve({ filter: /^@tauri-apps\/api\/core$/ }, () => ({ path: 'tauri-core', namespace: 'stub' }))
                    b.onResolve({ filter: /^@tauri-apps\/api\/event$/ }, () => ({ path: 'tauri-event', namespace: 'stub' }))
                    b.onResolve({ filter: /stores\/setting$/ }, () => ({ path: 'setting', namespace: 'stub' }))
                    b.onResolve({ filter: /notify-client$/ }, () => ({ path: 'notify-client', namespace: 'stub' }))
                    b.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
                        if (args.path === 'vue') {
                            return { contents: 'export const ref = (value) => ({ value });', loader: 'js' }
                        }
                        if (args.path === 'tauri-core') {
                            return {
                                contents: `
                                    export async function invoke(cmd, args) {
                                        const st = globalThis.__notifyTestState;
                                        st.invokes.push({ cmd, args });
                                        if (typeof st.onInvoke === 'function') {
                                            return await st.onInvoke(cmd, args);
                                        }
                                        if (cmd === 'notify_check') return st.notifyCheckActive;
                                        return undefined;
                                    }
                                `,
                                loader: 'js',
                            }
                        }
                        if (args.path === 'tauri-event') {
                            return {
                                contents: `
                                    export async function listen(name, handler) {
                                        const st = globalThis.__notifyTestState;
                                        st.listeners.set(name, handler);
                                        return () => {
                                            if (st.listeners.get(name) === handler) st.listeners.delete(name);
                                        };
                                    }
                                `,
                                loader: 'js',
                            }
                        }
                        if (args.path === 'setting') {
                            return {
                                contents: `
                                    export function useUiSettingsStore() {
                                        return globalThis.__notifyTestState;
                                    }
                                `,
                                loader: 'js',
                            }
                        }
                        if (args.path === 'notify-client') {
                            return {
                                contents: `
                                    export function connectBrowserWs() {}
                                    export function getWsUrl() {
                                        const base = globalThis.__notifyTestState.apiBaseUrl.trim();
                                        if (!base) return '';
                                        const u = new URL(base);
                                        u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
                                        u.pathname = u.pathname.replace(/\\/+$/, '') + '/ws';
                                        return u.toString();
                                    }
                                `,
                                loader: 'js',
                            }
                        }
                        return null
                    })
                },
            },
        ],
    })

    const code = bundle.outputFiles[0].text
    const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${Date.now()}-${Math.random()}`
    const mod = await import(dataUrl)

    const flush = async () => {
        for (let i = 0; i < 6; i++) {
            await new Promise((r) => setImmediate(r))
        }
    }

    return {
        mod,
        state,
        advanceTime(ms: number) {
            now += ms
        },
        flush,
        cleanup() {
            Date.now = origDateNow
            if (origWindow === undefined) {
                delete (globalThis as any).window
            } else {
                ;(globalThis as any).window = origWindow
            }
            delete (globalThis as any).__notifyTestState
        },
    }
}

test('F2: 4401 auth_failed suppresses focus checkConnection reconnect until credentials change or connectServer is explicitly called', async () => {
    const h = await createTauriHarness()
    try {
        assert.equal(h.mod.isTauri, true)

        // 1. 首次连接
        h.mod.connectServer()
        await h.flush()
        const connectCalls = () => h.state.invokes.filter((x) => x.cmd === 'notify_connect')
        assert.equal(connectCalls().length, 1)
        assert.equal(connectCalls()[0].args.token, 'bad-token')
        const firstConnId = connectCalls()[0].args.connId
        assert.equal(typeof firstConnId, 'number')

        // 2. 服务端返回 4401 → Rust emit auth_failed
        const stateListener = h.state.listeners.get('notify://connection-state')
        assert.ok(stateListener, 'notify://connection-state listener should be registered')
        stateListener({ payload: { state: 'auth_failed', connId: firstConnId } })
        assert.equal(h.mod.isConnected.value, false)

        // 3. 同一凭据下切回前台触发 checkConnection：不得无限重连，甚至不触发 notify_check
        h.advanceTime(6_000)
        h.mod.checkConnection()
        await h.flush()
        assert.equal(connectCalls().length, 1, 'same credentials after auth_failed must not reconnect')
        assert.equal(
            h.state.invokes.filter((x) => x.cmd === 'notify_check').length,
            0,
            'checkTauriConnection should short-circuit before notify_check when authFailedKey matches',
        )

        // 4. 用户更换 token 后再次聚焦 checkConnection：凭据签名变化，允许重连
        h.state.token = 'good-token'
        h.advanceTime(6_000)
        h.mod.checkConnection()
        await h.flush()
        assert.equal(h.state.invokes.filter((x) => x.cmd === 'notify_check').length, 1)
        assert.equal(connectCalls().length, 2, 'changed token should trigger reconnect')
        assert.equal(connectCalls()[1].args.token, 'good-token')
        const secondConnId = connectCalls()[1].args.connId
        assert.ok(secondConnId > firstConnId, 'connId must monotonically increase on reconnect')

        // 5. 再次 auth_failed 后，显式调用 connectServer() 会清零 authFailedKey 并立即重连
        h.state.listeners.get('notify://connection-state')?.({ payload: { state: 'auth_failed', connId: secondConnId } })
        h.mod.connectServer()
        await h.flush()
        assert.equal(connectCalls().length, 3, 'explicit connectServer must clear authFailedKey and reconnect')
    } finally {
        h.cleanup()
    }
})

test('A1: fast local 4401 auth_failed arriving before notify_connect resolves still records authFailedKey', async () => {
    const h = await createTauriHarness()
    try {
        let resolveConnect!: () => void
        let inFlightConnId = 0
        h.state.onInvoke = (cmd, args) => {
            if (cmd === 'notify_connect') {
                inFlightConnId = args.connId
                return new Promise<void>((resolve) => { resolveConnect = resolve })
            }
            if (cmd === 'notify_check') return h.state.notifyCheckActive
            return undefined
        }

        h.mod.connectServer()
        await h.flush()
        assert.equal(typeof resolveConnect, 'function', 'notify_connect should be in-flight')
        assert.ok(inFlightConnId > 0, 'notify_connect should pass connId')

        // 本地服务端极速返回 4401，事件在 invoke('notify_connect') resolve 前即到达前端
        h.state.listeners.get('notify://connection-state')?.({
            payload: { state: 'auth_failed', connId: inFlightConnId },
        })
        assert.equal(h.mod.isConnected.value, false)

        // notify_connect 随后完成
        resolveConnect()
        h.state.onInvoke = undefined
        await h.flush()

        // 同一凭据下切回前台 checkConnection 必须因 authFailedKey 命中而短路，不得继续重连
        h.advanceTime(6_000)
        h.mod.checkConnection()
        await h.flush()
        assert.equal(
            h.state.invokes.filter((x) => x.cmd === 'notify_check').length,
            0,
            'fast local auth_failed arriving before notify_connect resolves must still record authFailedKey',
        )
        assert.equal(
            h.state.invokes.filter((x) => x.cmd === 'notify_connect').length,
            1,
            'must not reconnect with same failed credentials',
        )
    } finally {
        h.cleanup()
    }
})

test('A1: stale connId auth_failed is accurately ignored, connected clears authFailedKey, and stale messages are dropped', async () => {
    const h = await createTauriHarness()
    try {
        const receivedMessages: any[] = []
        h.mod.onServerMessage((msg) => receivedMessages.push(msg))

        // 1. 首次连接（bad-token）
        h.mod.connectServer()
        await h.flush()
        const oldConnId = h.state.invokes.find((x) => x.cmd === 'notify_connect')!.args.connId
        const oldMsgListener = h.state.listeners.get('notify://message')
        assert.ok(oldMsgListener)

        // 2. 切换新凭据并重连，让 notify_connect 挂起以模拟旧连接晚到 auth_failed 竞态
        let resolveNewConnect!: () => void
        let newConnId = 0
        h.state.token = 'good-token'
        h.state.onInvoke = (cmd, args) => {
            if (cmd === 'notify_connect') {
                newConnId = args.connId
                return new Promise<void>((resolve) => { resolveNewConnect = resolve })
            }
            if (cmd === 'notify_check') return h.state.notifyCheckActive
            return undefined
        }

        h.mod.connectServer()
        await h.flush()
        assert.equal(typeof resolveNewConnect, 'function', 'notify_connect should be in-flight')
        assert.ok(newConnId > oldConnId)

        // 旧 connId 的 auth_failed 无论在 notify_connect 返回前还是返回后到达，都必须被精准忽略
        h.state.listeners.get('notify://connection-state')?.({
            payload: { state: 'auth_failed', connId: oldConnId },
        })

        // 同时旧的 notify://message 回调即便晚到也必须因 seq !== tauriConnSeq 被丢弃
        oldMsgListener({ payload: JSON.stringify({ type: 'event', event: 'stale_msg', payload: {} }) })
        assert.equal(receivedMessages.length, 0, 'stale message listener must be ignored after seq bump')

        // 完成新 notify_connect
        resolveNewConnect()
        h.state.onInvoke = undefined
        await h.flush()

        // 即使在 notify_connect 返回之后旧 connId 仍有残留 auth_failed，也必须被 connId 过滤掉
        h.state.listeners.get('notify://connection-state')?.({
            payload: { state: 'auth_failed', connId: oldConnId },
        })

        // 新凭据未被毒化：checkConnection 应正常调用 notify_check（而非被 authFailedKey 短路）
        h.advanceTime(6_000)
        h.state.notifyCheckActive = true
        h.mod.checkConnection()
        await h.flush()
        assert.equal(
            h.state.invokes.filter((x) => x.cmd === 'notify_check').length,
            1,
            'late auth_failed from old connId must not poison new credential authFailedKey',
        )

        // 3. 新连接真正收到自身 connId 的 auth_failed 后抑制重连，但一旦收到 connected 则必须清零 authFailedKey
        h.state.listeners.get('notify://connection-state')?.({
            payload: { state: 'auth_failed', connId: newConnId },
        })
        h.advanceTime(6_000)
        h.state.notifyCheckActive = false
        h.mod.checkConnection()
        await h.flush()
        assert.equal(
            h.state.invokes.filter((x) => x.cmd === 'notify_check').length,
            1,
            'matching connId auth_failed should suppress checkConnection',
        )

        h.state.listeners.get('notify://connection-state')?.({
            payload: { state: 'connected', connId: newConnId },
        })
        h.advanceTime(6_000)
        h.state.notifyCheckActive = true
        h.mod.checkConnection()
        await h.flush()
        assert.equal(
            h.state.invokes.filter((x) => x.cmd === 'notify_check').length,
            2,
            'connected event must clear authFailedKey so checkConnection works again',
        )
    } finally {
        h.cleanup()
    }
})

test('F6: dead notify_disconnect chain is removed across TS, lib.rs, and notify.rs while keeping notify-client disconnectBrowserWs', () => {
    const tsSrc = readFileSync(join(repoRoot, 'src/composables/notify-server-connection.ts'), 'utf8')
    const clientSrc = readFileSync(join(repoRoot, 'src/composables/notify-client.ts'), 'utf8')
    const libRs = readFileSync(join(repoRoot, 'src-tauri/src/lib.rs'), 'utf8')
    const notifyRs = readFileSync(join(repoRoot, 'src-tauri/src/notify.rs'), 'utf8')

    // TS 层死导出/死函数与旧 connectArmed 竞态标记已清除
    assert.doesNotMatch(tsSrc, /\bnotify_disconnect\b/)
    assert.doesNotMatch(tsSrc, /\bdisconnectServer\b/)
    assert.doesNotMatch(tsSrc, /\bdisconnectTauriConnection\b/)
    assert.doesNotMatch(tsSrc, /\boffServerMessage\b/)
    assert.doesNotMatch(tsSrc, /\bclientId\b/)
    assert.doesNotMatch(tsSrc, /\bconnectArmed\b/)

    // notify-client.ts 内部仍保留 disconnectBrowserWs（connectBrowserWs 内部清理用）
    assert.match(clientSrc, /export function disconnectBrowserWs\(\)/)

    // Rust IPC & notify.rs 死命令已清除，conn_id 结构化 payload 已接线
    assert.doesNotMatch(libRs, /notify::notify_disconnect/)
    assert.doesNotMatch(notifyRs, /\bnotify_disconnect\b/)
    assert.doesNotMatch(notifyRs, /NotifyCommand::Disconnect/)
    assert.doesNotMatch(notifyRs, /^\s*Disconnect,\s*$/m)
    assert.doesNotMatch(notifyRs, /\back:\s*oneshot::Sender/)
    assert.match(notifyRs, /struct NotifyConnectionStatePayload/)
    assert.match(notifyRs, /#\[serde\(rename = "connId"\)\][\s\S]*conn_id:\s*u64/)
    assert.match(libRs, /notify::notify_connect,/)
    assert.match(libRs, /notify::notify_check,/)
})

test('3A: browser mode 4401 suppresses checkConnection reconnect until credentials change', async () => {
    const state = { apiBaseUrl: 'http://127.0.0.1:18789', token: 'bad-browser-token' }
    ;(globalThis as any).__notifyBrowserTestState = state

    const sockets: Array<{ url: string; onopen: any; onmessage: any; onclose: any; onerror: any; close: () => void }> = []
    class FakeWebSocket {
        url: string
        onopen: any = null
        onmessage: any = null
        onclose: any = null
        onerror: any = null
        constructor(url: string) {
            this.url = url
            sockets.push(this)
        }
        close() {}
    }

    const origWindow = (globalThis as any).window
    const origDocument = (globalThis as any).document
    const origWebSocket = (globalThis as any).WebSocket
    const origDateNow = Date.now
    let now = 200_000
    Date.now = () => now
    ;(globalThis as any).window = {
        location: { origin: 'http://localhost' },
        addEventListener() {},
        removeEventListener() {},
    }
    ;(globalThis as any).document = {
        visibilityState: 'visible',
        addEventListener() {},
        removeEventListener() {},
    }
    ;(globalThis as any).WebSocket = FakeWebSocket

    try {
        const bundle = await build({
            entryPoints: [join(repoRoot, 'src/composables/notify-server-connection.ts')],
            bundle: true,
            write: false,
            format: 'esm',
            platform: 'neutral',
            mainFields: ['module', 'main'],
            plugins: [
                {
                    name: 'notify-browser-stubs',
                    setup(b) {
                        b.onResolve({ filter: /^vue$/ }, () => ({ path: 'vue', namespace: 'stub' }))
                        b.onResolve({ filter: /stores\/setting$/ }, () => ({ path: 'setting', namespace: 'stub' }))
                        b.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
                            if (args.path === 'vue') return { contents: 'export const ref = (value) => ({ value });', loader: 'js' }
                            return { contents: 'export const useUiSettingsStore = () => globalThis.__notifyBrowserTestState;', loader: 'js' }
                        })
                    },
                },
            ],
        })
        const code = `${bundle.outputFiles[0].text}\n// browser-test-${Date.now()}-${Math.random()}\n`
        const mod = await import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`)

        assert.equal(mod.isTauri, false)
        mod.connectServer()
        assert.equal(sockets.length, 1)

        // 服务端返回 4401 关闭
        sockets[0].onclose?.({ code: 4401, reason: 'Unauthorized' })
        assert.equal(mod.isConnected.value, false)

        // 过节流窗口再次调用 checkConnection，相同凭据必须抑制重连
        now += 6_000
        mod.checkConnection()
        assert.equal(sockets.length, 1, 'same credentials after 4401 must not reconnect on checkConnection')

        // 更换新 token 后 checkConnection 恢复自动重连
        state.token = 'good-browser-token'
        now += 6_000
        mod.checkConnection()
        assert.equal(sockets.length, 2, 'updated credentials should clear 4401 suppression and reconnect')
        assert.match(sockets[1].url, /token=good-browser-token/)
    } finally {
        Date.now = origDateNow
        ;(globalThis as any).window = origWindow
        ;(globalThis as any).document = origDocument
        ;(globalThis as any).WebSocket = origWebSocket
        delete (globalThis as any).__notifyBrowserTestState
    }
})
