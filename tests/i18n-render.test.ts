import test from 'node:test'
import assert from 'node:assert'

/**
 * vue-i18n 的消息语法：{name} / {0} 是插值，裸 @ 是 linked message，| 是复数分支，
 * {'x'} 才是字面量。每条文案都必须被 t() 完整渲染——否则界面会静默丢字
 * （例：'双击放大 | 双指缩放' 只渲染出「双击放大」，后半句被当成第二支复数吞掉）。
 *
 * 全表扫描 zh / en：无插值的直接 t(key) 比对；带插值的用哨兵值（{count} → «count」）
 * 渲染后比对。任何一条被 vue-i18n 改写的文案都会在这里被抓到。
 * 注：linked message（@:other.key）会被本扫描判为「被改写」——目前文案表里没有。
 */
const load = (rel: string) => import(new URL(rel, import.meta.url).href)

type Catalog = Record<string, unknown>
type Translate = (key: string, params?: Record<string, string> | string[]) => string

function flatten(o: Catalog, prefix = '', out: Record<string, string> = {}): Record<string, string> {
    for (const [k, v] of Object.entries(o)) {
        const key = prefix ? `${prefix}.${k}` : k
        if (v && typeof v === 'object') flatten(v as Catalog, key, out)
        else out[key] = String(v)
    }
    return out
}

/** 一次遍历：{'x'} 字面量去引号，{name} / {0} 占位符换成同名哨兵 «name»；返回期望渲染结果与占位符名 */
const TOKEN = /\{'([^']*)'\}|\{\s*([A-Za-z_]\w*|\d+)\s*\}/g
function expectedRender(raw: string): { expected: string; named: string[]; list: number[] } {
    const named = new Set<string>()
    const list = new Set<number>()
    const expected = raw.replace(TOKEN, (_m, literal: string | undefined, placeholder: string | undefined) => {
        if (placeholder === undefined) return literal
        if (/^\d+$/.test(placeholder)) list.add(Number(placeholder))
        else named.add(placeholder)
        return `«${placeholder}»`
    })
    return { expected, named: [...named], list: [...list] }
}

test('i18n: 每条文案 t() 都必须完整渲染（裸 @ / | 会丢字，占位符必须被填充）', async () => {
    const { i18n } = await load('../src/i18n/index.ts')
    const catalogs: Record<string, Record<string, string>> = {
        zh: flatten((await load('../src/i18n/zh.ts')).default as Catalog),
        en: flatten((await load('../src/i18n/en.ts')).default as Catalog),
    }
    const t = i18n.global.t as unknown as Translate
    const localeRef = i18n.global.locale as unknown as { value: string }
    const prevLocale = localeRef.value
    // vue-i18n 编译失败时会往 console 写警告；这里只比较渲染结果
    const quiet = { error: console.error, warn: console.warn }
    console.error = () => { }
    console.warn = () => { }
    const mangled: string[] = []
    try {
        for (const [locale, messages] of Object.entries(catalogs)) {
            localeRef.value = locale
            for (const [key, raw] of Object.entries(messages)) {
                const { expected, named, list } = expectedRender(raw)
                let rendered: string
                if (named.length) {
                    rendered = t(key, Object.fromEntries(named.map(n => [n, `«${n}»`])))
                } else if (list.length) {
                    rendered = t(key, Array.from({ length: Math.max(...list) + 1 }, (_, i) => `«${i}»`))
                } else {
                    rendered = t(key)
                }
                if (rendered !== expected) {
                    mangled.push(`${locale}:${key}\n      raw     = ${JSON.stringify(raw)}\n      expected = ${JSON.stringify(expected)}\n      t()      = ${JSON.stringify(rendered)}`)
                }
            }
        }
    } finally {
        localeRef.value = prevLocale
        console.error = quiet.error
        console.warn = quiet.warn
    }
    assert.deepEqual(mangled, [],
        'vue-i18n 没有完整渲染这些文案：| 要写成 {\'|\'}，@ 要写成 {\'@\'}（或改用别的分隔符）')
})
