import { defineConfig } from "vite";
import vue from "@vitejs/plugin-vue";
import tailwindcss from '@tailwindcss/vite'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { build as bundle } from 'esbuild'
import type { Plugin } from 'vite'

/** A single offline editor bundle, shared by the host and opaque-origin app frames. */
function markdownEditorAssets(): Plugin {
  const id = 'virtual:seed-markdown-editor-assets'
  const resolved = '\0' + id
  let dev = false
  let compiled: Promise<{ script: string; style: string }> | undefined
  const compile = () => compiled ??= bundle({
    absWorkingDir: __dirname,
    entryPoints: ['src/utils/markdown/editor-runtime.ts'],
    outfile: 'markdown-editor.js',
    bundle: true,
    write: false,
    format: 'iife',
    globalName: '__seedMarkdownEditorRuntime',
    platform: 'browser',
    target: 'es2022',
    minify: true,
    legalComments: 'inline',
    define: { 'process.env.NODE_ENV': '"production"' },
    loader: { '.woff2': 'dataurl', '.woff': 'dataurl', '.ttf': 'dataurl', '.svg': 'dataurl' },
  }).then(result => {
    const script = result.outputFiles.find(file => file.path.endsWith('.js'))?.text
    const style = result.outputFiles.find(file => file.path.endsWith('.css'))?.text
    if (!script || !style) throw new Error('Markdown editor bundle is incomplete')
    return { script, style }
  })
  return {
    name: 'seed-markdown-editor-assets',
    configureServer(server) {
      dev = true
      for (const [suffix, field, mime] of [['js', 'script', 'text/javascript'], ['css', 'style', 'text/css']] as const) {
        server.middlewares.use('/__seed-markdown-editor.' + suffix, async (_req, res, next) => {
          try {
            res.setHeader('Content-Type', mime)
            res.setHeader('Cache-Control', 'no-store')
            res.end((await compile())[field])
          } catch (error) { next(error) }
        })
      }
      server.watcher.on('change', file => {
        if (file.replace(/\\/g, '/').includes('/src/utils/markdown/editor-')) compiled = undefined
      })
    },
    resolveId(source) { return source === id ? resolved : undefined },
    async load(source) {
      if (source !== resolved) return undefined
      if (dev) return 'export const scriptUrl="/__seed-markdown-editor.js"; export const styleUrl="/__seed-markdown-editor.css";'
      const { script, style } = await compile()
      const jsRef = this.emitFile({ type: 'asset', name: 'markdown-editor.js', source: script })
      const cssRef = this.emitFile({ type: 'asset', name: 'markdown-editor.css', source: style })
      return 'export const scriptUrl=import.meta.ROLLUP_FILE_URL_' + jsRef + '; export const styleUrl=import.meta.ROLLUP_FILE_URL_' + cssRef + ';'
    },
  }
}

/** pdf.js 在运行期按文件名逐个请求的静态资源（CJK CMap、标准字体、ICC、图像解码 wasm）。
 *  pdf.js 以「目录 URL + 文件名」拼接请求，无法按哈希单文件引用，因此保持原目录结构、
 *  以带包版本号的稳定路径原样拷入产物。/static/* 是 immutable 长缓存：升级 pdfjs-dist
 *  即换路径，不会命中旧文件。开发期同一路径由中间件从 node_modules 直出。
 *  路径的唯一权威源是本插件导出的 virtual:seed-pdfjs-assets
 *  （消费方见 src/components/workspace/pdfjs-loader.ts）。 */
function pdfJsAssets(): Plugin {
  const id = 'virtual:seed-pdfjs-assets'
  const resolved = '\0' + id
  const pkgRoot = path.resolve(__dirname, 'node_modules/pdfjs-dist')
  const version: string = JSON.parse(readFileSync(path.join(pkgRoot, 'package.json'), 'utf8')).version
  const assetPath = `static/pdfjs/${version}/`
  /** 收录目录及文件过滤。wasm 只带 pdf.js 按名请求的解码/色彩模块：quickjs-eval*
   *  （文档内 JS 脚本沙箱，查看器不启用脚本）与 *_nowasm_fallback.js（无 WebAssembly
   *  环境的 JS 兜底，目标 WebView 均支持 wasm）不进产物；LICENSE* 随目录保留第三方声明。 */
  const directories = new Map<string, (file: string) => boolean>([
    ['cmaps', () => true],
    ['standard_fonts', () => true],
    ['iccs', () => true],
    ['wasm', file => file.startsWith('LICENSE') || (file.endsWith('.wasm') && !file.startsWith('quickjs'))],
  ])
  const filesOf = ([dir, keep]: [string, (file: string) => boolean]) =>
    readdirSync(path.join(pkgRoot, dir)).filter(keep)
  return {
    name: 'seed-pdfjs-assets',
    configureServer(server) {
      const prefix = `${server.config.base}${assetPath}`
      server.middlewares.use((req, res, next) => {
        const url = (req.url ?? '').split('?')[0]
        if (!url.startsWith(prefix)) return next()
        const [dir, file, ...rest] = url.slice(prefix.length).split('/')
        const keep = dir ? directories.get(dir) : undefined
        const target = dir && file && keep && !file.includes('\\') && file !== '.' && file !== '..'
          ? path.join(pkgRoot, dir, file) : ''
        if (!keep || !target || rest.length > 0 || !keep(file) || !statSync(target, { throwIfNoEntry: false })?.isFile()) {
          res.statusCode = 404
          res.end()
          return
        }
        res.setHeader('Content-Type', file.endsWith('.wasm') ? 'application/wasm' : 'application/octet-stream')
        res.setHeader('Cache-Control', 'no-store')
        res.end(readFileSync(target))
      })
    },
    resolveId(source) { return source === id ? resolved : undefined },
    load(source) {
      if (source !== resolved) return undefined
      return `export const assetPath = ${JSON.stringify(assetPath)}`
    },
    generateBundle() {
      for (const entry of directories) {
        for (const file of filesOf(entry)) {
          this.emitFile({ type: 'asset', fileName: `${assetPath}${entry[0]}/${file}`, source: readFileSync(path.join(pkgRoot, entry[0], file)) })
        }
      }
    },
  }
}

