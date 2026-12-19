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

test('submitForm 按 workspaceDirRaw 字段存在守卫提交 workspaceDir（编辑态方案 B）', () => {
    // 守卫必须基于 props.agentData 是否含 workspaceDirRaw 字段（in），而非无条件提交
    assert.match(modalSource, /'workspaceDirRaw' in \(props\.agentData \?\? \{\}\)/)
    // 不得再出现「编辑态无条件 append」的旧守卫
    assert.doesNotMatch(modalSource, /props\.mode === 'edit' \|\| formData\.value\.workspaceDir/)

    // 行为级：切出 submitForm 中 workspaceDir 守卫所在的提交片段，用桩 props/formData/data 真实执行
    const start = modalSource.indexOf("data.append('defaultThinkingLevel'")
    const end = modalSource.indexOf('if (formData.value.avatarFile)')
    assert.ok(start > 0 && end > start, 'submitForm payload 片段定位失败（defaultThinkingLevel … avatarFile）')
    const block = modalSource.slice(start, end)
    assert.match(block, /data\.append\('workspaceDir'/, '切片必须包含 workspaceDir 提交逻辑')

    const submit = (mode: 'add' | 'edit', agentData: any, workspaceDir: string) => {
        const appended: Array<[string, string]> = []
        const data = { append: (k: string, v: string) => { appended.push([k, v]) } }
        // 片段为纯 JS（无 TS 语法），直接以 props / formData / data 三个入参执行
        // eslint-disable-next-line no-new-func
        new Function('props', 'formData', 'data', block)(
            { mode, agentData },
            { value: { defaultThinkingLevel: 'high', workspaceDir } },
            data,
        )
        return appended.filter(([k]) => k === 'workspaceDir').map(([, v]) => v)
    }

    // 编辑态 · 载荷不含 workspaceDirRaw：未填值时不发送（防无关编辑静默清空绑定）；主动填写了路径仍可提交
    assert.deepEqual(submit('edit', { id: 'coder', name: 'Coder' }, ''), [], 'missing workspaceDirRaw + empty form value → must not send')
    assert.deepEqual(submit('edit', { id: 'coder' }, '/srv/proj'), ['/srv/proj'], 'missing workspaceDirRaw + typed value → sends typed path')
    assert.deepEqual(submit('edit', undefined, ''), [], 'missing agentData → must not send')
    // 编辑态 · 载荷含 workspaceDirRaw：有值更新、空串解除绑定（现有逻辑不变）
    assert.deepEqual(submit('edit', { id: 'coder', workspaceDirRaw: '/srv/proj' }, '/srv/proj'), ['/srv/proj'])
    assert.deepEqual(submit('edit', { id: 'coder', workspaceDirRaw: '' }, ''), [''])
    assert.deepEqual(submit('edit', { id: 'coder', workspaceDirRaw: null }, ''), [''])
    // 创建态：填了才提交（agentData 不参与）
    assert.deepEqual(submit('add', undefined, ''), [])
    assert.deepEqual(submit('add', undefined, '/srv/proj'), ['/srv/proj'])
})
