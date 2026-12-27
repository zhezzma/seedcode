use std::path::PathBuf;
use tauri::{Manager, WindowEvent};

#[cfg(desktop)]
use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, TrayIconBuilder, TrayIconEvent},
};

mod notify;
mod server;
#[cfg(desktop)]
mod ui;

// Windows 原生 Toast 的 AUMID 快捷方式自愈注册（仅桌面 Windows 编译）
#[cfg(target_os = "windows")]
mod win_toast;

/// 判断是否为 Windows 保留设备名（CON/PRN/AUX/NUL/CONIN$/CONOUT$/COM1-9/COM¹-³/LPT1-9/LPT¹-³）。
/// Win32 路径解析对首个 `.` 之前的基名做大小写不敏感匹配且剥离其尾部空格，
/// 因此 `NUL.apk`、`con.png`、`PRN .txt`、`CONIN$`、`COM¹.log` 在 OS 层都会解析到设备句柄而非普通文件。
fn is_windows_reserved_device_name(name: &str) -> bool {
    let stem = name.split('.').next().unwrap_or("").trim_end();
    let upper = stem.to_ascii_uppercase();
    matches!(
        upper.as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "CONIN$"
            | "CONOUT$"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "COM\u{00B9}" // COM¹
            | "COM\u{00B2}" // COM²
            | "COM\u{00B3}" // COM³
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
            | "LPT\u{00B9}" // LPT¹
            | "LPT\u{00B2}" // LPT²
            | "LPT\u{00B3}" // LPT³
    )
}

/// 写盘文件名消毒（write_share_cache_file / write_download_chunk 共用）：
/// JS 层已消毒，这里是防路径穿越与非法落盘名的最后一道兜底。
/// - `/`、`\`、`:`、Windows 非法字符 `< > " | ? *`、控制字符 → `_`：`Path::join` 不规范化
///   `..`，且在 Windows 上遇到 `D:` 盘符前缀或 `\\server\share` UNC 前缀会**整体替换基目录**
///   （std 对 prefix 组件的特殊处理，只替换分隔符拦不住；ui.rs resolve_web_file 已显式拒绝）；
/// - 剥掉首尾空白与段尾 `.`/空格：Win32 规范化会静默剥离段尾这两类字符
///   （`".. "` 在 OS 层等价 `..`）；
/// - 结果为空、`.`、`..` → Err（写到目录本身或穿越到上级都不是合法落盘名）；
/// - Windows 保留设备名（CON/PRN/AUX/NUL/CONIN$/CONOUT$/COM1-9/COM¹-³/LPT1-9/LPT¹-³，含带扩展名/尾空格）加 `_` 前缀，
///   防止落盘时写入设备句柄。
/// 返回值只含普通字符，`dir.join(返回值)` 的 parent 必为 dir 本身。
fn sanitize_file_name(file_name: &str) -> Result<String, String> {
    let cleaned: String = file_name
        .chars()
        .map(|c| match c {
            '/' | '\\' | ':' | '<' | '>' | '"' | '|' | '?' | '*' => '_',
            c if c.is_control() => '_',
            c => c,
        })
        .collect();
    let cleaned = cleaned.trim().trim_end_matches(['.', ' ']);
    if cleaned.is_empty() || cleaned == "." || cleaned == ".." {
        return Err("invalid file name".into());
    }
    if is_windows_reserved_device_name(cleaned) {
        return Ok(format!("_{cleaned}"));
    }
    Ok(cleaned.to_string())
}

#[cfg(desktop)]
const MAX_CLIPBOARD_IMAGE_BYTES: usize = 64 * 1024 * 1024;
// 单次 base64 IPC 载荷上限（write_share_cache_file / write_download_chunk 共用）：
// 对齐 64 MiB 原始字节上限（base64 膨胀 4/3 ≈ 85.3 MiB），下载正常 4 MiB 分块（~5.3 MiB）与
// 移动端分享图片均有充足余量，同时拦住畸形超大载荷触发解码 OOM。
const MAX_BASE64_IPC_LEN: usize = 64 * 1024 * 1024 * 4 / 3 + 4;

// 桌面非 macOS 复用进程级持久化 Clipboard（Linux X11/Wayland 剪贴板由写入方托管，
// 临时 Clipboard drop 后其他应用立即粘贴不到；Windows 同锁串行也避免并发 ClipboardOccupied）。
// 仅在退出（RunEvent::Exit）或进程结束时清理；CLIPBOARD_EXITED 防止退出竞态期间延迟任务重建实例。
#[cfg(all(desktop, not(target_os = "macos")))]
static PERSISTENT_CLIPBOARD: std::sync::Mutex<Option<arboard::Clipboard>> =
    std::sync::Mutex::new(None);
#[cfg(all(desktop, not(target_os = "macos")))]
static CLIPBOARD_EXITED: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

