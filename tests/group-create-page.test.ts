import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const read = (path: string) => readFileSync(resolve(root, path), 'utf8')
const view = read('src/views/GroupCreateView.vue')

test('group create starts with a blank inline owner row (never an agent) and a usable group name', () => {
    // 旧向导同源语义：首位成员 = 空白 inline 群主行，由用户填写（或切 agent 引用）；
    // 绝不自动选 Agent 当默认群主
    assert.match(view, /<ViewHeader/)  // ViewHeader 自带返回箭头（无 left slot 时恒渲染），无需额外 prop
    // 与 Cron/Mcp/Settings 同款：wc-pad 给桌面窗控让位，is-main-page 桌面隐藏返回箭头
    assert.match(view, /<ViewHeader :title="\$t\('sidebar\.newGroup'\)" is-main-page wc-pad>/)
    assert.match(view, /groupName = ref\(t\('sidebar\.groupNameDefault'\)\)/)
    assert.match(view, /const ownerRow = newTeamMemberRow\(\)/)
    assert.match(view, /members = ref<TeamMemberRow\[\]>\(\[ownerRow\]\)/)
    // 群主行预填默认名（用户不必先改名就能创建）
    assert.match(view, /ownerRow\.name = t\('sidebar\.groupDefaultOwnerName'\)/)
    // 群主默认开启持续会话
    assert.match(view, /ownerRow\.persistent = true/)
    // 人格预填：进页面即可创建；禁用时 title 给出原因
    assert.match(view, /ownerRow\.systemPrompt = t\('sidebar\.groupDefaultOwnerPrompt'\)/)
    assert.match(view, /:title="valid \? '' : createDisabledReason"/)
    // 群主空白卡点击即弹窗编辑（卡片主体 @click=openEdit）
    assert.match(view, /@click="openEdit\(member\)"/)
    // 不得读取 lastNewSessionAgentId / 不存在自动播种 Agent 群主
    assert.doesNotMatch(view, /lastNewSessionAgentId/)
    assert.doesNotMatch(view, /defaultOwnerMember/)
    assert.doesNotMatch(view, /seedDefaultOwner/)
})

test('agent library stays complete and shares click and native drag add behavior', () => {
    assert.match(view, /agentsState\.agentsList\.filter/)
    for (const field of ['agent.name', 'agent.description', 'agent.id']) assert.ok(view.includes(field), field)
    assert.match(view, /:draggable="!isAdded\(agent\.id\)"/)
    assert.match(view, /@dragstart="onAgentDragStart\(\$event, agent\)"/)
    assert.match(view, /@click="addAgent\(agent\)"/)
    assert.match(view, /@drop\.prevent="onAgentDrop"/)
    assert.match(view, /@dragenter="onAgentDragEnter\(\$event\)"/)
    assert.match(view, /@dragover="onAgentDragOver\(\$event\)"/)
    assert.match(view, /@dragleave="onAgentDragLeave\(\$event\)"/)
    assert.match(view, /application\/x-seedcode-agent-id/)
    assert.match(view, /agentsState\.agentsList\.find\(agent => agent\.id === id\)/)
    assert.match(view, /const addAgent = \(agent: AgentInfo\)[\s\S]*?addAgentToMembers\(members\.value, agent\)/)
    // 已加入：卡不可拖（draggable=false）且不再渲染加号，改显「已加入」徽标
    assert.match(view, /:draggable="!isAdded\(agent\.id\)"/)
    assert.match(view, /v-if="isAdded\(agent\.id\)"[^>]*>[\s\S]{0,120}groupAgentAdded/)
})

