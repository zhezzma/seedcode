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
    const mod = await import('../src/stores/inputHistory.ts')
    return mod.useInputHistoryStore()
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

test('persists per-session input history into localStorage', async () => {
    const store = await createStore()

    store.pushHistory('session-a', '  first command  ')
    store.pushHistory('session-a', 'second command')

    assert.deepEqual(store.getHistory('session-a'), ['first command', 'second command'])
    assert.equal(
        storage.getItem('seedcode_input_history'),
        JSON.stringify({ 'session-a': ['first command', 'second command'] }),
    )
})

test('reloads persisted history from localStorage in a fresh store instance', async () => {
    storage.setItem('seedcode_input_history', JSON.stringify({
        'session-a': ['cmd-1', 'cmd-2'],
        'session-b': ['other'],
    }))

    const store = await createStore()

    assert.deepEqual(store.getHistory('session-a'), ['cmd-1', 'cmd-2'])
    assert.deepEqual(store.getHistory('session-b'), ['other'])
})

test('removes stored history when a session is deleted locally', async () => {
    const store = await createStore()

    store.pushHistory('session-a', 'cmd-1')
    store.pushHistory('session-b', 'cmd-2')
    store.removeSessionHistory('session-a')

    assert.deepEqual(store.getHistory('session-a'), [])
    assert.deepEqual(store.getHistory('session-b'), ['cmd-2'])
    assert.equal(
        storage.getItem('seedcode_input_history'),
        JSON.stringify({ 'session-b': ['cmd-2'] }),
    )
})

test('deduplicates consecutive entries and enforces max length per session', async () => {
    const store = await createStore()

    store.pushHistory('session-a', 'same')
    store.pushHistory('session-a', 'same')
    for (let i = 0; i < 105; i++) {
        store.pushHistory('session-a', `cmd-${i}`)
    }

    const history = store.getHistory('session-a')
    assert.equal(history.length, 100)
    assert.equal(history[0], 'cmd-5')
    assert.equal(history[99], 'cmd-104')
})

test('persists per-session input draft into localStorage', async () => {
    const store = await createStore()

    store.setDraft('session-a', 'draft text')

    assert.equal(store.getDraft('session-a'), 'draft text')
    assert.equal(
        storage.getItem('seedcode_input_drafts'),
        JSON.stringify({ 'session-a': 'draft text' }),
    )
})

test('draft survives store reload from localStorage', async () => {
    storage.setItem('seedcode_input_drafts', JSON.stringify({
        'session-a': 'draft text',
        'session-b': 'other',
    }))

    const store = await createStore()

    assert.equal(store.getDraft('session-a'), 'draft text')
    assert.equal(store.getDraft('session-c'), '')
})

test('empty draft text removes the stored entry', async () => {
    const store = await createStore()

    store.setDraft('session-a', 'draft text')
    store.setDraft('session-a', '')

    assert.equal(store.getDraft('session-a'), '')
    assert.equal(storage.getItem('seedcode_input_drafts'), null)
})

test('removes stored draft when a session is deleted locally', async () => {
    const store = await createStore()

    store.setDraft('session-a', 'draft-a')
    store.setDraft('session-b', 'draft-b')
    store.removeSessionHistory('session-a')

    assert.equal(store.getDraft('session-a'), '')
    assert.equal(store.getDraft('session-b'), 'draft-b')
})

test('removes draft for sessions that never had history', async () => {
    const store = await createStore()

    store.setDraft('session-a', 'draft-a')
    store.removeSessionHistory('session-a')

    assert.equal(store.getDraft('session-a'), '')
    assert.equal(storage.getItem('seedcode_input_drafts'), null)
})

test('enforces max draft length', async () => {
    const store = await createStore()

    store.setDraft('session-a', 'x'.repeat(30000))

    assert.equal(store.getDraft('session-a').length, 20000)
})

test('clearAll clears drafts as well', async () => {
    const store = await createStore()

    store.setDraft('session-a', 'draft-a')
    store.clearAll()

    assert.equal(store.getDraft('session-a'), '')
    assert.equal(storage.getItem('seedcode_input_drafts'), null)
})

