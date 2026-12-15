use serde::Serialize;
use std::net::{TcpStream, ToSocketAddrs};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Condvar, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};

/// 从 .env 文本内容中读取 key 的首个定义（简易解析，dotenv 子集：
/// 键值两边容忍空格；未加引号的值遇 # 截断行内注释；配对引号包裹则整体为值、
/// 内部 # 不算注释；桌面端只读不写该文件）。
#[cfg(any(desktop, test))]
fn parse_env_value(content: &str, key: &str) -> Option<String> {
    for line in content.lines() {
        let line = line.trim();
        let Some((k, v)) = line.split_once('=') else { continue };
        if k.trim() != key {
            continue;
        }
        let v = v.trim_start();
        let v = if v.starts_with('"') || v.starts_with('\'') {
            let quote = v.chars().next().unwrap();
            match v[1..].find(quote) {
                Some(i) => &v[1..1 + i], // 配对闭引号内是值，内部 # 不算注释
                None => v.split('#').next().unwrap_or("").trim(), // 无闭引号：退化为无引号处理
            }
        } else {
            v.split('#').next().unwrap_or("").trim()
        };
        return Some(v.to_string());
    }
    None
}

/// 一次读取 `<exe 目录>/.env` 解析客户端关心的全部键（DATA_DIR / PORT），
/// 供 init() 诊断日志、数据目录决策与 run_loop() 端口意向复用，避免多次读盘。
#[cfg(any(desktop, test))]
#[derive(Default)]
struct EnvConfig {
    exists: bool,
    data_dir: Option<String>,
    port_raw: Option<String>,
    port: Option<u16>,
}

#[cfg(any(desktop, test))]
fn load_env_config(exe_dir: Option<&Path>) -> EnvConfig {
    let Some(content) = exe_dir.and_then(|d| std::fs::read_to_string(d.join(".env")).ok()) else {
        return EnvConfig::default();
    };
    let data_dir = parse_env_value(&content, "DATA_DIR").filter(|v| !v.is_empty());
    let port_raw = parse_env_value(&content, "PORT");
    let port = port_raw.as_deref().and_then(|v| v.parse::<u16>().ok());
    EnvConfig {
        exists: true,
        data_dir,
        port_raw,
        port,
    }
}

/// 解析用户主目录基路径：优先 Tauri `app.path().home_dir()`，失败打 `log::warn!`
/// 依次兜底 `USERPROFILE`/`HOME` → `app.path().app_data_dir()` → `std::env::temp_dir()`，
/// 绝不静默回退 `"."`（相对 cwd 写入可能导致只读目录失败或落盘到不可控位置）。
#[cfg(desktop)]
fn resolve_base_home_dir(app: &AppHandle) -> PathBuf {
    match app.path().home_dir() {
        Ok(dir) => return dir,
        Err(err) => log::warn!("[server] app.path().home_dir() failed: {err}"),
    }
    if let Some(dir) = std::env::var_os("USERPROFILE")
        .filter(|v| !v.is_empty())
        .or_else(|| std::env::var_os("HOME").filter(|v| !v.is_empty()))
        .map(PathBuf::from)
    {
        return dir;
    }
    match app.path().app_data_dir() {
        Ok(dir) => {
            log::warn!(
                "[server] USERPROFILE/HOME unavailable; falling back to app_data_dir {:?}",
                dir
            );
            return dir;
        }
        Err(err) => log::warn!("[server] app.path().app_data_dir() failed: {err}"),
    }
    let dir = std::env::temp_dir();
    log::warn!(
        "[server] falling back to temp_dir {:?} for data_dir base",
        dir
    );
    dir
}

/// 把 .env 里的 DATA_DIR 原始值解析成绝对路径：
/// 绝对路径直接用；相对路径相对 exe_dir（便携语义：DATA_DIR=data → <exe 目录>\\data）；
/// 支持 ~/ 前缀展开（与服务端 paths.ts 约定一致）。
#[cfg(any(desktop, test))]
fn resolve_data_dir_with_home(exe_dir: &Path, raw: &str, home: &Path) -> PathBuf {
    let raw = raw.trim();
    if raw == "~" {
        return home.to_path_buf();
    }
    if let Some(rest) = raw.strip_prefix("~/") {
        return home.join(rest);
    }
    let p = Path::new(raw);
    if p.is_absolute() {
        p.to_path_buf()
    } else {
        exe_dir.join(p)
    }
}

/// 数据目录决策：<exe 目录>/.env 的 DATA_DIR 覆盖优先；否则默认 ~/.seedcode。
/// dev（tauri dev）默认改用 ~/.seedcode-dev：与打包版隔离数据/凭据/日志，
/// 使两者可并行运行互不干扰（用户仍可用 .env 的 DATA_DIR 显式指向任意目录）。
#[cfg(any(desktop, test))]
fn resolve_default_data_dir_with_home(
    exe_dir: Option<&Path>,
    env_data_dir: Option<&str>,
    dev: bool,
    home: &Path,
) -> PathBuf {
    exe_dir
        .zip(env_data_dir)
        .map(|(d, raw)| resolve_data_dir_with_home(d, raw, home))
        .unwrap_or_else(|| home.join(if dev { ".seedcode-dev" } else { ".seedcode" }))
}

