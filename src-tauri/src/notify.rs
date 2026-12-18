use futures_util::{SinkExt, StreamExt};
use serde::Serialize;
use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Runtime};
use tauri_plugin_notifications::NotificationsExt;
use tokio::sync::{mpsc, oneshot};
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const HEARTBEAT_INTERVAL: Duration = Duration::from_secs(30);
const WRITE_TIMEOUT: Duration = Duration::from_secs(10);
const CHECK_PROBE_TIMEOUT: Duration = Duration::from_secs(3);

// --- Types ---

#[derive(Debug)]
pub enum NotifyCommand {
    Connect {
        url: String,
        token: Option<String>,
        origin: String,
        conn_id: u64,
    },
    Disconnect,
    Check(oneshot::Sender<bool>),
}

#[derive(Clone, Serialize)]
struct NotifyConnectionStatePayload {
    state: &'static str,
    #[serde(rename = "connId")]
    conn_id: u64,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ConnectFailureKind {
    Error,
    Timeout,
}

pub struct NotifyState {
    pub tx: mpsc::Sender<NotifyCommand>,
}

/// Send a system notification carrying the sessionKey extra.
///
/// extra 携带 sessionKey：全平台点击通知后由插件的 notificationClicked
/// 事件回传，前端据此精确跳转 /chat/:sessionKey。
fn trigger_notification<R: Runtime>(
    app_handle: &AppHandle<R>,
    session_key: &str,
    title: &str,
    body: &str,
) {
    // Generate a unique notification ID from session_key
    let mut hasher = DefaultHasher::new();
    session_key.hash(&mut hasher);
    let id = hasher.finish() as i32;

    let builder = app_handle
        .notifications()
        .builder()
        .title(title)
        .body(body)
        .id(id)
        .extra("sessionKey", session_key);

    // show() 是 async：桌面端在后台线程等待点击回调，移动端走移动插件 IPC
    tauri::async_runtime::spawn(async move {
        if let Err(e) = builder.show().await {
            // eprintln! 在 release（windows_subsystem="windows"）下不可见；
            // log 走 tauri-plugin-log 的 LogDir 文件，诊断系统通知失败必需
            log::error!("[Rust Notify] Failed to show notification: {e}");
        }
    });
}

/// Parse incoming WS message and trigger system notification for `notification` events
fn check_notification<R: Runtime>(app_handle: &AppHandle<R>, text: &str) {
    if !text.contains("\"notification\"") {
        return;
    }
    let msg: serde_json::Value = match serde_json::from_str(text) {
        Ok(v) => v,
        Err(e) => {
            log::warn!("[Rust Notify] Failed to parse notification JSON: {e}");
            return;
        }
    };
    if msg.get("event").and_then(|v| v.as_str()) != Some("notification") {
        return;
    }
    let Some(payload) = msg.get("payload").and_then(|v| v.as_object()) else {
        return;
    };
    let title = payload
        .get("title")
        .and_then(|v| v.as_str())
        .unwrap_or("你有一条新的消息");
    let session_id = payload
        .get("sessionId")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let message = payload
        .get("message")
        .and_then(|v| v.as_str())
        .unwrap_or("Task finished successfully.");
    // Truncate if too long (char-safe for multi-byte UTF-8)
    let body = if message.chars().count() > 80 {
        let end = message
            .char_indices()
            .nth(80)
            .map(|(i, _)| i)
            .unwrap_or(message.len());
        format!("{}…", &message[..end])
    } else {
        message.to_string()
    };
    trigger_notification(app_handle, session_id, title.trim(), body.trim());
}

pub fn init<R: Runtime>(app: &AppHandle<R>) -> NotifyState {
    let (tx, mut rx) = mpsc::channel::<NotifyCommand>(32);
    let app_handle = app.clone();

    tauri::async_runtime::spawn(async move {
        let mut connection_task: Option<tauri::async_runtime::JoinHandle<()>> = None;
        let mut check_tx_channel: Option<mpsc::Sender<()>> = None;
        let mut current_conn_id: Option<u64> = None;

        while let Some(cmd) = rx.recv().await {
            match cmd {
                NotifyCommand::Connect {
                    url,
                    token,
                    origin,
                    conn_id,
                } => {
                    // Abort previous connection and wait for cancellation so old task resources are reclaimed cleanly
                    if let Some(h) = connection_task.take() {
                        h.abort();
                        let _ = h.await;
                    }

                    let (check_tx, mut check_rx) = mpsc::channel::<()>(1);
                    check_tx_channel = Some(check_tx);
                    current_conn_id = Some(conn_id);

                    let app_clone = app_handle.clone();

                    // Spawn reconnection loop
                    connection_task = Some(tauri::async_runtime::spawn(async move {
                        let mut backoff = 1000u64;
                        let mut last_failure_kind: Option<ConnectFailureKind> = None;
                        let mut consecutive_failures: u32 = 0;

                        loop {
                            if consecutive_failures == 0 {
                                log::info!("[Rust Notify] Connecting to {}", url);
                            } else {
                                log::debug!(
                                    "[Rust Notify] Reconnecting to {} (attempt {})",
                                    url,
                                    consecutive_failures + 1
                                );
                            }

                            let mut request = match url.as_str().into_client_request() {
                                Ok(r) => r,
                                Err(e) => {
                                    log::error!("[Rust Notify] Invalid URL: {}", e);
                                    return;
                                }
                            };

                            // Set Origin header：非法 origin（含非法字符）会使通知静默失效，
                            // 记日志并放弃本次连接，不能 panic（tokio 任务里 unwrap 会被吞且断连）
                            match HeaderValue::from_str(&origin) {
                                Ok(origin_val) => {
                                    request.headers_mut().insert("Origin", origin_val);
                                }
                                Err(e) => {
                                    log::error!(
                                        "[Rust Notify] Invalid origin '{}': {}",
                                        origin,
                                        e
                                    );
                                    return;
                                }
                            }

                            // Set Authorization header if token provided
                            if let Some(ref tok) = token {
                                if !tok.is_empty() {
                                    if let Ok(val) =
                                        HeaderValue::from_str(&format!("Bearer {}", tok))
                                    {
                                        request.headers_mut().insert("Authorization", val);
                                    }
                                }
                            }

                            // 握手期不监听 check_rx：避免切回前台触发的 Check 中断正在进行的 TCP/TLS 握手
                            let connect_res = tokio::time::timeout(
                                CONNECT_TIMEOUT,
                                tokio_tungstenite::connect_async(request),
                            )
                            .await;

                            match connect_res {
                                Ok(Ok((ws_stream, _))) => {
                                    log::info!("[Rust Notify] Connected");
                                    backoff = 1000;
                                    last_failure_kind = None;
                                    consecutive_failures = 0;
                                    while check_rx.try_recv().is_ok() {}
                                    let _ = app_clone.emit(
                                        "notify://connection-state",
                                        NotifyConnectionStatePayload {
                                            state: "connected",
                                            conn_id,
                                        },
                                    );

                                    let (mut write, mut read) = ws_stream.split();
                                    let mut heartbeat_interval = tokio::time::interval_at(
                                        tokio::time::Instant::now() + HEARTBEAT_INTERVAL,
                                        HEARTBEAT_INTERVAL,
                                    );
                                    heartbeat_interval.set_missed_tick_behavior(
                                        tokio::time::MissedTickBehavior::Delay,
                                    );
                                    let mut awaiting_pong = false;
                                    let mut probe_deadline: Option<tokio::time::Instant> = None;

                                    loop {
                                        tokio::select! {
                                            _ = heartbeat_interval.tick() => {
                                                if probe_deadline.is_some() {
                                                    continue;
                                                }
                                                if awaiting_pong {
                                                    log::warn!("[Rust Notify] Heartbeat missed (no inbound frame since last ping); reconnecting");
                                                    break;
                                                }
                                                match tokio::time::timeout(
                                                    WRITE_TIMEOUT,
                                                    write.send(tokio_tungstenite::tungstenite::Message::Ping(Default::default())),
                                                )
                                                .await
                                                {
                                                    Ok(Ok(())) => {
                                                        awaiting_pong = true;
                                                    }
                                                    Ok(Err(e)) => {
                                                        log::warn!("[Rust Notify] Ping error: {}", e);
                                                        break;
                                                    }
                                                    Err(_) => {
                                                        log::warn!("[Rust Notify] Ping write timed out");
                                                        break;
                                                    }
                                                }
                                            }

                                            _ = async {
                                                match probe_deadline {
                                                    Some(deadline) => tokio::time::sleep_until(deadline).await,
                                                    None => std::future::pending::<()>().await,
                                                }
                                            } => {
                                                log::warn!("[Rust Notify] Check probe timed out without inbound frame; reconnecting");
                                                break;
                                            }

                                            Some(()) = check_rx.recv() => {
                                                if probe_deadline.is_some() {
                                                    continue;
                                                }
                                                match tokio::time::timeout(
                                                    WRITE_TIMEOUT,
                                                    write.send(tokio_tungstenite::tungstenite::Message::Ping(Default::default())),
                                                )
                                                .await
                                                {
                                                    Ok(Ok(())) => {
                                                        awaiting_pong = true;
                                                        probe_deadline = Some(
                                                            tokio::time::Instant::now() + CHECK_PROBE_TIMEOUT,
                                                        );
                                                    }
                                                    Ok(Err(e)) => {
                                                        log::warn!("[Rust Notify] Check ping error: {}", e);
                                                        break;
                                                    }
                                                    Err(_) => {
                                                        log::warn!("[Rust Notify] Check ping write timed out");
                                                        break;
                                                    }
                                                }
                                            }

                                            // Read from WS
                                            msg_result = read.next() => {
                                                match msg_result {
                                                    Some(Ok(tokio_tungstenite::tungstenite::Message::Text(text))) => {
                                                        awaiting_pong = false;
                                                        probe_deadline = None;
                                                        // Check for notifications (system notification)
                                                        check_notification(&app_clone, text.as_str());
                                                        // Forward to frontend (for in-app toast)
                                                        let _ = app_clone.emit("notify://message", text.as_str());
                                                    }
                                                    Some(Ok(tokio_tungstenite::tungstenite::Message::Ping(_))) => {
                                                        awaiting_pong = false;
                                                        probe_deadline = None;
                                                        // tungstenite 读到 Ping 后会自动在内部写缓冲排入 Pong，
                                                        // split 后 read 侧不会主动冲刷 write 半部；flush() 即可发出该 Pong
                                                        match tokio::time::timeout(WRITE_TIMEOUT, write.flush()).await {
                                                            Ok(Ok(())) => {}
                                                            Ok(Err(e)) => {
                                                                log::warn!("[Rust Notify] Pong flush error: {}", e);
                                                                break;
                                                            }
                                                            Err(_) => {
                                                                log::warn!("[Rust Notify] Pong flush timed out");
                                                                break;
                                                            }
                                                        }
                                                    }
                                                    Some(Ok(
                                                        tokio_tungstenite::tungstenite::Message::Binary(_)
                                                        | tokio_tungstenite::tungstenite::Message::Pong(_),
                                                    )) => {
                                                        awaiting_pong = false;
                                                        probe_deadline = None;
                                                    }
                                                    Some(Ok(tokio_tungstenite::tungstenite::Message::Close(frame))) => {
                                                        // Check for auth failure (code 4401)
                                                        if let Some(ref f) = frame {
                                                            if f.code == tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode::from(4401u16) {
                                                                log::error!("[Rust Notify] Authentication failed (4401). Stopping.");
                                                                let _ = app_clone.emit(
                                                                    "notify://connection-state",
                                                                    NotifyConnectionStatePayload {
                                                                        state: "auth_failed",
                                                                        conn_id,
                                                                    },
                                                                );
                                                                return; // Don't reconnect
                                                            }
                                                        }
                                                        log::info!("[Rust Notify] Server closed connection");
                                                        break;
                                                    }
                                                    Some(Err(e)) => {
                                                        log::warn!("[Rust Notify] Read error: {}", e);
                                                        break;
                                                    }
                                                    None => {
                                                        log::info!("[Rust Notify] Stream ended");
                                                        break;
                                                    }
                                                    _ => {}
                                                }
                                            }
                                        }
                                    }
                                    let _ = app_clone.emit(
                                        "notify://connection-state",
                                        NotifyConnectionStatePayload {
                                            state: "disconnected",
                                            conn_id,
                                        },
                                    );
                                }
                                Ok(Err(e)) => {
                                    consecutive_failures = consecutive_failures.saturating_add(1);
                                    if last_failure_kind != Some(ConnectFailureKind::Error) {
                                        log::warn!("[Rust Notify] Connect error: {}", e);
                                        last_failure_kind = Some(ConnectFailureKind::Error);
                                    } else {
                                        log::debug!(
                                            "[Rust Notify] Connect error (attempt {}): {}",
                                            consecutive_failures,
                                            e
                                        );
                                    }
                                }
                                Err(_) => {
                                    consecutive_failures = consecutive_failures.saturating_add(1);
                                    if last_failure_kind != Some(ConnectFailureKind::Timeout) {
                                        log::warn!(
                                            "[Rust Notify] Connect timed out after {}s",
                                            CONNECT_TIMEOUT.as_secs()
                                        );
                                        last_failure_kind = Some(ConnectFailureKind::Timeout);
                                    } else {
                                        log::debug!(
                                            "[Rust Notify] Connect timed out after {}s (attempt {})",
                                            CONNECT_TIMEOUT.as_secs(),
                                            consecutive_failures
                                        );
                                    }
                                }
                            }

                            // Reconnect with exponential backoff (interruptible by NotifyCommand::Check)
                            tokio::select! {
                                _ = tokio::time::sleep(Duration::from_millis(backoff)) => {
                                    backoff = (backoff * 2).min(15000);
                                }
                                check = check_rx.recv() => {
                                    if check.is_none() {
                                        return;
                                    }
                                    log::info!("[Rust Notify] Check triggered during backoff; reconnecting immediately");
                                    backoff = 1000;
                                }
                            }
                        }
                    }));
                }
                NotifyCommand::Disconnect => {
                    if let Some(h) = connection_task.take() {
                        h.abort();
                        let _ = h.await;
                    }
                    check_tx_channel = None;
                    if let Some(conn_id) = current_conn_id.take() {
                        let _ = app_handle.emit(
                            "notify://connection-state",
                            NotifyConnectionStatePayload {
                                state: "disconnected",
                                conn_id,
                            },
                        );
                    }
                }
                NotifyCommand::Check(reply) => {
                    let active = match check_tx_channel.as_ref().map(|tx| tx.try_send(())) {
                        Some(Ok(()) | Err(mpsc::error::TrySendError::Full(()))) => true,
                        Some(Err(mpsc::error::TrySendError::Closed(()))) => {
                            check_tx_channel = None;
                            false
                        }
                        None => false,
                    };
                    let _ = reply.send(active);
                }
            }
        }
    });

    NotifyState { tx }
}

// --- Commands ---

#[tauri::command]
pub async fn notify_connect(
    state: tauri::State<'_, NotifyState>,
    url: String,
    token: Option<String>,
    origin: Option<String>,
    conn_id: u64,
) -> Result<(), String> {
    let origin = origin.unwrap_or_else(|| "http://localhost".to_string());
    state
        .tx
        .send(NotifyCommand::Connect {
            url,
            token,
            origin,
            conn_id,
        })
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn notify_disconnect(state: tauri::State<'_, NotifyState>) -> Result<(), String> {
    state
        .tx
        .send(NotifyCommand::Disconnect)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn notify_check(state: tauri::State<'_, NotifyState>) -> Result<bool, String> {
    let (reply_tx, reply_rx) = oneshot::channel();
    state
        .tx
        .send(NotifyCommand::Check(reply_tx))
        .await
        .map_err(|e| e.to_string())?;
    reply_rx.await.map_err(|e| e.to_string())
}
