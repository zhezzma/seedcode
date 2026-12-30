#Requires -Version 5.1
<#
桌面一键打包脚本（Windows，带内置 seedagent 服务端）

【名词说明】
"staging"（装配/备料）：指把内置服务端运行所需的全部文件，收集到
src-tauri\resources\seedagent\ 目录的过程。该目录会被 tauri 打进安装包/便携版，
桌面端运行时就是从它里面拉起服务端。装配内容包括：
    node.exe                  Node 运行时（本机版本匹配则直接拷贝，否则从 nodejs.org 下载）
    dist\                     seedagent 编译产物（npm run build 生成）
    node_modules\             生产依赖（在装配目录内单独 npm ci --omit=dev，不动 seedagent 仓库）
    seedserver.mjs            服务端单文件 bundle（步骤 ③.5 生成：build-desktop.mjs 产出
                              seedserver.mjs、dist\{skills,prompts,assets}，以及裁剪后的运行时 node_modules
                              （jiti、@earendil-works\{chord,pi-telemetry,pi-schema,pi-images,pi-codemode}、
                              quickjs-wasi、pdfjs-dist））
    package.json / package-lock.json

【完整流程】
  ① 构建 seedagent（在 $SeedagentDir 里 npm run build，每次强制重跑，保证 dist 最新）
  ② 采集 Node 运行时（本机版本匹配则拷贝，否则下载并缓存到 scripts\.cache\）
  ③ 装配（staging）：清空重建 src-tauri\resources\seedagent\，填入上述内容并校验
  ④ tauri build：默认 --no-bundle 只编译裸 seedcode.exe（快）；-Installers 时才打 MSI/NSIS
     安装包（WiX/NSIS 要压缩近 3 万个文件，5~20 分钟，日常迭代别开）
  ⑤ 收集产物：默认只准备便携版目录（exe + resources）；-Installers 额外收集安装包并压便携版 zip
  ⑥ 部署：仅覆盖 $DeployDir 下的 seedcode.exe 与 resources（先结束旧实例）
  ⑦ 自动启动：部署成功后拉起 $DeployDir\seedcode.exe（-NoLaunch 可关）。
     ⑥ 会终止旧实例（含正在里面跑的 agent 会话），不拉起的话桌面端停留在退出状态。
     脚本本身可能就是被杀实例的子进程（在会话里发起构建）——Windows 不连坐杀孤儿，
     尾部照常执行；Start-Process 分离启动，新实例不随脚本退出而终止。

【用法】
  powershell -File scripts/package-desktop.ps1               # 默认：①-④→⑥，只做便携版并部署（日常迭代用）
  powershell -File scripts/package-desktop.ps1 -Installers   # 额外打 MSI/NSIS 安装包 + 便携版 zip（分发给别人时用）
  powershell -File scripts/package-desktop.ps1 -HostUpdateServer  # 热更新：①-③ 后跳过 tauri 编译，只镜像 seedagent 到部署目录并重启（改服务端代码时最快）
  powershell -File scripts/package-desktop.ps1 -StageOnly    # 只跑到 ③ 就停（只装配不打包），配合 npm run tauri dev 联调内置服务
  powershell -File scripts/package-desktop.ps1 -SkipStage    # 跳过 ①②③（复用已装配好的 resources），从 ④ 开始
  powershell -File scripts/package-desktop.ps1 -SkipDeploy   # 不执行 ⑥；默认模式下便携版目录保留在 dist-windows\portable