/// 端口候选：用户意向优先，随后 18789~18798（去重）。
/// dev（tauri dev）用独立区间 18889~18898：与打包版区间隔离，
/// 端口已被占用一律顺延到下一个空闲候选端口，避免与同机其他实例争用。
pub fn port_candidates(preferred: Option<u16>, dev: bool) -> Vec<u16> {
    let mut out = Vec::new();
    if let Some(p) = preferred {
        out.push(p);
    }
    let range = if dev { 18889..=18898 } else { 18789..=18798 };
    for p in range {
        if !out.contains(&p) {
            out.push(p);
        }
    }
    out
}

/// 读取/生成 <数据目录>/desktop.json 的 bearerToken（uuid v4），首次生成后固定复用。
#[cfg(any(desktop, test))]
pub fn load_or_create_token(data_dir: &Path) -> String {
    let file = data_dir.join("desktop.json");
    if let Ok(content) = std::fs::read_to_string(&file) {
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(&content) {
            if let Some(token) = v.get("bearerToken").and_then(|t| t.as_str()) {
                if !token.trim().is_empty() {
                    return token.to_string();
                }
            }
        }
    }
    let token = uuid::Uuid::new_v4().to_string();
    let _ = std::fs::create_dir_all(data_dir);
    let json = serde_json::json!({ "bearerToken": token });
    let _ = std::fs::write(&file, serde_json::to_string_pretty(&json).unwrap());
    token
}

const INTENT_RUN: u8 = 0;
const INTENT_RESTART: u8 = 1;
const INTENT_STOP: u8 = 2;

#[derive(Clone, Copy, Serialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum ServerPhase {
    Starting,
    Running,
    Restarting,
    Failed,
    Unavailable,
}

#[derive(Clone, Serialize)]
pub struct ServerStatus {
    pub bundled: bool,
    pub state: ServerPhase,
    pub port: Option<u16>,
    pub url: Option<String>,
    pub token: Option<String>,
    pub pid: Option<u32>,
    pub last_error: Option<String>,
    /// 数据目录（默认 ~/.seedcode，可被 <exe 目录>/.env 的 DATA_DIR 覆盖）绝对路径，供前端状态展示
    pub data_dir: Option<String>,
}

pub struct ServerManager {
    bundled: bool,
    data_dir: PathBuf,
    /// `<exe 目录>/.env` 中解析出的 PORT 意向（init 时一次性读取，供 run_loop 复用）
    preferred_port: Option<u16>,
    server_dir: Option<PathBuf>,
    token: String,
    status: Mutex<ServerStatus>,
    /// 生命周期意图（INTENT_RUN / INTENT_RESTART / INTENT_STOP）+ 条件变量：
    /// 替代不可中断的 thread::sleep(backoff)，让重启/退出指令即时唤醒退避休眠
    intent: (Mutex<u8>, Condvar),
    /// 监控线程存活标志：run_loop 启动置位、所有退出路径复位；request_restart 据此判断可否重开监控
    monitor_running: AtomicBool,
    /// Windows 下托管当前子进程的 Job Object（KILL_ON_JOB_CLOSE）：
    /// 重启/退出时锁外 drop 即由内核原子杀树；父进程崩溃/强杀时同样由 OS 关闭句柄触发杀树
    #[cfg(target_os = "windows")]
    active_job: Mutex<Option<win32job::Job>>,
}

/// resources/seedagent 里的 node 可执行文件名（非 Windows 平台也要能编译，本期只打 Windows 包）。
#[cfg(target_os = "windows")]
fn node_binary_name() -> &'static str {
    "node.exe"
}

#[cfg(not(target_os = "windows"))]
fn node_binary_name() -> &'static str {
    "node"
}

/// seedagent 目录候选，覆盖四种形态：
/// 1. NSIS 安装目录（tauri.conf resources 映射保留源相对路径 → <install>/resources/seedagent）
/// 2. 便携/其他打包布局（<exe_dir>/seedagent）
/// 3. dev（cwd=仓库根，staging 到 src-tauri/resources/seedagent）——仅 debug_assertions 启用
/// 4. dev（cwd=src-tauri，staging 原地生效 → cwd/resources/seedagent）——仅 debug_assertions 启用
///
/// 安全约束：release 构建绝不扫描 cwd，防止用户在不可信工作目录（如下载目录）启动应用时
/// 被 cwd 下的伪造 resources/seedagent/node.exe 或 web/ 劫持。
///
/// probe 为判定候选有效所需的目录内相对路径，调用方各取所需（服务端查 node
/// 可执行文件；桌面 seedui:// UI 查 web/index.html）——两者解耦：杀软隔离
/// node.exe 而 web/ 完好时，UI 不能连坐成"资源缺失"诊断页（前端自身会渲染
/// 服务端连接失败态，语义准确得多）。
pub(crate) fn resolve_seedagent_dir(resource_dir: Option<&Path>, probe: &str) -> Option<PathBuf> {
    if let Some(resource_dir) = resource_dir {
        for candidate in [
            resource_dir.join("resources").join("seedagent"),
            resource_dir.join("seedagent"),
        ] {
            if candidate.join(probe).exists() {
                return Some(candidate);
            }
        }
    }
    #[cfg(debug_assertions)]
    {
        if let Ok(cwd) = std::env::current_dir() {
            for candidate in [
                cwd.join("src-tauri").join("resources").join("seedagent"),
                cwd.join("resources").join("seedagent"),
            ] {
                if candidate.join(probe).exists() {
                    return Some(candidate);
                }
            }
        }
    }
    None
}