// ==================== 附件草稿（仅持久化已上传元数据） ====================

const ATT_URL = '/assets/agents/coder/sessions/coder-1/attachments/upload-a1b2c3d4e5f6-pic.png'
const ATT_PATH = '/data/agents/coder/sessions/coder-1/attachments/upload-a1b2c3d4e5f6-pic.png'

const att = (over: Partial<Record<string, unknown>> = {}) => ({
    id: 'attachment-runtime-id',
    name: 'pic.png',
    mimeType: 'image/png',
    url: ATT_URL,
    path: ATT_PATH,
    size: 1024,
    ...over,
})

test('persists per-session draft attachments metadata into localStorage with runtime ids stripped', async () => {
    const store = await createStore()

    store.setDraftAttachments('session-a', [
        att(),
        att({
            id: 'attachment-2',
            name: 'notes.txt',
            mimeType: 'text/plain',
            url: '/assets/agents/coder/sessions/coder-1/attachments/upload-111111111111-notes.txt',
            path: '/data/agents/coder/sessions/coder-1/attachments/upload-111111111111-notes.txt',
            size: 512,
        }),
        // /new 未上传文件无 url，自动跳过落盘
        { id: 'pending-new', name: 'local.mp4', mimeType: 'video/mp4', size: 999 } as any,
    ])

    assert.equal(
        storage.getItem('seedcode_input_draft_attachments'),
        JSON.stringify({
            'session-a': [
                { name: 'pic.png', mimeType: 'image/png', url: ATT_URL, path: ATT_PATH, size: 1024 },
                {
                    name: 'notes.txt',
                    mimeType: 'text/plain',
                    url: '/assets/agents/coder/sessions/coder-1/attachments/upload-111111111111-notes.txt',
                    path: '/data/agents/coder/sessions/coder-1/attachments/upload-111111111111-notes.txt',
                    size: 512,
                },
            ],
        }),
    )
})

test('draft attachments survive store reload from localStorage', async () => {
    storage.setItem('seedcode_input_draft_attachments', JSON.stringify({
        'session-a': [{ name: 'pic.png', mimeType: 'image/png', url: ATT_URL, path: ATT_PATH, size: 1024 }],
    }))

    const store = await createStore()

    assert.deepEqual(store.getDraftAttachments('session-a'), [
        { name: 'pic.png', mimeType: 'image/png', url: ATT_URL, path: ATT_PATH, size: 1024 },
    ])
    assert.deepEqual(store.getDraftAttachments('session-b'), [])
})

test('invalid attachment entries are dropped on load', async () => {
    storage.setItem('seedcode_input_draft_attachments', JSON.stringify({
        'session-a': [
            { name: 'pic.png', mimeType: 'image/png', url: ATT_URL, path: ATT_PATH, size: 1024 },
            { broken: true },
            { name: 'empty.bin', mimeType: 'application/octet-stream', url: '', path: '/p', size: 0 },
        ],
    }))

    const store = await createStore()

    assert.deepEqual(store.getDraftAttachments('session-a'), [
        { name: 'pic.png', mimeType: 'image/png', url: ATT_URL, path: ATT_PATH, size: 1024 },
    ])
})

test('empty attachment list removes the stored entry', async () => {
    const store = await createStore()

    store.setDraftAttachments('session-a', [att()])
    store.setDraftAttachments('session-a', [])

    assert.deepEqual(store.getDraftAttachments('session-a'), [])
    assert.equal(storage.getItem('seedcode_input_draft_attachments'), null)
})

test('removes stored draft attachments when a session is deleted locally', async () => {
    const store = await createStore()

    store.setDraftAttachments('session-a', [att()])
    store.setDraftAttachments('session-b', [att({ name: 'b.png' })])
    store.removeSessionHistory('session-a')

    assert.deepEqual(store.getDraftAttachments('session-a'), [])
    assert.equal(store.getDraftAttachments('session-b').length, 1)
})