#[cfg(desktop)]
async fn run_clipboard_op<T, F>(app: tauri::AppHandle, op: F) -> Result<T, String>
where
    F: FnOnce(&mut arboard::Clipboard) -> Result<T, arboard::Error> + Send + 'static,
    T: Send + 'static,
{
    #[cfg(target_os = "macos")]
    {
        // macOS 保守保留在主线程执行，防止部分版本 NSPasteboard 主线程断言失败
        let (tx, rx) = tokio::sync::oneshot::channel();
        app.run_on_main_thread(move || {
            let res = arboard::Clipboard::new()
                .and_then(|mut clipboard| op(&mut clipboard))
                .map_err(|err| err.to_string());
            let _ = tx.send(res);
        })
        .map_err(|err| err.to_string())?;
        rx.await.map_err(|err| err.to_string())?
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = app;
        tauri::async_runtime::spawn_blocking(move || {
            let mut guard = PERSISTENT_CLIPBOARD
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if CLIPBOARD_EXITED.load(std::sync::atomic::Ordering::Acquire) {
                return Err("application is exiting".to_string());
            }
            let clipboard = match guard.as_mut() {
                Some(cb) => cb,
                None => guard.insert(arboard::Clipboard::new().map_err(|err| err.to_string())?),
            };
            let res = op(clipboard);
            if res.is_err() {
                // 底层连接（如 X11/Wayland 会话断连）损坏时丢弃旧实例，下次调用自动重建
                *guard = None;
            }
            res.map_err(|err| err.to_string())
        })
        .await
        .map_err(|err| err.to_string())?
    }
}

// Android WebView 运行在非安全来源，navigator.clipboard 常被禁用；
// 通过 JNI 调用系统 ClipboardManager 读写文本。
#[cfg(target_os = "android")]
async fn android_clipboard(app: tauri::AppHandle, write: Option<String>) -> Result<String, String> {
    use jni::objects::{JObject, JString, JValue};
    let window = app
        .get_webview_window("main")
        .ok_or_else(|| "main window unavailable".to_string())?;
    let (tx, rx) = tokio::sync::oneshot::channel();
    window
        .with_webview(move |webview| {
            webview.jni_handle().exec(move |env, activity, _webview| {
                let result = (|| -> Result<String, String> {
                    let service_name = env.new_string("clipboard").map_err(|e| e.to_string())?;
                    let manager = env
                        .call_method(
                            activity,
                            "getSystemService",
                            "(Ljava/lang/String;)Ljava/lang/Object;",
                            &[JValue::Object(&service_name)],
                        )
                        .map_err(|e| e.to_string())?
                        .l()
                        .map_err(|e| e.to_string())?;
                    if manager.is_null() {
                        return Err("clipboard unavailable".into());
                    }
                    if let Some(value) = write {
                        let label = env.new_string("SeedCode").map_err(|e| e.to_string())?;
                        let text = env.new_string(value).map_err(|e| e.to_string())?;
                        let clip = env
                            .call_static_method(
                                "android/content/ClipData",
                                "newPlainText",
                                "(Ljava/lang/CharSequence;Ljava/lang/CharSequence;)Landroid/content/ClipData;",
                                &[JValue::Object(&label), JValue::Object(&text)],
                            )
                            .map_err(|e| e.to_string())?
                            .l()
                            .map_err(|e| e.to_string())?;
                        env.call_method(
                            &manager,
                            "setPrimaryClip",
                            "(Landroid/content/ClipData;)V",
                            &[JValue::Object(&clip)],
                        )
                        .map_err(|e| e.to_string())?;
                        return Ok(String::new());
                    }
                    let clip = env
                        .call_method(
                            &manager,
                            "getPrimaryClip",
                            "()Landroid/content/ClipData;",
                            &[],
                        )
                        .map_err(|e| e.to_string())?
                        .l()
                        .map_err(|e| e.to_string())?;
                    if clip.is_null() {
                        return Ok(String::new());
                    }
                    let count = env
                        .call_method(&clip, "getItemCount", "()I", &[])
                        .map_err(|e| e.to_string())?
                        .i()
                        .map_err(|e| e.to_string())?;
                    if count <= 0 {
                        return Ok(String::new());
                    }
                    let item = env
                        .call_method(
                            &clip,
                            "getItemAt",
                            "(I)Landroid/content/ClipData$Item;",
                            &[JValue::Int(0)],
                        )
                        .map_err(|e| e.to_string())?
                        .l()
                        .map_err(|e| e.to_string())?;
                    if item.is_null() {
                        return Ok(String::new());
                    }
                    let text = env
                        .call_method(
                            &item,
                            "coerceToText",
                            "(Landroid/content/Context;)Ljava/lang/CharSequence;",
                            &[JValue::Object(activity)],
                        )
                        .map_err(|e| e.to_string())?
                        .l()
                        .map_err(|e| e.to_string())?;
                    if text.is_null() {
                        return Ok(String::new());
                    }
                    let s = env
                        .call_method(&text, "toString", "()Ljava/lang/String;", &[])
                        .map_err(|e| e.to_string())?
                        .l()
                        .map_err(|e| e.to_string())?;
                    let out: String = env
                        .get_string(&JString::from(s))
                        .map_err(|e| e.to_string())?
                        .into();
                    Ok(out)
                })();
                let _ = tx.send(result);
            });
        })
        .map_err(|e| e.to_string())?;
    rx.await.map_err(|e| e.to_string())?
}

#[tauri::command]
async fn read_clipboard_text(app: tauri::AppHandle) -> Result<String, String> {
    #[cfg(desktop)]
    {
        run_clipboard_op(app, move |clipboard| clipboard.get_text()).await
    }
    #[cfg(target_os = "android")]
    {
        android_clipboard(app, None).await
    }
    #[cfg(all(mobile, not(target_os = "android")))]
    {
        let _ = app;
        Err("read_clipboard_text is only supported on desktop and Android".into())
    }
}