/// 服务端视角的 seedagent 目录：以 node 可执行文件存在为准。
#[cfg(any(desktop, test))]
pub(crate) fn resolve_server_dir(resource_dir: Option<&Path>) -> Option<PathBuf> {
    resolve_seedagent_dir(resource_dir, node_binary_name())
}

impl ServerManager {
    pub fn is_bundled(&self) -> bool {
        self.bundled
    }

    pub fn status(&self) -> ServerStatus {
        // 锁内只做字段赋值与 clone，不会 panic；即便中毒也按「恢复内值」处理，不让一次
        // 异常级联成 IPC 命令 panic
        self.status
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    fn load_intent(&self) -> u8 {
        *self.intent.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn store_intent(&self, value: u8) {
        let mut guard = self.intent.0.lock().unwrap_or_else(|e| e.into_inner());
        *guard = value;
        self.intent.1.notify_all();
    }

    /// 可中断休眠：等待 `dur` 或直到 intent 不再是 `INTENT_RUN`（收到 RESTART/STOP 即时唤醒）。
    fn wait_backoff(&self, dur: Duration) -> u8 {
        let deadline = std::time::Instant::now() + dur;
        let mut guard = self.intent.0.lock().unwrap_or_else(|e| e.into_inner());
        loop {
            if *guard != INTENT_RUN {
                return *guard;
            }
            let now = std::time::Instant::now();
            if now >= deadline {
                return *guard;
            }
            let (g, wait_res) = self
                .intent
                .1
                .wait_timeout(guard, deadline - now)
                .unwrap_or_else(|e| e.into_inner());
            guard = g;
            if wait_res.timed_out() {
                return *guard;
            }
        }
    }

    pub fn set_intent_restart(&self) {
        self.store_intent(INTENT_RESTART);
    }

    pub fn set_intent_stop(&self) {
        self.store_intent(INTENT_STOP);
    }

    #[cfg(target_os = "windows")]
    fn set_active_job(&self, job: Option<win32job::Job>) {
        // 旧句柄移至锁外再 drop，避免 CloseHandle / 内核杀树发生在锁内
        let prev = {
            let mut guard = self.active_job.lock().unwrap_or_else(|e| e.into_inner());
            std::mem::replace(&mut *guard, job)
        };
        drop(prev);
    }

    /// 终止当前子进程树：Windows 优先取出 active_job 并在锁外 drop，靠内核
    /// KILL_ON_JOB_CLOSE 原子杀掉整个进程树（无 job 时才回退 taskkill）；
    /// 非 Windows 走 kill_tree(pid)。
    fn terminate_child(&self, pid: Option<u32>) {
        #[cfg(target_os = "windows")]
        {
            let job = {
                let mut guard = self.active_job.lock().unwrap_or_else(|e| e.into_inner());
                guard.take()
            };
            if let Some(job) = job {
                drop(job);
                return;
            }
        }
        if let Some(pid) = pid {
            kill_tree(pid);
        }
    }

    /// 前端「重启服务」按钮：
    /// - Running（有 pid）：置 RESTART 意图并终止进程树，监控线程感知后立即重拉（计数/退避复位）；
    /// - Failed 终态（无 pid、监控已退出）：认领存活标志并重开监控线程，回到启动序列（重新探测端口 + spawn）；
    /// - Restarting 退避窗口（无 pid、监控存活）：置 RESTART 意图即时唤醒退避休眠并广播当前状态。
    pub fn request_restart(&self, app: &AppHandle) {
        let st = self
            .status
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        if !st.bundled {
            return;
        }
        if let Some(pid) = st.pid {
            self.set_intent_restart();
            self.terminate_child(Some(pid));
            return;
        }
        if st.state == ServerPhase::Failed
            && self
                .monitor_running
                .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
                .is_ok()
        {
            // Failed 恢复：清意图为 RUN，重开监控线程（run_loop 会重新探测端口并 spawn）
            self.store_intent(INTENT_RUN);
            let app = app.clone();
            std::thread::spawn(move || run_loop(app));
        } else {
            // Restarting 退避窗口内监控仍存活：置 RESTART 意图立即唤醒 condvar 退避休眠
            if st.state == ServerPhase::Restarting {
                self.set_intent_restart();
            }
            emit_status(app, &st);
        }
    }

    fn update_status(&self, app: Option<&AppHandle>, mutate: impl FnOnce(&mut ServerStatus)) {
        let st = {
            let mut guard = self.status.lock().unwrap_or_else(|e| e.into_inner());
            mutate(&mut guard);
            guard.clone()
        };
        if let Some(app) = app {
            emit_status(app, &st);
        }
    }
}

fn emit_status(app: &AppHandle, st: &ServerStatus) {
    let _ = app.emit("server://status", st);
}

/// Windows 下杀进程树（seedagent 会派生 subagent 子进程）。
#[cfg(target_os = "windows")]
pub fn kill_tree(pid: u32) {
    use std::os::windows::process::CommandExt;
    let _ = std::process::Command::new("taskkill")
        .args(["/PID", &pid.to_string(), "/T", "/F"])
        .creation_flags(0x0800_0000) // CREATE_NO_WINDOW
        .status();
}

#[cfg(not(target_os = "windows"))]
pub fn kill_tree(pid: u32) {
    let _ = std::process::Command::new("kill")
        .args(["-TERM", &pid.to_string()])
        .status();
}

/// setup 钩子调用：检测 bundled、准备 token；spawn/监控由 Task 3 的 start_background 接管。
pub fn init(app: &AppHandle) -> ServerManager {
    #[cfg(mobile)]
    {
        // 移动端绝不会打包内置 Node 服务端，直接返回 Unavailable 跳过目录/`.env` 探针
        let _ = app;
        let status = Mutex::new(ServerStatus {
            bundled: false,
            state: ServerPhase::Unavailable,
            port: None,
            url: None,
            token: None,
            pid: None,
            last_error: None,
            data_dir: None,
        });
        ServerManager {
            bundled: false,
            data_dir: PathBuf::new(),
            preferred_port: None,
            server_dir: None,
            token: String::new(),
            status,
            intent: (Mutex::new(INTENT_RUN), Condvar::new()),
            monitor_running: AtomicBool::new(false),
            #[cfg(target_os = "windows")]
            active_job: Mutex::new(None),
        }
    }
    #[cfg(desktop)]
    {
        let resource_dir = match app.path().resource_dir() {
            Ok(dir) => Some(dir),
            Err(err) => {
                log::warn!("[server] failed to resolve resource_dir: {err}");
                None
            }
        };
        let server_dir = resolve_server_dir(resource_dir.as_deref());
        let bundled = server_dir.is_some();
        // ⚠ 勿用 app.path().executable_dir()：Tauri 只是 dirs::executable_dir() 的薄包装，
        // 而 dirs 在 Windows 上恒返回 None（文档表格明确 Windows 列为 –）——
        // 会导致 .env 永远不被读取。改用 current_exe（GetModuleFileNameW，Windows 可靠）。
        let exe_dir = std::env::current_exe()
            .ok()
            .and_then(|p| p.parent().map(Path::to_path_buf));
        // dev（tauri dev）与打包版并行运行：数据目录默认 ~/.seedcode-dev、端口用独立区间，
        // 详见 resolve_default_data_dir_with_home / port_candidates 注释
        let dev = tauri::is_dev();
        let env_cfg = load_env_config(exe_dir.as_deref());
        let base_home = resolve_base_home_dir(app);
        let data_dir = resolve_default_data_dir_with_home(
            exe_dir.as_deref(),
            env_cfg.data_dir.as_deref(),
            dev,
            &base_home,
        );
        // 诊断：确认 .env 加载链路（exe_dir → .env → DATA_DIR/PORT → 最终 data_dir）。
        // 落到 tauri-plugin-log（%LOCALAPPDATA%\{identifier}\logs）；
        // 只记本约定键的解析值，不转储文件全文（防用户把敏感键写进 .env 后随日志落盘）
        log::info!(
            "[server][diag] dev={} exe_dir={:?} env_exists={} DATA_DIR={:?} PORT={:?} data_dir={:?}",
            dev,
            exe_dir,
            env_cfg.exists,
            env_cfg.data_dir,
            env_cfg.port_raw,
            data_dir
        );

        let token = if bundled { load_or_create_token(&data_dir) } else { String::new() };

        let status = Mutex::new(ServerStatus {
            bundled,
            state: if bundled {
                ServerPhase::Starting
            } else {
                ServerPhase::Unavailable
            },
            port: None,
            url: None,
            token: if bundled { Some(token.clone()) } else { None },
            pid: None,
            last_error: None,
            data_dir: if bundled { Some(data_dir.to_string_lossy().into_owned()) } else { None },
        });

        ServerManager {
            bundled,
            data_dir,
            preferred_port: env_cfg.port,
            server_dir,
            token,
            status,
            intent: (Mutex::new(INTENT_RUN), Condvar::new()),
            monitor_running: AtomicBool::new(false),
            #[cfg(target_os = "windows")]
            active_job: Mutex::new(None),
        }
    }
}

/// 应用退出（RunEvent::Exit / 托盘 quit）时调用。
/// 注意：本函数并非唯一保障——spawn 的子进程已绑 Windows Job Object
/// （KILL_ON_JOB_CLOSE），父进程任何方式退出（崩溃/被强杀/Ctrl+C）内核都会
/// 收掉整个 node 进程树；正常退出时通过锁外 drop(job) 原子杀树，无 job 时回退 taskkill。
pub fn shutdown(app: &AppHandle) {
    if let Some(mgr) = app.try_state::<ServerManager>() {
        mgr.set_intent_stop();
        let pid = mgr.status().pid;
        mgr.terminate_child(pid);
    }
}

/// 端口是否已可建立 TCP 连接（node 的 serve() 开始监听 ≈ API 可用）。
/// 纯连接级探测，非 HTTP 健康检查：不产生请求，只验证监听已就绪。
fn port_is_open(port: u16) -> bool {
    let Ok(mut addrs) = ("127.0.0.1", port).to_socket_addrs() else {
        return false;
    };
    let Some(addr) = addrs.next() else {
        return false;
    };
    TcpStream::connect_timeout(&addr, Duration::from_millis(200)).is_ok()
}

/// 把子进程绑进 Job Object（KILL_ON_JOB_CLOSE）：父进程退出（无论何种方式）
/// 时内核自动终止 Job 内全部进程——对崩溃、被强杀、Ctrl+C 等"不经过
/// RunEvent::Exit"的退出路径是唯一可靠的清理手段。
/// Job 句柄由 ServerManager.active_job 托管：重启与退出时在锁外 drop 即原子杀树，
/// 不再 mem::forget 泄漏句柄。
#[cfg(target_os = "windows")]
fn attach_job(child: &std::process::Child) -> Result<win32job::Job, String> {
    use std::os::windows::io::AsRawHandle;
    let mut info = win32job::ExtendedLimitInfo::new();
    info.limit_kill_on_job_close();
    let job = win32job::Job::create_with_limit_info(&info)
        .map_err(|e| format!("create job: {e}"))?;
    job.assign_process(child.as_raw_handle() as isize)
        .map_err(|e| format!("assign process: {e}"))?;
    Ok(job)
}

fn spawn_child(
    server_dir: &Path,
    data_dir: &Path,
    port: u16,
    token: &str,
) -> std::io::Result<std::process::Child> {
    let logs = data_dir.join("logs");
    std::fs::create_dir_all(&logs)?;
    let stdout = std::fs::OpenOptions::new()
        .create(true).write(true).truncate(true)
        .open(logs.join("desktop-stdout.log"))?;
    let stderr = std::fs::OpenOptions::new()
        .create(true).write(true).truncate(true)
        .open(logs.join("desktop-stderr.log"))?;
    let mut cmd = std::process::Command::new(server_dir.join(node_binary_name()));
    cmd.arg("seedserver.mjs")
        .current_dir(server_dir)
        .env("PORT", port.to_string())
        .env("BEARER_TOKEN", token)
        .env("DATA_DIR", data_dir)
        .env("NODE_ENV", "production")
        // 单文件 bundle 部署：显式指定代码根，供服务端定位 .env 与资源
        // （见 seedagent src/config/paths.ts / env-loader.ts）
        .env("SEEDAGENT_CODE_ROOT", server_dir.join("dist"))
        .stdout(std::process::Stdio::from(stdout))
        .stderr(std::process::Stdio::from(stderr));
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    cmd.spawn()
}

/// setup 里调用：spawn + 退出监控（阻塞线程，不占 async 运行时）。
pub fn start_background(app: &AppHandle) {
    let app = app.clone();
    std::thread::spawn(move || run_loop(app));
}

fn run_loop(app: AppHandle) {
    let mgr = match app.try_state::<ServerManager>() {
        Some(m) => m,
        None => return,
    };
    // 监控存活标志：线程启动即置位，所有退出路径复位（request_restart 据此判断可否重开监控）
    mgr.monitor_running.store(true, Ordering::SeqCst);
    if !mgr.bundled {
        mgr.monitor_running.store(false, Ordering::SeqCst);
        return;
    }
    let data_dir = mgr.data_dir.clone();
    let token = mgr.token.clone();
    let server_dir = match &mgr.server_dir {
        Some(d) => d.clone(),
        None => {
            mgr.monitor_running.store(false, Ordering::SeqCst);
            return;
        }
    };

    // 选端口：<exe 目录>/.env 的 PORT 意向 → 本版本区间（dev 18889~18898 / 打包版 18789~18798）；
    // 端口已被占用一律顺延，绝不探测/复用已有监听者（避免免鉴权 /api/health 误判与误杀其他实例）
    let dev = tauri::is_dev();
    let chosen = port_candidates(mgr.preferred_port, dev)
        .into_iter()
        .find(|&port| !port_is_open(port));
    let Some(port) = chosen else {
        let range = if dev { 18889..=18898 } else { 18789..=18798 };
        let range_label = format!("{}~{}", range.start(), range.end());
        let err_msg = match mgr.preferred_port {
            Some(p) if !range.contains(&p) => format!("端口 {p} 及 {range_label} 全被占用"),
            _ => format!("端口 {range_label} 全被占用"),
        };
        mgr.update_status(Some(&app), |st| {
            st.state = ServerPhase::Failed;
            st.last_error = Some(err_msg);
        });
        mgr.monitor_running.store(false, Ordering::SeqCst);
        return;
    };
    let url = format!("http://127.0.0.1:{port}");

    let mut backoff = Duration::from_secs(1);
    let mut consecutive_failures: u32 = 0;
    'supervise: loop {
        // 退避睡眠或重启唤醒期间可能已触发退出/重启：spawn 前复查 STOP 意图，
        // 若残留 RESTART 意图则先消费并复位计数/退避，避免新子进程在 Starting 轮询期被误杀
        let pre_intent = mgr.load_intent();
        if pre_intent == INTENT_STOP {
            mgr.monitor_running.store(false, Ordering::SeqCst);
            return;
        }
        if pre_intent == INTENT_RESTART {
            mgr.store_intent(INTENT_RUN);
            consecutive_failures = 0;
            backoff = Duration::from_secs(1);
        }
        match spawn_child(&server_dir, &data_dir, port, &token) {
            Ok(mut child) => {
                let pid = child.id();
                // 绑定 Job Object 并托管到 ServerManager.active_job：重启/退出时锁外 drop
                // 即原子杀树；父进程崩溃/强杀时 OS 关闭句柄同样杀掉 node 进程树。
                #[cfg(target_os = "windows")]
                match attach_job(&child) {
                    Ok(job) => mgr.set_active_job(Some(job)),
                    Err(e) => {
                        mgr.set_active_job(None);
                        log::warn!("[server] attach_job failed (fall back to taskkill on exit): {e}");
                    }
                }
                let started = std::time::Instant::now();
                // 先报 Starting（带 pid/port，url 留空）：node 冷启动需要 1~5s 才开始
                // 监听端口，此期间前端显示启动画面且不发任何请求
                mgr.update_status(Some(&app), |st| {
                    st.state = ServerPhase::Starting;
                    st.port = Some(port);
                    st.pid = Some(pid);
                });
                // 轮询等待端口真正监听（纯 TCP 连接探测）：监听成功才置 Running，
                // 保证前端拿到 url 时服务已可用——避免启动窗口期的连接拒绝报错
                let mut listening = false;
                let listen_deadline = started + Duration::from_secs(30);
                loop {
                    let poll_intent = mgr.load_intent();
                    if poll_intent == INTENT_STOP {
                        mgr.terminate_child(Some(pid));
                        let _ = child.wait();
                        #[cfg(target_os = "windows")]
                        mgr.set_active_job(None);
                        mgr.update_status(None, |st| {
                            st.pid = None;
                        });
                        mgr.monitor_running.store(false, Ordering::SeqCst);
                        return;
                    }
                    if poll_intent == INTENT_RESTART {
                        mgr.terminate_child(Some(pid));
                        let _ = child.wait();
                        #[cfg(target_os = "windows")]
                        mgr.set_active_job(None);
                        mgr.update_status(None, |st| {
                            st.pid = None;
                        });
                        mgr.store_intent(INTENT_RUN);
                        consecutive_failures = 0;
                        backoff = Duration::from_secs(1);
                        continue 'supervise;
                    }
                    if child.try_wait().map(|s| s.is_some()).unwrap_or(false) {
                        break; // 进程在监听前就退出/被杀 → 交给下方 wait 分支按退避机制处理
                    }
                    if std::time::Instant::now() >= listen_deadline {
                        break;
                    }
                    if port_is_open(port) {
                        listening = true;
                        break;
                    }
                    let _ = mgr.wait_backoff(Duration::from_millis(250));
                }
                if !listening && child.try_wait().map(|s| s.is_none()).unwrap_or(false) {
                    // 30s 仍未监听且进程还活着：杀掉转 Failed（留着只会占端口不干活）
                    mgr.terminate_child(Some(pid));
                    let _ = child.wait();
                    mgr.update_status(Some(&app), |st| {
                        st.state = ServerPhase::Failed;
                        st.pid = None;
                        st.last_error = Some("服务进程 30s 内未开始监听端口".into());
                    });
                    mgr.monitor_running.store(false, Ordering::SeqCst);
                    return;
                }
                if listening {
                    mgr.update_status(Some(&app), |st| {
                        st.state = ServerPhase::Running;
                        st.port = Some(port);
                        st.url = Some(url.clone());
                        st.pid = Some(pid);
                        st.last_error = None;
                    });
                }
                let exit = child.wait();
                // 子进程已退出：释放本次 Job（锁外 drop），同时清掉可能残留的孙进程，
                // 并立即清空已退出进程的 pid，防止窗口期重启/关闭误命中旧 PID
                #[cfg(target_os = "windows")]
                mgr.set_active_job(None);
                mgr.update_status(None, |st| {
                    st.pid = None;
                });
                let uptime = started.elapsed();
                let code = exit.ok().and_then(|s| s.code()).unwrap_or(-1);

                let intent = mgr.load_intent();
                if intent == INTENT_STOP {
                    mgr.monitor_running.store(false, Ordering::SeqCst);
                    return; // 正常退出路径，进程已结束
                }
                if intent == INTENT_RESTART {
                    mgr.store_intent(INTENT_RUN);
                    consecutive_failures = 0;
                    backoff = Duration::from_secs(1);
                    continue; // 用户请求的重启：立即重拉
                }

                if uptime >= Duration::from_secs(30) {
                    consecutive_failures = 0;
                } else {
                    consecutive_failures += 1;
                }
                if consecutive_failures >= 5 {
                    mgr.update_status(Some(&app), |st| {
                        st.state = ServerPhase::Failed;
                        st.pid = None;
                        st.last_error = Some(format!("连续快速退出 5 次，最后退出码 {code}"));
                    });
                    mgr.monitor_running.store(false, Ordering::SeqCst);
                    return;
                }
                mgr.update_status(Some(&app), |st| {
                    st.state = ServerPhase::Restarting;
                    st.pid = None;
                    st.last_error = Some(format!("进程退出（码 {code}），{}s 后重启", backoff.as_secs()));
                });
                let wake_intent = mgr.wait_backoff(backoff);
                if wake_intent == INTENT_STOP {
                    mgr.monitor_running.store(false, Ordering::SeqCst);
                    return;
                }
                if wake_intent == INTENT_RESTART {
                    mgr.store_intent(INTENT_RUN);
                    consecutive_failures = 0;
                    backoff = Duration::from_secs(1);
                    continue;
                }
                backoff = std::cmp::min(backoff * 2, Duration::from_secs(15));
            }
            Err(e) => {
                mgr.update_status(Some(&app), |st| {
                    st.state = ServerPhase::Failed;
                    st.pid = None;
                    st.last_error = Some(format!("spawn 失败: {e}"));
                });
                mgr.monitor_running.store(false, Ordering::SeqCst);
                return;
            }
        }
    }
}

#[tauri::command]
pub fn server_status(state: tauri::State<'_, ServerManager>) -> ServerStatus {
    state.status()
}

#[tauri::command]
pub async fn server_restart(app: AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        if let Some(mgr) = app.try_state::<ServerManager>() {
            mgr.request_restart(&app);
        }
    })
    .await
    .map_err(|err| err.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn home_dir() -> PathBuf {
        std::env::var_os("USERPROFILE")
            .filter(|v| !v.is_empty())
            .or_else(|| std::env::var_os("HOME").filter(|v| !v.is_empty()))
            .map(PathBuf::from)
            .unwrap_or_else(std::env::temp_dir)
    }

    fn resolve_data_dir(exe_dir: &Path, raw: &str) -> PathBuf {
        resolve_data_dir_with_home(exe_dir, raw, &home_dir())
    }

    fn resolve_default_data_dir(
        exe_dir: Option<&Path>,
        env_data_dir: Option<&str>,
        dev: bool,
    ) -> PathBuf {
        resolve_default_data_dir_with_home(exe_dir, env_data_dir, dev, &home_dir())
    }

    fn temp_home(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "seedcode-server-test-{}-{}",
            tag,
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn load_env_config_parses_port() {
        let exe = temp_home("port-ok");
        std::fs::write(exe.join(".env"), "BEARER_TOKEN=x\nPORT=18789\n").unwrap();
        let cfg = load_env_config(Some(&exe));
        assert!(cfg.exists);
        assert_eq!(cfg.port, Some(18789));
        let _ = std::fs::remove_dir_all(&exe);
    }

    #[test]
    fn load_env_config_missing_or_invalid_port() {
        let exe = temp_home("port-miss");
        let missing = load_env_config(Some(&exe));
        assert!(!missing.exists);
        assert_eq!(missing.port, None);
        std::fs::write(exe.join(".env"), "PORT=notanumber\n").unwrap();
        let invalid = load_env_config(Some(&exe));
        assert!(invalid.exists);
        assert_eq!(invalid.port, None);
        let _ = std::fs::remove_dir_all(&exe);
    }

    #[test]
    fn parse_env_value_trims_and_strips_quotes() {
        let content = "DATA_DIR =  \"D:/some dir/data\"  \nOTHER=1\n";
        assert_eq!(
            parse_env_value(content, "DATA_DIR").as_deref(),
            Some("D:/some dir/data")
        );
        assert_eq!(parse_env_value(content, "MISSING"), None);
    }

    #[test]
    fn parse_env_value_strips_inline_comment_and_keeps_hash_in_quotes() {
        // 行内注释（用户 .env 最自然的写法）：未加引号值遇 # 截断
        let content = "DATA_DIR=data      # 数据目录说明\nPORT=18800 # port\n";
        assert_eq!(parse_env_value(content, "DATA_DIR").as_deref(), Some("data"));
        assert_eq!(parse_env_value(content, "PORT").as_deref(), Some("18800"));
        // 配对引号包裹：# 属于值本身
        let quoted = "DATA_DIR=\"D:/da#ta\" # comment\n";
        assert_eq!(
            parse_env_value(quoted, "DATA_DIR").as_deref(),
            Some("D:/da#ta")
        );
    }

    #[test]
    fn load_env_config_empty_data_dir_treated_as_undefined() {
        let dir = temp_home("env-datadir");
        std::fs::write(dir.join(".env"), "DATA_DIR=\n").unwrap();
        assert_eq!(load_env_config(Some(&dir)).data_dir, None);
        std::fs::write(dir.join(".env"), "DATA_DIR=data\n").unwrap();
        assert_eq!(
            load_env_config(Some(&dir)).data_dir.as_deref(),
            Some("data")
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn resolve_data_dir_relative_absolute_and_home() {
        let exe = Path::new("/exe-dir");
        // 相对路径：相对 exe 目录（便携语义）
        assert_eq!(resolve_data_dir(exe, "data"), PathBuf::from("/exe-dir").join("data"));
        assert_eq!(resolve_data_dir(exe, " ./data "), PathBuf::from("/exe-dir").join("./data"));
        // 绝对路径：直接用
        let abs = std::env::temp_dir();
        assert_eq!(resolve_data_dir(exe, abs.to_str().unwrap()), abs);
        // ~/ 展开（与服务端 paths.ts 约定一致）
        assert_eq!(resolve_data_dir(exe, "~"), home_dir());
        assert_eq!(resolve_data_dir(exe, "~/seedcode-data"), home_dir().join("seedcode-data"));
    }

    #[test]
    fn resolve_default_data_dir_env_override_and_fallback() {
        // 打包版默认 ~/.seedcode
        let default = home_dir().join(".seedcode");
        // exe 目录缺失/无 .env/.env 无 DATA_DIR/DATA_DIR 为空 → 默认 ~/.seedcode
        assert_eq!(resolve_default_data_dir(None, None, false), default);
        let dir = temp_home("default-datadir");
        let cfg = load_env_config(Some(&dir));
        assert_eq!(
            resolve_default_data_dir(Some(&dir), cfg.data_dir.as_deref(), false),
            default
        );
        std::fs::write(dir.join(".env"), "DATA_DIR=\n").unwrap();
        let cfg = load_env_config(Some(&dir));
        assert_eq!(
            resolve_default_data_dir(Some(&dir), cfg.data_dir.as_deref(), false),
            default
        );
        // 有 DATA_DIR → 覆盖（相对 exe 目录）
        std::fs::write(dir.join(".env"), "PORT=18790\nDATA_DIR=data\n").unwrap();
        let cfg = load_env_config(Some(&dir));
        assert_eq!(
            resolve_default_data_dir(Some(&dir), cfg.data_dir.as_deref(), false),
            dir.join("data")
        );
        // dev（tauri dev）默认 ~/.seedcode-dev（隔离）；.env 覆盖仍优先
        let dev_default = home_dir().join(".seedcode-dev");
        assert_eq!(resolve_default_data_dir(None, None, true), dev_default);
        std::fs::write(dir.join(".env"), "DATA_DIR=\n").unwrap();
        let cfg = load_env_config(Some(&dir));
        assert_eq!(
            resolve_default_data_dir(Some(&dir), cfg.data_dir.as_deref(), true),
            dev_default
        );
        std::fs::write(dir.join(".env"), "DATA_DIR=data\n").unwrap();
        let cfg = load_env_config(Some(&dir));
        assert_eq!(
            resolve_default_data_dir(Some(&dir), cfg.data_dir.as_deref(), true),
            dir.join("data")
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn port_candidates_preferred_first_and_dedup() {
        assert_eq!(port_candidates(Some(9000), false), {
            let mut v: Vec<u16> = vec![9000];
            v.extend(18789..=18798);
            v
        });
        assert_eq!(port_candidates(Some(18789), false).first(), Some(&18789));
        assert_eq!(port_candidates(Some(18789), false).len(), 10);
        assert_eq!(port_candidates(None, false).len(), 10);
    }

    #[test]
    fn port_candidates_in_range_preferred_first() {
        // 区间内的意向端口也必须排在候选首位（PORT 意向优先）
        assert_eq!(port_candidates(Some(18795), false).first(), Some(&18795));
    }

    #[test]
    fn port_candidates_dev_uses_isolated_range() {
        // dev（tauri dev）与打包版区间隔离：18889~18898，互不探活
        assert_eq!(
            port_candidates(None, true),
            (18889..=18898).collect::<Vec<_>>()
        );
        // dev 显式 PORT 意向仍优先（可指到任意端口）
        assert_eq!(port_candidates(Some(9000), true).first(), Some(&9000));
    }

    #[test]
    fn token_created_then_reused() {
        let dir = temp_home("token");
        let t1 = load_or_create_token(&dir);
        assert!(uuid::Uuid::parse_str(&t1).is_ok());
        let t2 = load_or_create_token(&dir);
        assert_eq!(t1, t2);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn port_is_open_detects_listener() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        assert!(port_is_open(port));
        // 释放后连接应被拒绝；先用重绑验证端口确已空闲，避免极端竞态误报
        drop(listener);
        if std::net::TcpListener::bind(("127.0.0.1", port)).is_ok() {
            assert!(!port_is_open(port));
        }
    }

    #[test]
    fn seedagent_dir_probe_decoupled_from_node_binary() {
        // 杀软隔离 node.exe 而 web/ 完好的形态：UI 探针（web/index.html）应能命中
        // 同一候选目录，服务端探针补回 node.exe 后也能命中同一目录。候选序固定
        // （resource_dir 优先），不受 debug_assertions 下的 cwd 侧 staging 目录影响，
        // release 构建则彻底关闭 cwd 扫描（见 resolve_seedagent_dir 注释）。
        let base = std::env::temp_dir().join(format!(
            "seedcode-server-test-dirprobe-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&base);
        let resource_dir = base.join("res");
        let sa = resource_dir.join("resources").join("seedagent");
        std::fs::create_dir_all(sa.join("web")).unwrap();
        std::fs::write(sa.join("web").join("index.html"), b"<html/>").unwrap();
        assert_eq!(
            resolve_seedagent_dir(Some(&resource_dir), "web/index.html"),
            Some(sa.clone())
        );
        std::fs::write(sa.join(node_binary_name()), b"x").unwrap();
        assert_eq!(resolve_server_dir(Some(&resource_dir)), Some(sa));
        // resource_dir 为 None 且探针不存在时直接返回 None（绝不静默把 "." 当 resource_dir）
        assert_eq!(
            resolve_seedagent_dir(None, "__nonexistent_probe_file__"),
            None
        );
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn wait_backoff_wakes_immediately_on_intent_change() {
        let mgr = std::sync::Arc::new(ServerManager {
            bundled: false,
            data_dir: PathBuf::new(),
            preferred_port: None,
            server_dir: None,
            token: String::new(),
            status: Mutex::new(ServerStatus {
                bundled: false,
                state: ServerPhase::Unavailable,
                port: None,
                url: None,
                token: None,
                pid: None,
                last_error: None,
                data_dir: None,
            }),
            intent: (Mutex::new(INTENT_RUN), Condvar::new()),
            monitor_running: AtomicBool::new(false),
            #[cfg(target_os = "windows")]
            active_job: Mutex::new(None),
        });
        let mgr_bg = mgr.clone();
        let handle = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(30));
            mgr_bg.set_intent_stop();
        });
        let started = std::time::Instant::now();
        let intent = mgr.wait_backoff(Duration::from_secs(10));
        handle.join().unwrap();
        assert_eq!(intent, INTENT_STOP);
        assert!(started.elapsed() < Duration::from_secs(2));
    }
}
