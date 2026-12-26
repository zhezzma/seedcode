# 开发与验收约定

## 基本规则

- 先读相关源码、现有测试及文档；复用已有模块和约定，不为一次修改复制整套实现。
- 不污染正式数据目录，不擅自重启真实服务、修改真实凭据、调用付费模型、安装扩展或覆盖用户工作区。开发测试必须使用独立的临时 DATA_DIR、工作区、端口和测试账号/凭据；只停止、清理本次测试启动及创建的资源。
- 不在代码、测试、报告、截图、日志或提交中保存真实密钥、令牌和用户数据。外部模型与外部网络默认不用；需要真实供应商或实机时先明确范围。
- 不覆盖其他会话的未提交修改；用 Git 确认本次范围。

## 代码规范

- 修改前完整阅读相关文件、SDK/依赖实际类型和同类实现；优先复用已有 Pi 原生能力、宿主契约及工具，不另建重复执行器、状态机或跨扩展私有依赖。
- 用明确类型和带判别字段的联合类型表达状态、事件和结果，减少 `any`、无依据的强制转换和内部重复形状检查。只在外部输入、HTTP、文件、持久化数据及第三方接口等信任边界做必要的运行时校验；已有版本化格式按实际契约处理。
- 按职责与状态所有权组织代码，而非按行数机械拆分；保持入口和 facade 稳定，函数职责清晰，注释解释非显然的原因或约束，避免无意义的单行 helper、重复实现及未要求的兼容分支。不得擅自删除有意保留的功能。
- 热路径优先身份或字段比较，不为比较而序列化整份对象；缓存、索引、动态加载等优化应有实际测量或回归依据，保留 Vue 按需加载及必要的序列化边界。
- 依赖与锁文件按代码审查。维持 Pi 相关依赖及 SDK 版本一致，新直接依赖优先固定版本；升级前核实 API、变更和安全风险，禁止为消除类型/测试错误而盲目降级、忽略校验或扩大无关升级。未知安装脚本先审查，不自动运行。
- 只修改和暂存本次授权的明确路径；提交前检查 Git 状态、diff 与 `git diff --check`，不得用全量暂存、强制重置、清理、stash 或跳过检查来覆盖其他会话的工作。

- 依赖按所有权单向流动：入口/装配层依赖业务层，业务层依赖基础类型、协议和公共工具；基础层不得反向导入上层实现。跨层需要行为时，通过已有接口、显式注入或事件传递，不反向引用上层单例。
- 禁止循环依赖，包括通过字面动态 `import()` 或 barrel re-export 形成的运行时环。类型引用也遵守层级；共享领域类型由其所有者定义，不能为了复用类型反向引入业务模块。动态导入只用于真实的按需加载，不用于绕过依赖检查。
- 共享模块只有在职责独立且复用成立时才下沉，不把业务逻辑堆进 `shared`/`utils`；数据、注册表、缓存和状态机只有一个所有者。避免把同一个状态存放在多层再同步，也不为消除告警而添加无意义转发层。
- 三仓库的生产代码不得直接导入相邻仓库源码。SeedAgent 提供公共 SDK 与 HTTP/WS 契约；Hub 扩展只依赖 SDK 及自身/公共模块，禁止私有互引和 shared 反向导入扩展；SeedCode 通过公开服务与扩展 UI 契约通信。SDK 同步与隔离 E2E 是明确的构建/测试依赖，不是运行时依赖。
- 客户端：视图/组件依赖 composables、store、扩展公共契约；基础 `types`、`utils`、配置与 locale 不得反向依赖视图/组件或业务 composable。纯领域类型和公共 DOM 能力由基础模块维护，扩展注册表不拥有全局设置的副本。

## 修改后的验收顺序

1. 先跑相关回归测试和类型检查，再跑本仓库全量测试。修复失败，不能将未跑/被跳过的检查写成通过。
2. 涉及跨层功能、API、会话、扩展、文件、权限、同步或 UI 时，到 SeedCode 仓库执行可重复的真实浏览器 E2E。使用实际前端和实际 SeedAgent 后端，不以接口 mock、源码断言或单元测试冒充端到端测试。
3. UI 变更检查桌面和移动端路径、宽度、滚动、返回、关闭、状态与错误提示；查看截图，不交付明显溢出或半成品。涉及 Windows/Android 原生行为时，还须构建对应真实客户端并进行实机验证；浏览器手机尺寸只是移动 Web 布局测试，不代表 APK 真机通过。
4. 修复后重新跑受到影响的测试；重大改动使用独立子代理审核，处理阻塞与高风险问题后复验。
5. 向用户汇报改了什么、功能测试通过什么、未验证什么；仅在用户明确授权后提交和推送。先测试、再审核、最后提交推广，禁止先推送再验证。