// 原生剪贴板写入。WebView 的 navigator.clipboard 异步写入会被 Windows
// 剪贴板历史服务（Win+V）排除，前端复制统一走这两个命令；
// Android WebView 通过系统 ClipboardManager 写入。
#[tauri::command]
async fn write_clipboard_text(app: tauri::AppHandle, text: String) -> Result<(), String> {
    #[cfg(desktop)]
    {
        run_clipboard_op(app, move |clipboard| clipboard.set_text(text)).await
    }
    #[cfg(target_os = "android")]
    {
        android_clipboard(app, Some(text)).await.map(|_| ())
    }
    #[cfg(all(mobile, not(target_os = "android")))]
    {
        let _ = (app, text);
        Err("write_clipboard_text is only supported on desktop and Android".into())
    }
}

#[cfg(desktop)]
fn parse_clipboard_dim(headers: &tauri::http::HeaderMap, name: &str) -> Result<usize, String> {
    headers
        .get(name)
        .ok_or_else(|| format!("missing {name} header"))?
        .to_str()
        .map_err(|_| format!("invalid {name} header"))?
        .parse::<usize>()
        .map_err(|_| format!("invalid {name} header"))
}

#[tauri::command]
async fn write_clipboard_image(
    app: tauri::AppHandle,
    request: tauri::ipc::Request<'_>,
) -> Result<(), String> {
    #[cfg(desktop)]
    {
        let (rgba, width, height) = {
            let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
                return Err("write_clipboard_image expects raw RGBA bytes".into());
            };
            if bytes.len() > MAX_CLIPBOARD_IMAGE_BYTES {
                return Err(format!(
                    "clipboard image exceeds max size of {} bytes (got {})",
                    MAX_CLIPBOARD_IMAGE_BYTES,
                    bytes.len()
                ));
            }
            let width = parse_clipboard_dim(request.headers(), "x-width")?;
            let height = parse_clipboard_dim(request.headers(), "x-height")?;
            let expected_len = width
                .checked_mul(height)
                .and_then(|pixels| pixels.checked_mul(4))
                .ok_or_else(|| "image dimensions overflow".to_string())?;
            if expected_len > MAX_CLIPBOARD_IMAGE_BYTES {
                return Err(format!(
                    "clipboard image exceeds max size of {} bytes (got {})",
                    MAX_CLIPBOARD_IMAGE_BYTES, expected_len
                ));
            }
            if width == 0 || height == 0 || bytes.len() != expected_len {
                return Err(format!(
                    "invalid RGBA buffer length: got {}, expected {} ({}x{})",
                    bytes.len(),
                    expected_len,
                    width,
                    height
                ));
            }
            (bytes.clone(), width, height)
        };

        run_clipboard_op(app, move |clipboard| {
            let image = arboard::ImageData {
                width,
                height,
                bytes: std::borrow::Cow::Owned(rgba),
            };
            clipboard.set_image(image)
        })
        .await
    }
    #[cfg(mobile)]
    {
        let _ = (app, request);
        Err("write_clipboard_image is only supported on desktop".into())
    }
}

// 选中复制（Ctrl+C / 右键菜单）拦截后用的富文本写入：text + html 双格式，
// 粘贴到支持 HTML 的目标不失格式。见 src/utils/clipboard.ts 的 installNativeCopyInterceptor。
#[tauri::command]
async fn write_clipboard_html(
    app: tauri::AppHandle,
    text: String,
    html: String,
) -> Result<(), String> {
    #[cfg(desktop)]
    {
        run_clipboard_op(app, move |clipboard| clipboard.set_html(html, Some(text))).await
    }
    #[cfg(mobile)]
    {
        let _ = (app, text, html);
        Err("write_clipboard_html is only supported on desktop".into())
    }
}

// 把分享用图片落盘到 app 缓存的 share/ 子目录，返回绝对路径（供 sharekit shareFile 的 file:// URL）。
// 不走 fs 插件：其 scope 的 $CACHE 在 Android 解析到外部缓存（getExternalCacheDir），与
// app_cache_dir（内部 getCacheDir）是两个目录，写必 forbidden path；自家命令不经插件权限面。
// 必须写 share/ 子目录而非缓存根：sharekit Android 侧会把源文件拷到 cacheDir 根下的同名
// 临时文件再转 content://，同名同目录会先 truncate 源文件再自拷贝，分享出去的是 0 字节空图。
// base64 而非字节数组走 IPC：JSON 数组每字节膨胀 3-4 倍，base64 串更省（data URL 本就是 base64）。
#[tauri::command]
async fn write_share_cache_file(
    app: tauri::AppHandle,
    file_name: String,
    base64_data: String,
) -> Result<String, String> {
    // JS 层已消毒，这里再兜底一次防路径穿越（分隔符/盘符前缀/..，见 sanitize_file_name）
    let safe_name = sanitize_file_name(&file_name)?;
    if base64_data.len() > MAX_BASE64_IPC_LEN {
        return Err(format!(
            "share cache payload exceeds max base64 length of {} bytes (got {})",
            MAX_BASE64_IPC_LEN,
            base64_data.len()
        ));
    }
    tauri::async_runtime::spawn_blocking(move || {
        use base64::Engine as _;
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(base64_data)
            .map_err(|err| err.to_string())?;
        let dir = app
            .path()
            .app_cache_dir()
            .map_err(|err| err.to_string())?
            .join("share");
        std::fs::create_dir_all(&dir).map_err(|err| err.to_string())?;
        cleanup_stale_share_files(&dir);
        let path = dir.join(safe_name);
        std::fs::write(&path, bytes).map_err(|err| err.to_string())?;
        Ok(path.to_string_lossy().to_string())
    })
    .await
    .map_err(|err| err.to_string())?
}

