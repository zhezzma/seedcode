/**
 * 零副作用的媒体与二进制扩展名判定工具。
 *
 * 独立于 workspace-api（不引入 pinia / setting / i18n / fileDownload），
 * 供 useMediaPreview、workspace-api 等纯函数与轻量模块安全复用。
 */

/** 可预览媒体的类别（raw 端点支持的渲染分支：原生 <img>/<audio>/<video>，以及 PDF 的 pdf.js 内嵌查看器）。 */
export type MediaKind = 'image' | 'audio' | 'video' | 'pdf'

/** 可预览图片扩展名（小写，不含点；不含 SVG 以防同源脚本执行）。 */
export const IMAGE_EXTS: ReadonlySet<string> = new Set([
    'png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico',
])

/** 可预览音频扩展名（小写，不含点）。 */
export const AUDIO_EXTS: ReadonlySet<string> = new Set([
    'mp3', 'wav', 'ogg', 'oga', 'opus', 'm4a', 'aac', 'flac', 'weba',
])

/** 可预览视频扩展名（小写，不含点）。 */
export const VIDEO_EXTS: ReadonlySet<string> = new Set([
    'mp4', 'm4v', 'webm', 'ogv', 'mov', 'mkv', '3gp', '3g2',
])

/** 可内嵌预览的文档扩展名（小写，不含点）：由 pdf.js 内嵌查看器（PdfJsViewer）渲染，不依赖平台原生 PDF 能力。与后端 DOC_MIME
 *  同步；后端只收认证 raw 端点（/api/files/raw、workspace /raw、/agent-raw），/assets 公开
 *  端点对 PDF 仍 415——PDF 预览必须走真实路径经 raw 取 blob，不能直连 /assets URL。 */
export const DOC_EXTS: ReadonlySet<string> = new Set([
    'pdf',
])

/** 常见二进制文件扩展名（小写，不含点）。与 mediaKindFromPath 的媒体清单
 *  互补（isBinaryExt 先查媒体再查此表），共同构成「按扩展名判二进制」的启发式
 *  ——git 对二进制文件的 diff 只有「binary files differ」占位，无信息量，故
 *  useWorkspaceViewer.openDiff 对命中的文件统一改开文件预览。清单不追求穷举：
 *  未命中的扩展名（含无扩展名）按文本对待，误判时 diff 编辑器自身还有 binary
 *  占位兜底（多段扩展名 libfoo.so.1 尾段是版本号不命中，同样由兜底接住）。
 *  刻意排除文本格式：svg/gltf/pem/crt 等仍是可 diff 的文本；obj（Wavefront）/
 *  out（作业日志）/com 等有常见文本语义的边不列入——误伤文本会丢掉本可有的
 *  diff，漏判二进制只是回到占位，代价不对称。 */
export const BINARY_EXTS: ReadonlySet<string> = new Set([
    // 压缩包 / 安装包
    'zip', 'rar', '7z', 'tar', 'gz', 'tgz', 'bz2', 'xz', 'zst', 'lz4', 'br',
    'jar', 'war', 'ear', 'aar', 'apk', 'ipa', 'iso', 'dmg', 'cab', 'msi', 'deb', 'rpm',
    'whl', 'egg', 'gem', 'xpi', 'crx', 'vsix', 'nupkg',
    // 图片（媒体三类之外的位图 / 相机原始格式 / 工程格式）
    'tif', 'tiff', 'heic', 'heif', 'avif', 'jxl', 'psd', 'ai', 'icns', 'svgz',
    'cr2', 'cr3', 'nef', 'arw', 'dng', 'orf', 'rw2',
    // 音视频容器（媒体清单之外的编码 / 容器）
    'mid', 'midi', 'aiff', 'aif', 'wma',
    'avi', 'wmv', 'flv', 'mpg', 'mpeg', 'm2ts', 'asf', 'rm', 'rmvb',
    // 文档（office 家族与电子书；pdf 已属可预览媒体，由 mediaKindFromPath 判二进制）
    'doc', 'docx', 'dot', 'dotx', 'xls', 'xlsx', 'xlsm', 'xlt',
    'ppt', 'pptx', 'pptm', 'odt', 'ods', 'odp', 'odg',
    'epub', 'mobi', 'azw3', 'pages', 'numbers',
    // 字体
    'ttf', 'otf', 'ttc', 'woff', 'woff2', 'eot',
    // 可执行文件 / 目标文件 / 字节码
    'exe', 'dll', 'so', 'dylib', 'a', 'lib', 'o', 'bin', 'class',
    'wasm', 'node', 'pyd', 'pyo', 'pyc', 'sys', 'drv', 'appimage',
    // 数据库 / 二进制序列化数据
    'sqlite', 'sqlite3', 'db', 'db3', 'mdb', 'accdb', 'parquet', 'feather', 'arrow',
    'npy', 'npz', 'pkl', 'pickle', 'msgpack', 'h5', 'hdf5', 'lmdb', 'mo',
    // 机器学习模型权重（agent 工作区高频产物）
    'onnx', 'pt', 'pth', 'safetensors', 'ckpt', 'gguf',
    // 密钥库 / 二进制证书（pem/crt 常为文本，刻意不在列）
    'keystore', 'jks', 'p12', 'pfx', 'der',
    // 3D 资源 / 其他二进制
    'blend', 'fbx', 'glb', 'usdz', 'pak', 'img', 'lnk', 'torrent', 'ds_store',
])

/** 按扩展名判断是否为可预览媒体（图片/音频/视频/PDF），返回类别；null 表示非媒体。
 *  需与后端认证 raw 端点的白名单（seedagent utils/media-whitelist.ts 的 MEDIA_MIME ∪ DOC_MIME，
 *  即 rawPreviewMimeFromPath）保持一致。SVG 不在名单：避免含脚本的 SVG 在同源下被执行。
 *  名单内但浏览器解不动的编码（如个别 mkv 轨道）由 <video>/<audio> 原生报错；PDF 依赖
 *  由 pdf.js 内嵌查看器渲染（WorkspaceFileView → PdfJsViewer，桌面 / 安卓 WebView 同一组件）。
 *  入参先剥 query/hash 再取扩展名：签名/带参/时间戳 URL（x.mp3?t=1）才不会被
 *  末段 ?xx 整体当扩展名漏判，也掐掉 evil.html?.mp3 的伪命中；workspace 文件
 *  路径不含 ?/#，剥离无副作用。 */
export function mediaKindFromPath(path: string): MediaKind | null {
    const clean = path.split(/[?#]/, 1)[0]
    const i = clean.lastIndexOf('.')
    if (i < 0) return null
    const ext = clean.slice(i + 1).toLowerCase()
    if (IMAGE_EXTS.has(ext)) return 'image'
    if (AUDIO_EXTS.has(ext)) return 'audio'
    if (VIDEO_EXTS.has(ext)) return 'video'
    if (DOC_EXTS.has(ext)) return 'pdf'
    return null
}

/** 按扩展名判定是否二进制文件：可预览媒体（图/音/视/PDF，mediaKindFromPath 同步
 *  清单）+ BINARY_EXTS 常见二进制格式。入参与 mediaKindFromPath 同策略先剥
 *  query/hash 再取扩展名（带参/时间戳 URL 不误判，伪后缀不漏判）。 */
export function isBinaryExt(path: string): boolean {
    if (mediaKindFromPath(path) !== null) return true
    const clean = path.split(/[?#]/, 1)[0]
    const i = clean.lastIndexOf('.')
    if (i < 0) return false
    return BINARY_EXTS.has(clean.slice(i + 1).toLowerCase())
}
