use serde::Serialize;
#[cfg(desktop)]
use std::net::{SocketAddr, TcpListener, TcpStream};
#[cfg(desktop)]
use std::path::{Path, PathBuf};
#[cfg(desktop)]
use std::sync::Condvar;
use std::sync::Mutex;
#[cfg(desktop)]
use std::time::Duration;
use tauri::AppHandle;

#[path = "credential_migration.rs"]
pub mod credential_migration;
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

/// 解析用户主目录基路径：仅通过 Tauri `app.path().home_dir()` 解析，失败直接返回明确错误。
/// 不再用环境变量 `USERPROFILE`/`HOME` 或 `app_data_dir` 冒充主目录，也绝不静默回退 `"."` 或 `temp_dir`。
#[cfg(desktop)]
fn resolve_base_home_dir(app: &AppHandle) -> Result<PathBuf, String> {
    app.path().home_dir().map_err(|err| {
        log::warn!("[server] app.path().home_dir() failed: {err}");
        format!(
            "无法解析用户主目录（{err}），请在程序同级 .env 中通过 DATA_DIR 显式指定数据目录"
        )
    })
}

/// 解析最终数据目录：
/// - `<exe 目录>/.env` 的 `DATA_DIR` 覆盖优先：绝对路径直接用，相对路径相对 `exe_dir`（便携语义：
///   `DATA_DIR=data` → `<exe 目录>\data`），`~` / `~/` / `~\` 前缀按 `base_home` 展开（与服务端 paths.ts 约定一致）；
/// - 未指定或纯空白时默认 `<home>/.seedcode`（dev 下隔离为 `<home>/.seedcode-dev`，可与打包版并行运行）；
/// - 若已给出不依赖 `~` 的显式 `DATA_DIR`，即使主目录不可用也可直接解析；否则必须存在有效 `base_home`，
///   绝不静默回退临时目录。
#[cfg(desktop)]
fn resolve_data_dir_checked(
    exe_dir: Option<&Path>,
    env_data_dir: Option<&str>,
    dev: bool,
    base_home: Result<&Path, &str>,
) -> Result<PathBuf, String> {
    if let Some((dir, raw)) = exe_dir.zip(env_data_dir.map(str::trim).filter(|v| !v.is_empty())) {
        if raw == "~" {
            return Ok(base_home.map_err(str::to_string)?.to_path_buf());
        }
        if let Some(rest) = raw.strip_prefix("~/").or_else(|| raw.strip_prefix(r"~\")) {
            return Ok(base_home.map_err(str::to_string)?.join(rest));
        }
        let p = Path::new(raw);
        return Ok(if p.is_absolute() {
            p.to_path_buf()
        } else {
            dir.join(p)
        });
    }
    let home = base_home.map_err(str::to_string)?;
    Ok(home.join(if dev { ".seedcode-dev" } else { ".seedcode" }))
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
    #[cfg(desktop)]
    Starting,
    #[cfg(desktop)]
    Running,
    #[cfg(desktop)]
    Restarting,
    #[cfg(desktop)]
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
/// 且绝不依赖可能已过期的 `ServerStatus.pid` 快照，消除双次 kill 与 PID 复用误杀竞态。
#[cfg(desktop)]
enum ActiveChild {
    /// Windows 下绑定的 Job Object（KILL_ON_JOB_CLOSE）：锁外 drop 即由内核原子杀树。
    #[cfg(target_os = "windows")]
    Job(win32job::Job),
    /// Unix 下独立进程组（pgid == pid）。
    #[cfg(unix)]
    Pid(u32),
}

/// 桌面端监管线程的单一受锁状态机：合并 `status`、`intent`、`monitor_running` 与 `active_child`，
/// 消除跨锁 TOCTOU 竞态（所有 `drop(ActiveChild)` 与 `emit_status` 均在锁外执行）。
#[cfg(desktop)]
struct SupervisorInner {
    status: ServerStatus,
    /// 生命周期意图（INTENT_RUN / INTENT_RESTART / INTENT_STOP）
    intent: u8,
    /// 监控线程存活标志：启动置位、所有退出路径复位；与 `status.state` 同锁更新
    monitor_running: bool,
    credential_maintenance: bool,
    shutting_down: bool,
    /// 当前活跃子进程的单一受锁终止句柄：任何终止路径均先 `take()` 再锁外杀树，
    /// 保证至多终止一次；Windows 下父进程崩溃/强杀时同样由 OS 关闭 Job 句柄触发杀树
    active_child: Option<ActiveChild>,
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
    #[cfg(desktop)]
    status: Mutex<SupervisorInner>,
    /// 配合 `status` 锁使用的条件变量：替代不可中断的 thread::sleep(backoff)，
    /// 让重启/退出指令即时唤醒退避休眠
    #[cfg(desktop)]
    wake: Condvar,
    #[cfg(mobile)]
    status: Mutex<ServerStatus>,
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

/// 在指定基目录下定位唯一真实资源布局 `<base>/resources/seedagent` 并由调用方探针校验：
/// 服务端探针检查 `node` 可执行文件，桌面 `seedui://` UI 探针检查 `web/index.html`——
/// 两者解耦：杀软隔离 `node.exe` 而 `web/` 完好时，UI 仍可加载并由前端渲染服务端连接失败态，
/// 不连坐成"资源缺失"诊断页。
#[cfg(desktop)]
fn resolve_seedagent_dir_in(
    base_dir: Option<&Path>,
    probe: impl Fn(&Path) -> bool,
) -> Option<PathBuf> {
    let candidate = base_dir?.join("resources").join("seedagent");
    if probe(&candidate) {
        Some(candidate)
    } else {
        None
    }
}

/// seedagent 资源目录定位（唯一真实布局，零臆想路径；见 `tauri.bundled.conf.json`
/// 与 `scripts/package-desktop.ps1`）：
/// - debug 模式（`tauri dev`）：收口为唯一 `PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("resources").join("seedagent")`，
///   不依赖进程 cwd，也不读取 `target/debug`；
/// - release 模式（NSIS/MSI 安装包与便携版 zip）：收口为唯一 `resource_dir.join("resources").join("seedagent")`，
///   绝不扫描 cwd 或源码目录，也不探测不存在的 `resource_dir/seedagent`。
#[cfg(desktop)]
pub(crate) fn resolve_seedagent_dir(
    resource_dir: Option<&Path>,
    probe: impl Fn(&Path) -> bool,
) -> Option<PathBuf> {
    #[cfg(debug_assertions)]
    {
        let _ = resource_dir;
        let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        resolve_seedagent_dir_in(Some(&manifest_dir), probe)
    }
    #[cfg(not(debug_assertions))]
    {
        resolve_seedagent_dir_in(resource_dir, probe)
    }
}

/// 服务端视角的 seedagent 目录：以 node 可执行文件存在为准。
#[cfg(desktop)]
pub(crate) fn resolve_server_dir(resource_dir: Option<&Path>) -> Option<PathBuf> {
    resolve_seedagent_dir(resource_dir, |dir| dir.join(node_binary_name()).is_file())
}

impl ServerManager {
    pub fn is_bundled(&self) -> bool {
        self.bundled
    }

    pub fn status(&self) -> ServerStatus {
        // 锁内只做字段赋值与 clone，不会 panic；即便中毒也按「恢复内值」处理，不让一次
        // 异常级联成 IPC 命令 panic
        #[cfg(desktop)]
        {
            self.status
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .status
                .clone()
        }
        #[cfg(mobile)]
        {
            self.status
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .clone()
        }
    }
}

#[cfg(desktop)]
impl ServerManager {
    fn load_intent(&self) -> u8 {
        self.status
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .intent
    }

    /// 可中断休眠：等待 `dur` 或直到 intent 不再是 `INTENT_RUN`（收到 RESTART/STOP 即时唤醒）。
    fn wait_backoff(&self, dur: Duration) -> u8 {
        let deadline = std::time::Instant::now() + dur;
        let mut guard = self.status.lock().unwrap_or_else(|e| e.into_inner());
        loop {
            if guard.intent != INTENT_RUN {
                return guard.intent;
            }
            let now = std::time::Instant::now();
            if now >= deadline {
                return guard.intent;
            }
            let (g, wait_res) = self
                .wake
                .wait_timeout(guard, deadline - now)
                .unwrap_or_else(|e| e.into_inner());
            guard = g;
            if wait_res.timed_out() {
                return guard.intent;
            }
        }
    }

    #[cfg(test)]
    fn set_intent_restart(&self) {
        let mut guard = self.status.lock().unwrap_or_else(|e| e.into_inner());
        if guard.intent != INTENT_STOP {
            guard.intent = INTENT_RESTART;
            self.wake.notify_all();
        }
    }

    #[cfg(test)]
    fn set_intent_stop(&self) {
        let mut guard = self.status.lock().unwrap_or_else(|e| e.into_inner());
        guard.intent = INTENT_STOP;
        self.wake.notify_all();
    }

    /// 仅当当前意图仍为 `INTENT_RESTART` 时复位为 `INTENT_RUN`（绝不覆盖并发写入的 `INTENT_STOP`）。
    fn clear_restart_intent(&self) {
        let mut guard = self.status.lock().unwrap_or_else(|e| e.into_inner());
        if guard.intent == INTENT_RESTART {
            guard.intent = INTENT_RUN;
        }
    }

    fn set_active_child(&self, child: Option<ActiveChild>) {
        // 旧句柄移至锁外再 drop，避免 Windows Job CloseHandle / 内核杀树发生在锁内
        let prev = {
            let mut guard = self.status.lock().unwrap_or_else(|e| e.into_inner());
            std::mem::replace(&mut guard.active_child, child)
        };
        drop(prev);
    }

    fn register_active_child(&self, child: ActiveChild) -> u8 {
        let (prev, intent) = {
            let mut guard = self.status.lock().unwrap_or_else(|e| e.into_inner());
            (
                std::mem::replace(&mut guard.active_child, Some(child)),
                guard.intent,
            )
        };
        drop(prev);
        intent
    }

    fn take_active_child(&self) -> Option<ActiveChild> {
        self.status
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .active_child
            .take()
    }

    /// 原子置 `INTENT_STOP` 并认领当前活跃子进程树，在锁外终止（至多执行一次）。
    fn stop_and_terminate(&self) {
        let handle = {
            let mut guard = self.status.lock().unwrap_or_else(|e| e.into_inner());
            guard.shutting_down = true;
            guard.intent = INTENT_STOP;
            self.wake.notify_all();
            guard.active_child.take()
        };
        if let Some(handle) = handle {
            terminate_active_handle(handle);
        }
    }

    /// 前端「重启服务」按钮（单锁原子判定，彻底消除跨锁 TOCTOU 竞态）：
    /// - 若已收到 STOP 意图或非 bundled 直接忽略；
    /// - Failed 终态且监控已退出：原子置 `monitor_running = true` 与 `INTENT_RUN`，锁外重开监控线程；
    /// - 非 Failed 状态：同锁置 `INTENT_RESTART`、唤醒退避休眠并原子认领活跃句柄，锁外终止进程树
    ///   （无活跃句柄时锁外广播当前状态）。
    pub fn request_restart(&self, app: &AppHandle) {
        enum RestartAction {
            None,
            SpawnMonitor,
            Terminate(ActiveChild),
            Emit(ServerStatus),
        }
        let action = {
            let mut inner = self.status.lock().unwrap_or_else(|e| e.into_inner());
            if inner.intent == INTENT_STOP || inner.credential_maintenance || inner.shutting_down || !inner.status.bundled {
                RestartAction::None
            } else if inner.status.state == ServerPhase::Failed {
                if !inner.monitor_running {
                    inner.monitor_running = true;
                    inner.intent = INTENT_RUN;
                    self.wake.notify_all();
                    RestartAction::SpawnMonitor
                } else {
                    RestartAction::Emit(inner.status.clone())
                }
            } else {
                if matches!(
                    inner.status.state,
                    ServerPhase::Restarting | ServerPhase::Running | ServerPhase::Starting
                ) {
                    inner.intent = INTENT_RESTART;
                    self.wake.notify_all();
                }
                if let Some(handle) = inner.active_child.take() {
                    RestartAction::Terminate(handle)
                } else {
                    RestartAction::Emit(inner.status.clone())
                }
            }
        };
        match action {
            RestartAction::None => {}
            RestartAction::SpawnMonitor => {
                let app_for_thread = app.clone();
                if let Err(err) = std::thread::Builder::new()
                    .name("server-monitor".into())
                    .spawn(move || run_loop(app_for_thread))
                {
                    log::error!("[server] failed to spawn monitor thread on restart: {err}");
                    let st = {
                        let mut inner = self.status.lock().unwrap_or_else(|e| e.into_inner());
                        inner.monitor_running = false;
                        inner.status.last_error = Some(format!("启动监控线程失败: {err}"));
                        inner.status.clone()
                    };
                    emit_status(app, &st);
                }
            }
            RestartAction::Terminate(handle) => terminate_active_handle(handle),
            RestartAction::Emit(st) => emit_status(app, &st),
        }
    }

    fn update_status(&self, app: Option<&AppHandle>, mutate: impl FnOnce(&mut ServerStatus)) {
        let st = {
            let mut guard = self.status.lock().unwrap_or_else(|e| e.into_inner());
            mutate(&mut guard.status);
            guard.status.clone()
        };
        if let Some(app) = app {
            emit_status(app, &st);
        }
    }
}

/// 监控线程存活标志 RAII 守卫：覆盖所有早退 / panic 路径；`finish_failed` 在同锁原子切入
/// `Failed` 与 `monitor_running = false` 时主动解除守卫，避免后续 Drop 误清并发新监控的标志。
#[cfg(desktop)]
struct MonitorGuard<'a>(Option<&'a ServerManager>);

#[cfg(desktop)]
impl Drop for MonitorGuard<'_> {
    fn drop(&mut self) {
        if let Some(mgr) = self.0.take() {
            let mut inner = mgr.status.lock().unwrap_or_else(|e| e.into_inner());
            inner.monitor_running = false;
            mgr.wake.notify_all();
        }
    }
}

#[cfg(desktop)]
fn finish_failed(
    mgr: &ServerManager,
    app: &AppHandle,
    mut guard: MonitorGuard<'_>,
    last_error: String,
) {
    let (st, stale_child) = {
        let mut inner = mgr.status.lock().unwrap_or_else(|e| e.into_inner());
        let st = &mut inner.status;
        st.state = ServerPhase::Failed;
        st.url = None;
        st.pid = None;
        st.last_error = Some(last_error);
        let snapshot = st.clone();
        inner.monitor_running = false;
        let stale_child = inner.active_child.take();
        guard.0 = None;
        mgr.wake.notify_all();
        (snapshot, stale_child)
    };
    drop(stale_child);
    emit_status(app, &st);
}

#[cfg(desktop)]
fn emit_status(app: &AppHandle, st: &ServerStatus) {
    let _ = app.emit("server://status", st);
}

/// Unix 下按独立进程组（spawn_child 已设 process_group(0)，故 pgid == pid）终止整棵进程树：
/// 直接调用 POSIX `kill(-pgid, sig)`（零 fork 开销）；先发 SIGTERM，500ms 轮询窗口内若有直属
/// `child` 优先 `try_wait()` 回收消除僵尸态，待进程组内无存活进程即返回，超时升级 SIGKILL 并收尾回收。
#[cfg(all(desktop, unix))]
fn kill_pgid(pid: u32, mut child: Option<&mut std::process::Child>) {
    extern "C" {
        fn kill(pid: i32, sig: i32) -> i32;
    }
    const SIGTERM: i32 = 15;
    const SIGKILL: i32 = 9;

    // 拦截 pid <= 1 与 i32 溢出：POSIX kill(0, sig) 杀自身进程组、kill(-1, sig) 杀全部用户进程
    let Ok(pid_i32) = i32::try_from(pid) else {
        if let Some(c) = child {
            let _ = c.wait();
        }
        return;
    };
    if pid_i32 <= 1 {
        if let Some(c) = child {
            let _ = c.wait();
        }
        return;
    }
    let pgid = -pid_i32;

    // SAFETY: pgid <= -2，向独立子进程组投递 POSIX 标准信号无内存安全风险
    unsafe {
        kill(pgid, SIGTERM);
    }

    let mut reaped = child.is_none();
    let deadline = std::time::Instant::now() + Duration::from_millis(500);
    while std::time::Instant::now() < deadline {
        if !reaped {
            if let Some(c) = child.as_deref_mut() {
                if let Ok(Some(_)) = c.try_wait() {
                    reaped = true;
                }
            }
        }
        if reaped {
            // SAFETY: signal 0 仅探测进程组存活与否，不投递信号
            let rc = unsafe { kill(pgid, 0) };
            let alive = rc == 0
                || std::io::Error::last_os_error().kind() == std::io::ErrorKind::PermissionDenied;
            if !alive {
                return;
            }
        }
        std::thread::sleep(Duration::from_millis(50));
    }

    // SAFETY: pgid <= -2，超时升级 SIGKILL 强制终止残余进程树
    unsafe {
        kill(pgid, SIGKILL);
    }
    if !reaped {
        if let Some(c) = child {
            let _ = c.wait();
        }
    }
}

#[cfg(all(desktop, unix))]
fn kill_tree(pid: u32) {
    kill_pgid(pid, None);
}

#[cfg(desktop)]
fn terminate_active_handle(handle: ActiveChild) {
    match handle {
        #[cfg(target_os = "windows")]
        ActiveChild::Job(job) => drop(job),
        #[cfg(unix)]
        ActiveChild::Pid(pid) => kill_tree(pid),
    }
}

/// 终止并回收 `run_loop` 持有 `&mut Child` 的已派生子进程树：
/// 先从 `mgr.status` 原子认领句柄；若已被 `request_restart`/`shutdown` 提前认领并终止，
/// 绝不二次发信号/关闭句柄，直接 `child.wait()` 回收僵尸进程。
#[cfg(desktop)]
fn terminate_spawned_child(mgr: &ServerManager, child: &mut std::process::Child) {
    let Some(handle) = mgr.take_active_child() else {
        let _ = child.wait();
        return;
    };
    #[cfg(unix)]
    {
        let ActiveChild::Pid(pid) = handle;
        kill_pgid(pid, Some(child));
    }
    #[cfg(target_os = "windows")]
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
        // 详见 resolve_data_dir_checked / port_candidates 注释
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

        let status = Mutex::new(SupervisorInner {
            status: ServerStatus {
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
            },
            intent: INTENT_RUN,
            monitor_running: false,
            credential_maintenance: false,
            shutting_down: false,
            active_child: None,
        });

        ServerManager {
            bundled,
            data_dir,
            preferred_port: env_cfg.port,
            server_dir,
            token,
            status,
            wake: Condvar::new(),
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
            mgr.stop_and_terminate();
        }
    }
    #[cfg(mobile)]
    {
        let _ = app;
    }
}

