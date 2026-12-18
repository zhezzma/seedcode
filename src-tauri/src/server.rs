use serde::Serialize;
#[cfg(desktop)]
use std::net::{TcpStream, ToSocketAddrs};
#[cfg(desktop)]
use std::path::{Path, PathBuf};
#[cfg(desktop)]
use std::sync::atomic::{AtomicBool, Ordering};
#[cfg(desktop)]
use std::sync::Condvar;
use std::sync::Mutex;
#[cfg(desktop)]
use std::time::Duration;
use tauri::AppHandle;
#[cfg(desktop)]
use tauri::{Emitter, Manager};

/// 从 .env 文本内容中读取 key 的首个定义（简易解析，dotenv 子集：
/// 键值两边容忍空格；未加引号的值遇 # 截断行内注释；配对引号包裹则整体为值、
/// 内部 # 不算注释；入口先剥离 Windows UTF-8 BOM；桌面端只读不写该文件）。
#[cfg(desktop)]
fn parse_env_value(content: &str, key: &str) -> Option<String> {
    let content = content.strip_prefix('\u{FEFF}').unwrap_or(content);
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
#[cfg(desktop)]
#[derive(Default)]
struct EnvConfig {
    exists: bool,
    data_dir: Option<String>,
    port_raw: Option<String>,
    port: Option<u16>,
}

#[cfg(desktop)]
fn load_env_config(exe_dir: Option<&Path>) -> EnvConfig {
    let Some(content) = exe_dir.and_then(|d| std::fs::read_to_string(d.join(".env")).ok()) else {
        return EnvConfig::default();
    };
    let data_dir = parse_env_value(&content, "DATA_DIR").filter(|v| !v.trim().is_empty());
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
/// 依次兜底 `USERPROFILE`/`HOME` → `app.path().app_data_dir()`。
/// 绝不静默回退 `"."` 或 `std::env::temp_dir()`（临时目录可能被系统清理或跨用户共享，
/// 会导致数据与 desktop.json 凭据丢失或暴露）。
#[cfg(desktop)]
fn resolve_base_home_dir(app: &AppHandle) -> Result<PathBuf, String> {
    match app.path().home_dir() {
        Ok(dir) => return Ok(dir),
        Err(err) => log::warn!("[server] app.path().home_dir() failed: {err}"),
    }
    if let Some(dir) = std::env::var_os("USERPROFILE")
        .filter(|v| !v.is_empty())
        .or_else(|| std::env::var_os("HOME").filter(|v| !v.is_empty()))
        .map(PathBuf::from)
    {
        return Ok(dir);
    }
    match app.path().app_data_dir() {
        Ok(dir) => {
            log::warn!(
                "[server] USERPROFILE/HOME unavailable; falling back to app_data_dir {:?}",
                dir
            );
            return Ok(dir);
        }
        Err(err) => log::warn!("[server] app.path().app_data_dir() failed: {err}"),
    }
    Err("无法解析用户主目录或应用数据目录，请在程序同级 .env 中通过 DATA_DIR 显式指定数据目录".into())
}

/// 把 .env 里的 DATA_DIR 原始值解析成绝对路径：
/// 绝对路径直接用；相对路径相对 exe_dir（便携语义：DATA_DIR=data → <exe 目录>\\data）；
/// 支持 ~/ 与 Windows ~\ 前缀展开（与服务端 paths.ts 约定一致）。
#[cfg(desktop)]
fn resolve_data_dir_with_home(exe_dir: &Path, raw: &str, home: &Path) -> PathBuf {
    let raw = raw.trim();
    if raw == "~" {
        return home.to_path_buf();
    }
    if let Some(rest) = raw.strip_prefix("~/").or_else(|| raw.strip_prefix(r"~\")) {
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
#[cfg(desktop)]
fn resolve_default_data_dir_with_home(
    exe_dir: Option<&Path>,
    env_data_dir: Option<&str>,
    dev: bool,
    home: &Path,
) -> PathBuf {
    exe_dir
        .zip(env_data_dir.filter(|v| !v.trim().is_empty()))
        .map(|(d, raw)| resolve_data_dir_with_home(d, raw, home))
        .unwrap_or_else(|| home.join(if dev { ".seedcode-dev" } else { ".seedcode" }))
}

/// 解析最终数据目录：若 `.env` 已给出不依赖 `~` 的显式 `DATA_DIR`（绝对路径或相对 exe 目录），
/// 即使主目录不可用也可直接解析；否则必须存在有效的 `base_home`，绝不回退临时目录。
#[cfg(desktop)]
fn resolve_data_dir_checked(
    exe_dir: Option<&Path>,
    env_data_dir: Option<&str>,
    dev: bool,
    base_home: Result<&Path, &str>,
) -> Result<PathBuf, String> {
    let env_data_dir = env_data_dir.filter(|v| !v.trim().is_empty());
    if let Some((dir, raw)) = exe_dir.zip(env_data_dir) {
        let trimmed = raw.trim();
        if !trimmed.is_empty()
            && trimmed != "~"
            && !trimmed.starts_with("~/")
            && !trimmed.starts_with(r"~\")
        {
            let p = Path::new(trimmed);
            return Ok(if p.is_absolute() {
                p.to_path_buf()
            } else {
                dir.join(p)
            });
        }
    }
    let home = base_home.map_err(str::to_string)?;
    Ok(resolve_default_data_dir_with_home(
        exe_dir,
        env_data_dir,
        dev,
        home,
    ))
}

/// 端口候选：用户意向优先，随后 18789~18798（去重）。
/// dev（tauri dev）用独立区间 18889~18898：与打包版区间隔离，
/// 端口已被占用一律顺延到下一个空闲候选端口，避免与同机其他实例争用。
#[cfg(desktop)]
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
#[cfg(desktop)]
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
    if let Err(err) = std::fs::create_dir_all(data_dir) {
        log::warn!(
            "[server] failed to create data_dir {:?} for desktop.json: {err}",
            data_dir
        );
    }
    let json = serde_json::json!({ "bearerToken": token });
    match serde_json::to_string_pretty(&json) {
        Ok(serialized) => {
            if let Err(err) = std::fs::write(&file, serialized) {
                log::warn!("[server] failed to persist token to {:?}: {err}", file);
            }
        }
        Err(err) => {
            log::warn!("[server] failed to serialize desktop.json: {err}");
        }
    }
    token
}

#[cfg(desktop)]
const INTENT_RUN: u8 = 0;
#[cfg(desktop)]
const INTENT_RESTART: u8 = 1;
#[cfg(desktop)]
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

/// 当前存活且尚未被终止/回收的子进程的单一受锁句柄：
/// 所有终止路径（`request_restart`、`shutdown`、`run_loop` Starting 中断/超时）必须先从
/// `ServerManager.active_child` 原子 `take()` 认领再在锁外杀树——保证每个子进程至多终止一次，
/// 且绝不依赖可能已过期的 `ServerStatus.pid` 快照回退 `kill_tree`，消除双次 kill 与 PID 复用误杀竞态。
#[cfg(desktop)]
enum ActiveChild {
    /// Windows 下绑定成功的 Job Object（KILL_ON_JOB_CLOSE）：锁外 drop 即由内核原子杀树。
    #[cfg(target_os = "windows")]
    Job(win32job::Job),
    /// Unix（独立进程组 pgid == pid）或 Windows 下 `attach_job` 失败时的 PID 回退。
    Pid(u32),
}

pub struct ServerManager {
    bundled: bool,
    #[cfg(desktop)]
    data_dir: Option<PathBuf>,
    /// `<exe 目录>/.env` 中解析出的 PORT 意向（init 时一次性读取，供 run_loop 复用）
    #[cfg(desktop)]
    preferred_port: Option<u16>,
    #[cfg(desktop)]
    server_dir: Option<PathBuf>,
    #[cfg(desktop)]
    token: String,
    status: Mutex<ServerStatus>,
    /// 生命周期意图（INTENT_RUN / INTENT_RESTART / INTENT_STOP）+ 条件变量：
    /// 替代不可中断的 thread::sleep(backoff)，让重启/退出指令即时唤醒退避休眠
    #[cfg(desktop)]
    intent: (Mutex<u8>, Condvar),
    /// 监控线程存活标志：run_loop 启动置位、所有退出路径复位；request_restart 据此判断可否重开监控
    #[cfg(desktop)]
    monitor_running: AtomicBool,
    /// 当前活跃子进程的单一受锁终止句柄：任何终止路径均先 `take()` 再锁外杀树，
    /// 保证至多终止一次；Windows 下父进程崩溃/强杀时同样由 OS 关闭 Job 句柄触发杀树
    #[cfg(desktop)]
    active_child: Mutex<Option<ActiveChild>>,
}

/// resources/seedagent 里的 node 可执行文件名（非 Windows 平台也要能编译，本期只打 Windows 包）。
#[cfg(all(desktop, target_os = "windows"))]
fn node_binary_name() -> &'static str {
    "node.exe"
}

#[cfg(all(desktop, not(target_os = "windows")))]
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
#[cfg(desktop)]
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
#[cfg(desktop)]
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
}

#[cfg(desktop)]
impl ServerManager {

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
        let mut guard = self.intent.0.lock().unwrap_or_else(|e| e.into_inner());
        if *guard != INTENT_STOP {
            *guard = INTENT_RESTART;
            self.intent.1.notify_all();
        }
    }

    pub fn set_intent_stop(&self) {
        self.store_intent(INTENT_STOP);
    }

    /// 仅当当前意图仍为 `INTENT_RESTART` 时复位为 `INTENT_RUN`（绝不覆盖并发写入的 `INTENT_STOP`）。
    fn clear_restart_intent(&self) {
        let mut guard = self.intent.0.lock().unwrap_or_else(|e| e.into_inner());
        if *guard == INTENT_RESTART {
            *guard = INTENT_RUN;
        }
    }

    fn set_active_child(&self, child: Option<ActiveChild>) {
        // 旧句柄移至锁外再 drop，避免 Windows Job CloseHandle / 内核杀树发生在锁内
        let prev = {
            let mut guard = self.active_child.lock().unwrap_or_else(|e| e.into_inner());
            std::mem::replace(&mut *guard, child)
        };
        drop(prev);
    }

    fn take_active_child(&self) -> Option<ActiveChild> {
        self.active_child
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
    }

    /// 原子认领并终止当前活跃子进程树（至多执行一次）：
    /// 若已被其他路径认领或子进程已退出清理则直接返回（绝不重复杀树）。
    fn terminate_active_child(&self) {
        if let Some(handle) = self.take_active_child() {
            terminate_active_handle(handle);
        }
    }

    /// 前端「重启服务」按钮：
    /// - 若已收到 STOP 意图直接忽略；
    /// - Failed 终态（监控已退出）：绝不改写为 `INTENT_RESTART`，认领存活标志并重开监控线程，回到启动序列（重新探测端口 + spawn）；
    /// - 非 Failed 状态：先置 `INTENT_RESTART` 再原子认领活跃句柄并在锁外终止进程树，
    ///   确保活跃子进程退出时 `run_loop` 必能见到 `INTENT_RESTART`（且绝不二次杀树或误杀新子进程）；
    ///   无活跃子进程（Restarting 退避窗口或刚退出尚未切态）时同样即时唤醒 condvar 退避休眠。
    pub fn request_restart(&self, app: &AppHandle) {
        if self.load_intent() == INTENT_STOP {
            return;
        }
        let st = self
            .status
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        if !st.bundled {
            return;
        }
        if st.state == ServerPhase::Failed {
            if self.load_intent() != INTENT_STOP
                && self
                    .monitor_running
                    .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
                    .is_ok()
            {
                // Failed 恢复：清意图为 RUN（绝不覆盖并发写入的 STOP），重开监控线程
                let mut guard = self.intent.0.lock().unwrap_or_else(|e| e.into_inner());
                if *guard == INTENT_STOP {
                    drop(guard);
                    self.monitor_running.store(false, Ordering::SeqCst);
                    return;
                }
                *guard = INTENT_RUN;
                self.intent.1.notify_all();
                drop(guard);
                let app = app.clone();
                std::thread::spawn(move || run_loop(app));
            } else {
                emit_status(app, &st);
            }
            return;
        }
        if matches!(
            st.state,
            ServerPhase::Restarting | ServerPhase::Running | ServerPhase::Starting
        ) {
            self.set_intent_restart();
        }
        if let Some(handle) = self.take_active_child() {
            terminate_active_handle(handle);
            return;
        }
        emit_status(app, &st);
    }

    fn update_status_silent(&self, mutate: impl FnOnce(&mut ServerStatus)) -> ServerStatus {
        let mut guard = self.status.lock().unwrap_or_else(|e| e.into_inner());
        mutate(&mut guard);
        guard.clone()
    }

    fn update_status(&self, app: Option<&AppHandle>, mutate: impl FnOnce(&mut ServerStatus)) {
        let st = self.update_status_silent(mutate);
        if let Some(app) = app {
            emit_status(app, &st);
        }
    }
}

/// 监控线程存活标志 RAII 守卫：覆盖所有早退 / panic 路径，并在 Failed 终态时允许先显式
/// drop 复位 `monitor_running = false` 再 `emit_status`，闭合重启竞态窗口。
#[cfg(desktop)]
struct MonitorGuard<'a>(&'a AtomicBool);

#[cfg(desktop)]
impl Drop for MonitorGuard<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

#[cfg(desktop)]
fn finish_failed(
    mgr: &ServerManager,
    app: &AppHandle,
    guard: MonitorGuard<'_>,
    last_error: String,
) {
    let st = mgr.update_status_silent(|st| {
        st.state = ServerPhase::Failed;
        st.url = None;
        st.pid = None;
        st.last_error = Some(last_error);
    });
    drop(guard);
    emit_status(app, &st);
}

#[cfg(desktop)]
fn emit_status(app: &AppHandle, st: &ServerStatus) {
    let _ = app.emit("server://status", st);
}

/// Windows 下杀进程树（seedagent 会派生 subagent 子进程）。
#[cfg(all(desktop, target_os = "windows"))]
pub fn kill_tree(pid: u32) {
    use std::os::windows::process::CommandExt;
    let _ = std::process::Command::new("taskkill")
        .args(["/PID", &pid.to_string(), "/T", "/F"])
        .creation_flags(0x0800_0000) // CREATE_NO_WINDOW
        .status();
}

/// Unix 下按独立进程组（spawn_child 已设 process_group(0)，故 pgid == pid）终止整棵进程树：
/// 先发 SIGTERM，短等最多 500ms 后若仍存活则升级 SIGKILL。
#[cfg(all(desktop, unix))]
pub fn kill_tree(pid: u32) {
    use std::process::{Command, Stdio};
    let pgid = format!("-{pid}");
    let _ = Command::new("kill")
        .args(["-TERM", "--", &pgid])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
    let deadline = std::time::Instant::now() + Duration::from_millis(500);
    while std::time::Instant::now() < deadline {
        let alive = Command::new("kill")
            .args(["-0", "--", &pgid])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map(|s| s.success())
            .unwrap_or(false);
        if !alive {
            return;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    let _ = Command::new("kill")
        .args(["-KILL", "--", &pgid])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

#[cfg(desktop)]
fn terminate_active_handle(handle: ActiveChild) {
    match handle {
        #[cfg(target_os = "windows")]
        ActiveChild::Job(job) => drop(job),
        ActiveChild::Pid(pid) => kill_tree(pid),
    }
}

/// 终止并回收 `run_loop` 持有 `&mut Child` 的已派生子进程树：
/// 先从 `mgr.active_child` 原子认领句柄；若已被 `request_restart`/`shutdown` 提前认领并终止，
/// 绝不二次发信号/调用 `taskkill`，直接 `child.wait()` 回收僵尸进程。
/// - Unix（认领到 `ActiveChild::Pid(pid)`）：先发 `-TERM -- -<pid>`，在 500ms 轮询窗口内优先
///   `child.try_wait()` 回收直属子进程消除僵尸态，待直属子进程已回收后再探测 `-0 -- -<pid>`
///   （避免僵尸进程导致 `kill -0` 持续成功而空转 500ms），超时才补发 `-KILL -- -<pid>` 并收尾 `child.wait()`；
/// - Windows（认领到 `Job` 或回退 `Pid`）：锁外终止句柄后 `child.wait()` 回收。
#[cfg(desktop)]
fn terminate_spawned_child(mgr: &ServerManager, child: &mut std::process::Child) {
    let Some(handle) = mgr.take_active_child() else {
        let _ = child.wait();
        return;
    };
    #[cfg(unix)]
    {
        let ActiveChild::Pid(pid) = handle;
        use std::process::{Command, Stdio};
        let pgid = format!("-{pid}");
        let _ = Command::new("kill")
            .args(["-TERM", "--", &pgid])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
        let mut reaped = false;
        let deadline = std::time::Instant::now() + Duration::from_millis(500);
        while std::time::Instant::now() < deadline {
            if !reaped {
                if let Ok(Some(_)) = child.try_wait() {
                    reaped = true;
                }
            }
            if reaped {
                let alive = Command::new("kill")
                    .args(["-0", "--", &pgid])
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .status()
                    .map(|s| s.success())
                    .unwrap_or(false);
                if !alive {
                    return;
                }
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        let _ = Command::new("kill")
            .args(["-KILL", "--", &pgid])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
        if !reaped {
            let _ = child.wait();
        }
    }
    #[cfg(not(unix))]
    {
        terminate_active_handle(handle);
        let _ = child.wait();
    }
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
            status,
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
        let data_dir_res = resolve_data_dir_checked(
            exe_dir.as_deref(),
            env_cfg.data_dir.as_deref(),
            dev,
            base_home.as_deref().map_err(String::as_str),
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
            data_dir_res
        );

        let (data_dir, token, initial_state, initial_error) = match (bundled, data_dir_res) {
            (true, Ok(dir)) => {
                let tok = load_or_create_token(&dir);
                (Some(dir), tok, ServerPhase::Starting, None)
            }
            (true, Err(err)) => {
                log::error!("[server] bundled server data_dir resolution failed: {err}");
                (None, String::new(), ServerPhase::Failed, Some(err))
            }
            (false, Ok(dir)) => (Some(dir), String::new(), ServerPhase::Unavailable, None),
            (false, Err(err)) => {
                log::warn!("[server] non-bundled client could not resolve data_dir (ignored): {err}");
                (None, String::new(), ServerPhase::Unavailable, None)
            }
        };

        let status = Mutex::new(ServerStatus {
            bundled,
            state: initial_state,
            port: None,
            url: None,
            token: if bundled && !token.is_empty() {
                Some(token.clone())
            } else {
                None
            },
            pid: None,
            last_error: initial_error,
            data_dir: if bundled {
                data_dir.as_ref().map(|d| d.to_string_lossy().into_owned())
            } else {
                None
            },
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
            active_child: Mutex::new(None),
        }
    }
}

/// 应用退出（RunEvent::Exit / 托盘 quit）时调用。
/// 注意：本函数并非唯一保障——spawn 的子进程已绑 Windows Job Object
/// （KILL_ON_JOB_CLOSE），父进程任何方式退出（崩溃/被强杀/Ctrl+C）内核都会
/// 收掉整个 node 进程树；正常退出时通过锁外原子认领 `active_child` 一次杀树。
pub fn shutdown(app: &AppHandle) {
    #[cfg(desktop)]
    {
        if let Some(mgr) = app.try_state::<ServerManager>() {
            mgr.set_intent_stop();
            mgr.terminate_active_child();
        }
    }
    #[cfg(mobile)]
    {
        let _ = app;
    }
}

/// 端口是否已可建立 TCP 连接（node 的 serve() 开始监听 ≈ API 可用）。
/// 纯连接级探测，非 HTTP 健康检查：不产生请求，只验证监听已就绪。
#[cfg(desktop)]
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
/// Job 句柄由 ServerManager.active_child 托管：重启与退出时在锁外 drop 即原子杀树，
/// 不再 mem::forget 泄漏句柄。
#[cfg(all(desktop, target_os = "windows"))]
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

/// 单代日志轮转：新起子进程前，若原日志已存在且非空，先删除旧 `.prev.log`
/// 再重命名保留上一代现场（Windows 上 `rename` 覆盖已存在目标可能失败），
/// 防止崩溃自动重启时 `.truncate(true)` 抹掉崩溃堆栈。空文件跳过轮转以免冲掉有效现场。
#[cfg(desktop)]
fn rotate_log_file(path: &Path) {
    let Ok(meta) = std::fs::metadata(path) else {
        return;
    };
    if meta.len() == 0 {
        return;
    }
    let prev = path.with_extension("prev.log");
    let _ = std::fs::remove_file(&prev);
    if let Err(err) = std::fs::rename(path, &prev) {
        log::warn!(
            "[server] failed to rotate log {:?} -> {:?}: {err}",
            path,
            prev
        );
    }
}

/// 打开子进程日志文件；遇瞬时文件锁（如杀毒扫描占用）等错误时打 warn 日志并降级
/// `Stdio::null()`，避免因日志打开失败直接让服务进入 `ServerPhase::Failed` 终态。
#[cfg(desktop)]
fn open_log_stdio(path: &Path) -> std::process::Stdio {
    match std::fs::OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(true)
        .open(path)
    {
        Ok(file) => std::process::Stdio::from(file),
        Err(err) => {
            log::warn!(
                "[server] failed to open log file {:?} (falling back to Stdio::null): {err}",
                path
            );
            std::process::Stdio::null()
        }
    }
}

#[cfg(desktop)]
fn spawn_child(
    server_dir: &Path,
    data_dir: &Path,
    port: u16,
    token: &str,
) -> std::io::Result<std::process::Child> {
    let logs = data_dir.join("logs");
    let (stdout_stdio, stderr_stdio) = match std::fs::create_dir_all(&logs) {
        Ok(()) => {
            let stdout_path = logs.join("desktop-stdout.log");
            let stderr_path = logs.join("desktop-stderr.log");
            rotate_log_file(&stdout_path);
            rotate_log_file(&stderr_path);
            (open_log_stdio(&stdout_path), open_log_stdio(&stderr_path))
        }
        Err(err) => {
            log::warn!(
                "[server] failed to create logs dir {:?} (falling back to Stdio::null): {err}",
                logs
            );
            (std::process::Stdio::null(), std::process::Stdio::null())
        }
    };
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
        .stdout(stdout_stdio)
        .stderr(stderr_stdio);
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        // 独立进程组（pgid == pid），供 kill_tree 按 -<pid> 原子终止整棵子进程树
        cmd.process_group(0);
    }
    cmd.spawn()
}

/// setup 里调用：spawn + 退出监控（阻塞线程，不占 async 运行时）。
pub fn start_background(app: &AppHandle) {
    #[cfg(desktop)]
    {
        if let Some(mgr) = app.try_state::<ServerManager>() {
            if mgr.data_dir.is_none() {
                return;
            }
        }
        let app = app.clone();
        std::thread::spawn(move || run_loop(app));
    }
    #[cfg(mobile)]
    {
        let _ = app;
    }
}

#[cfg(desktop)]
fn run_loop(app: AppHandle) {
    let mgr = match app.try_state::<ServerManager>() {
        Some(m) => m,
        None => return,
    };
    // 监控存活标志：线程启动即置位，由 RAII 守卫确保所有退出路径复位
    mgr.monitor_running.store(true, Ordering::SeqCst);
    let monitor_guard = MonitorGuard(&mgr.monitor_running);
    if !mgr.bundled {
        return;
    }
    let data_dir = match &mgr.data_dir {
        Some(d) => d.clone(),
        None => {
            let err = mgr
                .status()
                .last_error
                .unwrap_or_else(|| "数据目录未初始化，请在 .env 中通过 DATA_DIR 指定目录".into());
            finish_failed(&mgr, &app, monitor_guard, err);
            return;
        }
    };
    let token = mgr.token.clone();
    let server_dir = match &mgr.server_dir {
        Some(d) => d.clone(),
        None => return,
    };

    let dev = tauri::is_dev();
    let mut current_port: Option<u16> = None;
    let mut backoff = Duration::from_secs(1);
    let mut consecutive_failures: u32 = 0;
    'supervise: loop {
        // 退避睡眠或重启唤醒期间可能已触发退出/重启：spawn 前复查 STOP 意图，
        // 若残留 RESTART 意图则先消费并复位计数/退避，避免新子进程在 Starting 轮询期被误杀
        let pre_intent = mgr.load_intent();
        if pre_intent == INTENT_STOP {
            return;
        }
        if pre_intent == INTENT_RESTART {
            mgr.clear_restart_intent();
            consecutive_failures = 0;
            backoff = Duration::from_secs(1);
        }

        // 选端口：<exe 目录>/.env 的 PORT 意向 → 本版本区间（dev 18889~18898 / 打包版 18789~18798）；
        // 重启时优先复用上次端口，但若该端口在重启间隙被其他进程抢占，立即重选空闲端口并更新 url；
        // 端口已被占用一律顺延，绝不探测/复用已有监听者（避免免鉴权 /api/health 误判与误杀其他实例）
        let port = match current_port {
            Some(p) if !port_is_open(p) => p,
            prev => {
                let chosen = port_candidates(mgr.preferred_port, dev)
                    .into_iter()
                    .find(|&p| !port_is_open(p));
                match chosen {
                    Some(p) => {
                        if let Some(old) = prev {
                            log::warn!(
                                "[server] previous port {old} is now occupied; switching to {p}"
                            );
                        }
                        p
                    }
                    None => {
                        let range = if dev { 18889..=18898 } else { 18789..=18798 };
                        let range_label = format!("{}~{}", range.start(), range.end());
                        let err_msg = match mgr.preferred_port {
                            Some(p) if !range.contains(&p) => {
                                format!("端口 {p} 及 {range_label} 全被占用")
                            }
                            _ => format!("端口 {range_label} 全被占用"),
                        };
                        finish_failed(&mgr, &app, monitor_guard, err_msg);
                        return;
                    }
                }
            }
        };
        current_port = Some(port);
        let url = format!("http://127.0.0.1:{port}");

        match spawn_child(&server_dir, &data_dir, port, &token) {
            Ok(mut child) => {
                let pid = child.id();
                // 注册单一受锁活跃句柄（Windows 优先绑 Job Object，失败回退 Pid；Unix 存 Pid）：
                // 任何终止路径都必须先 `take_active_child()` 认领，保证至多杀树一次。
                #[cfg(target_os = "windows")]
                let active_handle = match attach_job(&child) {
                    Ok(job) => ActiveChild::Job(job),
                    Err(e) => {
                        log::warn!("[server] attach_job failed (fall back to taskkill on exit): {e}");
                        ActiveChild::Pid(pid)
                    }
                };
                #[cfg(not(target_os = "windows"))]
                let active_handle = ActiveChild::Pid(pid);
                mgr.set_active_child(Some(active_handle));
                if mgr.load_intent() == INTENT_STOP {
                    terminate_spawned_child(&mgr, &mut child);
                    return;
                }
                let started = std::time::Instant::now();
                // 先报 Starting（带 pid/port，url 留空）：node 冷启动需要 1~5s 才开始
                // 监听端口，此期间前端显示启动画面且不发任何请求
                mgr.update_status(Some(&app), |st| {
                    st.state = ServerPhase::Starting;
                    st.port = Some(port);
                    st.url = None;
                    st.pid = Some(pid);
                });
                // 轮询等待端口真正监听（纯 TCP 连接探测）：监听成功才置 Running，
                // 保证前端拿到 url 时服务已可用——避免启动窗口期的连接拒绝报错
                let mut listening = false;
                let listen_deadline = started + Duration::from_secs(30);
                loop {
                    let poll_intent = mgr.load_intent();
                    if poll_intent == INTENT_STOP {
                        mgr.update_status(None, |st| {
                            st.pid = None;
                        });
                        terminate_spawned_child(&mgr, &mut child);
                        return;
                    }
                    if poll_intent == INTENT_RESTART {
                        mgr.update_status(None, |st| {
                            st.pid = None;
                        });
                        terminate_spawned_child(&mgr, &mut child);
                        mgr.clear_restart_intent();
                        consecutive_failures = 0;
                        backoff = Duration::from_secs(1);
                        continue 'supervise;
                    }
                    if child.try_wait().map(|s| s.is_some()).unwrap_or(false) {
                        mgr.set_active_child(None);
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
                    // 30s 仍未监听且进程还活着：先清 pid 再原子终止与回收，最后转 Failed
                    mgr.update_status(None, |st| {
                        st.pid = None;
                    });
                    terminate_spawned_child(&mgr, &mut child);
                    finish_failed(
                        &mgr,
                        &app,
                        monitor_guard,
                        "服务进程 30s 内未开始监听端口".into(),
                    );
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
                // 子进程已退出并回收：立即清空活跃句柄（Windows Job 锁外 drop）与状态 pid，
                // 避免后续重启/退出再对已退出进程执行终止
                mgr.set_active_child(None);
                mgr.update_status(None, |st| {
                    st.pid = None;
                });
                let uptime = started.elapsed();
                let code = exit.ok().and_then(|s| s.code()).unwrap_or(-1);

                let intent = mgr.load_intent();
                if intent == INTENT_STOP {
                    return; // 正常退出路径，进程已结束
                }
                if intent == INTENT_RESTART {
                    mgr.clear_restart_intent();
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
                    finish_failed(
                        &mgr,
                        &app,
                        monitor_guard,
                        format!("连续快速退出 5 次，最后退出码 {code}"),
                    );
                    return;
                }
                mgr.update_status(Some(&app), |st| {
                    st.state = ServerPhase::Restarting;
                    st.pid = None;
                    st.last_error = Some(format!("进程退出（码 {code}），{}s 后重启", backoff.as_secs()));
                });
                let wake_intent = mgr.wait_backoff(backoff);
                if wake_intent == INTENT_STOP {
                    return;
                }
                if wake_intent == INTENT_RESTART {
                    mgr.clear_restart_intent();
                    consecutive_failures = 0;
                    backoff = Duration::from_secs(1);
                    continue;
                }
                backoff = std::cmp::min(backoff * 2, Duration::from_secs(15));
            }
            Err(e) => {
                finish_failed(&mgr, &app, monitor_guard, format!("spawn 失败: {e}"));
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
    #[cfg(desktop)]
    {
        tauri::async_runtime::spawn_blocking(move || {
            if let Some(mgr) = app.try_state::<ServerManager>() {
                mgr.request_restart(&app);
            }
        })
        .await
        .map_err(|err| err.to_string())
    }
    #[cfg(mobile)]
    {
        let _ = app;
        Ok(())
    }
}

#[cfg(all(test, desktop))]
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
    fn parse_env_value_strips_utf8_bom() {
        let content = "\u{FEFF}DATA_DIR=data\nPORT=18791\n";
        assert_eq!(parse_env_value(content, "DATA_DIR").as_deref(), Some("data"));
        assert_eq!(parse_env_value(content, "PORT").as_deref(), Some("18791"));
    }

    #[test]
    fn load_env_config_empty_data_dir_treated_as_undefined() {
        let dir = temp_home("env-datadir");
        std::fs::write(dir.join(".env"), "DATA_DIR=\n").unwrap();
        assert_eq!(load_env_config(Some(&dir)).data_dir, None);
        std::fs::write(dir.join(".env"), "DATA_DIR=\"   \"\n").unwrap();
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
        // ~/ 与 Windows ~\ 展开（与服务端 paths.ts 约定一致）
        assert_eq!(resolve_data_dir(exe, "~"), home_dir());
        assert_eq!(resolve_data_dir(exe, "~/seedcode-data"), home_dir().join("seedcode-data"));
        assert_eq!(resolve_data_dir(exe, r"~\seedcode-data"), home_dir().join("seedcode-data"));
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
    fn rotate_log_file_preserves_previous_and_skips_empty() {
        let dir = temp_home("rotate-log");
        let log = dir.join("desktop-stderr.log");
        let prev = dir.join("desktop-stderr.prev.log");

        // 首次非空日志应轮转到 .prev.log
        std::fs::write(&log, b"crash stack 1").unwrap();
        rotate_log_file(&log);
        assert!(!log.exists());
        assert_eq!(std::fs::read(&prev).unwrap(), b"crash stack 1");

        // 空日志不覆盖已有 .prev.log
        std::fs::write(&log, b"").unwrap();
        rotate_log_file(&log);
        assert_eq!(std::fs::read(&prev).unwrap(), b"crash stack 1");

        // 新非空日志应覆盖旧 .prev.log（含 Windows 目标已存在场景）
        std::fs::write(&log, b"crash stack 2").unwrap();
        rotate_log_file(&log);
        assert!(!log.exists());
        assert_eq!(std::fs::read(&prev).unwrap(), b"crash stack 2");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn resolve_data_dir_checked_handles_missing_home_and_explicit_data_dir() {
        let exe = Path::new("/exe-dir");
        // 主目录不可用且无 DATA_DIR 或纯空白 DATA_DIR → 明确报错，绝不静默落到 temp_dir
        assert!(resolve_data_dir_checked(Some(exe), None, false, Err("no home")).is_err());
        assert!(resolve_data_dir_checked(Some(exe), Some("   "), false, Err("no home")).is_err());
        // 主目录不可用但 DATA_DIR 为 ~/ 或 ~\ → 仍需主目录，明确报错
        assert!(resolve_data_dir_checked(Some(exe), Some("~/data"), false, Err("no home")).is_err());
        assert!(resolve_data_dir_checked(Some(exe), Some(r"~\data"), false, Err("no home")).is_err());
        // 主目录不可用但 .env 显式指定相对/绝对 DATA_DIR → 正常解析
        assert_eq!(
            resolve_data_dir_checked(Some(exe), Some("data"), false, Err("no home")).unwrap(),
            PathBuf::from("/exe-dir").join("data")
        );
        let abs = std::env::temp_dir();
        assert_eq!(
            resolve_data_dir_checked(Some(exe), Some(abs.to_str().unwrap()), false, Err("no home"))
                .unwrap(),
            abs
        );
    }

    #[test]
    fn wait_backoff_wakes_immediately_on_intent_change() {
        let mgr = std::sync::Arc::new(ServerManager {
            bundled: false,
            data_dir: None,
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
            active_child: Mutex::new(None),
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

    #[test]
    fn active_child_can_only_be_taken_once_and_stop_intent_is_sticky() {
        let mgr = ServerManager {
            bundled: true,
            data_dir: None,
            preferred_port: None,
            server_dir: None,
            token: String::new(),
            status: Mutex::new(ServerStatus {
                bundled: true,
                state: ServerPhase::Starting,
                port: Some(18789),
                url: None,
                token: None,
                pid: Some(424242),
                last_error: None,
                data_dir: None,
            }),
            intent: (Mutex::new(INTENT_RUN), Condvar::new()),
            monitor_running: AtomicBool::new(true),
            active_child: Mutex::new(None),
        };

        // 放入句柄后，首次认领成功、二次认领返回 None（杜绝双次 kill）
        mgr.set_active_child(Some(ActiveChild::Pid(424242)));
        assert!(matches!(
            mgr.take_active_child(),
            Some(ActiveChild::Pid(424242))
        ));
        assert!(mgr.take_active_child().is_none());

        // 清空后无法再认领（即使 status.pid 快照尚未清理也不会回退 kill 过期 PID）
        mgr.set_active_child(Some(ActiveChild::Pid(424243)));
        mgr.set_active_child(None);
        assert!(mgr.take_active_child().is_none());

        // INTENT_STOP 为终态，后续 set_intent_restart / clear_restart_intent 不得覆盖
        mgr.set_intent_restart();
        assert_eq!(mgr.load_intent(), INTENT_RESTART);
        mgr.clear_restart_intent();
        assert_eq!(mgr.load_intent(), INTENT_RUN);
        mgr.set_intent_stop();
        assert_eq!(mgr.load_intent(), INTENT_STOP);
        mgr.set_intent_restart();
        assert_eq!(mgr.load_intent(), INTENT_STOP);
        mgr.clear_restart_intent();
        assert_eq!(mgr.load_intent(), INTENT_STOP);
    }
}
