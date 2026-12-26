import test from 'node:test'
import assert from 'node:assert/strict'

test('new model form defaults to text + image input', async () => {
    const stateModule = await import('../src/components/models/model-form-state.ts').catch(() => null)

    assert.ok(stateModule && typeof stateModule.createDefaultModelFormData === 'function', 'createDefaultModelFormData should exist')

    const formData = stateModule.createDefaultModelFormData()

    assert.deepEqual(formData.input, ['text', 'image'])
})

test('editing legacy model without input falls back to text only', async () => {
    const stateModule = await import('../src/components/models/model-form-state.ts').catch(() => null)

    assert.ok(stateModule && typeof stateModule.createDefaultModelFormData === 'function', 'createDefaultModelFormData should exist')
    assert.ok(stateModule && typeof stateModule.applyModelFormData === 'function', 'applyModelFormData should exist')

    const formData = stateModule.createDefaultModelFormData()

    stateModule.applyModelFormData(formData, {
        id: 'legacy-model',
        name: 'Legacy Model',
    })

    assert.deepEqual(formData.input, ['text'])
})

test('model form state resets reasoning to false when next model omits the field', async () => {
    const stateModule = await import('../src/components/models/model-form-state.ts').catch(() => null)

    assert.ok(stateModule && typeof stateModule.applyModelFormData === 'function', 'applyModelFormData should exist')

    const formData = {
        id: '',
        name: '',
        contextWindow: 128000,
        maxTokens: 4096,
        cost: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
        },
        reasoning: false,
        input: ['text'],
    }

    stateModule.applyModelFormData(formData, {
        id: 'reasoning-model',
        name: 'Reasoning Model',
        reasoning: true,
    })

    stateModule.applyModelFormData(formData, {
        id: 'plain-model',
        name: 'Plain Model',
    })

    assert.equal(formData.reasoning, false)
})

test('applyModelFormData preserves cost.tiers and thinkingLevelMap.max', async () => {
    const stateModule = await import('../src/components/models/model-form-state.ts').catch(() => null)

    assert.ok(stateModule && typeof stateModule.createDefaultModelFormData === 'function')
    assert.ok(stateModule && typeof stateModule.applyModelFormData === 'function')

    const formData = stateModule.createDefaultModelFormData()
    const tiers = [{
        inputTokensAbove: 200_000,
        input: 3,
        output: 15,
        cacheRead: 0.3,
        cacheWrite: 3.75,
    }]

    stateModule.applyModelFormData(formData, {
        id: 'tiered-model',
        name: 'Tiered Model',
        reasoning: true,
        cost: {
            input: 1,
            output: 5,
            cacheRead: 0.1,
            cacheWrite: 1.25,
            tiers,
        },
        thinkingLevelMap: {
            xhigh: 'xhigh',
            max: 'max',
        },
    })

    assert.deepEqual(formData.cost.tiers, tiers)
    assert.equal(formData.thinkingLevelMap.max, 'max')
    assert.equal(formData.thinkingLevelMap.xhigh, 'xhigh')
})

test('buildModelCostForSave keeps tiers without sharing references', async () => {
    const stateModule = await import('../src/components/models/model-form-state.ts').catch(() => null)

    assert.ok(stateModule && typeof stateModule.buildModelCostForSave === 'function')

    const tiers = [{
        inputTokensAbove: 200_000,
        input: 3,
        output: 15,
        cacheRead: 0.3,
        cacheWrite: 3.75,
    }]
    const cost = {
        input: 1,
        output: 5,
        cacheRead: 0.1,
        cacheWrite: 1.25,
        tiers,
    }

    const saved = stateModule.buildModelCostForSave(cost)
    assert.deepEqual(saved.tiers, tiers)
    assert.notEqual(saved.tiers, tiers)
    assert.notEqual(saved.tiers?.[0], tiers[0])

    // 编辑非 cost 字段时仍应把 tiers 一并 PATCH 回去
    assert.equal(saved.input, 1)
    assert.equal(saved.output, 5)
})

test('applyModelFormData drops residual cost.tiers when next model has none', async () => {
    const stateModule = await import('../src/components/models/model-form-state.ts').catch(() => null)

    assert.ok(stateModule && typeof stateModule.createDefaultModelFormData === 'function')
    assert.ok(stateModule && typeof stateModule.applyModelFormData === 'function')

    const formData = stateModule.createDefaultModelFormData()

    stateModule.applyModelFormData(formData, {
        id: 'tiered-model',
        name: 'Tiered Model',
        cost: {
            input: 1,
            output: 5,
            cacheRead: 0,
            cacheWrite: 0,
            tiers: [{
                inputTokensAbove: 100_000,
                input: 2,
                output: 10,
                cacheRead: 0,
                cacheWrite: 0,
            }],
        },
    })

    stateModule.applyModelFormData(formData, {
        id: 'flat-model',
        name: 'Flat Model',
        cost: {
            input: 0.5,
            output: 2,
            cacheRead: 0,
            cacheWrite: 0,
        },
    })

    assert.equal(formData.cost.tiers, undefined)
    assert.equal(formData.cost.input, 0.5)
})

