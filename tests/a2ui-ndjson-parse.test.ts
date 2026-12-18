/**
 * A10 回归测试：<a2ui> 严格 NDJSON 逐行解析 + 单条合法多行 JSON 对象解析（移除 `}\s*{` 正则启发式）。
 *
 * 验证：
 * 1. 合法 NDJSON 中字符串字面量包含 `} {`（如 `"a } { b"`）完整保留；
 * 2. 单个合法多行格式化 JSON 对象（含内联 components）可正常解析；
 * 3. 非 NDJSON 的连续多行多对象不再走脆弱 `}\s*{` 正则拼接，上报 A2UI 解析故障并保留原文；
 * 4. 非法/截断内容仍按原契约上报 A2UI 解析错误。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { writeFile, rm, mkdir } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const testDir = dirname(fileURLToPath(import.meta.url))
const repoRoot = join(testDir, '..')
const tmpDir = join(repoRoot, 'node_modules', '.tmp-a2ui-ndjson-parse-test')

const STUBS: Record<string, string> = {
    i18n: 'export const i18n = { global: { t: (k: string) => k, te: () => true, locale: { value: "zh" } }, t: (k: string) => k }; export default i18n;',
    pinia: `
import { reactive } from 'vue'
const stores: Record<string, any> = {}
export function defineStore(id: string, setup: any) {
    return () => stores[id] ?? (stores[id] = setup())
}
export function createPinia() { return {} }
export function setActivePinia(_p: any) {}
`,
    'setting-store': 'export const useUiSettingsStore = () => ({ assistantMsgMerge: true })',
}

function stubPlugin() {
    return {
        name: 'a2ui-ndjson-parse-test-stubs',
        setup(b: any) {
            b.onResolve({ filter: /\/i18n$/ }, () => ({ path: 'i18n', namespace: 'stub' }))
            b.onResolve({ filter: /^pinia$/ }, () => ({ path: 'pinia', namespace: 'stub' }))
            b.onResolve({ filter: /stores\/setting$/ }, () => ({ path: 'setting-store', namespace: 'stub' }))
            b.onLoad({ filter: /.*/, namespace: 'stub' }, (args: any) => ({
                contents: STUBS[args.path],
                loader: 'ts',
                resolveDir: testDir,
            }))
        },
    }
}

let seq = 0
async function parseA2uiContent(rawText: string) {
    ;(globalThis as any).window ??= { matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }), addEventListener: () => {}, removeEventListener: () => {} }
    ;(globalThis as any).localStorage ??= { getItem: () => null, setItem: () => {}, removeItem: () => {} }
    ;(globalThis as any).document ??= { createElement: () => ({ style: {} }), addEventListener: () => {}, removeEventListener: () => {} }

    await mkdir(tmpDir, { recursive: true })
    const id = ++seq
    const infile = join(tmpDir, `case-${id}.ts`)
    const outfile = join(tmpDir, `case-${id}.mjs`)
    await writeFile(infile, `
import { createContentConverter } from '../../src/composables/useChatMessages'

export function run() {
    const effects: any[] = []
    const convertToBlocks = createContentConverter(new Set(), { collectEffects: effects })
    const blocks = convertToBlocks([{ type: 'text', text: ${JSON.stringify(rawText)} }])
    return { blocks, effects }
}
`, 'utf8')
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
    return mod.run()
}

test.after(async () => {
    await rm(tmpDir, { recursive: true, force: true })
})

test('A10: 合法 NDJSON 中字符串值含 "a } { b" 完整保留，不被正则篡改', async () => {
    const raw = [
        '<a2ui>',
        JSON.stringify({
            version: 'v1.0',
            createSurface: {
                surfaceId: 's-braces',
                catalogId: 'dev.seedcode/basic',
                dataModel: { expr: 'a } { b', compact: 'x}{y' },
            },
        }),
        JSON.stringify({
            version: 'v1.0',
            updateComponents: {
                surfaceId: 's-braces',
                components: [
                    { id: 't1', component: 'Text', text: 'a } { b' },
                ],
            },
        }),
        '</a2ui>',
    ].join('\n')

    const { blocks, effects } = await parseA2uiContent(raw)
    const a2uiBlock = blocks.find((b: any) => b.type === 'a2ui')
    assert.ok(a2uiBlock, '应成功解析出 a2ui block')
    assert.equal(a2uiBlock.a2uiSurfaceId, 's-braces')
    assert.equal(a2uiBlock.a2uiComponents[0].text, 'a } { b', '组件字符串值中的 "} {" 不应被篡改')
    const updateEffect = effects.find((e: any) => e.kind === 'update' && e.surfaceId === 's-braces')
    assert.deepEqual(updateEffect?.value, { expr: 'a } { b', compact: 'x}{y' }, 'dataModel 字符串值中的 "} {" 与 "}{" 均应完整保留')
})

