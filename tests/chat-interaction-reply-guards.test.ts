/**
 * 交互回答（isUserInteractionReply）的展示层回归：
 *
 * A. 排队态显示完整模型 JSON：交互回复现在是用户条目，服务端队列快照的 text 是
 *    `Question answered: {json}`，可读摘要只在 queuePreview。pending 气泡与
 *    PendingQueueBar 普通分支必须优先展示 queuePreview；text 保留原文供
 *    consumeQueueHead / buildUserEchoKey 回显对账。结构化 replyTo 透传到 pending 气泡。
 *
 * B. 必失败的编辑/重试入口：服务端对 isUserInteractionReply 的 /retry、/edit 一律 409
 *    （有意设计）。user 回答气泡的 edit/retry 直接隐藏；assistant 回复的 retry 需知
 *    所属 user 轮是否为交互回答（settledResult 建组时按组首前最近 user 消息的
 *    replyTo 记录），据此隐藏。普通轮不受影响。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { build } from 'esbuild'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const testDir = dirname(fileURLToPath(import.meta.url))
const repoRoot = join(testDir, '..')
const read = (rel: string) => readFileSync(join(repoRoot, rel), 'utf8').replace(/\r\n/g, '\n')

const STUBS: Record<string, string> = {
    i18n: 'export const i18n = { global: { t: (k: string) => k, te: () => true, locale: { value: "zh" } }, t: (k: string) => k }; export default i18n;',
    'setting-store': 'export const useUiSettingsStore = () => ({ assistantMsgMerge: true, activeGatewayId: "gw", apiBaseUrl: "http://seed.test", token: "t" })',
}

function stubPlugin() {
    return {
        name: 'chat-interaction-reply-guards-stubs',
        setup(b: any) {
            const filters: Array<[RegExp, string]> = [
                [/\/i18n$/, 'i18n'],
                [/stores\/setting$/, 'setting-store'],
            ]
            for (const [filter, name] of filters) {
                b.onResolve({ filter }, () => ({ path: name, namespace: 'stub' }))
            }
            b.onLoad({ filter: /.*/, namespace: 'stub' }, (args: any) => ({
                contents: STUBS[args.path],
                loader: 'ts',
                resolveDir: testDir,
            }))
        },
    }
}

let buildSeq = 0
async function runHarness(entry: string): Promise<any> {
    const dir = join(repoRoot, 'node_modules', '.tmp-chat-interaction-reply-guards')
    await mkdir(dir, { recursive: true })
    const seq = ++buildSeq
    const infile = join(dir, `harness-${seq}.ts`)
    const outfile = join(dir, `harness-${seq}.mjs`)
    await writeFile(infile, entry, 'utf8')
    await build({
        entryPoints: [infile],
        bundle: true,
        format: 'esm',
        platform: 'node',
        outfile,
        plugins: [stubPlugin()],
        logLevel: 'silent',
        external: ['vue'],
    })
    const mod = await import(`file://${outfile.replace(/\\/g, '/')}`)
    try {
        return await mod.run()
    } finally {
        await rm(dir, { recursive: true, force: true })
    }
}

// ── A. 排队态：queuePreview 优先 + replyTo 透传 ─────────────────────────────

test('排队条目优先展示服务端 queuePreview，text 保留原文供回显对账，replyTo 透传到 pending 气泡', async () => {
    const result = await runHarness(`
import { reactive } from 'vue'
import { useChatMessages } from '../../src/composables/useChatMessages'
import { toPendingItems } from '../../src/utils/pending-queue'

export async function run() {
    const serverEntry = {
        id: 'q1',
        mode: 'steer' as const,
        text: 'Question answered: {"panelId":"p1","question":"Select a fixture option","answer":"Alpha","value":"alpha"}',
        queuePreview: 'Alpha',
        replyTo: { entryId: 'card-1', quote: 'Select a fixture option' },
    }
    const pendingQueue = toPendingItems([serverEntry])
    const state = reactive({
        sessionKey: 's1',
        chatMessages: [],
        pendingQueue,
        chatStream: null,
    })
    const { processedMessages } = useChatMessages(state as any)
    const pending = processedMessages.value.find((m: any) => m.pending === 'steer')
    return {
        // toPendingItems 保留原文（consumeQueueHead / buildUserEchoKey 依赖）
        storedText: pendingQueue[0].text,
        shownText: pending?.blocks.map((b: any) => b.text).join('') ?? null,
        replyTo: pending?.replyTo ?? null,
        pending: pending?.pending ?? null,
        role: pending?.role ?? null,
    }
}
`)
    assert.equal(
        result.storedText,
        'Question answered: {"panelId":"p1","question":"Select a fixture option","answer":"Alpha","value":"alpha"}',
        'PendingItem.text 必须保留服务端原文（回显对账键依赖它）',
    )
    assert.equal(result.shownText, 'Alpha', 'pending 气泡必须展示 queuePreview 而非完整模型 JSON')
    assert.deepEqual(result.replyTo, { entryId: 'card-1', quote: 'Select a fixture option' }, '结构化 replyTo 必须透传到 pending 气泡')
    assert.equal(result.pending, 'steer')
    assert.equal(result.role, 'user')
})