【参数】
  -SeedagentDir  seedagent 仓库路径（默认 D:\Workspace\seedagent，或环境变量 SEEDAGENT_DIR）
  -NodeVersion   Node 运行时版本（默认 24.18.0，须 24.x）。选 24 是因为 node:sqlite 的 FTS5 从 24 起默认编入，
                 23.x 的 node.exe 没有 FTS5 → 记忆引擎的关键词检索会降级成内存打分。
  -NodeExe       显式指定本机 node.exe 路径（校验主版本为 24.x 后直接使用，不走下载）；
                 例如 nvm 用户：-NodeExe "$env:USERPROFILE\AppData\Roaming\nvm\v24.18.0\node.exe" 或者 -NodeExe "D:\Applications\Scoop\persist\nvm\nodejs\v24.18.0\node.exe"
                 （或者直接 `nvm use 24.x` 后让脚本自动识别，无需此参数）
  -DeployDir     部署目录（默认 D:\Applications\seedcode）
  -NoLaunch      部署后不自动启动新实例（默认部署成功即拉起，见 ⑦）
  -HostUpdateServer 热更新：跳过 ④⑤（tauri 编译/收集产物），只把装配好的 seedagent 镜像到
                 部署目录 resources\seedagent 并重启。覆盖范围 = 服务端 + 移动端隧道 web\；
                 桌面 UI 经 seedui:// 协议加载 resources 内 web\，前端改动同样
                 随热更新生效，无需全量打包。
  注意：-StageOnly 与 -SkipStage 互斥，不要同时传（同时传等于什么也不做直接退出）；
       -HostUpdateServer 与 -Installers / -SkipDeploy 互斥（脚本内显式校验）。
#>
param(
    [string]$SeedagentDir = $(if ($env:SEEDAGENT_DIR) { $env:SEEDAGENT_DIR } else { "D:\Workspace\seedagent" }),
    [string]$NodeVersion = "24.18.0",
    [string]$NodeExe = "",
    [string]$DeployDir = "D:\Applications\seedcode",
    [switch]$StageOnly,
    [switch]$SkipStage,
    [switch]$SkipDeploy,
    [switch]$Installers,
    [switch]$NoLaunch,
    [switch]$HostUpdateServer
)
$ErrorActionPreference = 'Stop'

if ($HostUpdateServer -and ($Installers -or $SkipDeploy)) {
    throw "-HostUpdateServer 与 -Installers / -SkipDeploy 互斥：热更新本身就是一次部署，不走 tauri 产物"
}

$root = $PSScriptRoot | Split-Path
$staging = Join-Path $root 'src-tauri\resources\seedagent'
$cache = Join-Path $PSScriptRoot '.cache'

function Assert-Staging([string]$Dir) {
    foreach ($p in @('node.exe', 'seedserver.mjs', 'seed-credentials.mjs', 'dist\assets', 'node_modules', 'web\index.html', 'web\static')) {
        if (-not (Test-Path (Join-Path $Dir $p))) { throw "staging incomplete at ${Dir}: missing $p" }
    }
}

# 部署根目录属于用户；只允许更新固定的程序产物，不能镜像整个根目录。
function Get-DeploymentTarget([string]$Dir, [string]$RelativePath) {
    $base = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Dir)
    $prefix = $base.TrimEnd('\', '/') + '\'
    $target = [System.IO.Path]::GetFullPath((Join-Path $base $RelativePath))
    if (-not $target.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) {
        throw "Deployment target outside deployment directory: $target"
    }
    # 不跟随已有的 junction/symlink 到部署范围外进行镜像或覆盖。
    for ($current = $target; $current.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase); $current = Split-Path -Parent $current) {
        $item = Get-Item -LiteralPath $current -Force -ErrorAction SilentlyContinue
        if ($item -and ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint)) {
            throw "Deployment target is a reparse point: $current"
        }
    }
    return $target
}