test('oversized attachment drafts skip disk but stay in memory', async () => {
    const store = await createStore()
    const { INPUT_DRAFT_ATTACHMENTS_MAX_LENGTH } = await import('../src/stores/inputHistory.ts')
    const hugePath = `/data/agents/coder/sessions/coder-1/attachments/${'a'.repeat(INPUT_DRAFT_ATTACHMENTS_MAX_LENGTH)}`

    store.setDraftAttachments('session-a', [att()])
    store.setDraftAttachments('session-a', [att({ name: 'big.png', path: hugePath })])

    assert.equal(store.getDraftAttachments('session-a').length, 1)
    assert.equal(store.getDraftAttachments('session-a')[0].name, 'big.png')
    assert.equal(storage.getItem('seedcode_input_draft_attachments'), null)

    store.setDraftAttachments('session-b', [att({ name: 'b.png' })])
    assert.deepEqual(Object.keys(JSON.parse(storage.getItem('seedcode_input_draft_attachments')!)), ['session-b'])

    store.setDraftAttachments('session-a', [att({ name: 'big.png', path: hugePath })])
    assert.deepEqual(Object.keys(JSON.parse(storage.getItem('seedcode_input_draft_attachments')!)), ['session-b'])
})

test('total budget eviction drops the oldest session from disk, memory retained', async () => {
    const store = await createStore()

    const mid = (name: string) => [att({ name, path: `/data/agents/coder/sessions/coder-1/attachments/${'a'.repeat(1_000_000)}` })]
    store.setDraftAttachments('session-a', mid('a.png'))
    store.setDraftAttachments('session-b', mid('b.png'))
    store.setDraftAttachments('session-c', mid('c.png'))

    const stored = JSON.parse(storage.getItem('seedcode_input_draft_attachments')!)
    assert.deepEqual(Object.keys(stored).sort(), ['session-b', 'session-c'])
    assert.equal(store.getDraftAttachments('session-a').length, 1)

    // 后续写入其它会话时，被淘汰的 session-a 不会被重新写回
    store.setDraftAttachments('session-b', mid('b2.png'))
    assert.deepEqual(
        Object.keys(JSON.parse(storage.getItem('seedcode_input_draft_attachments')!)).sort(),
        ['session-b', 'session-c'],
    )
})

test('histories and drafts cap total sessions at MAX_TOTAL_SESSIONS and evict oldest entries', async () => {
    const store = await createStore()
    const { MAX_TOTAL_SESSIONS } = await import('../src/stores/inputHistory.ts')

    for (let i = 0; i < MAX_TOTAL_SESSIONS + 5; i++) {
        store.pushHistory(`session-${i}`, `cmd-${i}`)
        store.setDraft(`session-${i}`, `draft-${i}`)
    }

    assert.equal(Object.keys(store.histories).length, MAX_TOTAL_SESSIONS)
    assert.equal(Object.keys(store.drafts).length, MAX_TOTAL_SESSIONS)
    // 最旧的 0..4 被淘汰，最新的 5..MAX_TOTAL_SESSIONS+4 保留
    assert.deepEqual(store.getHistory('session-0'), [])
    assert.deepEqual(store.getHistory('session-4'), [])
    assert.deepEqual(store.getHistory('session-5'), ['cmd-5'])
    assert.deepEqual(store.getHistory(`session-${MAX_TOTAL_SESSIONS + 4}`), [`cmd-${MAX_TOTAL_SESSIONS + 4}`])

    assert.equal(store.getDraft('session-0'), '')
    assert.equal(store.getDraft('session-4'), '')
    assert.equal(store.getDraft('session-5'), 'draft-5')
    assert.equal(store.getDraft(`session-${MAX_TOTAL_SESSIONS + 4}`), `draft-${MAX_TOTAL_SESSIONS + 4}`)

    // LRU 刷新：重写 session-5 后再新增一个会话，应淘汰 session-6 而保留 session-5
    store.pushHistory('session-5', 'cmd-5-refresh')
    store.setDraft('session-5', 'draft-5-refresh')
    store.pushHistory('session-extra', 'cmd-extra')
    store.setDraft('session-extra', 'draft-extra')

    assert.deepEqual(store.getHistory('session-6'), [])
    assert.deepEqual(store.getHistory('session-5'), ['cmd-5', 'cmd-5-refresh'])
    assert.equal(store.getDraft('session-6'), '')
    assert.equal(store.getDraft('session-5'), 'draft-5-refresh')
})

