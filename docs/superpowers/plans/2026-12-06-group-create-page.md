# 新建群聊组队页面 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 将建群弹窗替换为 `/groups/new` 双栏组队页面，自动准备群主，以 Agent 拖拽/点击和成员卡片完成建群。

**Architecture:** 新增 `GroupCreateView` 承载页面、原生 HTML5 拖放和现有建群提交链；将成员顺序与去重规则放进零依赖工具以便行为测试。路由与侧栏只负责导航，成员高级字段和 hub 默认值继续复用现有组件及投影逻辑。

**Tech Stack:** Vue 3、TypeScript、Vue Router、Pinia、Tailwind CSS/daisyUI、vue-i18n、node:test。

**Spec:** `docs/superpowers/specs/2026-12-06-group-create-page-design.md`

## Global Constraints

- 不修改服务端接口；创建仍调用 `createTeamGroup`，群主仍是 `members[0]`。
- 不新增拖拽依赖；触摸端以点击添加为替代，不做自定义触摸拖拽。
- 复用 `TeamMemberFields`、`AgentAvatar`、`ModelSelectMenuContent` 和 `useFloatingMenu`，不复制高级字段实现。
- 中英文 i18n 同步；页面不能出现 `modal modal-open`，创建成功后 `router.replace` 到群壳会话。
- 未经用户允许不提交 git；每个任务以测试和类型检查作为完成门槛。
- 验证命令：相关测试单跑、`npm test`、`npm run build`。

## Review Focus

1. **Agent 异步加载与用户操作竞态**：加载返回不能覆盖已添加的自定义成员；Task 2 用“仅空成员数组自动播种”的源码断言和实际页面检查固定。
2. **编辑后产生重复 Agent 引用**：即使拖拽已去重，高级编辑仍可能重复；Task 1 测 `hasDuplicateAgentMembers`，Task 2 将其接入创建校验。
3. **无效/未知 drag payload**：空数据或不存在的 Agent id 必须无操作；Task 2 测 drop 处理器先从当前 `agentsList` 查 id 并复用去重入口。
4. **首次建群模型 id 含 `/`**：继续按首个 `/` 拆 provider/model，不能回归为 `lastIndexOf`；沿用并迁移现有 hubDefaults 测试到 Task 2。
5. **创建失败/重复点击**：失败保留草稿且不导航，请求中禁止再次提交；Task 2 断言 `creating` 守卫、错误留在 `catch/finally` 路径以及 `replace` 只在成功后执行。

---

### Task 1: 群草稿成员规则

**Files:**
- Create: `src/utils/team-group-draft.ts`
- Create: `tests/team-group-draft.test.ts`

**Interfaces:**
- Consumes: `AgentInfo`、`TeamMemberRow`、`newTeamMemberRow()`。
- Produces:
  - `memberFromAgent(agent: Pick<AgentInfo, 'id' | 'name'>): TeamMemberRow`
  - ~~`defaultOwnerMember`~~（已纠正移除：默认群主不得自动选 Agent——与旧向导同源，首位成员初始为空白 inline 行，由用户填写或切 agent 引用）
  - `addAgentToMembers(members: TeamMemberRow[], agent: Pick<AgentInfo, 'id' | 'name'>): TeamMemberRow[]`
  - `makeMemberOwner(members: TeamMemberRow[], rowId: number): TeamMemberRow[]`
  - `removeDraftMember(members: TeamMemberRow[], rowId: number): TeamMemberRow[]`
  - `hasDuplicateAgentMembers(members: TeamMemberRow[]): boolean`

- [ ] **Step 1: 写失败行为测试**

使用两个 Agent（`a/A`、`b/B`）和手工 inline 行覆盖：
- 默认群主优先 `preferredAgentId='b'`；偏好 id 不存在时退回 `a`；空列表返回 `null`。
- `memberFromAgent(a)` 生成 `type='agent'`、`agentId='a'`、`name='A'`、有效 `_rowId`。
- 添加 `a` 后再添加 `a`，数组仍只有一项且重复调用返回原数组；添加 `b` 则追加。
- 将第二项设为群主后顺序为 `b,a`；对未知 rowId 或已在首位的成员返回原数组。
- 移除群主后原第二项成为首项；单成员数组拒绝移除并返回原数组。
- 两个指向同一 agent id 的行被 `hasDuplicateAgentMembers` 检出；两个 inline 行不算重复。

- [ ] **Step 2: 跑测试确认失败**

Run: `node --experimental-strip-types --test tests/team-group-draft.test.ts`
Expected: FAIL，原因是 `src/utils/team-group-draft.ts` 尚不存在。