test('A10: 单个合法多行格式化 JSON 对象可正常解析，连续多行多对象不再走脆弱 }\\s*{ 正则回退', async () => {
    const prettySingleObj = `<a2ui>
{
  "version": "v1.0",
  "createSurface": {
    "surfaceId": "s-pretty-single",
    "catalogId": "dev.seedcode/basic",
    "components": [
      {
        "id": "root",
        "component": "Text",
        "text": "pretty single"
      }
    ]
  }
}
</a2ui>`

    const { blocks: singleBlocks } = await parseA2uiContent(prettySingleObj)
    const a2uiBlock = singleBlocks.find((b: any) => b.type === 'a2ui')
    assert.ok(a2uiBlock, '单个多行格式化 JSON 对象应成功生成 a2ui block')
    assert.equal(a2uiBlock.a2uiSurfaceId, 's-pretty-single')
    assert.equal(a2uiBlock.a2uiComponents[0].text, 'pretty single')

    const prettyMultiObj = `<a2ui>
{
  "version": "v1.0",
  "createSurface": {
    "surfaceId": "s-pretty",
    "catalogId": "dev.seedcode/basic"
  }
}
{
  "version": "v1.0",
  "updateComponents": {
    "surfaceId": "s-pretty",
    "components": [
      {
        "id": "root",
        "component": "Text",
        "text": "pretty printed"
      }
    ]
  }
}
</a2ui>`

    const { blocks: multiBlocks } = await parseA2uiContent(prettyMultiObj)
    assert.equal(multiBlocks.some((b: any) => b.type === 'a2ui'), false, '非 NDJSON 连续多行多对象不应再走脆弱正则回退')
    assert.ok(multiBlocks.some((b: any) => b.type === 'error' && /A2UI 解析故障/.test(b.error)), '非 NDJSON 连续多行多对象应报 A2UI 解析故障')
    assert.ok(multiBlocks.some((b: any) => b.type === 'text' && b.text.includes('<a2ui>')), '应保留原始文本兜底')
})

test('A10: 截断/非法 JSON 仍返回错误块与原文', async () => {
    const broken = '<a2ui>\n{"version":"v1.0","createSurface":\n</a2ui>'
    const { blocks } = await parseA2uiContent(broken)
    assert.ok(blocks.some((b: any) => b.type === 'error' && /A2UI 解析故障/.test(b.error)), '非法 JSON 应输出错误 block')
    assert.ok(blocks.some((b: any) => b.type === 'text' && b.text.includes('<a2ui>')), '非法 JSON 应保留原始文本兜底')
})

test('A10: 多行截断 JSON（数组项含独立行 "a"）报解析故障而非版本不兼容', async () => {
    const truncatedMultiline = `<a2ui>
{
  "version": "v1.0",
  "createSurface": {
    "surfaceId": "s-trunc",
    "catalogId": "dev.seedcode/basic",
    "items": [
      "a"
</a2ui>`
    const { blocks } = await parseA2uiContent(truncatedMultiline)
    assert.ok(
        blocks.some((b: any) => b.type === 'error' && /A2UI 解析故障/.test(b.error)),
        '截断多行 JSON 应输出 A2UI 解析故障错误块',
    )
    assert.equal(
        blocks.some((b: any) => b.type === 'error' && b.error === 'chat.a2uiVersionMismatch'),
        false,
        '独立标量行 "a" 不得被当作 NDJSON 消息并误报为 a2uiVersionMismatch',
    )
    assert.ok(blocks.some((b: any) => b.type === 'text' && b.text.includes('<a2ui>')), '应保留原始文本兜底')
})