/// 端口是否空闲可绑定（选端口专用：直接 bind 探测，零超时开销且覆盖真实绑定冲突）。
#[cfg(desktop)]
fn port_is_available(port: u16) -> bool {
    TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], port))).is_ok()
}

/// 端口是否已可建立 TCP 连接（node 的 serve() 开始监听 ≈ API 可用）。
/// 纯连接级探测，非 HTTP 健康检查：不产生请求，只验证监听已就绪。
#[cfg(desktop)]
fn port_is_open(port: u16) -> bool {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    TcpStream::connect_timeout(&addr, Duration::from_millis(50)).is_ok()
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
        .env("SEEDAGENT_LOCAL_BACKUP_TOKEN", local_backup_token())
        .env("SEEDAGENT_RESTART_MODE", "supervised")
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
            let mut guard = mgr.status.lock().unwrap_or_else(|e| e.into_inner());
            if guard.monitor_running || guard.credential_maintenance || guard.shutting_down || guard.intent != INTENT_RUN {
                return;
            }
            guard.monitor_running = true;
        } else {
            return;
        }
        let app_for_thread = app.clone();
        if let Err(err) = std::thread::Builder::new()
            .name("server-monitor".into())
            .spawn(move || run_loop(app_for_thread))
        {
            log::error!("[server] failed to spawn background monitor thread: {err}");
            if let Some(mgr) = app.try_state::<ServerManager>() {
                let st = {
                    let mut inner = mgr.status.lock().unwrap_or_else(|e| e.into_inner());
                    inner.monitor_running = false;
                    inner.status.state = ServerPhase::Failed;
                    inner.status.url = None;
                    inner.status.pid = None;
                    inner.status.last_error = Some(format!("启动监控线程失败: {err}"));
                    inner.status.clone()
                };
                emit_status(app, &st);
            }
        }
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
    // 监控存活标志：线程启动确保置位，由 RAII 守卫确保所有退出路径复位
    {
        let mut guard = mgr.status.lock().unwrap_or_else(|e| e.into_inner());
        guard.monitor_running = true;
    }
    let monitor_guard = MonitorGuard(Some(&*mgr));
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
            Some(p) if port_is_available(p) => p,
            prev => {
                let chosen = port_candidates(mgr.preferred_port, dev)
                    .into_iter()
                    .find(|&p| port_is_available(p));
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
                // 注册单一受锁活跃句柄（Windows 强制绑 Job Object；Unix 存独立进程组 Pid）：
                // 任何终止路径都必须先 `take_active_child()` 认领，保证至多杀树一次。
                // WebView2 最低要求 Windows 10（原生支持嵌套 Job Object），attach_job 失败直接
                // 回收子进程并走启动失败路径，不再回退 taskkill。
                #[cfg(target_os = "windows")]
                let active_handle = match attach_job(&child) {
                    Ok(job) => ActiveChild::Job(job),
                    Err(e) => {
                        log::error!("[server] attach_job failed: {e}");
                        let _ = child.kill();
                        let _ = child.wait();
                        finish_failed(
                            &mgr,
                            &app,
                            monitor_guard,
                            format!("绑定进程作业对象失败: {e}"),
                        );
                        return;
                    }
                };
                #[cfg(unix)]
                let active_handle = ActiveChild::Pid(pid);
                match mgr.register_active_child(active_handle) {
                    INTENT_STOP => {
                        terminate_spawned_child(&mgr, &mut child);
                        return;
                    }
                    INTENT_RESTART => {
                        terminate_spawned_child(&mgr, &mut child);
                        mgr.clear_restart_intent();
                        consecutive_failures = 0;
                        backoff = Duration::from_secs(1);
                        continue 'supervise;
                    }
                    _ => {}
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
                    // 30s 仍未监听且进程还活着：先清 pid 再原子终止与回收，
                    // 清理期间若并发收到 STOP/RESTART 意图则优先尊重用户意图，否则转 Failed
                    mgr.update_status(None, |st| {
                        st.pid = None;
                    });
                    terminate_spawned_child(&mgr, &mut child);
                    match mgr.load_intent() {
                        INTENT_STOP => return,
                        INTENT_RESTART => {
                            mgr.clear_restart_intent();
                            consecutive_failures = 0;
                            backoff = Duration::from_secs(1);
                            continue 'supervise;
                        }
                        _ => {}
                    }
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

/// Per-desktop-process capability, never part of ServerStatus, desktop.json or logs.
#[cfg(desktop)]
fn local_backup_token() -> &'static str {
    static TOKEN: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    TOKEN.get_or_init(|| uuid::Uuid::new_v4().to_string()).as_str()
}

/// Only the bundled desktop's running local server may expose its native backup capability.
#[tauri::command]
pub fn server_backup_token(state: tauri::State<'_, ServerManager>) -> Result<String, String> {
    #[cfg(desktop)]
    {
        if state.is_bundled() && state.status().state == ServerPhase::Running {
            return Ok(local_backup_token().to_string());
        }
    }
    #[cfg(mobile)]
    let _ = state;
    Err("Local desktop backup is unavailable".into())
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
        let home = home_dir();
        resolve_data_dir_checked(Some(exe_dir), Some(raw), false, Ok(&home)).unwrap()
    }

    fn resolve_default_data_dir(
        exe_dir: Option<&Path>,
        env_data_dir: Option<&str>,
        dev: bool,
    ) -> PathBuf {
        let home = home_dir();
        resolve_data_dir_checked(exe_dir, env_data_dir, dev, Ok(&home)).unwrap()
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
        // 候选目录，服务端探针（node 可执行文件）未命中；补回 node 后两者均命中同一目录。
        // 同时验证不再扫描臆想路径 `<resource_dir>/seedagent`，且基目录为 None 时返回 None。
        let base = std::env::temp_dir().join(format!(
            "seedcode-server-test-dirprobe-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&base);
        let resource_dir = base.join("res");
        let sa = resource_dir.join("resources").join("seedagent");
        std::fs::create_dir_all(sa.join("web")).unwrap();
        std::fs::write(sa.join("web").join("index.html"), b"<html/>").unwrap();

        let web_probe = |dir: &Path| dir.join("web").join("index.html").is_file();
        let node_probe = |dir: &Path| dir.join(node_binary_name()).is_file();

        assert_eq!(
            resolve_seedagent_dir_in(Some(&resource_dir), web_probe),
            Some(sa.clone())
        );
        assert_eq!(resolve_seedagent_dir_in(Some(&resource_dir), node_probe), None);

        std::fs::write(sa.join(node_binary_name()), b"x").unwrap();
        assert_eq!(
            resolve_seedagent_dir_in(Some(&resource_dir), node_probe),
            Some(sa.clone())
        );

        // 臆想路径 `<resource_dir>/seedagent` 不再被扫描
        let bogus_res = base.join("bogus");
        let bogus_sa = bogus_res.join("seedagent");
        std::fs::create_dir_all(bogus_sa.join("web")).unwrap();
        std::fs::write(bogus_sa.join("web").join("index.html"), b"<html/>").unwrap();
        assert_eq!(resolve_seedagent_dir_in(Some(&bogus_res), web_probe), None);

        // 基目录为 None 时直接返回 None（绝不静默把 "." 当 resource_dir）
        assert_eq!(resolve_seedagent_dir_in(None, |_| true), None);

        // 公开入口 resolve_seedagent_dir：debug 收口为唯一 CARGO_MANIFEST_DIR/resources/seedagent，
        // release 收口为唯一 resource_dir/resources/seedagent
        #[cfg(debug_assertions)]
        {
            let expected = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                .join("resources")
                .join("seedagent");
            assert_eq!(resolve_seedagent_dir(None, |_| true), Some(expected));
            assert_eq!(resolve_seedagent_dir(Some(&resource_dir), |_| false), None);
        }
        #[cfg(not(debug_assertions))]
        {
            assert_eq!(
                resolve_seedagent_dir(Some(&resource_dir), web_probe),
                Some(sa.clone())
            );
            assert_eq!(resolve_server_dir(Some(&resource_dir)), Some(sa));
            assert_eq!(resolve_seedagent_dir(None, |_| true), None);
        }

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
            status: Mutex::new(SupervisorInner {
                status: ServerStatus {
                    bundled: false,
                    state: ServerPhase::Unavailable,
                    port: None,
                    url: None,
                    token: None,
                    pid: None,
                    last_error: None,
                    data_dir: None,
                },
                intent: INTENT_RUN,
                monitor_running: false,
                credential_maintenance: false,
                shutting_down: false,
                active_child: None,
            }),
            wake: Condvar::new(),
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

    #[cfg(target_os = "windows")]
    fn make_test_active_child() -> ActiveChild {
        let mut info = win32job::ExtendedLimitInfo::new();
        info.limit_kill_on_job_close();
        ActiveChild::Job(win32job::Job::create_with_limit_info(&info).unwrap())
    }

    #[cfg(unix)]
    fn make_test_active_child() -> ActiveChild {
        ActiveChild::Pid(424242)
    }

    #[test]
    fn active_child_can_only_be_taken_once_and_stop_intent_is_sticky() {
        let mgr = ServerManager {
            bundled: true,
            data_dir: None,
            preferred_port: None,
            server_dir: None,
            token: String::new(),
            status: Mutex::new(SupervisorInner {
                status: ServerStatus {
                    bundled: true,
                    state: ServerPhase::Starting,
                    port: Some(18789),
                    url: None,
                    token: None,
                    pid: Some(424242),
                    last_error: None,
                    data_dir: None,
                },
                intent: INTENT_RUN,
                monitor_running: true,
                credential_maintenance: false,
                shutting_down: false,
                active_child: None,
            }),
            wake: Condvar::new(),
        };

        // 放入句柄后，首次认领成功、二次认领返回 None（杜绝双次 kill）
        mgr.set_active_child(Some(make_test_active_child()));
        assert!(mgr.take_active_child().is_some());
        assert!(mgr.take_active_child().is_none());

        // 清空后无法再认领（即使 status.pid 快照尚未清理也不会回退 kill 过期 PID）
        mgr.set_active_child(Some(make_test_active_child()));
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