test('identical attachment writes are deduped and do not rewrite storage', async () => {
    const store = await createStore()

    store.setDraftAttachments('session-a', [att()])
    const persisted = storage.getItem('seedcode_input_draft_attachments')
    assert.ok(persisted)

    let setItemCalls = 0
    const originalSetItem = storage.setItem.bind(storage)
    storage.setItem = (key: string, value: string) => {
        setItemCalls++
        return originalSetItem(key, value)
    }
    try {
        store.setDraftAttachments('session-a', [att()])
        assert.equal(setItemCalls, 0)
    } finally {
        storage.setItem = originalSetItem
    }

    assert.equal(storage.getItem('seedcode_input_draft_attachments'), persisted)
})

test('entries without url are dropped at write time (aligned with load)', async () => {
    const store = await createStore()

    store.setDraftAttachments('session-a', [
        att({ name: 'empty.txt', mimeType: 'text/plain', url: '' }),
    ])

    assert.equal(storage.getItem('seedcode_input_draft_attachments'), null)
})

test('clearAll clears draft attachments as well', async () => {
    const store = await createStore()

    store.setDraftAttachments('session-a', [att()])
    store.clearAll()

    assert.deepEqual(store.getDraftAttachments('session-a'), [])
    assert.equal(storage.getItem('seedcode_input_draft_attachments'), null)
    assert.equal(storage.getItem('seedcode_input_draft_attachments_order'), null)
})

test('integer session keys ("1".."160") use explicit persisted LRU order and never evict current session on write', async () => {
    const store = await createStore()

    for (let i = 1; i <= 160; i++) {
        const key = String(i)
        store.pushHistory(key, `cmd-${i}`)
        store.setDraft(key, `draft-${i}`)
    }

    // 1..10 已被淘汰，11..160 保留
    assert.deepEqual(store.getHistory('1'), [])
    assert.deepEqual(store.getHistory('10'), [])
    assert.deepEqual(store.getHistory('11'), ['cmd-11'])
    assert.equal(store.getDraft('1'), '')
    assert.equal(store.getDraft('11'), 'draft-11')

    // 切回更小数值键 "2" 写入草稿与历史：ECMA-262 Object.keys() 会把 "2" 排最前，
    // 显式 LRU + protectedKey 必须保留 "2" 并淘汰真正最旧的 "11"
    store.pushHistory('2', 'cmd-2-new')
    store.setDraft('2', 'draft-2-new')

    assert.deepEqual(store.getHistory('2'), ['cmd-2-new'])
    assert.equal(store.getDraft('2'), 'draft-2-new')
    assert.deepEqual(store.getHistory('11'), [])
    assert.equal(store.getDraft('11'), '')

    // 重载新 store 实例后显式顺序仍生效：再写入 "161" 应淘汰 "12" 而非 "2"
    const reloaded = await createStore()
    assert.deepEqual(reloaded.getHistory('2'), ['cmd-2-new'])
    assert.equal(reloaded.getDraft('2'), 'draft-2-new')

    reloaded.pushHistory('161', 'cmd-161')
    reloaded.setDraft('161', 'draft-161')

    assert.deepEqual(reloaded.getHistory('2'), ['cmd-2-new'])
    assert.equal(reloaded.getDraft('2'), 'draft-2-new')
    assert.deepEqual(reloaded.getHistory('12'), [])
    assert.equal(reloaded.getDraft('12'), '')
})

