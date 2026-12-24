import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { reactive, watch } from 'vue'
import ts from 'typescript'

const source = readFileSync(new URL('../src/composables/useAgentsState.ts', import.meta.url), 'utf8')
const start = source.indexOf('function trackMutationGateway()')
const end = source.indexOf('const deleteAgent = async', start)
assert.ok(start >= 0 && end > start)

// Exercise the actual mutation functions with Vue's real synchronous watcher
// and a deferred response, without opening connections to either gateway.
const js = ts.transpileModule(source.slice(start, end), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
}).outputText

function fixture() {
    const settings = reactive({ activeGatewayId: 'a', apiBaseUrl: 'http://127.0.0.1:1', token: 'synthetic-a' })
    const state = reactive({ agentsList: [{ id: 'agent', name: 'current' }] })
    let resolve!: (row: { id: string; name: string }) => void
    const result = new Promise<{ id: string; name: string }>(r => { resolve = r })
    const api = () => result
    const actions = new Function('useUiSettingsStore', 'watch', 'state', 'apiUpload', 'apiPost', 'apiPatchMultipart', 'apiPatch',
        js + '\nreturn { createAgent, updateAgent }')(() => settings, watch, state, api, api, api, api) as {
            createAgent(params: FormData): Promise<unknown>
            updateAgent(params: FormData): Promise<unknown>
        }
    const form = new FormData()
    form.set('id', 'agent')
    return { settings, state, resolve, actions, form }
}

test('agent create and update ignore delayed old-gateway responses after switch and return', async () => {
    for (const action of ['createAgent', 'updateAgent'] as const) {
        const f = fixture()
        const pending = f.actions[action](f.form)
        f.settings.activeGatewayId = 'b'
        f.settings.token = 'synthetic-b'
        f.state.agentsList = [{ id: 'agent', name: 'new gateway' }]
        // Even an A -> B -> A cycle invalidates the original UI request.
        f.settings.activeGatewayId = 'a'
        f.settings.token = 'synthetic-a'
        f.resolve({ id: 'agent', name: 'stale response' })
        await pending
        assert.deepEqual(f.state.agentsList, [{ id: 'agent', name: 'new gateway' }])
    }
})

test('agent mutation updates current gateway cache normally, including same URL token changes', async () => {
    const current = fixture()
    const retained = current.actions.updateAgent(current.form)
    current.resolve({ id: 'agent', name: 'updated' })
    await retained
    assert.deepEqual(current.state.agentsList, [{ id: 'agent', name: 'updated' }])

    const changed = fixture()
    const pending = changed.actions.updateAgent(changed.form)
    changed.settings.token = 'synthetic-replacement'
    changed.resolve({ id: 'agent', name: 'old owner' })
    await pending
    assert.deepEqual(changed.state.agentsList, [{ id: 'agent', name: 'current' }])
})
