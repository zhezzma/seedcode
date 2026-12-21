import hljs from 'highlight.js/lib/common'

hljs.registerLanguage("vue", (hljs) => {
    return {
        name: "vue",
        subLanguage: "xml",
        contains: [
            hljs.COMMENT("<!--", "-->", {
                relevance: 10,
            }),
            // 带 lang="ts"/"tsx"/"typescript" 的 <script>（支持 setup 等任意属性顺序）必须排在通用 <script> 之前
            {
                begin: /^(\s*)(<script\b(?=(?:[^>"']|"[^"]*"|'[^']*')*\blang=["'](?:ts|tsx|typescript)["'])(?:[^>"']|"[^"]*"|'[^']*')*>)/m,
                end: /<\/script>/,
                subLanguage: "typescript",
                excludeBegin: true,
                excludeEnd: true,
            },
            {
                begin: /^(\s*)(<script\b(?:[^>"']|"[^"]*"|'[^']*')*>)/m,
                end: /<\/script>/,
                subLanguage: "javascript",
                excludeBegin: true,
                excludeEnd: true,
            },
            // 带 lang="scss"/"sass" 的 <style>（支持 scoped/module 等任意属性顺序）必须排在通用 <style> 之前
            {
                begin: /^(\s*)(<style\b(?=[^>]*\blang=["'](?:scss|sass)["'])[^>]*>)/m,
                end: /<\/style>/,
                subLanguage: "scss",
                excludeBegin: true,
                excludeEnd: true,
            },
            {
                begin: /^(\s*)(<style\b[^>]*>)/m,
                end: /<\/style>/,
                subLanguage: "css",
                excludeBegin: true,
                excludeEnd: true,
            },
        ],
    };
});


export default hljs;