/// 校验单次下载传输 ID：仅允许 `[A-Za-z0-9_-]` 且长度 1..=64，防止注入路径分隔符、
/// `.` / `..`、盘符或控制字符导致路径穿越。
fn validate_transfer_id(transfer_id: &str) -> Result<&str, String> {
    if transfer_id.is_empty()
        || transfer_id.len() > 64
        || !transfer_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return Err("invalid transfer id".into());
    }
    Ok(transfer_id)
}

/// 拆分安全文件名的基名与扩展名（前导点隐藏文件如 `.bashrc` 视为无扩展名，
/// 避免生成 ` (1).bashrc` 破坏隐藏文件语义）。
fn split_stem_ext(safe_name: &str) -> (&str, Option<&str>) {
    match safe_name.rfind('.') {
        Some(idx) if idx > 0 && idx + 1 < safe_name.len() => {
            (&safe_name[..idx], Some(&safe_name[idx + 1..]))
        }
        _ => (safe_name, None),
    }
}

/// 生成第 `index` 个候选最终文件名：0 为原名，>= 1 为 `stem (n).ext` 或 `stem (n)`。
fn candidate_final_name(safe_name: &str, index: usize) -> String {
    if index == 0 {
        return safe_name.to_string();
    }
    let (stem, ext) = split_stem_ext(safe_name);
    match ext {
        Some(ext) => format!("{stem} ({index}).{ext}"),
        None => format!("{stem} ({index})"),
    }
}

// 下载落盘根目录：
// 目录对齐前端旧 getTauriDownloadTarget：Android 的 home_dir 在 tauri 解析为
// 外置存储根 /storage/emulated/0，join("Download") 即公共下载目录；桌面 download_dir。
fn download_dir_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    if cfg!(target_os = "android") {
        Ok(app
            .path()
            .home_dir()
            .map_err(|err| err.to_string())?
            .join("Download"))
    } else {
        app.path().download_dir().map_err(|err| err.to_string())
    }
}

// 下载临时分片路径：`<download_dir>/<safe_name>.<transfer_id>.part`（与最终文件同目录，
// 保证 finalize_download 的 rename 在同一文件系统内原子完成，避免并发同名下载写花文件）。
fn download_part_path(
    app: &tauri::AppHandle,
    file_name: &str,
    transfer_id: &str,
) -> Result<(PathBuf, String, PathBuf), String> {
    let safe_name = sanitize_file_name(file_name)?;
    let tid = validate_transfer_id(transfer_id)?;
    let dir = download_dir_path(app)?;
    let part_path = dir.join(format!("{safe_name}.{tid}.part"));
    Ok((dir, safe_name, part_path))
}

// 挑选同目录下首个未占用的最终文件名并原子重命名 `.part` 文件：
// 进程内互斥锁串行化“存在性检查 + rename”，彻底闭合并发下载同时 finalize 时
// Unix rename 静默覆盖同名文件的窗口；遇外部进程竞争导致的 AlreadyExists 继续顺延。
fn finalize_download_part(
    dir: &std::path::Path,
    safe_name: &str,
    part_path: &std::path::Path,
) -> Result<PathBuf, String> {
    static FINALIZE_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _guard = FINALIZE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    if !part_path.is_file() {
        return Err(format!("download part not found: {}", part_path.display()));
    }
    for index in 0..=10_000usize {
        let candidate = dir.join(candidate_final_name(safe_name, index));
        match std::fs::symlink_metadata(&candidate) {
            Ok(_) => continue,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
            Err(err) => return Err(err.to_string()),
        }
        match std::fs::rename(part_path, &candidate) {
            Ok(()) => return Ok(candidate),
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(err) => return Err(err.to_string()),
        }
    }
    Err("could not allocate unique download filename".into())
}

// 下载流式分块落盘：Android 上 wry 读不了自定义协议请求体，fs 插件 writeFile
// 被迫走 postMessage JSON 数字数组（大文件膨胀 3-4 倍并冻结 WebView 主线程）；
// 整块 base64 过 IPC 则会让百 MB 文件触发 WebView 堆峰值 ~3.7× OOM。
// 前端统一改为 4MB 分块经本命令写入 `<safe_name>.<transfer_id>.part`
// （append=false 首块建目录+建文件并截断，true 追加），全部完成后由 finalize_download
// 原子重命名为最终文件，异常中断则由 abort_download 清理残片；
// 保持无状态命令不建句柄池；解码后显式释放 base64 字符串降低峰值内存。
#[tauri::command]
async fn write_download_chunk(
    app: tauri::AppHandle,
    file_name: String,
    transfer_id: String,
    base64_data: String,
    append: bool,
) -> Result<String, String> {
    if base64_data.len() > MAX_BASE64_IPC_LEN {
        return Err(format!(
            "download chunk exceeds max base64 length of {} bytes (got {})",
            MAX_BASE64_IPC_LEN,
            base64_data.len()
        ));
    }
    tauri::async_runtime::spawn_blocking(move || {
        use base64::Engine as _;
        use std::io::Write as _;
        let (dir, _safe_name, part_path) = download_part_path(&app, &file_name, &transfer_id)?;
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(&base64_data)
            .map_err(|err| err.to_string())?;
        drop(base64_data);
        if !append {
            std::fs::create_dir_all(&dir).map_err(|err| err.to_string())?;
        }
        let mut options = std::fs::OpenOptions::new();
        options.create(true).write(true);
        // append 与 truncate 互斥（std 同时置位在部分平台报错），按块语义二选一
        if append {
            options.append(true);
        } else {
            options.truncate(true);
        }
        let mut file = options.open(&part_path).map_err(|err| err.to_string())?;
        file.write_all(&bytes).map_err(|err| err.to_string())?;
        Ok(part_path.to_string_lossy().to_string())
    })
    .await
    .map_err(|err| err.to_string())?
}

