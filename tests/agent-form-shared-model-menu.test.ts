import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'

const root = path.resolve(import.meta.dirname, '..')
const modalSource = readFileSync(path.join(root, 'src/components/agents/AgentFormModal.vue'), 'utf8')
const dropdownSource = readFileSync(path.join(root, 'src/components/models/ModelSelectDropdown.vue'), 'utf8')

test('agent form reuses the shared ModelSelectDropdown -> ModelSelectMenuContent instead of a hand-rolled optgroup select', () => {
    // 创建表单复用共享的 ModelSelectDropdown（内部使用与 ChatInput 同源的 ModelSelectMenuContent），
    // 不再手写 optgroup <select> 或重复的下拉壳与常驻 document 监听
    assert.match(
        modalSource,
        /import ModelSelectDropdown from '\.\.\/models\/ModelSelectDropdown\.vue'/,
        'AgentFormModal should import the shared ModelSelectDropdown component',
    )

    assert.match(
        modalSource,
        /<ModelSelectDropdown\s+v-model="selectedModelValue"\s+:available-models="availableModels"/,
        'AgentFormModal should render ModelSelectDropdown wired to the provider/model bridge computed',
    )

    assert.match(
        dropdownSource,
        /import ModelSelectMenuContent from '\.\/ModelSelectMenuContent\.vue'/,
        'ModelSelectDropdown must delegate menu content to ModelSelectMenuContent',
    )

    assert.match(
        modalSource,
        /<dialog v-if="show" class="modal modal-open" open>/,
        'AgentFormModal must mount on demand with v-if and native open attribute',
    )

    assert.doesNotMatch(
        modalSource,
        /document\.addEventListener\('click'/,
        'AgentFormModal must not register an always-on document click listener',
    )

    assert.doesNotMatch(
        modalSource,
        /<select v-model="selectedModelValue"/,
        'the old native optgroup select must be removed',
    )

    assert.doesNotMatch(
        modalSource,
        /optgroup/,
        'no optgroup leftovers from the removed select',
    )
})

test('submitForm appends defaultThinkingLevel (server parses and enum-validates it)', () => {
    // 思考等级随创建/保存请求提交，服务端负责解析 + 枚举校验
    assert.match(
        modalSource,
        /data\.append\('defaultThinkingLevel', formData\.value\.defaultThinkingLevel\)/,
    )
})