如果修改影响一个未被 E2E 覆盖的真实用户流程，优先在现有 E2E 套件补充测试，而不是每次另写一次性脚本。

## 仓库命令

- 统一检查：`npm run check`（Vue、E2E 测试类型检查及完整单元/契约测试）。代码修改完成后、提交前运行；不代替真实客户端 E2E、构建或原生验证。现有项目没有统一 formatter/linter，先维护当前文件风格，不批量改写或关闭已有规则。
- 客户端类型：`npm run tcs`
- 客户端全量：`npm test`
- 真实客户端端到端：`npm run test:e2e`；仅桌面 `npm run test:e2e -- --project=desktop`，仅移动布局 `npm run test:e2e -- --project=mobile`。具体覆盖、依赖、报告位置见 [e2e/README.md](e2e/README.md)。测试自动构建当前前端和需要的官方扩展、启动隔离服务、使用本地确定性测试模型，不调用真实供应商。
- 真实 Windows 构建：`powershell -ExecutionPolicy Bypass -File scripts/package-desktop.ps1 -SkipDeploy`（先构建，部署/重启按用户授权且确认服务空闲）。
- 真实 Android 构建：`powershell -ExecutionPolicy Bypass -File scripts/build_android.ps1`。

## 本机 PC 开发热更新（Windows）

**先理解：热更新不是改源码、不是只跑 npm build，而是把本次构建产物更新到实际运行的本机 SeedCode，验证入口/服务和功能。** 此处仅指 zhepama-PC 上的 Windows 本机，不是远程 Linux，不是安卓发布，不是另起 dev 服务。三仓源码：`D:\Workspace\seedcode`、`D:\Workspace\seedagent`、`D:\Workspace\seedagent-hub`。正式本机实际从 `D:\Applications\seedcode\seedcode.exe` 启动，Node 内置服务及前端在 `D:\Applications\seedcode\resources\seedagent`，已安装扩展在 `D:\Applications\seedcode\data\extensions\<id>`；它们都不是源码仓的 dist。

### 第一步：按本次实际改动选择唯一正确路线

| 本次改动 | PC 实际热更新路线 | 是否重启 |
|---|---|---|
| 仅 SeedCode Vue/TS/CSS 前端，不涉及 host/协议 | SeedCode `npm run build` → dist 覆盖 `resources\seedagent\web`，先资源后 index（详见 SeedCode AGENTS.md） | 通常只刷新 WebView |
| SeedAgent 宿主后端，或 SeedAgent + SeedCode 同时改/API协议变更 | **到 SeedCode 仓执行 `npm run host:update`**，不是 SeedAgent 仓单独 build 或拷贝 dist | **自动重启 SeedCode 与内置 Node**，不重编 Windows EXE |
| Hub 已安装扩展，仅改 UI 静态产物且 manifest 未改 | Hub 指定扩展构建 → 仅覆盖该扩展的 `ui\` 产物 → 重新进入/刷新扩展页 | 通常不重启，必要时当前实例重启 |
| Hub 已安装扩展的 Node 逻辑、工具声明、package/manifest 等 | Hub 指定扩展构建 → 仅覆盖该扩展安装目录 → `restart-desktop.ps1` | 重启，不重构建宿主或EXE |
| Windows Rust/Tauri 原生代码或配置 | SeedCode 完整 `scripts/package-desktop.ps1`（先 `-SkipDeploy` 验证，授权后再部署） | 完整编译/重启 |
| Android 原生 App 自身的内嵌 Vue 前端或原生能力改动 | PC更新结束后到 SeedCode 仓运行 `scripts/build_android.ps1`（默认 release） | 重新构建 APK；不自动安装手机 |

只改服务端/由服务器提供的扩展视图，不需要重打 Android。浏览器/隧道 Web 由 PC 的 `resources\seedagent\web` 提供，更新该份 Web 不会自动更新安装在手机的 Android App 自带前端。改公共 SDK 按 SDK 使用方涉及范围分别同步、构建、测试；不要无关全量构建。**示例：本次历史消息内联附件编辑同时改SeedAgent与SeedCode新API，此时执行宿主热更新，然后需要新Android APK，不是仅刷新前端。**

### 第二步：确认真实实例及可重启状态

- 明确用户已经说“开始热更新/本机部署”即授权本次 Windows 本机操作，不需要再反复问同一授权；仅改源码或测试的请求不推断部署许可。远程发布、Git提交/推送、手机安装仍分别授权。
- 先核查实际 `seedcode.exe` 和它启动的 bundled `node.exe`（路径必须在上述安装目录），查该 Node PID 的实际监听端口（`Get-NetTCPConnection -State Listen -OwningProcess <PID>`）；端口通常18789，可能18789–18798，默认不用LAN或远程服务。查实际 `http://127.0.0.1:<port>/api/health`，确认 `status=ok` 并**查看 `activeStreams` 是否为空**，必要时查看当前实际执行的子进程、相关后台任务及其他构建。不要把健康=ok当作空闲；也不要一看到某个node就kill。
- 有真实进行中的会话（例如health显示 `tools:1`）、相关后台任务或构建，则等待该任务结束；未明确授权中止不主动杀它。当前必须准备构建而实际服务忙碌时，可以在无真实 debug/staging 占用的前提下进行下面明确的 `-StageOnly`，但绝不替换运行目录或重启。正在运行的 debug 实例也需要确认，因为脚本会停止 debug 路径内的残留进程。用户授权热更新不意味着授权丢掉正在执行的任务。
- 本机数据目录、配置、凭据、会话、`extension-data`、安装状态与远程 Linux 不属于热更新覆盖目标；自动化测试另用隔离数据、工作区和端口。用户的 `data\sync-from-remote.ps1` 是正常启动同步钩子，不是热更新命令，**不要手动执行**，不改变同步/加密配置。正常重启可能触发它，尤其会同步 GYJClient skills 等；有本轮授权本地技能/文档修改时先对相关文件做精确快照与SHA、待启动钩子完成后验证；若被覆盖，仅恢复本轮已授权且明确的文件，不恢复或覆盖其他数据。