// 完成分块下载：将 `<safe_name>.<transfer_id>.part` 原子重命名为下载目录中首个未占用的
// 最终文件名（若 `<safe_name>` 已存在则顺延为 `stem (1).ext` / `stem (2).ext`...），
// 返回最终绝对路径。
#[tauri::command]
async fn finalize_download(
    app: tauri::AppHandle,
    file_name: String,
    transfer_id: String,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let (dir, safe_name, part_path) = download_part_path(&app, &file_name, &transfer_id)?;
        let final_path = finalize_download_part(&dir, &safe_name, &part_path)?;
        Ok(final_path.to_string_lossy().to_string())
    })
    .await
    .map_err(|err| err.to_string())?
}

// 中止分块下载：清理 `<safe_name>.<transfer_id>.part` 残片（不存在则静默成功）。
#[tauri::command]
async fn abort_download(
    app: tauri::AppHandle,
    file_name: String,
    transfer_id: String,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let (_dir, _safe_name, part_path) = download_part_path(&app, &file_name, &transfer_id)?;
        match std::fs::remove_file(&part_path) {
            Ok(()) => Ok(()),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(err) => Err(err.to_string()),
        }
    })
    .await
    .map_err(|err| err.to_string())?
}

// 清理 share/ 子目录下超过 7 天的旧分享文件：data URL 图按时间戳命名，每次重开 lightbox
// 都会落新文件，跨会话无限累积且 Android 系统清理不可靠。失败静默跳过，不阻断分享。
fn cleanup_stale_share_files(dir: &std::path::Path) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let now = std::time::SystemTime::now();
    for entry in entries.flatten() {
        let is_stale = entry
            .metadata()
            .ok()
            .filter(|meta| meta.is_file())
            .and_then(|meta| meta.modified().ok())
            .and_then(|modified| now.duration_since(modified).ok())
            .is_some_and(|age| age > std::time::Duration::from_secs(7 * 24 * 60 * 60));
        if is_stale {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

// 在系统终端中打开指定目录（桌面端专属）。文件由前端传其所在父目录（终端只能 cd 进目录）。
// 仅 local 网关模式下展示：此时 workspace/agent 目录就在本机，remote 模式路径不在本机无意义。
#[tauri::command]
async fn open_in_terminal(path: String) -> Result<(), String> {
    #[cfg(desktop)]
    {
        tauri::async_runtime::spawn_blocking(move || open_terminal_at(&path))
            .await
            .map_err(|err| err.to_string())?
    }
    #[cfg(mobile)]
    {
        let _ = path;
        Err("open_in_terminal is only supported on desktop".into())
    }
}

// 仅桌面编译。各平台终端启动器与「起始目录」参数不同，分平台实现。
#[cfg(desktop)]
fn open_terminal_at(path: &str) -> Result<(), String> {
    let dir = std::path::Path::new(path);
    if !dir.is_dir() {
        return Err(format!("not a directory: {path}"));
    }

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        // CREATE_NO_WINDOW：中间 cmd.exe 自身不闪黑框；`start` 仍会用
        // CREATE_NEW_CONSOLE 为目标 cmd 开新窗口，不受该标志影响。
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        // PowerShell 本体就是最终可见窗口（不同于 wt/cmd start 的“秒退中间层”）——
        // 挂 CREATE_NO_WINDOW 会把交互式 PS 藏进不可见控制台，用户点了毫无反应。
        const CREATE_NEW_CONSOLE: u32 = 0x0000_0010;
        // MSVC 命令行规则的手动引号包裹：raw_arg 原样拼接，路径尾部若有反斜杠
        // 必须翻倍，否则收尾的 \" 会被解析成字面引号而非参数结束（如 C:\ 盘根）。
        fn quote_msvc(s: &str) -> String {
            let trailing = s.len() - s.trim_end_matches('\\').len();
            format!("\"{}{}\"", s, "\\".repeat(trailing))
        }
        // Windows Terminal 优先（Win11 默认终端，遵循用户默认 profile，如 PowerShell）；
        // wt 不在 PATH（典型 Win10 / 未安装）时 spawn 失败 → 回落经典 cmd 窗口。
        // 路径必须手动引号包住（raw_arg）：wt 会按自家规则二次解析命令行，`;` 是其命令
        // 分隔符（NTFS 目录名合法字符），不引号会被拆成两条 wt 命令；双引号在 Windows
        // 文件名中非法，手动包裹无歧义。
        if std::process::Command::new("wt")
            .arg("-d")
            .raw_arg(quote_msvc(path))
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .is_ok()
        {
            return Ok(());
        }
        // cmd.exe 无法以 UNC 目录（\\server\share / \\wsl.localhost\…）为工作目录：
        // 静默退回 %WINDIR%，终端开在错误位置。wt 已缺席才走到这里（wt 对 UNC 没问题），
        // UNC 路径改回落 PowerShell（支持 UNC cwd）；单引号字面量 + PS 转义防空格/分号拆词。
        if path.starts_with("\\\\") {
            let located = format!("Set-Location -LiteralPath '{}'", path.replace('\'', "''"));
            std::process::Command::new("powershell")
                .args(["-NoExit", "-Command"])
                .raw_arg(quote_msvc(&located))
                .creation_flags(CREATE_NEW_CONSOLE)
                .spawn()
                .map_err(|err| err.to_string())?;
            return Ok(());
        }
        std::process::Command::new("cmd")
            .current_dir(dir)
            .args(["/C", "start", "", "cmd"])
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .map_err(|err| err.to_string())?;
        Ok(())
    }

    #[cfg(target_os = "macos")]
    {
        // open -a Terminal <dir>：Terminal.app 新开窗口并 cd 到该目录。
        // 本函数已在 spawn_blocking 中运行且 open 是秒退的 LaunchServices 客户端，
        // 直接 .status() 等待并回收，无需额外开线程，且能透传 open 非零退出失败。
        let status = std::process::Command::new("open")
            .args(["-a", "Terminal", path])
            .status()
            .map_err(|err| err.to_string())?;
        if !status.success() {
            return Err(format!("open -a Terminal exited with {status}"));
        }
        Ok(())
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        // Linux：按市占常见终端逐个尝试（各家的「起始目录」参数不同），
        // spawn 成功即用；全部缺失时报错由前端 toast 提示。
        const CANDIDATES: &[(&str, &[&str])] = &[
            ("gnome-terminal", &["--working-directory"]),
            ("konsole", &["--workdir"]),
            ("xfce4-terminal", &["--working-directory"]),
            ("alacritty", &["--working-directory"]),
            ("kitty", &["--directory"]),
            ("wezterm", &["start", "--cwd"]),
            ("tilix", &["--working-directory"]),
        ];
        for (program, args) in CANDIDATES {
            // spawn 成功 ≠ 窗口出现：gnome-terminal 这类 D-Bus 客户端会秒退委托，
            // 无 DISPLAY/损坏安装也会 spawn 成功后立刻退出。detach 线程 wait() 回收
            // 子进程防僵尸；秒退场景用户看不到窗口，属可接受降级（逐个候选已尽力）。
            if let Ok(mut child) = std::process::Command::new(program)
                .args(*args)
                .arg(path)
                .spawn()
            {
                std::thread::spawn(move || {
                    let _ = child.wait();
                });
                return Ok(());
            }
        }
        Err("no supported terminal emulator found in PATH".into())
    }
}

#[cfg(desktop)]
fn show_main_window(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // seedui:// 协议（bundled 版桌面 UI 入口，实现见 ui.rs）：把窗口请求映射到
    // resources/seedagent/web 静态文件。Windows WebView2 把自定义协议请求映射为
    // http://seedui.localhost/...、非 Windows 为 seedui://localhost/...，
    // http::Uri::path() 对两者统一返回路径部分，无需区分。
    // 用异步版注册 + spawn_blocking 有界线程池：避免同步版在 Windows UI 线程阻塞，
    // 也避免每请求新建 OS 线程；OnceLock 仅缓存成功解析的 resource_dir（失败不缓存，后续请求可重试），
    // web 目录仍每请求重新解析以完整保留 -HostUpdateServer 热更新语义。
    // UI 目录探针查 web/index.html 而非 node.exe（与服务端目录判定解耦）：杀软隔离
    // node.exe 而 web/ 完好时 UI 仍可加载，由前端自身呈现服务端连接失败态。
    // 移动端绝不加载 seedui://，通过 #[cfg(desktop)] 门控省去协议与依赖编入。
    #[cfg(desktop)]
    let builder = {
        static SEEDUI_RESOURCE_DIR: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();
        tauri::Builder::default().register_asynchronous_uri_scheme_protocol(
            "seedui",
            |ctx, request, responder| {
                // AppHandle 的 clone 是 Arc 级轻量、UriSchemeResponder 内部为 Send 闭包，
                // 两者与 request 都可安全 move 进 blocking 池交付
                let app = ctx.app_handle().clone();
                tauri::async_runtime::spawn_blocking(move || {
                    let resource_dir: Option<&std::path::Path> =
                        if let Some(dir) = SEEDUI_RESOURCE_DIR.get() {
                            Some(dir.as_path())
                        } else {
                            match app.path().resource_dir() {
                                Ok(dir) => {
                                    let _ = SEEDUI_RESOURCE_DIR.set(dir);
                                    SEEDUI_RESOURCE_DIR.get().map(PathBuf::as_path)
                                }
                                Err(err) => {
                                    log::warn!("[ui] failed to resolve resource_dir: {err}");
                                    None
                                }
                            }
                        };
                    let web_dir = crate::server::resolve_seedagent_dir(resource_dir, |dir| {
                        dir.join("web").join("index.html").is_file()
                    })
                    .map(|d| d.join("web"));
                    let resp = ui::serve_from_web_dir(web_dir.as_deref(), request.uri().path());
                    responder.respond(resp);
                });
            },
        )
    };
    #[cfg(not(desktop))]
    let builder = tauri::Builder::default();

    #[cfg(target_os = "windows")]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
        // When a second instance is launched, show and focus the existing window
        show_main_window(app);
    }));

    let builder = builder
        .plugin(
            tauri_plugin_log::Builder::new()
                .level(tauri_plugin_log::log::LevelFilter::Info)
                .max_file_size(5 * 1024 * 1024)
                .rotation_strategy(tauri_plugin_log::RotationStrategy::KeepSome(2))
                .build(),
        )
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_websocket::init())
        .plugin(tauri_plugin_notifications::init())
        .plugin(tauri_plugin_sharekit::init());

    // 原生文件夹选择器仅桌面端编译与注册，避免拖入移动端包体与权限面
    #[cfg(desktop)]
    let builder = builder.plugin(tauri_plugin_dialog::init());

    builder
        .setup(|app| {
            // 便携版/dev 无安装器：启动时自愈 Windows Toast 身份与激活链路——
            // ① 开始菜单 AUMID 快捷方式（否则系统通知被 Windows 静默拒绝）；
            // ② COM activator + 注册表（否则通知中心点击历史通知无反应）。
            // 内部失败仅记日志，不阻断启动
            #[cfg(target_os = "windows")]
            win_toast::setup(app.handle());

            #[cfg(desktop)]
            {
                let show_i = MenuItem::with_id(app, "show", "Show", true, None::<&str>)?;
                let quit_i = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
                let menu = Menu::with_items(app, &[&show_i, &quit_i])?;

                let _tray = TrayIconBuilder::new()
                    // 图标来自 bundle 配置；缺失属于打包配置错误，走 setup 错误而非 panic
                    .icon(
                        app.default_window_icon()
                            .ok_or("default window icon is missing")?
                            .clone(),
                    )
                    .menu(&menu)
                    .show_menu_on_left_click(false)
                    .on_menu_event(|app, event| match event.id.as_ref() {
                        "quit" => {
                            app.exit(0);
                        }
                        "show" => {
                            show_main_window(app);
                        }
                        _ => {}
                    })
                    .on_tray_icon_event(|tray, event| match event {
                        TrayIconEvent::Click {
                            button: MouseButton::Left,
                            ..
                        } => {
                            show_main_window(tray.app_handle());
                        }
                        _ => {}
                    })
                    .build(app)?;
            }

            app.manage(notify::init(app.handle()));
            let server_manager = server::init(app.handle());
            let start_server = server_manager.is_bundled();
            app.manage(server_manager);
            if start_server {
                server::start_background(app.handle());
            }
            Ok(())
        })
        .on_window_event(|_window, event| match event {
            #[cfg(desktop)]
            WindowEvent::CloseRequested { api, .. } => {
                // 关窗 = 隐藏到托盘。仅在 hide 成功时阻止销毁；若系统拒绝 hide，
                // 记日志并放行关闭，避免窗口既藏不住也关不掉（也不 unwrap 击穿事件循环）
                match _window.hide() {
                    Ok(()) => api.prevent_close(),
                    Err(err) => log::error!("failed to hide main window on close: {err}"),
                }
            }
            #[cfg(not(desktop))]
            WindowEvent::CloseRequested { .. } => {}
            _ => {}
        })
        .invoke_handler(tauri::generate_handler![
            read_clipboard_text,
            write_clipboard_text,
            write_clipboard_image,
            write_clipboard_html,
            write_share_cache_file,
            write_download_chunk,
            finalize_download,
            abort_download,
            open_in_terminal,
            notify::notify_connect,
            notify::notify_disconnect,
            notify::notify_check,
            server::server_status,
            server::server_backup_token,
            server::server_restart,
            server::credential_migration::credential_migration_status,
            server::credential_migration::credential_migrate
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| {
            if let tauri::RunEvent::Exit = event {
                server::shutdown(app);
                #[cfg(all(desktop, not(target_os = "macos")))]
                {
                    // arboard 文档要求进程退出前显式 drop 持久化 Clipboard 实例；
                    // 锁内置 CLIPBOARD_EXITED 防止退出竞态期间延迟任务重建实例
                    let mut guard = PERSISTENT_CLIPBOARD
                        .lock()
                        .unwrap_or_else(|e| e.into_inner());
                    CLIPBOARD_EXITED.store(true, std::sync::atomic::Ordering::Release);
                    let _ = guard.take();
                }
            }
        });
}

