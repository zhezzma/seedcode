import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const testDir = path.dirname(fileURLToPath(import.meta.url))
const componentPath = path.resolve(testDir, '../src/components/agents/tabs/AgentOverview.vue')
const dropdownPath = path.resolve(testDir, '../src/components/models/ModelSelectDropdown.vue')
const skillsPath = path.resolve(testDir, '../src/components/agents/tabs/AgentSkills.vue')
const source = readFileSync(componentPath, 'utf8')
const dropdownSource = readFileSync(dropdownPath, 'utf8')
const skillsSource = readFileSync(skillsPath, 'utf8')

test('agent overview reuses the shared ModelSelectDropdown -> ModelSelectMenuContent instead of a native select', () => {
    assert.match(
        source,
        /import ModelSelectDropdown from /,
        'AgentOverview should import the shared ModelSelectDropdown component',
    )

    assert.match(
        source,
        /<ModelSelectDropdown[\s\S]*@select="handleAgentModelSelect"/s,
        'AgentOverview should render ModelSelectDropdown and wire it to a local select handler',
    )

    assert.match(
        dropdownSource,
        /const dropdownOpen = ref\(false\)/,
        'ModelSelectDropdown should manage its own dropdown open state',
    )

    assert.match(
        dropdownSource,
        /<ModelSelectMenuContent[\s\S]*@select="handleSelect"/s,
        'ModelSelectDropdown should delegate menu content to ModelSelectMenuContent',
    )

    assert.doesNotMatch(
        source,
        /<select v-model="currentModel"/,
        'AgentOverview should no longer use a native select for model selection',
    )
})

test('agent overview basic info card keeps dropdowns visible outside the card bounds', () => {
    assert.match(
        source,
        /class="card bg-base-200 shadow-sm overflow-visible"/,
        'AgentOverview should avoid clipping the shared model dropdown with overflow-hidden',
    )
})

test('shared ModelSelectDropdown computes mobile fixed positioning and uses responsive desktop positioning', () => {
    assert.match(
        dropdownSource,
        /const triggerRef = ref<HTMLElement \| null>\(null\)/,
        'ModelSelectDropdown should keep a ref to the trigger button for positioning calculations',
    )

    assert.match(
        dropdownSource,
        /const spaceAbove = rect\.top - 16/,
        'ModelSelectDropdown should compute available space above trigger',
    )

    assert.match(
        dropdownSource,
        /const spaceBelow = window\.innerHeight - rect\.bottom - 16/,
        'ModelSelectDropdown should compute available space below trigger',
    )

    assert.match(
        dropdownSource,
        /top: `\$\{rect\.bottom \+ 8\}px`/,
        'ModelSelectDropdown should flip downward when space above is insufficient and below has more room',
    )

    assert.match(
        dropdownSource,
        /maxHeight: `\$\{Math\.max\(160, Math\.min\(384, availableSpace\)\)\}px`/,
        'ModelSelectDropdown should clamp mobile dropdown maxHeight to available viewport space',
    )

    assert.match(
        dropdownSource,
        /window\.innerHeight - rect\.top \+ 8/,
        'ModelSelectDropdown should compute a mobile bottom offset from the trigger top so the popup opens upward',
    )

    assert.match(
        dropdownSource,
        /:style="dropdownStyle"/,
        'ModelSelectDropdown should bind the computed mobile popup position as inline style',
    )

    assert.match(
        dropdownSource,
        /class="[^"]*fixed left-4 right-4[^"]*max-h-96[^"]*sm:absolute[^"]*sm:right-0[^"]*sm:top-full[^"]*sm:mt-2[^"]*sm:w-\[22rem\][^"]*"/,
        'ModelSelectDropdown should use mobile fixed positioning and switch to desktop absolute positioning below the trigger',
    )
})

test('resolveModelLabel & isModelAvailable: 纯函数按 provider/id 匹配、支持 includeProvider / emptyLabel / unknownSuffix', async () => {
    const { resolveModelLabel, isModelAvailable } = await import('../src/components/models/model-label.ts')
    const groups = [
        { provider: 'openai', models: [{ id: 'gpt-5', name: 'GPT-5' }] },
        { provider: 'anthropic', models: [{ id: 'claude-4', name: 'Claude 4' }] },
    ]
    assert.equal(resolveModelLabel(groups, '', { emptyLabel: 'Select' }), 'Select')
    assert.equal(resolveModelLabel(groups, 'openai/gpt-5'), 'GPT-5')
    assert.equal(resolveModelLabel(groups, 'openai/gpt-5', { includeProvider: true }), 'openai / GPT-5')
    assert.equal(resolveModelLabel(groups, 'missing/m'), 'missing/m')
    assert.equal(resolveModelLabel(groups, 'missing/m', { unknownSuffix: 'unknown' }), 'missing/m (unknown)')
    assert.equal(isModelAvailable(groups, ''), true)
    assert.equal(isModelAvailable(groups, 'anthropic/claude-4'), true)
    assert.equal(isModelAvailable(groups, 'anthropic/gone'), false)
})

test('W-08 回归: AgentOverview restartLimit 带 .lazy + AgentSkills 模板 ref + useConfirm', () => {
    assert.match(source, /v-model\.number\.lazy="restartLimit"/, 'restartLimit must use .lazy modifier')
    assert.doesNotMatch(skillsSource, /id="skill_doc_modal"/, 'AgentSkills must not use global id="skill_doc_modal"')
    assert.doesNotMatch(skillsSource, /getElementById\('skill_doc_modal'\)/, 'AgentSkills must use template ref instead of getElementById')
    assert.match(skillsSource, /ref="skillDocModal"/, 'AgentSkills must bind dialog via template ref')
    assert.match(skillsSource, /useConfirm/, 'AgentSkills must use useConfirm instead of native confirm')
    assert.equal(skillsSource.split("t('common.confirm'), { danger: true }").length - 1, 2,
        'AgentSkills destructive uninstall confirms must pass title and { danger: true }')
    assert.doesNotMatch(skillsSource, /if \(!confirm\(/, 'AgentSkills must use await confirm() from useConfirm, not native confirm')
    assert.match(source, /async function patchAgent\(patch: Partial<Omit<AgentInfo, 'id' \| 'maxTurns'>> & \{ maxTurns\?: number \| null \}\)/,
        'AgentOverview patchAgent should narrow patch parameter type')
})