- [ ] **Step 3: 实现最小纯函数**

`memberFromAgent` 以 `newTeamMemberRow()` 为基础覆盖 `type/agentId/name`，名称空时回退 agent id。添加前按 `type==='agent' && agentId` 去重；设为群主用目标行置首；移除在 `members.length <= 1` 时无操作。除无操作分支外返回新数组，不修改入参数组。

- [ ] **Step 4: 跑测试与类型检查确认通过**

Run: `node --experimental-strip-types --test tests/team-group-draft.test.ts && npm run tcs`
Expected: 测试 PASS，类型检查无错误。

### Task 2: GroupCreateView 组队工作台

**Files:**
- Create: `src/views/GroupCreateView.vue`
- Modify: `src/i18n/zh.ts`、`src/i18n/en.ts`
- Create: `tests/group-create-page.test.ts`
- Modify: `tests/team-chat-features.test.ts`（旧 Wizard 的结构断言迁到新 View）

**Interfaces:**
- Consumes: Task 1 全部函数；现有 `useAgentsState().agentsList/loadAgents`、`TeamMemberFields.projectSource()`、`teamMemberValid`、`createTeamGroup()`。
- Produces: 可由 Task 3 路由直接挂载的默认 Vue 页面组件；无对外 props/emits。

- [ ] **Step 1: 写失败页面结构测试**

`tests/group-create-page.test.ts` 读取 View 与双语 i18n，断言：
- `ViewHeader` 返回头、预填 `groupNameDefault`；首位成员（群主）为空白 inline 行（`newTeamMemberRow()`），初始展开设置引导填写，绝不自动播种 Agent。
- 完整 Agent 库由 `agentsList` 派生，搜索同时匹配 `name/description/id`；已加入项仍渲染，只切换“已加入”状态和 disabled。
- Agent 卡有 `draggable`、`dragstart`、`dragenter/dragover/dragleave/drop` 与 + 点击入口；二者都落到同一个 `addAgent`，drop 从当前列表按 id 找 Agent。
- 成员卡含 `AgentAvatar`、群主徽标、记忆开关、设群主、移除和高级编辑；移除与设群主调用 Task 1 函数。
- 创建 `valid` 同时检查组名、`teamMemberValid` 与 `!hasDuplicateAgentMembers`；`submit` 有 `creating` 守卫、逐成员投影、hubDefaults、`await createTeamGroup` 和成功后的 `router.replace`。
- 页面为默认上下布局、宽屏双栏，不含 `modal modal-open`；中文/英文新增 key 均存在。

- [ ] **Step 2: 跑测试确认失败**

Run: `node --experimental-strip-types --test tests/group-create-page.test.ts`
Expected: FAIL，原因是 `GroupCreateView.vue` 与新 i18n key 尚不存在。

- [ ] **Step 3: 实现页面状态和创建链**

建立 `groupName/members/agentQuery/creating/moreOpen/editingMemberId`。已有 Agent 时同步准备默认群主，否则挂载加载后仅在成员仍为空时准备；预填本地化“新群聊”。
实现统一 `addAgent`、设群主、移除、自定义 inline 成员与按 `_rowId` 管理的字段组件 ref。`valid` 执行名称、成员、Agent 去重校验。`submit` 先投影展开成员的 `projectSource()`，保留未展开 agent 行的原始引用；保留旧向导首个 `/` 的 hubDefaults 拆分与条件携带规则，创建中防重入，失败只记录并 toast，成功用群壳 session id 替换路由。

- [ ] **Step 4: 实现卡片、原生拖放与响应式模板**

页面顶部放返回、群名、更多设置和创建按钮。宽屏左列展示搜索后的全部 Agent，右列为成员卡与拖放区；窄屏成员区在前、Agent 库在后。使用 `application/x-seedcode-agent-id` 并补 `text/plain`，drop 对空/未知 id 无操作，拖入时明确高亮。Agent 卡已加入后原位禁用 +，成员卡至少保留一项；高级成员表单在页面内展开，公告/hub 默认项在更多设置中。

- [ ] **Step 5: 添加中英文案并迁移旧测试**

