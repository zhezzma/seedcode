import { defineConfig } from "vite";
import vue from "@vitejs/plugin-vue";
import tailwindcss from '@tailwindcss/vite'
import path from 'node:path'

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
