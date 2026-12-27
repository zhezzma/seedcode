import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// src-tauri/src/lib.rs 的写盘安全边界与稳定性（源码结构断言；行为级用例见 lib.rs 内 #[cfg(test)]）。
// Rust 侧单测：cd src-tauri && cargo test --lib tests::

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const libRs = readFileSync(resolve(root, 'src-tauri/src/lib.rs'), 'utf8')
const serverRs = readFileSync(resolve(root, 'src-tauri/src/server.rs'), 'utf8')

/** 截取 #[cfg(test)] / #[cfg(all(test, desktop))] 之前的生产代码段，防止单测自身调用计数污染生产断言 */
function productionSource(src: string): string {
    const idx = src.search(/^#\[cfg\((?:test|all\(test,\s*desktop\))\)\]/m)
    return idx === -1 ? src : src.slice(0, idx)
}

/** 从锚点匹配末尾的 `{` 起按花括号配对提取完整代码块，不耦合具体缩进空格数 */
function extractBracedBlock(src: string, anchor: RegExp): string | null {
    const m = anchor.exec(src)
    if (!m) return null
    const open = src.indexOf('{', m.index + m[0].length - 1)
    if (open === -1) return null
    let depth = 0
    for (let i = open; i < src.length; i++) {
        if (src[i] === '{') depth += 1
        else if (src[i] === '}') {
            depth -= 1
            if (depth === 0) return src.slice(m.index, i + 1)
        }
    }
    return null
}

const libProd = productionSource(libRs)
const serverProd = productionSource(serverRs)

test('lib.rs: 写盘命令共用 sanitize_file_name——分隔符/盘符/非法字符/控制字符/保留设备名全覆盖，下载路径先于 base64 解码校验', () => {
    // 此前仅 replace(['/','\\'], "_")：Windows 上 Path::join("D:evil.bat") 遇盘符前缀会整体替换基目录，
    // 且未拦截 Windows 非法字符（< > " | ? *）与 DOS 保留设备名（CON/PRN/AUX/NUL/COM1-9/LPT1-9）
    assert.match(libProd, /fn sanitize_file_name\(file_name: &str\) -> Result<String, String>/)
    // 仅统计生产代码段：1 处定义 + 2 处调用（write_share_cache_file / download_target_path）
    assert.ok((libProd.match(/sanitize_file_name\(/g) ?? []).length >= 3, '生产代码中 sanitize_file_name 应被两处写盘路径调用')
    assert.match(libProd, /let safe_name = sanitize_file_name\(&file_name\)\?;/)
    assert.match(libProd, /let safe_name = sanitize_file_name\(file_name\)\?;/)
    assert.match(libProd, /fn is_windows_reserved_device_name\(/)
    assert.match(libProd, /is_windows_reserved_device_name\(cleaned\)/)
    const reservedFn = extractBracedBlock(libProd, /fn is_windows_reserved_device_name\(name: &str\) -> bool\s*\{/)
    assert.ok(reservedFn, 'is_windows_reserved_device_name 函数体应可提取')
    for (const token of ['"CONIN$"', '"CONOUT$"', '"COM\\u{00B9}"', '"COM\\u{00B2}"', '"COM\\u{00B3}"', '"LPT\\u{00B9}"', '"LPT\\u{00B2}"', '"LPT\\u{00B3}"']) {
        assert.ok(reservedFn.includes(token), `is_windows_reserved_device_name 应覆盖 ${token}`)
    }
    const sanitizeFn = extractBracedBlock(libProd, /fn sanitize_file_name\(file_name: &str\) -> Result<String, String>\s*\{/)
    assert.ok(sanitizeFn, 'sanitize_file_name 函数体应可提取')
    for (const ch of ['<', '>', '|', '?', '*']) {
        assert.ok(sanitizeFn.includes(`'${ch}'`), `sanitize_file_name 应替换非法字符 ${ch}`)
    }
    assert.ok(sanitizeFn.includes(`'"'`), 'sanitize_file_name 应替换双引号')
    assert.doesNotMatch(libProd, /file_name\.replace\(\['\/', '\\\\'\], "_"\)/, '旧的可绕过消毒必须移除')

    // write_download_chunk 应先校验文件名/transferId/临时路径再做 base64 解码，解码后显式释放 base64_data
    assert.doesNotMatch(libProd, /fn write_download_file\(/, '冗余整块命令 write_download_file 应已移除')
    const chunkBody = extractBracedBlock(libProd, /fn write_download_chunk\([\s\S]*?-> Result<String, String>\s*\{/)
    assert.ok(chunkBody, 'write_download_chunk 函数体应可提取')
    const pathIdx = chunkBody.indexOf('download_part_path(&app, &file_name, &transfer_id)?')
    const decodeIdx = chunkBody.indexOf('.decode(&base64_data)')
    const dropIdx = chunkBody.indexOf('drop(base64_data);')
    assert.ok(pathIdx !== -1 && decodeIdx !== -1 && dropIdx !== -1, 'write_download_chunk 应包含路径校验、base64 解码与显式释放')
    assert.ok(pathIdx < decodeIdx, 'write_download_chunk 应在 base64 解码前校验文件名与 transferId')
    assert.ok(decodeIdx < dropIdx, 'write_download_chunk 应在解码后立即释放 base64_data')
    assert.match(libProd, /fn finalize_download\(/)
    assert.match(libProd, /fn abort_download\(/)
    assert.match(libProd, /fn validate_transfer_id\(/)
})

test('lib.rs: CloseRequested 仅在 hide() 成功时阻止关闭——失败记日志并放行，绝不 unwrap 或把窗口锁死', () => {
    const arm = extractBracedBlock(libProd, /WindowEvent::CloseRequested\s*\{\s*api,\s*\.\.\s*\}\s*=>\s*\{/)
    assert.ok(arm, 'CloseRequested 分支应存在')
    assert.doesNotMatch(arm, /\.unwrap\(\)/)
    assert.match(arm, /match _window\.hide\(\)/)
    assert.match(arm, /Ok\(\(\)\)\s*=>\s*api\.prevent_close\(\)/, '仅 hide 成功时阻止销毁（托盘常驻）')
    assert.match(arm, /Err\(err\)\s*=>\s*log::error!\(/, 'hide 失败时记日志并放行关闭')
    assert.equal((arm.match(/api\.prevent_close\(\)/g) ?? []).length, 1, '不得在 hide 失败后无条件 prevent_close')
})

test('lib.rs: 托盘图标缺失走 setup 错误而非 unwrap', () => {
    assert.doesNotMatch(libProd, /default_window_icon\(\)\.unwrap\(\)/)
    assert.match(libProd, /app\.default_window_icon\(\)\s*\.ok_or\(/)
})

test('lib.rs: 脚手架遗留的 greet 命令已移除（前端无调用方）', () => {
    assert.doesNotMatch(libProd, /fn greet\(/)
    assert.doesNotMatch(libProd, /^\s*greet,\s*$/m)
})

test('server.rs: 状态锁中毒不再级联 panic（锁内只做字段赋值/clone，按中毒恢复语义取内值）', () => {
    assert.doesNotMatch(serverProd, /status\s*\.lock\(\)\s*\.unwrap\(\)/)
    assert.ok((serverProd.match(/status\s*\.lock\(\)\s*\.unwrap_or_else\(\|e\| e\.into_inner\(\)\)/g) ?? []).length >= 3)
})

test('server.rs / lib.rs: 桌面门控收紧与边界加固（BOM、纯空白、~\\、finish_failed 清 url、Unix 回收防僵尸）', () => {
    assert.match(libProd, /#\[cfg\(desktop\)\]\s*mod ui;/)
    assert.doesNotMatch(libProd, /#\[cfg\(any\(desktop,\s*test\)\)\]\s*mod ui;/)
    assert.match(serverRs, /#\[cfg\(all\(test,\s*desktop\)\)\]\s*mod tests/)
    assert.doesNotMatch(serverProd, /#\[cfg\(any\(desktop,\s*test\)\)\]/)
    assert.match(serverProd, /strip_prefix\('\\u\{FEFF\}'\)/)
    assert.match(serverProd, /strip_prefix\("~\/"\)\.or_else\(\|\| raw\.strip_prefix\(r"~\\"\)\)/)
    assert.match(serverProd, /fn finish_failed\([\s\S]*?st\.url = None;/)
    assert.match(serverProd, /fn terminate_spawned_child\(/)
    assert.match(serverProd, /fn open_log_stdio\([\s\S]*?Stdio::null\(\)/)
})

test('lib.rs & server.rs: 剪贴板退出防竞态重建、register_active_child 立即处理 INTENT_RESTART、监控线程 spawn 失败回滚 monitor_running', () => {
    // 1. lib.rs: CLIPBOARD_EXITED 仅在 #[cfg(all(desktop, not(target_os = "macos")))] 声明，
    //    RunEvent::Exit 锁内置位再 take()，run_clipboard_op 锁内检查 Acquire 拒绝重建
    assert.match(libProd, /#\[cfg\(all\(desktop,\s*not\(target_os = "macos"\)\)\)\]\s*static CLIPBOARD_EXITED:/)
    const runClipOp = extractBracedBlock(libProd, /async fn run_clipboard_op<T,\s*F>\([\s\S]*?-> Result<T, String>[\s\S]*?\{/)
    assert.ok(runClipOp, 'run_clipboard_op 函数体应可提取')
    assert.match(runClipOp, /CLIPBOARD_EXITED\.load\(std::sync::atomic::Ordering::Acquire\)/)
    const exitBlock = extractBracedBlock(libProd, /if let tauri::RunEvent::Exit = event\s*\{/)
    assert.ok(exitBlock, 'RunEvent::Exit 代码块应可提取')
    const storeIdx = exitBlock.indexOf('CLIPBOARD_EXITED.store(true, std::sync::atomic::Ordering::Release)')
    const takeIdx = exitBlock.indexOf('guard.take()')
    assert.ok(storeIdx !== -1 && takeIdx !== -1 && storeIdx < takeIdx, 'Exit 应在 PERSISTENT_CLIPBOARD 锁内先置 CLIPBOARD_EXITED 再 take()')

    // 2. server.rs: register_active_child 同时处理 INTENT_STOP 与 INTENT_RESTART（在 emit Starting 之前）
    const runLoop = extractBracedBlock(serverProd, /fn run_loop\(app: AppHandle\)\s*\{/)
    assert.ok(runLoop, 'run_loop 函数体应可提取')
    assert.match(runLoop, /match mgr\.register_active_child\(active_handle\)\s*\{[\s\S]*?INTENT_STOP =>[\s\S]*?INTENT_RESTART =>[\s\S]*?continue 'supervise;/)

    // 3. server.rs: start_background 与 request_restart 使用 Builder::new().spawn 并在 Err 分支回滚 monitor_running = false
    const startBg = extractBracedBlock(serverProd, /pub fn start_background\(app: &AppHandle\)\s*\{/)
    assert.ok(startBg, 'start_background 函数体应可提取')
    assert.match(startBg, /std::thread::Builder::new\(\)/)
    assert.match(startBg, /inner\.monitor_running = false;/)
    assert.doesNotMatch(startBg, /std::thread::spawn\(/)

    const reqRestart = extractBracedBlock(serverProd, /pub fn request_restart\(&self, app: &AppHandle\)\s*\{/)
    assert.ok(reqRestart, 'request_restart 函数体应可提取')
    assert.match(reqRestart, /std::thread::Builder::new\(\)/)
    assert.match(reqRestart, /inner\.monitor_running = false;/)
    assert.doesNotMatch(reqRestart, /std::thread::spawn\(/)

    // 4. server.rs: 不再存在已移除函数名 resolve_default_data_dir_with_home 的过时注释
    assert.doesNotMatch(serverRs, /resolve_default_data_dir_with_home/)

    // 5. server.rs: 30s 启动超时分支在 terminate_spawned_child 后、finish_failed 前复查 load_intent 处理 STOP/RESTART
    assert.match(
        runLoop,
        /if !listening && child\.try_wait\(\)\.map\(\|s\| s\.is_none\(\)\)\.unwrap_or\(false\)\s*\{[\s\S]*?terminate_spawned_child\(&mgr,\s*&mut child\);\s*match mgr\.load_intent\(\)\s*\{[\s\S]*?INTENT_STOP => return,[\s\S]*?INTENT_RESTART => \{[\s\S]*?mgr\.clear_restart_intent\(\);[\s\S]*?consecutive_failures = 0;[\s\S]*?backoff = Duration::from_secs\(1\);[\s\S]*?continue 'supervise;[\s\S]*?\}[\s\S]*?finish_failed\(/,
    )

    // 6. server.rs: 仅测试调用的 set_intent_restart / set_intent_stop 挂 #[cfg(test)] 且去掉多余 pub
    assert.match(serverProd, /#\[cfg\(test\)\]\s*fn set_intent_restart\(&self\)/)
    assert.match(serverProd, /#\[cfg\(test\)\]\s*fn set_intent_stop\(&self\)/)
    assert.doesNotMatch(serverProd, /pub fn set_intent_(?:restart|stop)\(/)
})

test('lib.rs & server.rs: 日志轮转 KeepSome(2)、home_dir 去兜底、seedagent_dir 唯一真实布局 + 探针解耦、Windows 强制 Job Object 去 taskkill 兜底', () => {
    // #2: tauri-plugin-log 保留 2 份 × 5 MiB 日志防跨阈值丢现场
    assert.match(libProd, /tauri_plugin_log::RotationStrategy::KeepSome\(2\)/)
    assert.doesNotMatch(libProd, /RotationStrategy::KeepOne/)

    // 7a-1: resolve_base_home_dir 仅通过 app.path().home_dir() 解析，无环境变量/app_data_dir 兜底
    const resolveHome = extractBracedBlock(serverProd, /fn resolve_base_home_dir\(app: &AppHandle\) -> Result<PathBuf, String>\s*\{/)
    assert.ok(resolveHome, 'resolve_base_home_dir 函数体应可提取')
    assert.match(resolveHome, /app\.path\(\)\.home_dir\(\)/)
    assert.doesNotMatch(resolveHome, /USERPROFILE|var_os\("HOME"\)|app_data_dir/)

    // 7a-2: resolve_seedagent_dir 收口唯一真实布局，并保留 probe 闭包解耦（node 与 web/index.html）
    const resolveSaIn = extractBracedBlock(
        serverProd,
        /fn resolve_seedagent_dir_in\([\s\S]*?probe:\s*impl Fn\(&Path\) -> bool,?\s*\) -> Option<PathBuf>\s*\{/,
    )
    assert.ok(resolveSaIn, 'resolve_seedagent_dir_in 辅助函数体应可提取')
    assert.match(resolveSaIn, /base_dir\?\.join\("resources"\)\.join\("seedagent"\)/)
    const resolveSa = extractBracedBlock(
        serverProd,
        /pub\(crate\) fn resolve_seedagent_dir\([\s\S]*?probe:\s*impl Fn\(&Path\) -> bool,?\s*\) -> Option<PathBuf>\s*\{/,
    )
    assert.ok(resolveSa, 'resolve_seedagent_dir 函数体应可提取且接受 probe: impl Fn(&Path) -> bool')
    assert.match(
        resolveSa,
        /#\[cfg\(debug_assertions\)\]\s*\{[\s\S]*?PathBuf::from\(env!\("CARGO_MANIFEST_DIR"\)\)[\s\S]*?resolve_seedagent_dir_in\(Some\(&manifest_dir\),\s*probe\)/,
    )
    assert.match(
        resolveSa,
        /#\[cfg\(not\(debug_assertions\)\)\]\s*\{\s*resolve_seedagent_dir_in\(resource_dir,\s*probe\)\s*\}/,
    )
    assert.doesNotMatch(resolveSa, /resource_dir\.join\("seedagent"\)/, '不应扫描不存在的 resource_dir/seedagent')
    assert.doesNotMatch(resolveSaIn, /\.join\("seedagent"\)\s*\)/, '不应扫描不存在的 <base>/seedagent')
    assert.doesNotMatch(resolveSa, /current_dir\(\)/, 'debug 下应走 CARGO_MANIFEST_DIR 而非 current_dir()')
    assert.match(libProd, /crate::server::resolve_seedagent_dir\(resource_dir,\s*\|dir\|\s*\{\s*dir\.join\("web"\)\.join\("index\.html"\)\.is_file\(\)\s*\}\)/)
    assert.match(serverProd, /resolve_seedagent_dir\(resource_dir,\s*\|dir\|\s*dir\.join\(node_binary_name\(\)\)\.is_file\(\)\)/)

    // 7a-3: Windows 强制绑定 Job Object，删除 ActiveChild::Pid(Windows) 与 taskkill 兜底
    const activeChildEnum = extractBracedBlock(serverProd, /enum ActiveChild\s*\{/)
    assert.ok(activeChildEnum, 'ActiveChild 枚举应可提取')
    assert.match(activeChildEnum, /#\[cfg\(target_os = "windows"\)\]\s*Job\(win32job::Job\)/)
    assert.match(activeChildEnum, /#\[cfg\(unix\)\]\s*Pid\(u32\)/)
    assert.doesNotMatch(serverProd, /Command::new\("taskkill"\)/, 'Windows 不得残留 taskkill 命令兜底')
    const runLoop = extractBracedBlock(serverProd, /fn run_loop\(app: AppHandle\)\s*\{/)
    assert.ok(runLoop, 'run_loop 函数体应可提取')
    assert.match(
        runLoop,
        /match attach_job\(&child\)\s*\{\s*Ok\(job\)\s*=>\s*ActiveChild::Job\(job\),\s*Err\(e\)\s*=>\s*\{[\s\S]*?let _ = child\.kill\(\);\s*let _ = child\.wait\(\);\s*finish_failed\(/,
    )
})