// ── 2026-12 非 chat api 必填（服务端 model-bridge 1.8.0 缺 api 抛错的配套） ──

test('model form state defaults api to empty (chat inherits provider-level api)', async () => {
    const stateModule = await import('../src/components/models/model-form-state.ts').catch(() => null)
    assert.ok(stateModule)

    const formData = stateModule.createDefaultModelFormData()
    assert.equal(formData.api, '')
})

test('applyModelFormData backfills api from existing model (edit path)', async () => {
    const stateModule = await import('../src/components/models/model-form-state.ts').catch(() => null)
    assert.ok(stateModule)

    const formData = stateModule.createDefaultModelFormData()
    stateModule.applyModelFormData(formData, {
        id: 'img-y',
        name: 'Img Y',
        type: 'image',
        api: 'openrouter-images',
    } as any)

    assert.equal(formData.api, 'openrouter-images')
    // 旧数据无 api：回填空（chat 继承语义）
    stateModule.applyModelFormData(formData, { id: 'old', name: 'Old' } as any)
    assert.equal(formData.api, '')
})

test('image/classifier api option lists match server-side valid sets', async () => {
    const stateModule = await import('../src/components/models/model-form-state.ts').catch(() => null)
    assert.ok(stateModule)

    assert.deepEqual([...stateModule.IMAGE_API_OPTIONS], ['openrouter-images', 'openrouter-chat-images', 'pi-image'])
    assert.deepEqual([...stateModule.CLASSIFIER_API_OPTIONS], ['typesafe-system-one', 'cloudflare-workers-ai-system-one', 'llama-cpp-classify', 'openai-decisions', 'pi-decision'])
})

test('applyModelFormData ignores inherited api for chat models (GET resolves provider-level api)', async () => {
    // 服务端 GET 对 chat 模型也回传继承的 provider 级 api（如 openai-completions）：
    // 无条件回填会暗藏残留值，一切换到 image/classifier 即成非法选项
    const stateModule = await import('../src/components/models/model-form-state.ts').catch(() => null)
    assert.ok(stateModule)

    const formData = stateModule.createDefaultModelFormData()
    stateModule.applyModelFormData(formData, {
        id: 'chat-x',
        name: 'Chat X',
        type: 'chat',
        api: 'openai-completions', // GET 回传的继承值
    } as any)
    assert.equal(formData.api, '', 'chat 模型的继承 api 不得回填进表单')

    // 非 chat 才采信
    stateModule.applyModelFormData(formData, {
        id: 'img-y', name: 'Img Y', type: 'image', api: 'pi-image',
    } as any)
    assert.equal(formData.api, 'pi-image')
})

test('apiValueForSave: non-chat carries value, chat add/ordinary edit omits, only non-chat→chat null-clears', async () => {
    const stateModule = await import('../src/components/models/model-form-state.ts').catch(() => null)
    assert.ok(stateModule && typeof stateModule.apiValueForSave === 'function')

    assert.equal(stateModule.apiValueForSave('image', 'pi-image', 'add'), 'pi-image')
    assert.equal(stateModule.apiValueForSave('image', 'pi-image', 'edit', 'image'), 'pi-image')
    assert.equal(stateModule.apiValueForSave('chat', 'openai-completions', 'add'), undefined)
    // 普通编辑 chat（含旧数据无 type / type=chat）：省略 api，保留 chat 模型自己的独立协议
    assert.equal(stateModule.apiValueForSave('chat', 'openai-completions', 'edit', 'chat'), undefined)
    assert.equal(stateModule.apiValueForSave('chat', '', 'edit'), undefined)
    assert.equal(stateModule.apiValueForSave('chat', 'pi-messages', 'edit', 'chat'), undefined)
    // 仅非 chat 显式切回 chat 时清除旧类型 api
    assert.equal(stateModule.apiValueForSave('chat', 'openai-completions', 'edit', 'image'), null)
    assert.equal(stateModule.apiValueForSave('chat', 'openai-completions', 'edit', 'classifier'), null)
})