#[cfg(test)]
mod tests {
    use super::{
        candidate_final_name, finalize_download_part, sanitize_file_name, validate_transfer_id,
    };

    #[test]
    fn keeps_plain_file_name() {
        assert_eq!(sanitize_file_name("photo.png").unwrap(), "photo.png");
        assert_eq!(
            sanitize_file_name("app-debug.apk").unwrap(),
            "app-debug.apk"
        );
    }

    #[test]
    fn replaces_separators_and_drive_prefix() {
        // Windows：Path::join("D:evil.bat") 会整体替换基目录——盘符前缀必须被拆掉
        assert_eq!(sanitize_file_name("D:evil.bat").unwrap(), "D_evil.bat");
        assert_eq!(sanitize_file_name("a/b\\c.png").unwrap(), "a_b_c.png");
        assert_eq!(sanitize_file_name("..\\..\\x").unwrap(), ".._.._x");
    }

    #[test]
    fn rejects_dot_dotdot_and_empty_names() {
        assert!(sanitize_file_name("..").is_err());
        assert!(sanitize_file_name(".").is_err());
        assert!(sanitize_file_name("").is_err());
        assert!(sanitize_file_name("   ").is_err());
        // Win32 会剥离段尾 `.`/空格：".. " 在 OS 层等价 ".."
        assert!(sanitize_file_name(".. ").is_err());
        assert!(sanitize_file_name("...").is_err());
    }

