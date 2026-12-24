import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import path from 'node:path'
import ts from 'typescript'
import { parse } from 'vue/compiler-sfc'

type Reference = { specifier: string; runtime: boolean; line: number }
type Edge = { from: string; to: string; runtime: boolean; line: number }
const root = realpathSync(path.resolve(import.meta.dirname, '../src'))
const project = path.dirname(root)
const extensions = ['.ts', '.tsx', '.js', '.jsx', '.mts', '.cts', '.mjs', '.cjs', '.vue']
const slash = (value: string) => value.split(path.sep).join('/')
function within(base: string, target: string): boolean {
    const rel = path.relative(base, target)
    return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel)
}

function filesUnder(folder: string): string[] {
    return readdirSync(folder, { withFileTypes: true }).flatMap(entry => {
        const full = path.join(folder, entry.name)
        if (entry.isSymbolicLink()) {
            // Linked modules can obscure their owner or introduce alias cycles.
            assert.ok(within(root, realpathSync(full)), 'Source link leaves src: ' + full)
        }
        return entry.isDirectory() ? filesUnder(full) : extensions.includes(path.extname(entry.name)) ? [full] : []
    })
}

/** Parse actual TS ASTs, including lazy literal imports and type-only imports. */
function references(source: string, filename: string, kind = ts.ScriptKind.TS, offset = 0): Reference[] {
    const ast = ts.createSourceFile(filename, source, ts.ScriptTarget.Latest, true, kind)
    const refs: Reference[] = []
    function add(node: ts.Node, specifier: ts.Node | undefined, runtime: boolean) {
        if (!specifier || !ts.isStringLiteralLike(specifier)) return
        refs.push({ specifier: specifier.text, runtime, line: ast.getLineAndCharacterOfPosition(node.getStart(ast)).line + offset + 1 })
    }
    function visit(node: ts.Node) {
        if (ts.isImportDeclaration(node)) {
            const clause = node.importClause
            const bindings = clause?.namedBindings
            const typesOnly = clause?.isTypeOnly || Boolean(clause && !clause.name && bindings
                && ts.isNamedImports(bindings) && bindings.elements.length > 0 && bindings.elements.every(element => element.isTypeOnly))
            add(node, node.moduleSpecifier, !typesOnly)
        } else if (ts.isExportDeclaration(node)) {
            const typesOnly = node.isTypeOnly || Boolean(node.exportClause && ts.isNamedExports(node.exportClause)
                && node.exportClause.elements.length > 0 && node.exportClause.elements.every(element => element.isTypeOnly))
            add(node, node.moduleSpecifier, !typesOnly)
        } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
            add(node, node.argument.literal, false)
        } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
            add(node, node.moduleReference.expression, !node.isTypeOnly)
        } else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword
            || (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) {
            add(node, node.arguments[0], true)
        }
        ts.forEachChild(node, visit)
    }
    visit(ast)
    return refs
}

function fileReferences(file: string): Reference[] {
    const source = readFileSync(file, 'utf8')
    if (!file.endsWith('.vue')) {
        const kind = file.endsWith('.tsx') ? ts.ScriptKind.TSX : file.endsWith('.jsx') ? ts.ScriptKind.JSX
            : file.endsWith('.js') ? ts.ScriptKind.JS : ts.ScriptKind.TS
        return references(source, file, kind)
    }
    const { descriptor, errors } = parse(source, { filename: file })
    assert.equal(errors.length, 0, 'Invalid Vue SFC: ' + file)
    return [descriptor.script, descriptor.scriptSetup].flatMap(script => {
        if (!script) return []
        const kind = script.lang === 'tsx' ? ts.ScriptKind.TSX : script.lang === 'jsx' ? ts.ScriptKind.JSX
            : script.lang === 'ts' ? ts.ScriptKind.TS : ts.ScriptKind.JS
        // Vue supports external scripts too; treat those as static module edges.
        if (script.src) return [{ specifier: script.src, runtime: true, line: script.loc.start.line }]
        return references(script.content, file, kind, script.loc.start.line - 1)
    })
}