test('cost.imageOutput and tiers survive form load/save including tier imageOutput and zero rates', async () => {
    const stateModule = await import('../src/components/models/model-form-state.ts').catch(() => null)
    assert.ok(stateModule && typeof stateModule.createDefaultModelFormData === 'function')
    assert.ok(stateModule && typeof stateModule.applyModelFormData === 'function')
    assert.ok(stateModule && typeof stateModule.buildModelCostForSave === 'function')

    const tiers = [{
        inputTokensAbove: 200_000,
        input: 3,
        output: 15,
        imageOutput: 12,
        cacheRead: 0.3,
        cacheWrite: 3.75,
    }]
    const formData = stateModule.createDefaultModelFormData()
    stateModule.applyModelFormData(formData, {
        id: 'image-priced',
        name: 'Image Priced',
        cost: {
            input: 1,
            output: 5,
            imageOutput: 0,
            cacheRead: 0.1,
            cacheWrite: 1.25,
            tiers,
        },
    })

    assert.equal(formData.cost.imageOutput, 0)
    assert.deepEqual(formData.cost.tiers, tiers)
    assert.notEqual(formData.cost.tiers, tiers)
    assert.notEqual(formData.cost.tiers?.[0], tiers[0])

    const saved = stateModule.buildModelCostForSave(formData.cost)
    assert.equal(saved.imageOutput, 0)
    assert.deepEqual(saved.tiers, tiers)
    assert.notEqual(saved.tiers, tiers)
    assert.notEqual(saved.tiers?.[0], tiers[0])

    // 下一条无 imageOutput 的模型不得残留旧值
    stateModule.applyModelFormData(formData, {
        id: 'plain-priced',
        name: 'Plain Priced',
        cost: { input: 0.5, output: 2, cacheRead: 0, cacheWrite: 0 },
    })
    assert.equal(formData.cost.imageOutput, undefined)
    assert.equal(formData.cost.tiers, undefined)
})

test('ModelFormModal: apiValueForSave receives initial type so chat edit only clears on non-chat→chat', async () => {
    const { readFileSync } = await import('node:fs')
    const { resolve, dirname } = await import('node:path')
    const { fileURLToPath } = await import('node:url')
    const src = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../src/components/models/ModelFormModal.vue'), 'utf8')

    assert.match(
        src,
        /apiValueForSave\(formData\.type, formData\.api, props\.mode, props\.initialData\?\.type\)/,
        '提交时应把原模型类型传给 apiValueForSave 以区分普通 chat 编辑与非 chat 切 chat',
    )
})

// ─── ModelFormModal.vue 接线（静态断言，仓库对 SFC 的既有测试惯例） ──────────
//
// 回归背景：组件曾有 `watch(() => formData.type, () => formData.api = '')`。编辑非 chat 模型时
// watch(props.show) 回填 type+api 后，同一轮 flush 里该 watcher 因 type 变化触发，把刚回填的 api
// 清空 → 协议下拉空白、保存按钮禁用。用户主动切换类型才需要清空 api，回填不是用户操作：
// 联动必须挂在 select 的 @change 上，且不得再出现对 formData.type 的 watch。
test('ModelFormModal: type→api 清空只挂在 select @change（用户主动切换），不再 watch formData.type', async () => {
    const { readFileSync } = await import('node:fs')
    const { resolve, dirname } = await import('node:path')
    const { fileURLToPath } = await import('node:url')
    const src = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../src/components/models/ModelFormModal.vue'), 'utf8')

    assert.doesNotMatch(src, /watch\(\s*\(\s*\)\s*=>\s*formData\.type/, '不得 watch formData.type（回填时触发会把刚回填的 api 清空）')
    assert.match(
        src,
        /<select v-model="formData\.type"[^>]*@change="onTypeChange"/,
        '类型 select 应通过 @change 挂用户切换联动',
    )
    const fn = src.match(/const onTypeChange = \(\) => \{[\s\S]*?\n\}/)?.[0]
    assert.ok(fn, 'onTypeChange 应存在')
    assert.match(fn, /formData\.api = ''/, '用户切换类型后清空 api')
})

test('ModelFormModal: 回填期间 api 随 type 一起恢复（纯函数行为，供 @change 联动的前提）', async () => {
    const stateModule = await import('../src/components/models/model-form-state.ts')
    const formData = stateModule.createDefaultModelFormData()
    stateModule.applyModelFormData(formData, { id: 'img', name: 'Img', type: 'image', api: 'openrouter-images' })
    assert.equal(formData.type, 'image')
    assert.equal(formData.api, 'openrouter-images')
    // chat 模型不回填继承的 provider 级 api（残留值会成为非法选项）
    stateModule.applyModelFormData(formData, { id: 'c', name: 'C', type: 'chat', api: 'openai-completions' })
    assert.equal(formData.api, '')
})