test('member cards are simple: avatar, name, badges, click opens the edit modal', () => {
    // 卡片只做展示（AgentGroupManage 成员卡同款形态）：头像/名字/徽标/动作行
    assert.match(view, /<AgentAvatar/)
    assert.match(view, /v-if="index === 0"[^>]*>[\s\S]{0,80}groupOwnerBadge/)
    assert.match(view, /sidebar\.groupInlineBadge/)
    assert.match(view, /groupUnnamedMember/)
    // 点击卡片主体 → 弹窗编辑（人类交互：先看简卡，要改再进弹窗）
    assert.match(view, /@click="openEdit\(member\)"/)
    // 行内动作保留：记忆/设为群主/移除（@click.stop 防止冒泡开弹窗）
    assert.match(view, /makeMemberOwner\(members\.value, rowId\)/)
    assert.match(view, /removeDraftMember\(members\.value, rowId\)/)
    assert.match(view, /:disabled="members\.length === 1"/)
    // 编辑弹窗：modal modal-open + TeamMemberFields + 取消/保存
    assert.match(view, /v-if="editFormOpen" class="modal modal-open/)
    assert.match(view, /<TeamMemberFields :member="editDraft"/)
    assert.match(view, /sidebar\.cancel/)
    assert.match(view, /common\.save/)
    // 卡片本体不再内联表单字段面
    assert.doesNotMatch(view, /editingMemberId/)
})

test('submission projects inline sources through buildInlineSource (no mounted-component dependency)', () => {
    // 弹窗关闭即卸载 TeamMemberFields——提交投影不得依赖组件实例；
    // agent 型直投影引用，inline 型经纯函数核 buildInlineSource（hub 全集用共享加载器）
    assert.match(view, /\{ type: 'agent' as const, agentId: member\.agentId \}/)
    assert.match(view, /buildInlineSource\(/)
    assert.match(view, /loadHubToolsOnce\(\)/)
    assert.match(view, /loadHubSkillsOnce\(\)/)
    assert.doesNotMatch(view, /projectSource/)
    assert.doesNotMatch(view, /memberRefs/)
})

test('creation validates duplicates, prevents reentry, preserves hub defaults and replaces the route', () => {
    assert.match(view, /if \(creating\.value \|\| !valid\.value\) return/)
    assert.match(view, /createDisabledReason\.value === ''/, 'valid 由禁用原因派生（单一真相源）')
    assert.match(view, /if \(duplicateAgents\.value\) return t\('sidebar\.groupDuplicateAgent'\)/)
    assert.match(view, /buildInlineSource\(member, hubTools, hubSkills\)/)
    // hub 全集按需加载：仅 inline 成员处于 custom 模式才拉清单（首建群时 hub 不存在，无条件门控会拦死第一个群）
    assert.match(view, /needTools = members\.value\.some\(m => m\.type === 'inline' && m\.toolsMode === 'custom'\)/)
    assert.match(view, /needSkills = members\.value\.some\(m => m\.type === 'inline' && m\.skillsMode === 'custom'\)/)
    // 真正需要清单而加载失败时不得提交（差集会坍缩成全放行）：toast + 保留草稿
    assert.match(view, /if \(\(tools && !tools\.ok\) \|\| \(skills && !skills\.ok\)\) \{\s*toast\.error\([\s\S]{0,160}return/)

    assert.match(view, /agent\.id !== HUB_AGENT_ID/, 'Agent 库过滤 hub 自身')
    assert.match(view, /await sessionsState\.createTeamGroup\(/)
    assert.match(view, /await router\.replace\(/)
    assert.match(view, /hubModel\.value\.indexOf\('\/'\)/)
    assert.doesNotMatch(view, /hubModel\.value\.lastIndexOf\('/)
    assert.match(view, /catch \(error\)/)
    assert.match(view, /finally \{\s*creating\.value = false\s*\}/)
})

test('workbench is stacked by default, two-column on wide screens, and fully translated', () => {
    assert.match(view, /flex-col gap-6 lg:flex-row/)
    assert.match(view, /order-2[^"]*lg:order-1[^"]*lg:w-96/, '宽屏 Agent 库在左、固定宽栏（AgentsView 侧栏同构 w-96）')
    assert.match(view, /order-1[^"]*flex-1[^"]*lg:order-2/, '宽屏成员区在右、占满剩余')
    // Agent 列表行：AgentSidebar 同款（border-b 分隔行，非卡片网格）
    assert.match(view, /group-last:border-none/)
    assert.match(view, /font-bold text-\[15px\] text-base-content truncate/)
    const zh = read('src/i18n/zh.ts')
    const en = read('src/i18n/en.ts')
    const keys = [
        'groupNameDefault', 'groupAgentsSection', 'groupAgentSearch',
        'groupAgentAdded', 'groupAddAgent',
        'groupSetOwner', 'groupCustomMember', 'groupMoreSettings', 'groupUnnamedMember', 'groupOwnerEmptyHint', 'groupDefaultOwnerName',
        'groupDuplicateAgent', 'groupNoAgents',
    ]
    for (const key of keys) {
        assert.ok(zh.includes(`${key}:`), `zh ${key}`)
        assert.ok(en.includes(`${key}:`), `en ${key}`)
    }
})

test('agent library excludes hub consistently: badge denominator and empty state use the selectable list', () => {
    // filteredAgents 已排除 hub，但徽标分母/空态此前仍读 agentsList：存在 hub 时显示 3/4、
    // 仅有 hub 时误显「无搜索结果」而非「暂无智能体」
    assert.match(view, /const selectableAgents = computed\(\(\) => agentsState\.agentsList\.filter\(agent => agent\.id !== HUB_AGENT_ID\)\)/)
    assert.match(view, /const selectable = selectableAgents\.value/)
    assert.match(view, /\{\{ filteredAgents\.length \}\}\/\{\{ selectableAgents\.length \}\}/)
    assert.match(view, /v-else-if="selectableAgents\.length === 0"/)
    assert.doesNotMatch(view, /\{\{ filteredAgents\.length \}\}\/\{\{ agentsState\.agentsList\.length \}\}/)
})

test('onMounted does not leak an unhandled rejection from loadModels', () => {
    // loadModels 失败会重新抛出（useModelsState）；未 catch 的浮动 Promise = Unhandled Rejection
    assert.match(view, /void modelsState\.loadModels\(\)\.catch\(\(\) => \{\s*\}\)/)
})

test('drag enter/over/leave only accept agent-drags (custom MIME) and reset state on the source row dragend', () => {
    assert.match(view, /const isAgentDrag = \(event: DragEvent\): boolean =>/)
    assert.match(view, /Array\.from\(event\.dataTransfer\?\.types \?\? \[\]\)\.includes\(AGENT_DRAG_TYPE\)/)
    const enter = view.match(/const onAgentDragEnter = \(event: DragEvent\) => \{[\s\S]*?\n\}/)?.[0]
    assert.ok(enter, 'onAgentDragEnter 应接收 event')
    assert.match(enter, /if \(!isAgentDrag\(event\)\) return\s+event\.preventDefault\(\)/)
    const over = view.match(/const onAgentDragOver = \(event: DragEvent\) => \{[\s\S]*?\n\}/)?.[0]
    assert.ok(over, 'onAgentDragOver 应接收 event')
    assert.match(over, /if \(!isAgentDrag\(event\)\) return\s+event\.preventDefault\(\)\s+if \(event\.dataTransfer\) event\.dataTransfer\.dropEffect = 'copy'/)
    const leave = view.match(/const onAgentDragLeave = \(event: DragEvent\) => \{[\s\S]*?\n\}/)?.[0]
    assert.ok(leave, 'onAgentDragLeave 应接收 event')
    assert.match(leave, /if \(!isAgentDrag\(event\)\) return/)
    assert.match(view, /@dragenter="onAgentDragEnter\(\$event\)"/)
    assert.match(view, /@dragover="onAgentDragOver\(\$event\)"/)
    assert.doesNotMatch(view, /@dragenter\.prevent=|@dragover\.prevent=/, '非 agent 拖拽不得无条件 preventDefault 显示复制光标')
    assert.match(view, /@dragleave="onAgentDragLeave\(\$event\)"/)
    assert.match(view, /@dragstart="onAgentDragStart\(\$event, agent\)" @dragend="onAgentDragEnd"/)
    assert.match(view, /const onAgentDragEnd = \(\) => \{\s*dragDepth = 0\s*dragActive\.value = false/)
})