    #[test]
    fn replaces_control_chars_and_trims_trailing_dots_and_spaces() {
        assert_eq!(sanitize_file_name("a\0b.png").unwrap(), "a_b.png");
        assert_eq!(sanitize_file_name("x.png. . ").unwrap(), "x.png");
        assert_eq!(sanitize_file_name("  y.zip  ").unwrap(), "y.zip");
        // 点开头的常规文件名保留
        assert_eq!(sanitize_file_name(".bashrc").unwrap(), ".bashrc");
    }

    #[test]
    fn replaces_windows_illegal_chars_and_unc_paths() {
        assert_eq!(
            sanitize_file_name("a<b>c\"d|e?f*g.txt").unwrap(),
            "a_b_c_d_e_f_g.txt"
        );
        // UNC / 设备前缀路径：反斜杠、问号、冒号全部消毒，绝不保留 prefix 组件
        assert_eq!(
            sanitize_file_name(r"\\server\share\x").unwrap(),
            "__server_share_x"
        );
        assert_eq!(sanitize_file_name(r"\\?\C:\x").unwrap(), "____C__x");
    }

    #[test]
    fn neutralizes_windows_reserved_device_names() {
        for (input, expected) in [
            ("CON", "_CON"),
            ("prn", "_prn"),
            ("Aux", "_Aux"),
            ("NUL.apk", "_NUL.apk"),
            ("con.png", "_con.png"),
            ("PRN .txt", "_PRN .txt"),
            ("  aux.tar.gz  ", "_aux.tar.gz"),
            ("COM1", "_COM1"),
            ("com9.log", "_com9.log"),
            ("LPT1", "_LPT1"),
            ("lpt9.. ", "_lpt9"),
            ("CONIN$", "_CONIN$"),
            ("conout$.txt", "_conout$.txt"),
            ("COM\u{00B9}", "_COM\u{00B9}"),
            ("com\u{00B2}.log", "_com\u{00B2}.log"),
            ("COM\u{00B3} .txt", "_COM\u{00B3} .txt"),
            ("LPT\u{00B9}.bin", "_LPT\u{00B9}.bin"),
            ("lpt\u{00B2}", "_lpt\u{00B2}"),
            ("lpt\u{00B3}.. ", "_lpt\u{00B3}"),
        ] {
            assert_eq!(
                sanitize_file_name(input).unwrap(),
                expected,
                "reserved device name should be neutralized: {input}"
            );
        }
        // 形似但非保留设备名的常规文件名原样保留
        for safe in ["console.log", "null.apk", "com0.txt", "com10.txt", "lpt0.txt", ".nul"] {
            assert_eq!(sanitize_file_name(safe).unwrap(), safe);
        }
    }