### 宿主热更新：最常用的正确命令（服务端或前后端）

如果从 Codex/ChatGPT/独立终端等**外部 PowerShell**执行、本机实际空闲：

```powershell
Set-Location 'D:\Workspace\seedcode'
npm run host:update
if ($LASTEXITCODE -ne 0) { throw 'Host hot update failed' }
```

`host:update` = `powershell -ExecutionPolicy Bypass -File scripts/package-desktop.ps1 -HostUpdateServer`。脚本真实流程：强制重新构建相邻 SeedAgent、运行 `build-desktop.mjs` 装配 `seedserver.mjs` 和生产依赖、tcs+Vite 直接生成 staging 的 web → 校验 `D:\Workspace\seedcode\src-tauri\resources\seedagent` 完整 → 结束指定安装目录内的 SeedCode/Node → 仅镜像 staging 到 `D:\Applications\seedcode\resources\seedagent` → 自动启动新实例。**不会走Tauri/Rust编译；不能只把后端 dist 复制过去；staging的web不是源码仓dist。** 不另手动启动第二个 node.exe 使用正式数据。

**若 AI 在 SeedCode 自己发起的会话内**，直接跑上面的部署会杀掉本会话；必须使用已安装的独立WMI worker：

```powershell
& 'D:\Applications\seedcode\data\run-package-desktop.ps1' -PackageArgs @('-HostUpdateServer')
```

worker独立于旧SeedCode进程，当前会话断线是预期；不要再次启动第二个worker。此包装器将本轮日志写入 `D:\Applications\seedcode\data\logs\package-desktop.log`，等待本次（不是历史）的末行 `=== DONE exit=0 ===` 后继续验证；外部直接 `npm run host:update` 则看本命令退出码与输出，不把旧worker日志当本次成功。

**仅允许忙碌时先构建准备、不部署的情形**（确认无相关debug实例、staging或其他构建占用）：

```powershell
Set-Location 'D:\Workspace\seedcode'
powershell -ExecutionPolicy Bypass -File scripts/package-desktop.ps1 -StageOnly
```

`-StageOnly` 于校验staging后退出，不会替换正式安装或重启。成功后记录本次真实构建输入与 staging 的 seedserver.mjs/web/index.html SHA，**仅当之后已确认空闲且本轮实际构建输入和staging未变时**，可从外部直接运行 `powershell -ExecutionPolicy Bypass -File scripts/package-desktop.ps1 -HostUpdateServer -SkipStage`；否则重新走标准host:update。若在SeedCode自身会话内，则用WMI包装器传 `@('-HostUpdateServer','-SkipStage')`。不要用旧stage、不把 `-StageOnly` 叫成已更新；不同时传StageOnly/SkipStage，不混用HostUpdateServer和SkipDeploy/Installers。本机空闲直接走一条host:update即可。

**完成判定**：命令/worker本次成功、旧实例已退出且由实际安装路径启动新PID（服务实际port重新探测）、`/api/health` status ok、staging与部署目录的 `seedserver.mjs` 和 `web\index.html`及关键静态产物SHA相同、桌面/隧道实际刷新并验证本次功能。正常钩子可能晚于健康接口结束，涉及本地技能文件仍要完成上述SHA确认。任何一步失败报告失败，不说“热更新好了”。