const host = process.env.TAURI_DEV_HOST;

const VENDOR_VUE_PKGS = new Set(['vue', 'pinia', 'vue-router', 'vue-i18n']);
const VENDOR_MARKDOWN_PKGS = new Set([
  'markdown-it',
  'markdown-it-highlightjs',
  'markdown-it-link-attributes',
  '@vscode/markdown-it-katex',
  'katex',
  'linkify-it',
  'mdurl',
  'uc.micro',
  'entities',
  'punycode.js',
]);

function extractNodeModulePkg(id: string): string | null {
  if (id.startsWith('\0')) return null;
  const normalized = id.split('?', 1)[0].replace(/\\/g, '/');
  const marker = '/node_modules/';
  const idx = normalized.lastIndexOf(marker);
  if (idx === -1) return null;
  const rest = normalized.slice(idx + marker.length);
  const parts = rest.split('/');
  if (parts[0]?.startsWith('@')) {
    return parts.length >= 2 && parts[1] ? `${parts[0]}/${parts[1]}` : null;
  }
  return parts[0] || null;
}

// https://vite.dev/config/
export default defineConfig(async () => ({
  plugins: [
    vue(),
    tailwindcss(),
    markdownEditorAssets(),
    pdfJsAssets(),
  ],
  resolve: {
    alias: {
      '~': path.resolve(__dirname, './'),
      '@': path.resolve(__dirname, './src')
    },
  },
  // monaco-editor 是重依赖（解压后 ~30MB），esbuild 预打包会在内存受限环境
  // 扊出峰值。exclude 后 vite 直接服务 ESM 原件，按需加载，首次加载稍慢但不会 OOM。
  // workers 是动态 import，必须交给 vite 处理（?worker 语法需要 vite 打包）。
  optimizeDeps: {
    exclude: ['monaco-editor'],
  },
  build: {
    chunkSizeWarningLimit: 1000,
    // 哈希产物目录用 /static（vite 默认是 /assets）：seedagent 服务端有公开图片端点
    // GET /assets/<path>（图片白名单，非图片一律 415）。移动端隧道场景下服务端会
    // 同源托管本前端（web/ 目录），若产物也叫 /assets/*.js，加载时会被该端点拦截
    // （非图片 → 415）→ 白屏。改叫 /static 与之错开；index.html 的引用路径由构建
    // 时自动生成，改名无需手动同步（安卓/纯客户端打包同样自洽）。
    assetsDir: 'static',
    rollupOptions: {
      output: {
        // 严格白名单函数拆包：跳过 \0 虚拟模块且绝不设 node_modules 兜底分支，
        // 保持 monaco-editor / mermaid / jsqr / @tauri-apps/* 按需动态懒加载，
        // 且避免对象形式 manualChunks 触发 highlight.js 全量语言包膨胀。
        manualChunks(id) {
          const pkg = extractNodeModulePkg(id);
          if (!pkg) return undefined;
          if (VENDOR_VUE_PKGS.has(pkg) || pkg.startsWith('@vue/') || pkg.startsWith('@intlify/')) {
            return 'vendor-vue';
          }
          if (VENDOR_MARKDOWN_PKGS.has(pkg)) {
            return 'vendor-markdown';
          }
          if (pkg === 'highlight.js') {
            return 'vendor-hljs';
          }
          return undefined;
        },
      },
    },
  },

  // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
  //
  // 1. prevent Vite from obscuring rust errors
  clearScreen: false,
  // 2. tauri expects a fixed port, fail if that port is not available
  server: {
    port: 18081,
    strictPort: true,
    host: host || false,
    allowedHosts: [
      'testclaw.godgodgame.com'
    ],
    hmr: host
      ? {
        protocol: "ws",
        host,
        port: 18082,
      }
      : undefined,
    watch: {
      // 3. tell Vite to ignore watching `src-tauri` and desktop build artifacts
      ignored: ["**/src-tauri/**", "**/dist-windows/**"],
    },
  },
}));
