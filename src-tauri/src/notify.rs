use futures_util::{SinkExt, StreamExt};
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
    },
    Disconnect,
    Send(String),
    Check(oneshot::Sender<bool>),
}

pub struct NotifyState {
    pub tx: mpsc::Sender<NotifyCommand>,
}

// Context for the background WebSocket task
struct NotifyContext<R: Runtime> {
    app_handle: AppHandle<R>,
}

impl<R: Runtime> NotifyContext<R> {
    fn new(app: AppHandle<R>) -> Self {
        Self { app_handle: app }
    }

    /// Send a system notification carrying the sessionKey extra.
    ///
    /// extra 携带 sessionKey：全平台点击通知后由插件的 notificationClicked
    /// 事件回传，前端据此精确跳转 /chat/:sessionKey。
    fn trigger_notification(&self, session_key: &str, title: &str, body: &str) {
        // Generate a unique notification ID from session_key
        let mut hasher = DefaultHasher::new();
        session_key.hash(&mut hasher);
        let id = hasher.finish() as i32;

        let builder = self
            .app_handle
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
    fn check_notification(&self, text: &str) {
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
        self.trigger_notification(session_id, title.trim(), body.trim());
    }
}

pub fn init<R: Runtime>(app: &AppHandle<R>) -> NotifyState {
    let (tx, mut rx) = mpsc::channel::<NotifyCommand>(32);
    let app_handle = app.clone();

    tauri::async_runtime::spawn(async move {
        let mut connection_task: Option<tauri::async_runtime::JoinHandle<()>> = None;
        let mut ws_tx_channel: Option<mpsc::Sender<String>> = None;
        let mut check_tx_channel: Option<mpsc::Sender<()>> = None;

        while let Some(cmd) = rx.recv().await {
            match cmd {
                NotifyCommand::Connect { url, token, origin } => {
                    // Abort previous connection
                    if let Some(h) = connection_task.take() {
                        h.abort();
                    }

                    let (internal_tx, mut internal_rx) = mpsc::channel::<String>(32);
                    let (check_tx, mut check_rx) = mpsc::channel::<()>(1);
                    ws_tx_channel = Some(internal_tx);
                    check_tx_channel = Some(check_tx);

                    let app_clone = app_handle.clone();
                    let url_clone = url.clone();
                    let origin_clone = origin.clone();
                    let token_clone = token.clone();

                    // Spawn reconnection loop
                    connection_task = Some(tauri::async_runtime::spawn(async move {
                        let mut backoff = 1000u64;
                        let context = NotifyContext::new(app_clone.clone());

                        loop {
                            log::info!("[Rust Notify] Connecting to {}", url_clone);

                            let mut request = match url_clone.clone().into_client_request() {
                                Ok(r) => r,
                                Err(e) => {
                                    log::error!("[Rust Notify] Invalid URL: {}", e);
                                    return;
                                }
                            };

                            // Set Origin header：非法 origin（含非法字符）会使通知静默失效，
                            // 记日志并放弃本次连接，不能 panic（tokio 任务里 unwrap 会被吞且断连）
                            match HeaderValue::from_str(&origin_clone) {
                                Ok(origin_val) => {
                                    request.headers_mut().insert("Origin", origin_val);
                                }
                                Err(e) => {
                                    log::error!(
                                        "[Rust Notify] Invalid origin '{}': {}",
                                        origin_clone,
                                        e
                                    );
                                    return;
                                }
                            }

                            // Set Authorization header if token provided
                            if let Some(ref tok) = token_clone {
                                if !tok.is_empty() {
                                    if let Ok(val) =
                                        HeaderValue::from_str(&format!("Bearer {}", tok))
                                    {
                                        request.headers_mut().insert("Authorization", val);
                                    }
                                }
                            }

                            let connect_res = tokio::select! {
                                res = tokio::time::timeout(
                                    CONNECT_TIMEOUT,
                                    tokio_tungstenite::connect_async(request),
                                ) => res,
                                check = check_rx.recv() => {
                                    if check.is_none() {
                                        return;
                                    }
                                    log::info!("[Rust Notify] Check triggered during connect handshake; retrying immediately");
                                    backoff = 1000;
                                    continue;
                                }
                            };

                            match connect_res {
                                Ok(Ok((ws_stream, _))) => {
                                    log::info!("[Rust Notify] Connected");
                                    backoff = 1000;
                                    while check_rx.try_recv().is_ok() {}
                                    let _ =
                                        app_clone.emit("notify://connection-state", "connected");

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
                                                    write.send(tokio_tungstenite::tungstenite::Message::Ping(vec![])),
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
                                                    write.send(tokio_tungstenite::tungstenite::Message::Ping(vec![])),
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

                                            // Write to WS
                                            Some(msg) = internal_rx.recv() => {
                                                match tokio::time::timeout(
                                                    WRITE_TIMEOUT,
                                                    write.send(tokio_tungstenite::tungstenite::Message::Text(msg)),
                                                )
                                                .await
                                                {
                                                    Ok(Ok(())) => {}
                                                    Ok(Err(e)) => {
                                                        log::warn!("[Rust Notify] Send error: {}", e);
                                                        break;
                                                    }
                                                    Err(_) => {
                                                        log::warn!("[Rust Notify] Send write timed out");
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
                                                        context.check_notification(&text);
                                                        // Forward to frontend (for in-app toast)
                                                        let _ = app_clone.emit("notify://message", &text);
                                                    }
                                                    Some(Ok(
                                                        tokio_tungstenite::tungstenite::Message::Binary(_)
                                                        | tokio_tungstenite::tungstenite::Message::Pong(_)
                                                        | tokio_tungstenite::tungstenite::Message::Ping(_),
                                                    )) => {
                                                        awaiting_pong = false;
                                                        probe_deadline = None;
                                                    }
                                                    Some(Ok(tokio_tungstenite::tungstenite::Message::Close(frame))) => {
                                                        // Check for auth failure (code 4401)
                                                        if let Some(ref f) = frame {
                                                            if f.code == tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode::from(4401) {
                                                                log::error!("[Rust Notify] Authentication failed (4401). Stopping.");
                                                                let _ = app_clone.emit("notify://connection-state", "auth_failed");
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
                                    let _ =
                                        app_clone.emit("notify://connection-state", "disconnected");
                                }
                                Ok(Err(e)) => {
                                    log::warn!("[Rust Notify] Connect error: {}", e);
                                    let _ =
                                        app_clone.emit("notify://connection-error", e.to_string());
                                }
                                Err(_) => {
                                    log::warn!(
                                        "[Rust Notify] Connect timed out after {}s",
                                        CONNECT_TIMEOUT.as_secs()
                                    );
                                    let _ = app_clone.emit(
                                        "notify://connection-error",
                                        "connect timed out",
                                    );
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
                    }
                    ws_tx_channel = None;
                    check_tx_channel = None;
                    let _ = app_handle.emit("notify://connection-state", "disconnected");
                }
                NotifyCommand::Send(msg) => {
                    match ws_tx_channel.as_ref().map(|tx| tx.try_send(msg)) {
                        Some(Ok(())) | None => {}
                        Some(Err(mpsc::error::TrySendError::Full(_))) => {
                            log::warn!("[Rust Notify] Outbound WS send queue full; dropping message");
                        }
                        Some(Err(mpsc::error::TrySendError::Closed(_))) => {
                            log::warn!("[Rust Notify] Outbound WS channel closed; dropping message");
                            ws_tx_channel = None;
                        }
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
) -> Result<(), String> {
    let origin = origin.unwrap_or_else(|| "http://localhost".to_string());
    state
        .tx
        .send(NotifyCommand::Connect { url, token, origin })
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
pub async fn notify_send(
    state: tauri::State<'_, NotifyState>,
    message: String,
) -> Result<(), String> {
    state
        .tx
        .send(NotifyCommand::Send(message))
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