test('setDraftAttachments refreshes explicit LRU order for integer keys and never evicts currently written session', async () => {
    const store = await createStore()
    const mid = (name: string) => [att({ name, path: `/data/agents/coder/sessions/coder-1/attachments/${'a'.repeat(1_000_000)}` })]

    store.setDraftAttachments('1', mid('1.png'))
    store.setDraftAttachments('2', mid('2.png'))
    store.setDraftAttachments('3', mid('3.png'))

    // 1+2+3 超 2.5MB 总预算 → 最旧的 "1" 淘汰，"2" 与 "3" 落盘
    let stored = JSON.parse(storage.getItem('seedcode_input_draft_attachments')!)
    assert.deepEqual(Object.keys(stored).sort(), ['2', '3'])

    // 切回 "1" 写入新附件：即便 "1" 数值最小，也必须刷新 LRU 尾部且受 protectedKey 保护，
    // 淘汰更旧的 "2"，保留 "3" 和刚写入的 "1"
    store.setDraftAttachments('1', mid('1-updated.png'))
    stored = JSON.parse(storage.getItem('seedcode_input_draft_attachments')!)
    assert.deepEqual(Object.keys(stored).sort(), ['1', '3'])
    assert.equal(stored['1'][0].name, '1-updated.png')

    // 重载后顺序保留（["3", "1"]）：再写入 "4" 时应淘汰 "3" 而保留 "1" 和 "4"
    const reloaded = await createStore()
    reloaded.setDraftAttachments('4', mid('4.png'))
    stored = JSON.parse(storage.getItem('seedcode_input_draft_attachments')!)
    assert.deepEqual(Object.keys(stored).sort(), ['1', '4'])
})

test('legacy unordered storage without order metadata automatically reconciles order on load', async () => {
    storage.setItem('seedcode_input_history', JSON.stringify({ 'legacy-a': ['a'], 'legacy-b': ['b'] }))
    storage.setItem('seedcode_input_drafts', JSON.stringify({ 'legacy-a': 'da', 'legacy-b': 'db' }))

    const store = await createStore()
    assert.deepEqual(store.historyOrder, ['legacy-a', 'legacy-b'])
    assert.deepEqual(store.draftOrder, ['legacy-a', 'legacy-b'])
})

test('truncates oversized history entries and caps total persisted history budget', async () => {
    const store = await createStore()
    const {
        INPUT_HISTORY_ENTRY_MAX_LENGTH,
        INPUT_HISTORY_TOTAL_MAX_LENGTH,
        INPUT_DRAFTS_TOTAL_MAX_LENGTH,
        INPUT_DRAFT_ATTACHMENTS_TOTAL_MAX_LENGTH,
    } = await import('../src/stores/inputHistory.ts')

    // 三类持久化总预算合计在 5MB 配额内留有余量
    assert.ok(
        INPUT_HISTORY_TOTAL_MAX_LENGTH + INPUT_DRAFTS_TOTAL_MAX_LENGTH + INPUT_DRAFT_ATTACHMENTS_TOTAL_MAX_LENGTH <= 4.5 * 1024 * 1024,
    )

    store.pushHistory('session-long', 'a'.repeat(INPUT_HISTORY_ENTRY_MAX_LENGTH + 500))
    assert.equal(store.getHistory('session-long')[0].length, INPUT_HISTORY_ENTRY_MAX_LENGTH)

    // 写入多会话长历史超出总预算时，从最早会话开始仅在落盘中淘汰，内存仍保留且当前写入受保护
    for (let s = 0; s < 10; s++) {
        for (let i = 0; i < 40; i++) {
            store.pushHistory(`budget-${s}`, `${s}-${i}-${'x'.repeat(INPUT_HISTORY_ENTRY_MAX_LENGTH)}`)
        }
    }

    const persistedRaw = storage.getItem('seedcode_input_history')!
    assert.ok(persistedRaw.length <= INPUT_HISTORY_TOTAL_MAX_LENGTH)
    const persisted = JSON.parse(persistedRaw)
    assert.equal('session-long' in persisted, false, 'oldest session should be evicted from disk')
    assert.equal('budget-9' in persisted, true, 'latest protected session must remain persisted')
    assert.equal(store.getHistory('session-long').length, 1, 'evicted session remains in memory')
})
