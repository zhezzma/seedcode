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