test('PendingQueueBar 普通分支同样优先 queuePreview（扩展受保护回执分支既有行为不变）', () => {
    const bar = read('src/components/chat/PendingQueueBar.vue')
    // 受保护回执分支原本就是 queuePreview || text
    assert.match(bar, /preview: item\.queuePreview \|\| item\.text/)
    // 普通分支：附件仍从原文解析，展示文案优先 queuePreview
    assert.match(bar, /const extracted = extractAttachmentsFromText\(item\.text\)/)
    assert.match(bar, /item\.queuePreview \?\? extracted\.text/)
})

// ── B. 必失败的编辑/重试入口 ───────────────────────────────────────────────

test('交互回答轮：user 气泡带 replyTo，其所属 assistant 组标记 isInteractionReply；普通轮不受影响', async () => {
    const result = await runHarness(`
import { reactive } from 'vue'
import { useChatMessages } from '../../src/composables/useChatMessages'

export async function run() {
    const state = reactive({
        sessionKey: 's1',
        chatMessages: [
            // 交互回答轮：user 带结构化 replyTo + 连续两条 assistant（assistantMsgMerge 合并为一组）
            { role: 'user', content: 'Alpha', timestamp: 1, entryId: 'u1',
                meta: { replyTo: { entryId: 'card-1', quote: 'Select a fixture option' } } },
            { role: 'assistant', content: [{ type: 'text', text: '收到' }], timestamp: 2, entryId: 'a1' },
            { role: 'assistant', content: [{ type: 'text', text: '已提交' }], timestamp: 3, entryId: 'a1b' },
            // 普通轮：user 无 replyTo + assistant
            { role: 'user', content: '普通问题', timestamp: 4, entryId: 'u2' },
            { role: 'assistant', content: [{ type: 'text', text: '普通回答' }], timestamp: 5, entryId: 'a2' },
            // 回答之后普通消息的助手回复：user 无 replyTo + assistant
            { role: 'user', content: '继续', timestamp: 6, entryId: 'u3' },
            { role: 'assistant', content: [{ type: 'text', text: '继续回答' }], timestamp: 7, entryId: 'a3' },
        ],
        chatStream: null,
    })
    const msgs = useChatMessages(state as any).processedMessages.value
    return msgs.map((m: any) => ({
        role: m.role,
        entryId: m.entryId,
        replyTo: m.replyTo ?? null,
        isInteractionReply: m.isInteractionReply ?? false,
    }))
}
`)
    assert.deepEqual(result, [
        { role: 'user', entryId: 'u1', replyTo: { entryId: 'card-1', quote: 'Select a fixture option' }, isInteractionReply: false },
        { role: 'assistant', entryId: 'a1', replyTo: null, isInteractionReply: true },
        { role: 'user', entryId: 'u2', replyTo: null, isInteractionReply: false },
        { role: 'assistant', entryId: 'a2', replyTo: null, isInteractionReply: false },
        { role: 'user', entryId: 'u3', replyTo: null, isInteractionReply: false },
        { role: 'assistant', entryId: 'a3', replyTo: null, isInteractionReply: false },
    ])
})

test('MessageBubble：user 回答气泡隐藏 edit/retry，assistant 回复按 isInteractionReply 隐藏 retry；fork/分支导航/复制/引用定位保留', () => {
    const bubble = read('src/components/chat/MessageBubble.vue')

    // user 回答气泡：edit / retry 各一处，均以 !message.replyTo 门控
    assert.equal(
        (bubble.match(/allowEdit && !message\.replyTo/g) ?? []).length,
        1,
        'user 回答气泡 edit 必须以 !message.replyTo 隐藏',
    )
    assert.equal(
        (bubble.match(/allowMessageRewrite && !message\.replyTo/g) ?? []).length,
        1,
        'user 回答气泡 retry 必须以 !message.replyTo 隐藏',
    )
    // assistant 回复 retry：以 isInteractionReply 门控（与 user retry 的 replyTo 门控区分）
    assert.equal(
        (bubble.match(/allowMessageRewrite && !message\.isInteractionReply/g) ?? []).length,
        1,
        'assistant 回复 retry 必须以 !message.isInteractionReply 隐藏',
    )
    // 保留项不得被误加门控
    assert.match(bubble, /@click="emit\('copy', message\)"/)
    assert.match(bubble, /@click="emit\('fork', message\)"/)
    assert.match(bubble, /@click="emit\('navigate-branch', message, 'prev'\)"/)
    assert.match(bubble, /@click="emit\('locate-entry', message\.replyTo\.entryId\)"/)
})