function resolveLocal(file: string, specifier: string, sourceFiles: Set<string>): string | undefined {
    const clean = specifier.split(/[?#]/, 1)[0]!
    let candidate: string | undefined
    if (clean.startsWith('.')) candidate = path.resolve(path.dirname(file), clean)
    else if (clean.startsWith('@/')) candidate = path.resolve(root, clean.slice(2))
    else if (clean.startsWith('~/')) candidate = path.resolve(project, clean.slice(2))
    else if (clean.startsWith('file:')) candidate = fileURLToPath(clean)
    else if (clean.startsWith('/') && !clean.startsWith('//')) {
        // A Vite root-relative URL resolves within the project. Real absolute
        // filesystem paths already inside the project are accepted as such.
        candidate = within(project, path.resolve(clean)) ? path.resolve(clean) : path.resolve(project, '.' + clean)
    } else if (path.isAbsolute(clean)) candidate = path.resolve(clean)
    else if (path.win32.isAbsolute(clean)) assert.fail('Foreign absolute source path: ' + clean)
    else return undefined // package/bare dependency, not a local source import

    const from = slash(path.relative(root, file))
    assert.ok(within(project, candidate), 'Local import leaves project: ' + from + ' -> ' + specifier)
    const ext = path.extname(candidate)
    const possibilities = [
        candidate,
        ...(ext === '.js' ? [candidate.slice(0, -3) + '.ts', candidate.slice(0, -3) + '.tsx'] : []),
        ...(ext === '.mjs' ? [candidate.slice(0, -4) + '.mts'] : []),
        ...(ext === '.cjs' ? [candidate.slice(0, -4) + '.cts'] : []),
        candidate + '.d.ts',
        ...extensions.map(suffix => candidate + suffix),
        ...extensions.map(suffix => path.join(candidate, 'index' + suffix)),
    ]
    const actual = possibilities.find(target => sourceFiles.has(target))
    if (!actual && ext && !extensions.includes(ext) && existsSync(candidate)) {
        assert.ok(within(project, realpathSync(candidate)), 'Asset import leaves project: ' + from + ' -> ' + specifier)
        return undefined
    }
    assert.ok(within(root, candidate), 'Local source import leaves src: ' + from + ' -> ' + specifier)
    assert.ok(actual, 'Unresolved local source dependency: ' + from + ' -> ' + specifier)
    const canonical = realpathSync(actual)
    assert.ok(within(root, canonical), 'Local source link leaves src: ' + from + ' -> ' + specifier)
    assert.ok(sourceFiles.has(canonical), 'Local source target not tracked in graph: ' + from + ' -> ' + specifier)
    return canonical
}

function graph() {
    const files = filesUnder(root)
    const fileSet = new Set(files)
    const edges: Edge[] = []
    for (const file of files) {
        for (const ref of fileReferences(file)) {
            const target = resolveLocal(file, ref.specifier, fileSet)
            if (target) edges.push({
                from: slash(path.relative(root, file)), to: slash(path.relative(root, target)),
                runtime: ref.runtime, line: ref.line,
            })
        }
    }
    return { files: files.map(file => slash(path.relative(root, file))), edges }
}

/** Report an actual dependency path, not merely a count or a regex match. */
function findCycle(files: string[], edges: Edge[]): string[] | undefined {
    const next = new Map<string, string[]>()
    for (const edge of edges) {
        const list = next.get(edge.from) ?? []
        list.push(edge.to)
        next.set(edge.from, list)
    }
    const done = new Set<string>()
    const active = new Set<string>()
    const chain: string[] = []
    function visit(file: string): string[] | undefined {
        if (active.has(file)) return [...chain.slice(chain.indexOf(file)), file]
        if (done.has(file)) return undefined
        active.add(file)
        chain.push(file)
        for (const target of next.get(file) ?? []) {
            const cycle = visit(target)
            if (cycle) return cycle
        }
        chain.pop()
        active.delete(file)
        done.add(file)
        return undefined
    }
    for (const file of files) {
        const cycle = visit(file)
        if (cycle) return cycle
    }
    return undefined
}

// Foundations are independent of consumers, even for type-only and lazy imports.
// Stores and extension contracts are peers, not dependencies of each other.
// Entry points and router views remain valid downward composition edges.
const lowerLayers: Record<string, readonly string[]> = {
    types: ['types'],
    config: ['config', 'types'],
    utils: ['utils', 'types', 'config'],
    i18n: ['i18n', 'types', 'config', 'utils'],
    stores: ['stores', 'types', 'config', 'utils', 'i18n'],
    extensions: ['extensions', 'types', 'config', 'utils', 'i18n'],
    composables: ['composables', 'types', 'config', 'utils', 'i18n', 'stores', 'extensions'],
    components: ['components', 'composables', 'types', 'config', 'utils', 'i18n', 'stores', 'extensions'],
    views: ['views', 'components', 'composables', 'types', 'config', 'utils', 'i18n', 'stores', 'extensions'],
    layouts: ['layouts', 'components', 'composables', 'types', 'config', 'utils', 'i18n', 'stores', 'extensions'],
    router: ['router', 'views', 'layouts', 'components', 'composables', 'types', 'config', 'utils', 'i18n', 'stores', 'extensions'],
}

test('source dependency collector distinguishes type-only, static and lazy runtime edges', () => {
    const source = [
        "import type { A } from './a'",
        "import { type B } from './b'",
        "import { type C, D } from './c'",
        "import './side-effect'",
        "export type { X } from './x'",
        "export { Y } from './y'",
        "const lazy = () => import('./lazy')",
        "type Query = typeof import('./query')",
        "const cjs = require('./cjs')",
        "// import('./not-an-edge')",
    ].join('\n')
    const refs = references(source, 'fixture.ts')
    assert.deepEqual(refs.map(ref => [ref.specifier, ref.runtime]), [
        ['./a', false], ['./b', false], ['./c', true], ['./side-effect', true],
        ['./x', false], ['./y', true], ['./lazy', true], ['./query', false], ['./cjs', true],
    ])
    const edges: Edge[] = [
        { from: 'a', to: 'b', runtime: true, line: 1 },
        { from: 'b', to: 'a', runtime: false, line: 1 },
    ]
    assert.equal(findCycle(['a', 'b'], edges.filter(edge => edge.runtime)), undefined)
    assert.deepEqual(findCycle(['a', 'b'], edges), ['a', 'b', 'a'])
})

test('local resolver checks aliases and rejects source dependencies outside the checkout', () => {
    const file = path.join(root, 'utils/dialog-registry.ts')
    const target = path.join(root, 'types/workspace.ts')
    const sources = new Set([file, target])
    assert.equal(resolveLocal(file, '@/types/workspace.ts', sources), target)
    assert.equal(resolveLocal(file, '../types/workspace', sources), target)
    assert.equal(resolveLocal(file, '/src/types/workspace.ts', sources), target)
    assert.equal(resolveLocal(file, pathToFileURL(target).href, sources), target)
    assert.throws(() => resolveLocal(file, '../../../seedagent/src/types.ts', sources), /leaves project/)
    assert.throws(() => resolveLocal(file, '~/../seedagent/src/types.ts', sources), /leaves project/)
    assert.throws(() => resolveLocal(file, '../../vite.config.ts', sources), /leaves src/)
    assert.throws(() => resolveLocal(file, pathToFileURL(path.join(project, '..', 'another.ts')).href, sources), /leaves project/)
    assert.throws(() => resolveLocal(file, path.join(project, '..', 'another.ts'), sources), /leaves project|Unresolved local source dependency/)
})

test('SeedCode source layers have no reverse dependency or module cycle', () => {
    const { files, edges } = graph()
    assert.ok(files.length > 200 && files.some(file => file.endsWith('.vue')), 'Source graph must cover the actual application')
    const entryPoints = new Set(['main.ts', 'App.vue', 'vite-env.d.ts'])
    const unknown = files.filter(file => !entryPoints.has(file) && !lowerLayers[file.split('/')[0]!])
    assert.deepEqual(unknown, [], 'Classify every source file; no unknown layer may bypass the dependency rules')
    const reversals = edges.filter(edge => {
        const from = edge.from.split('/')[0]!
        const to = edge.to.split('/')[0]!
        return lowerLayers[from] && !lowerLayers[from].includes(to)
    })
    assert.deepEqual(reversals.map(edge => `${edge.from}:${edge.line} -> ${edge.to} (${edge.runtime ? 'runtime' : 'type'})`), [])
    const runtimeCycle = findCycle(files, edges.filter(edge => edge.runtime))
    assert.equal(runtimeCycle, undefined, runtimeCycle?.join(' -> '))
    const anyCycle = findCycle(files, edges)
    assert.equal(anyCycle, undefined, anyCycle?.join(' -> '))
})
