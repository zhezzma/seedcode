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

- 本机三仓库为 `D:\Workspace\seedcode`、`D:\Workspace\seedagent`、`D:\Workspace\seedagent-hub`，运行的是 `D:\Applications\seedcode\seedcode.exe` 带内置 SeedAgent 的版本；开发服务默认只绑定 `127.0.0.1`。正式本机内置服务默认端口 18789（占用时依次 18789–18798，以当前连接设置/实际端口为准），不是远程 Linux。自动化测试继续用隔离数据目录和端口，开发覆盖/重启真实本机实例仅在用户授权且无进行中的会话、构建或后台任务时执行。
- **仅修改前端 Vue/TS/CSS**：在本仓库运行 `npm run build`（先类型检查再 Vite 构建），产物是 `dist/`，桌面 UI 和内置服务的隧道 Web 共用部署目录 `resources\seedagent\web`。先复制资源、最后更新入口，避免运行中的页面遇到缺失的新旧 chunk：

  ```powershell
  $src = 'D:\Workspace\seedcode\dist'
  $dst = 'D:\Applications\seedcode\resources\seedagent\web'
  if (!(Test-Path "$src\index.html") -or !(Test-Path "$dst\index.html")) { throw '前端源或部署路径错误' }
  robocopy $src $dst /E /XF index.html
  if ($LASTEXITCODE -ge 8) { throw '前端资源复制失败' }
  Copy-Item -LiteralPath "$src\index.html" -Destination "$dst\index.html" -Force
  ```

  确认目标入口/关键构建文件哈希与本次产物一致，再刷新客户端页面（或重新加载 WebView）实测；通常不重启服务、不重新编译 EXE。直接使用 Vite 调试可运行 `npm run dev -- --host 127.0.0.1`，默认端口 18081，连接隔离测试后端。
- **SeedAgent 服务端或同时修改前后端**：用户授权本机部署后，从本仓库外部 PowerShell 执行 `npm run host:update`；它会强制构建相邻 SeedAgent、装配服务与生产依赖、重新构建本前端，并仅镜像到 `D:\Applications\seedcode\resources\seedagent` 后自动重启桌面及内置服务，跳过 Tauri/Rust 编译。在 SeedCode 自身会话内不要直接运行会杀掉本会话的打包脚本，改用已安装的 WMI 独立包装器：`& 'D:\Applications\seedcode\data\run-package-desktop.ps1' -PackageArgs @('-HostUpdateServer')`。断线符合预期；检查 `data\logs\package-desktop.log` 的 `=== DONE exit=0 ===` 和 `http://127.0.0.1:<实际端口>/api/health`（status=ok），再验证实际功能。仅重启、不构建时使用 `& 'D:\Applications\seedcode\data\restart-desktop.ps1'`，对应 `data\logs\restart-desktop.log`。
- **原生 Windows / Android**：Rust、Tauri 配置或桌面原生能力变化才需要完整 Windows 构建；先 `powershell -ExecutionPolicy Bypass -File scripts/package-desktop.ps1 -SkipDeploy`，用户授权覆盖时再用上述 WMI 包装器（不传热更新参数即完整打包部署）。普通前端、宿主及 Hub 扩展改动不需要为 PC 调试重新打 APK；但若希望安装在 Android 的原生 App 自身嵌入前端/原生功能更新，则仍需 `powershell -ExecutionPolicy Bypass -File scripts/build_android.ps1`（Debug 可加 `-Debug`）。只改服务端或由服务端提供的扩展 UI 不需要重新打安卓。
- Hub 扩展独立构建/本机更新按相邻 Hub 的 AGENTS.md；宿主热更新不会自动替换 `data\extensions` 下已安装扩展。不把 `data`、`.env`、扩展数据/凭据作为构建覆盖目标，也不手动执行启动钩子 `sync-from-remote.ps1`、远程备份或同步来代替本地热更新；只覆盖本次构建产物。