仅重启、不构建：`& 'D:\Applications\seedcode\data\restart-desktop.ps1'`，对应本次 `data\logs\restart-desktop.log` 的 `=== DONE exit=0 ===` 和新PID/实际health；不是宿主代码更新的替代。

### 只有 SeedCode 前端变更：不用宿主重启的静态热更新

```powershell
Set-Location 'D:\Workspace\seedcode'
npm run build
if ($LASTEXITCODE -ne 0) { throw 'Frontend build failed' }
$src = 'D:\Workspace\seedcode\dist'
$dst = 'D:\Applications\seedcode\resources\seedagent\web'
if (!(Test-Path "$src\index.html") -or !(Test-Path "$dst\index.html")) { throw 'Incorrect frontend paths' }
robocopy $src $dst /E /XF index.html
if ($LASTEXITCODE -ge 8) { throw 'Frontend static copy failed' }
$tmp = Join-Path $dst ("index.html.hot-" + [guid]::NewGuid().ToString("N"))
$backup = "$tmp.bak"
Copy-Item -LiteralPath "$src\index.html" -Destination $tmp
[System.IO.File]::Replace($tmp, "$dst\index.html", $backup)
if ((Get-FileHash -LiteralPath "$src\index.html").Hash -ne (Get-FileHash -LiteralPath "$dst\index.html").Hash) { throw 'Index mismatch' }
Remove-Item -LiteralPath $backup
```

先复制新的 hashed chunks、图片等，最后替换入口并保留旧chunk，避免已有页面加载失败。检查本次 index 与关键chunk hash，重新加载桌面 WebView / 隧道Web 并实测。不需要重启内置Node或重编EXE。如果本轮改了请求/响应协议、宿主代码或新增依赖到后端，回到**宿主热更新**路线，不能仅覆盖web。独立开发 Vite 仍可用 `npm run dev -- --host 127.0.0.1`（通常18081，连接隔离后端），不等于正式本机已更新。

### Android 打包及真正的原生桌面变更

用户明确要求安卓打包，且本机热更新同时要求时，两者**串行**（共享前端产物，PC实际替换/重启和health验证之后再开始安卓）：

```powershell
Set-Location 'D:\Workspace\seedcode'
powershell -ExecutionPolicy Bypass -File scripts/build_android.ps1
if ($LASTEXITCODE -ne 0) { throw 'Android release build failed' }
$apk = 'D:\Workspace\seedcode\dist-android\app-release-signed.apk'
if (!(Test-Path -LiteralPath $apk)) { throw 'APK missing' }
Get-Item -LiteralPath $apk | Select-Object FullName,Length,LastWriteTime
Get-FileHash -LiteralPath $apk -Algorithm SHA256
```

默认使用现有release签名流程及已配置凭据，禁止输出/代填口令。脚本本次退出0且确认文件时间/签名（SDK apksigner verify）和APK版本、大小/hash；旧APK存在不算本次打包成功。明确要求Debug时加 `-Debug`，产物为 `dist-android\app-debug.apk`；不把Debug当正式发布包。打APK不等于装手机或真机验收，后者另外授权/验证。单改宿主/扩展后端且手机前端协议不变时不要求重打。

Windows原生变更才需要完整 `powershell -ExecutionPolicy Bypass -File scripts/package-desktop.ps1 -SkipDeploy` 构建验证；实际应用热更新通常不需要它。授权正式全包部署时用 `scripts/package-desktop.ps1`（从自身会话发起则WMI包装器不传host参数），仍遵守空闲和发布验证。

### Hub与SDK
Hub只改扩展按 `D:\Workspace\seedagent-hub\AGENTS.md` 的A/B路线，宿主热更新不会自动覆盖 `data\extensions`。公共SDK变更按SeedAgent与Hub实际使用方同步构建，不动用户源配置或数据。

**本机实证（2026-12-26）**：真实健康接口发现用户 `activeStreams` 仍在执行 AGY 工具，没有强杀；无debug/staging占用，`-StageOnly` 先编译两仓并装配，待实际空闲后检查同一最新stage SHA和源指纹，`-HostUpdateServer -SkipStage` 成功仅替换内置资源、重启新实例。实际服务健康且部署 server/web SHA与stage完全相同、EXE SHA未变；正常启动同步完成后本轮12份技能Markdown SHA全部不变。这是上述命令的真实验证，不意味着可以不查当前实例/端口/忙碌状态；不要重复构建或拿旧日志/旧产物冒充新更新。
