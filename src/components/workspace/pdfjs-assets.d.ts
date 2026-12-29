/** vite.config.ts 的 pdfJsAssets 插件提供的 pdf.js 运行期资源目录（不带 base，以 / 结尾）。 */
declare module 'virtual:seed-pdfjs-assets' {
    export const assetPath: string
}

/** pdf.js 的 legacy 构建只随包发布 JS，没有逐文件的类型声明；其导出与主入口
 *  （types/src/pdf.d.ts）逐项一致，直接复用主入口的类型。 */
declare module 'pdfjs-dist/legacy/build/pdf.min.mjs' {
    export * from 'pdfjs-dist'
}