function Copy-PortableDeployment([string]$PortableDir, [string]$Dir) {
    $source = (Get-Item -LiteralPath $PortableDir).FullName.TrimEnd('\', '/')
    $destination = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Dir).TrimEnd('\', '/')
    if (($destination + '\').StartsWith($source + '\', [StringComparison]::OrdinalIgnoreCase) -or
        ($source + '\').StartsWith($destination + '\', [StringComparison]::OrdinalIgnoreCase)) {
        throw "Portable and deployment directories overlap"
    }
    $resources = Get-DeploymentTarget $Dir 'resources'
    $exe = Get-DeploymentTarget $Dir 'seedcode.exe'
    $sourceResources = Join-Path $source 'resources'
    $sourceExe = Join-Path $source 'seedcode.exe'
    if (-not (Test-Path -LiteralPath $sourceResources -PathType Container) -or
        -not (Test-Path -LiteralPath $sourceExe -PathType Leaf)) {
        throw "Portable build incomplete at $source"
    }
    if (((Test-Path -LiteralPath $resources) -and -not (Test-Path -LiteralPath $resources -PathType Container)) -or
        ((Test-Path -LiteralPath $exe) -and -not (Test-Path -LiteralPath $exe -PathType Leaf))) {
        throw "Invalid program target under $Dir"
    }
    # 路径和产物检查完成后才停止旧实例，避免无效部署引起停机。
    Stop-ProcessesUnder $Dir "部署目录内运行中的旧实例"
    # 仅清理程序资源目录中的旧构建文件。根下的数据、配置及其他文件原样保留。
    robocopy $sourceResources $resources /MIR /XJ /NFL /NDL /NJH /NJS | Out-Null
    if ($LASTEXITCODE -ge 8) { throw "deploy resources failed (exit $LASTEXITCODE)" }
    Copy-Item -LiteralPath $sourceExe -Destination $exe -Force
}

# PS 5.1 的 Remove-Item/Copy-Item 对超过 260 字符的深路径（node_modules 常见）会失败。
# robocopy 内部走 \\?\ 长路径 API：用空目录 /MIR 清空目标，再删掉空壳。
function Remove-LongPath([string]$Dir) {
    if (-not (Test-Path $Dir)) { return }
    $emptyDir = Join-Path $env:TEMP ("seedcode-empty-" + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Force -Path $emptyDir | Out-Null
    robocopy $emptyDir $Dir /MIR /NFL /NDL /NJH /NJS | Out-Null
    # robocopy 退出码 >= 8 表示有文件删除/拷贝失败（典型原因：文件被运行中的进程占用）。
    # 若静默继续，staging 会处于半删除的脏状态，后续 Assert 只查存在性拦不住，
    # 最终产出缺 seedserver.mjs/jiti 的坏包（排查成本极高），必须在此显式失败。
    if ($LASTEXITCODE -ge 8) {
        Remove-Item -Recurse -Force $emptyDir -ErrorAction SilentlyContinue
        throw "清除 ${Dir} 失败（robocopy exit $LASTEXITCODE）：目录内有文件被占用。\n最常见原因：seedcode/node 正在从该目录运行（窗口点 X 只是隐藏到托盘！）。\n请先在托盘图标右键 Quit 退出，或在任务管理器中结束对应 node.exe/seedcode.exe 后重试。"
    }
    Remove-Item -Recurse -Force $emptyDir
}

# 当前 PowerShell 是否提权运行（管理员令牌）。
function Test-IsElevated {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    return (New-Object Security.Principal.WindowsPrincipal($identity)).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

# 以普通权限（非提权）启动 exe，即使当前脚本自身是提权运行的。
# 提权的父进程直接 Start-Process 会让子进程继承管理员令牌；通过 ScheduledTasks
# 创建 RunLevel=Limited 的交互式一次性计划任务由任务计划服务以登录用户的普通令牌拉起，
# 同时显式设置 WorkingDirectory，是最可靠的降权途径。
function Start-ProcessUnelevated([string]$Exe, [string]$WorkingDir, [string]$ExpectedPath, [int]$TimeoutSec = 15) {
    $taskName = "seedcode-launch-$(New-Guid)"
    try {
        $action = New-ScheduledTaskAction -Execute $Exe -WorkingDirectory $WorkingDir
        $principal = New-ScheduledTaskPrincipal `
            -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) `
            -LogonType Interactive `
            -RunLevel Limited
        $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
        Register-ScheduledTask -TaskName $taskName -Action $action -Principal $principal -Settings $settings -Force | Out-Null
        Start-ScheduledTask -TaskName $taskName
        # 等新进程真正起来再删任务（任务实例结束后进程不受影响；过早删除可能连带终止）
        $deadline = (Get-Date).AddSeconds($TimeoutSec)
        do {
            Start-Sleep -Milliseconds 300
            $proc = Get-Process -Name seedcode -ErrorAction SilentlyContinue |
                Where-Object { $_.Path -eq $ExpectedPath } | Select-Object -First 1
        } until ($proc -or (Get-Date) -gt $deadline)
        if (-not $proc) { throw "process did not start within ${TimeoutSec}s" }
        return $proc
    } finally {
        Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue
    }
}

# 拉起部署目录内的 seedcode.exe（-NoLaunch 可关）。Start-Process 分离启动：
# 新进程不挂在脚本进程树下，脚本退出/被杀都不影响它。
# 提权终端里跑本脚本时必须降权启动：seedcode 以管理员身份运行时，普通权限的
# 系统通知组件无法唤起它注册的 COM activator，点击通知不会切回前台（通知其余功能正常）。
function Start-DeployedApp {
    if ($script:NoLaunch) { return }
    $exe = Join-Path $script:DeployDir 'seedcode.exe'
    if (-not (Test-Path $exe)) {
        Write-Warning "deploy OK but $exe not found — skip launch"
        return
    }
    Start-Sleep -Milliseconds 500   # 给文件句柄释放留点余量
    if (Test-IsElevated) {
        Write-Warning "this script is running as admin — launching seedcode unelevated so that clicking notifications can bring it to foreground"
        try {
            $proc = Start-ProcessUnelevated -Exe $exe -WorkingDir $script:DeployDir -ExpectedPath $exe
            Write-Host "==> launched unelevated (script is running as admin): $exe (pid $($proc.Id))"
        } catch {
            Write-Warning "unelevated launch failed: $_ — falling back to Start-Process (inherits admin token; toast click-to-foreground will NOT work)"
            Start-Process -FilePath $exe -WorkingDirectory $script:DeployDir
            Write-Host "==> launched: $exe"
        }
    } else {
        Start-Process -FilePath $exe -WorkingDirectory $script:DeployDir
        Write-Host "==> launched: $exe"
    }
}

# 结束从指定目录内运行的 seedcode/node 进程（文件被锁定会导致 staging/部署目录无法重建）。
# 注意只杀路径匹配的进程，不动系统里其他 node（如本脚本自身依赖的 npm/node）。
function Stop-ProcessesUnder([string]$Dir, [string]$Reason) {
    $prefix = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Dir).TrimEnd('\', '/') + '\'
    $victims = Get-Process -Name seedcode, node -ErrorAction SilentlyContinue |
        Where-Object { $_.Path -and $_.Path.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase) }
    foreach ($p in $victims) {
        Write-Host "    killing $($p.ProcessName) (pid $($p.Id)) — $Reason"
        Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue
    }
    if ($victims) { Start-Sleep -Milliseconds 800 }
}

# 执行前先结束从 target\debug 运行的 tauri dev 残留实例（避免锁住构建资源）
$debugDir = Join-Path $root 'src-tauri\target\debug'
Stop-ProcessesUnder $debugDir "target\debug 内残留的 tauri dev 实例"

if ($SkipStage) {
    Write-Host "==> -SkipStage: reuse staging at $staging"
    Assert-Staging $staging
}
else {
    Write-Host "==> seedagent: $SeedagentDir"
    if (-not (Test-Path (Join-Path $SeedagentDir 'package.json'))) {
        throw "seedagent not found at $SeedagentDir (use -SeedagentDir or env SEEDAGENT_DIR)"
    }

    # ① 构建 seedagent（每次强制重跑，保证打进包的 dist 是最新的）
    Write-Host "==> building seedagent"
    Push-Location $SeedagentDir
    try {
        if (-not (Test-Path (Join-Path $SeedagentDir 'node_modules'))) { npm ci }
        npm run build
        if ($LASTEXITCODE -ne 0) { throw "seedagent build failed" }
    } finally { Pop-Location }

    # ② 采集 node.exe。优先级：-NodeExe 显式指定 > 本机 node 主版本匹配(NodeVersion 的主版本) > 下载 pinned 版本。
    #    下载只发生一次（缓存到 scripts\.cache\），之后复用缓存。
    #    主版本校验只是防误传太老的 node（v18 等）。部署目录 node_modules 里没有任何 .node 原生模块；
    #    vendor 侧唯一的 Node 原生模块 @node-rs/jieba 是 napi-rs（N-API，跨主版本 ABI 稳定），
    #    sqlite-vec 是 SQLite 扩展（vec0.dll，与 Node ABI 无关）——所以 23→24 不存在 ABI 风险。
    function Get-LocalNodePath([string]$WantVersion) {
        $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
        if (-not $nodeCmd) { return $null }
        $v = (& node -v) 2>$null
        $wantMajor = ($WantVersion -split '\.')[0]
        if ($v -match '^v(\d+)\.' -and $Matches[1] -eq $wantMajor) { return $nodeCmd.Source }
        return $null
    }
    if ($NodeExe) {
        if (-not (Test-Path $NodeExe)) { throw "-NodeExe not found: $NodeExe" }
        # 显式指定也校验主版本，防止误传 v18/v24 导致原生模块 ABI 不匹配
        $v = (& $NodeExe -v) 2>$null
        $wantMajor = ($NodeVersion -split '\.')[0]
        if ($v -notmatch "^v$wantMajor\.") { throw "-NodeExe is $v, want v$wantMajor.x (原生模块 ABI 锁主版本)" }
        $nodeExe = $NodeExe
        Write-Host "==> node.exe (explicit): $NodeExe ($v)"
    } else {
        $nodeExe = Get-LocalNodePath $NodeVersion
    }
    if (-not $nodeExe) {
        $cached = Join-Path $cache "node-v$NodeVersion.exe"
        if (-not (Test-Path $cached)) {
            New-Item -ItemType Directory -Force -Path $cache | Out-Null
            $baseUrl = "https://nodejs.org/dist/v$NodeVersion"
            $url = "$baseUrl/win-x64/node.exe"
            $shasumsUrl = "$baseUrl/SHASUMS256.txt"
            $tmp = "$cached.download"
            Write-Host "==> downloading $url (仅首次，之后走缓存)"
            [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
            $prevProgressPreference = $ProgressPreference
            $ProgressPreference = 'SilentlyContinue'
            try {
                Invoke-WebRequest -Uri $url -OutFile $tmp -UseBasicParsing
                Write-Host "==> verifying SHA-256 via $shasumsUrl"
                $shasums = (Invoke-WebRequest -Uri $shasumsUrl -UseBasicParsing).Content
                $expectedLine = ($shasums -split "`r?`n") |
                    Where-Object { $_ -match '^\s*([0-9a-fA-F]{64})\s+win-x64/node\.exe\s*$' } |
                    Select-Object -First 1
                if (-not $expectedLine -or $expectedLine -notmatch '^\s*([0-9a-fA-F]{64})\s+win-x64/node\.exe\s*$') {
                    throw "SHASUMS256.txt 中未找到 win-x64/node.exe 校验项 ($shasumsUrl)"
                }
                $expectedHash = $Matches[1].ToLowerInvariant()
                $actualHash = (Get-FileHash -Path $tmp -Algorithm SHA256).Hash.ToLowerInvariant()
                if ($actualHash -ne $expectedHash) {
                    throw "node.exe SHA-256 校验失败: expected=$expectedHash actual=$actualHash"
                }
                Move-Item -Path $tmp -Destination $cached -Force
                Write-Host "==> node.exe SHA-256 verified: $actualHash"
            } catch {
                if (Test-Path $tmp) { Remove-Item -Force $tmp -ErrorAction SilentlyContinue }
                if (Test-Path $cached) { Remove-Item -Force $cached -ErrorAction SilentlyContinue }
                throw
            } finally {
                $ProgressPreference = $prevProgressPreference
            }
        }
        $nodeExe = $cached
    }

    # ③ 装配（staging）：不在 seedagent 仓库里 prune，装配目录内独立 npm ci --omit=dev
    #    装配前先结束从 staging 运行的残留进程（dev 测试的服务端 node 就是从这里拉起的，
    #    窗口点 X 只是隐藏到托盘，进程和文件锁都还在）
    Stop-ProcessesUnder $staging "staging 内残留的服务端进程（dev 测试遗留）"
    Write-Host "==> staging into $staging"
    Remove-LongPath $staging
    New-Item -ItemType Directory -Force -Path $staging | Out-Null

    Copy-Item (Join-Path $SeedagentDir 'dist') (Join-Path $staging 'dist') -Recurse
    robocopy (Join-Path $SeedagentDir 'packages\sdk') (Join-Path $staging 'packages\sdk') /MIR /XD node_modules src ui bin /NFL /NDL /NJH /NJS | Out-Null
    if ($LASTEXITCODE -ge 8) { throw "robocopy packages/sdk failed (exit $LASTEXITCODE)" }
    Copy-Item (Join-Path $SeedagentDir 'package.json') (Join-Path $staging 'package.json')
    Copy-Item (Join-Path $SeedagentDir 'package-lock.json') (Join-Path $staging 'package-lock.json')
    Copy-Item $nodeExe (Join-Path $staging 'node.exe') -ErrorAction Stop

    Write-Host "==> npm ci --omit=dev (production node_modules in staging)"
    Push-Location $staging
    try {
        npm ci --omit=dev
        if ($LASTEXITCODE -ne 0) { throw "npm ci --omit=dev failed" }
    } finally { Pop-Location }

    # ③.5 桌面管线（build-desktop.mjs）：产出 seedserver.mjs、dist/{skills,prompts,assets}，
    #     以及白名单 node_modules（jiti、@earendil-works/{chord,pi-telemetry,pi-schema,pi-images,
    #     pi-codemode}、quickjs-wasi、pdfjs-dist）。
    Write-Host "==> building desktop bundle (build-desktop.mjs)"
    & $nodeExe (Join-Path $SeedagentDir 'scripts\build-desktop.mjs') $staging
    if ($LASTEXITCODE -ne 0) { throw "build-desktop failed" }

    # ③.6 构建前端 SPA → staging web\（唯一一份：桌面 webview 经 seedui:// 协议加载它，
    #     移动端隧道由 seedserver 同源托管，exe 不再嵌前端）。
    #     先跑 tcs 类型检查（原由 tauri beforeBuildCommand 承担，④ 的 overlay 已置空，
    #     此处承接）；assetsDir=static 避开服务端 /assets 图片端点
    Write-Host "==> tcs (type check, 原由 beforeBuildCommand 承担)"
    Push-Location $root
    try {
        npm run tcs
        if ($LASTEXITCODE -ne 0) { throw "tcs failed" }
    } finally { Pop-Location }
    Write-Host "==> vite build -> staging web\ (tunnel mobile UI + seedui desktop UI)"
    Push-Location $root
    try {
        npx vite build --outDir "$staging\web" --emptyOutDir
        if ($LASTEXITCODE -ne 0) { throw "vite build (web/) failed" }
    } finally { Pop-Location }

    # ③ 校验装配结果
    Assert-Staging $staging
    Write-Host "==> staging OK: $staging"
}

if ($StageOnly) {
    Write-Host "==> -StageOnly: done. Run 'npm run tauri dev' to test the bundled server."
    exit 0
}

# ③.9 热更新（-HostUpdateServer）：跳过 ④⑤，只把装配好的 seedagent 镜像到部署目录并重启。
# 覆盖范围 = 服务端（seedserver.mjs/dist/node_modules）+ 移动端隧道 web\ + 桌面 UI
# （桌面 webview 经 seedui:// 协议加载 resources 内 web\，热更新后无需重启即生效）；
# 唯一需要全量打包的改动 = Rust 代码 / Tauri 配置。
if ($HostUpdateServer) {
    Write-Host "==> -HostUpdateServer: skip tauri build, hot-update server into $DeployDir"
    $target = Get-DeploymentTarget $DeployDir 'resources\seedagent'
    Stop-ProcessesUnder $DeployDir "热更新：结束部署目录内运行中的旧实例（释放文件锁）"
    robocopy $staging $target /MIR /XJ /NFL /NDL /NJH /NJS | Out-Null
    if ($LASTEXITCODE -ge 8) { throw "hot-update robocopy failed (exit $LASTEXITCODE)" }
    Write-Host "==> hot-update OK: $target"
    Start-DeployedApp
    exit 0
}

# ④ tauri build：默认 --no-bundle 只出裸 exe（快）；-Installers 才打 MSI/NSIS 安装包
# --config tauri.bundled.conf.json：本脚本产出"内置服务端"版（保持原 productName/
# identifier）。overlay 额外置空 beforeBuildCommand（staging ③.6 已构建前端并跑过
# tcs，避免二次构建）并把 frontendDist 指向仓库内占位页 ui-fallback\——exe 不再嵌
# 前端，窗口 url 改走 seedui:// 协议加载 resources 内 web\（见 src-tauri/src/ui.rs）。
# 服务端 resources glob 同样只存在于 overlay，不在基础配置——因此
# build_windows.ps1 / build_android.ps1 等纯客户端构建不会受装配残留影响
Push-Location $root
try {
    if ($Installers) {
        Write-Host "==> npm run tauri build (含 MSI/NSIS 安装包，压缩约 5~20 分钟)"
        npm run tauri build -- --config src-tauri/tauri.bundled.conf.json
    } else {
        Write-Host "==> npm run tauri build --no-bundle (只出便携版; -Installers 可打安装包)"
        npm run tauri build -- --no-bundle --config src-tauri/tauri.bundled.conf.json
    }
    if ($LASTEXITCODE -ne 0) { throw "tauri build failed" }
} finally { Pop-Location }

# ⑤ 收集产物：便携版目录始终准备（部署源）；安装包收集与 zip 仅 -Installers 时做
$outDir = Join-Path $root 'dist-windows'
New-Item -ItemType Directory -Force -Path $outDir | Out-Null

if ($Installers) {
    $bundleDir = Join-Path $root 'src-tauri\target\release\bundle'
    Get-ChildItem "$bundleDir\nsis\*.exe", "$bundleDir\msi\*.msi" -ErrorAction SilentlyContinue |
        ForEach-Object { Copy-Item $_.FullName $outDir -Force; Write-Host "==> collected $($_.Name)" }
}

$portable = Join-Path $outDir 'portable'
Remove-LongPath $portable
New-Item -ItemType Directory -Force -Path $portable | Out-Null
Copy-Item (Join-Path $root 'src-tauri\target\release\seedcode.exe') $portable
# Copy-Item -Recurse 同样受 260 字符限制，node_modules 用 robocopy 拷贝
robocopy (Join-Path $root 'src-tauri\resources') (Join-Path $portable 'resources') /E /NFL /NDL /NJH /NJS | Out-Null
if ($LASTEXITCODE -ge 8) { throw "robocopy resources failed (exit $LASTEXITCODE)" }

if ($Installers) {
    # Compress-Archive 对深路径同样会失败，用系统自带 bsdtar 生成 zip（绝对路径调用，避免 PATH 里 GNU tar 抢占）
    $portableZip = Join-Path $outDir 'seedcode-portable-windows.zip'
    if (Test-Path $portableZip) { Remove-Item -Force $portableZip }
    Push-Location $portable
    try {
        & "$env:SystemRoot\System32\tar.exe" -a -c -f $portableZip seedcode.exe resources
        if ($LASTEXITCODE -ne 0) { throw "portable zip failed (tar exit $LASTEXITCODE)" }
    } finally { Pop-Location }
    Write-Host "==> portable zip: dist-windows\seedcode-portable-windows.zip"
}

# ⑥ 部署便携版到指定目录（参考 build_windows.ps1）
$deployed = $false
if (-not $SkipDeploy) {
    Write-Host "==> deploying to $DeployDir ..."

    Copy-PortableDeployment $portable $DeployDir
    Write-Host "==> deploy OK: $DeployDir"
    $deployed = $true

    # ⑦ 自动启动新实例（Start-DeployedApp）。不检查前存实例：⑥ 刚清理过部署
    # 目录内的进程；若有外部实例残留，seedcode 自身的单实例机制会处理。
    Start-DeployedApp
}
# 部署成功或已压 zip 后清掉临时便携目录；-SkipDeploy 且默认模式（无 zip）时保留产物
if ($deployed -or $Installers) { Remove-LongPath $portable }
else { Write-Host "==> portable kept at: $portable" }
Write-Host "==> done. Artifacts in $outDir"