在 `sidebar` 命名空间新增并双侧翻译：`groupNameDefault`、`groupAgentsSection`、`groupAgentSearch`、`groupAgentDragHint`、`groupAgentAdded`、`groupAddAgent`、`groupDropHint`、`groupDropActive`、`groupSetOwner`、`groupCustomMember`、`groupMemberSettings`、`groupMoreSettings`、`groupDuplicateAgent`、`groupNoAgents`。复用已有 `newGroupChat/createGroup/groupMembersSection/owner/removeMember/bulletin` 等 key。
将 `team-chat-features.test.ts` 中旧 `TeamGroupWizard.vue` 的读取与断言改到 `GroupCreateView.vue`；保留字段复用、hubDefaults 和 payload 行为锚，删除旧弹窗标题/关闭按钮/卡片壳等不再适用的外观断言。

- [ ] **Step 6: 跑相关测试与类型检查确认通过**

Run: `node --experimental-strip-types --test tests/team-group-draft.test.ts tests/group-create-page.test.ts tests/team-chat-features.test.ts && npm run tcs`
Expected: 全部 PASS，类型检查无错误。

### Task 3: 路由与侧栏入口替换

**Files:**
- Modify: `src/router/index.ts`
- Modify: `src/utils/route-helpers.ts`
- Modify: `src/components/AppSidebar.vue`
- Delete: `src/components/chat/TeamGroupWizard.vue`
- Modify: `tests/sidebar-group-new-chat.test.ts`
- Modify: `tests/group-create-page.test.ts`

**Interfaces:**
- Consumes: Task 2 的 `GroupCreateView`。
- Produces: `NEW_GROUP_PATH = '/groups/new'`、`NEW_GROUP_ROUTE_NAME = 'new-group'`；侧栏 `createNewGroup()` 导航入口。

- [ ] **Step 1: 写失败路由与入口测试**

断言 route-helpers 导出上述常量，router 以该 path/name 注册 `GroupCreateView` 并携带 `meta.subpage=true`。扩展 `sidebar-group-new-chat.test.ts`：顶部新建群聊按钮调用 `createNewGroup`，函数 `await router.push({ name: NEW_GROUP_ROUTE_NAME })` 并关闭移动抽屉；AppSidebar 不再 import/mount `TeamGroupWizard`，不再有建群 modal 状态。

- [ ] **Step 2: 跑测试确认失败**

Run: `node --experimental-strip-types --test tests/sidebar-group-new-chat.test.ts tests/group-create-page.test.ts`
Expected: 新路由/导航断言 FAIL。

- [ ] **Step 3: 接线路由并删除旧弹窗**

在 route-helpers 与 router 增加新页面，AppSidebar 将 `showGroupWizard=true` 替换为 `createNewGroup` 导航，移除旧 import、状态和模板挂载，删除 `TeamGroupWizard.vue`。普通新对话按钮及 Agent 分组 + 的 `?agent=` 行为保持不变。

- [ ] **Step 4: 跑相关测试与全量回归**

Run: `node --experimental-strip-types --test tests/sidebar-group-new-chat.test.ts tests/group-create-page.test.ts tests/team-chat-features.test.ts && npm test && npm run tcs`
Expected: 全部 PASS，无残留旧 Wizard 文件读取或类型引用。

### Task 4: 构建与实际交互验收

**Files:**
- 仅修改验证发现的问题及其对应测试，不预设新文件。

**Interfaces:**
- Consumes: Tasks 1–3 的完整页面。

- [ ] **Step 1: 运行生产构建**

Run: `npm run build`
Expected: `vue-tsc`、`tsc` 与 Vite build 全部成功。

- [ ] **Step 2: 启动页面并做桌面/窄屏验收**

Run: `npm run dev -- --port 5173`，使用可用浏览器自动化工具打开 `/groups/new`。
在约 1440px 检查双栏、默认群主、搜索、拖拽、点击、去重、设群主/移除和高级展开；在约 390px 检查上下布局及无需拖拽完成添加。若后端可用，再验证成功进入群聊与失败保留草稿；若不可用，明确记录未实测项，不能声称通过。

- [ ] **Step 3: 修复发现的问题并最终复核**

每个回归先补失败测试，再做最小修复并重跑该测试；最终执行 `npm test && npm run build`，检查 `git status --short` 与 `git diff --check`，不提交 git。

## Self-Review

- Spec 覆盖：默认群主/群名、完整 Agent 库、拖拽与点击、成员卡、群主规则、自定义成员、更多设置、移动端、成功导航与失败保留均有任务和测试。
- 类型一致：Task 1 的 `_rowId: number` 与 `TeamMemberRow` 一致；Task 2/3 的组件、常量和路由名称一致。
- Review Focus 五项均落到 Task 1/2 的测试或 Task 4 的实际检查，无未归属风险。
- 任务比例：仅锁定跨文件接口、行为断言与项目特有约束，不包含组件实现转录。