    #[test]
    fn joined_path_stays_inside_base_dir() {
        // 消毒后的名字 join 到任意基目录，parent 必为基目录本身（无分隔符/前缀可逃逸）
        let base = std::path::Path::new("/base/cache/share");
        for name in [
            "D:evil.bat",
            "../../etc/passwd",
            "a/b",
            r"\\server\share\x",
            r"\\?\C:\x",
            "NUL.apk",
            "a<b>c|d?e*f.txt",
            "..",
            "",
        ] {
            match sanitize_file_name(name) {
                Ok(safe) => {
                    let joined = base.join(&safe);
                    assert_eq!(joined.parent(), Some(base));
                    assert_eq!(
                        joined.file_name().map(|s| s.to_string_lossy().to_string()),
                        Some(safe)
                    );
                }
                Err(_) => assert!(name == ".." || name.is_empty(), "{name} 不应被拒绝"),
            }
        }
    }

    #[test]
    fn validates_transfer_id_charset_and_length() {
        assert_eq!(validate_transfer_id("abc123_-Z").unwrap(), "abc123_-Z");
        let max_len = "a".repeat(64);
        assert_eq!(validate_transfer_id(&max_len).unwrap(), max_len.as_str());
        assert!(validate_transfer_id("").is_err());
        assert!(validate_transfer_id(&"a".repeat(65)).is_err());
        for bad in ["../x", "a/b", r"a\b", "a.b", "a:b", "a b", "中文"] {
            assert!(validate_transfer_id(bad).is_err(), "{bad} should be rejected");
        }
    }

    #[test]
    fn formats_collision_suffix_candidates() {
        assert_eq!(candidate_final_name("photo.png", 0), "photo.png");
        assert_eq!(candidate_final_name("photo.png", 1), "photo (1).png");
        assert_eq!(candidate_final_name("photo.png", 2), "photo (2).png");
        assert_eq!(candidate_final_name("archive.tar.gz", 1), "archive.tar (1).gz");
        assert_eq!(candidate_final_name("README", 1), "README (1)");
        assert_eq!(candidate_final_name(".bashrc", 1), ".bashrc (1)");
    }

    #[test]
    fn finalize_download_part_renames_and_avoids_overwriting_existing() {
        let dir = std::env::temp_dir().join(format!(
            "seedcode-download-finalize-test-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        let p1 = dir.join("report.pdf.tx1.part");
        std::fs::write(&p1, b"first").unwrap();
        let f1 = finalize_download_part(&dir, "report.pdf", &p1).unwrap();
        assert_eq!(f1, dir.join("report.pdf"));
        assert!(!p1.exists());
        assert_eq!(std::fs::read(&f1).unwrap(), b"first");

        let p2 = dir.join("report.pdf.tx2.part");
        std::fs::write(&p2, b"second").unwrap();
        let f2 = finalize_download_part(&dir, "report.pdf", &p2).unwrap();
        assert_eq!(f2, dir.join("report (1).pdf"));
        assert!(!p2.exists());
        assert_eq!(std::fs::read(&f2).unwrap(), b"second");

        let p3 = dir.join("report.pdf.tx3.part");
        std::fs::write(&p3, b"third").unwrap();
        let f3 = finalize_download_part(&dir, "report.pdf", &p3).unwrap();
        assert_eq!(f3, dir.join("report (2).pdf"));
        assert_eq!(std::fs::read(&f3).unwrap(), b"third");

        // 缺失 .part 文件返回明确错误
        let missing = dir.join("report.pdf.missing.part");
        assert!(finalize_download_part(&dir, "report.pdf", &missing).is_err());

        let _ = std::fs::remove_dir_all(&dir);
    }
}
