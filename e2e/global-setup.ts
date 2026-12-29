import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, mkdirSync, realpathSync, rmSync, readFileSync, readdirSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const client = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const extensionIds = ['project-runtime', 'familiar', 'deliverables', 'subagents', 'hooks', 'scheduler', 'web-search', 'web-fetch', 'audio-gen', 'spaces', 'browser', 'feed', 'notify', 'voice-call', 'permission-gate', 'question', 'questionnaire', 'mcp-elicitation', 'session-prompt']
function verifyCheckout(repo: string, required: string[]) {
    if (!required.every(p => existsSync(join(repo, p)))) {
        throw new Error('E2E checkout/dependencies missing: ' + repo + '. Install repository dependencies and use sibling checkouts.')
    }
}
function sdkSourceDigest(root: string): string {
    const hashes: Array<[string,string]> = []
    function visit(dir: string, prefix = '') {
        for (const entry of readdirSync(dir,{withFileTypes:true})) {
            if (entry.name === 'dist' || entry.name === 'node_modules') continue
            if (entry.isSymbolicLink()) throw new Error('Unexpected linked SDK source')
            const path = join(dir,entry.name), rel = prefix + entry.name
            if (entry.isDirectory()) visit(path,rel+'/')
            else if (entry.isFile()) hashes.push([rel,createHash('sha256').update(readFileSync(path)).digest('hex')])
        }
    }
    visit(root)
    return createHash('sha256').update(JSON.stringify(hashes.sort(([a],[b])=>a<b?-1:a>b?1:0))).digest('hex')
}
function buildEnv(run: string): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {}
    for (const k of ['Path','PATH','SystemRoot','SYSTEMROOT','ComSpec','COMSPEC','PATHEXT','WINDIR','LANG','LC_ALL','NUMBER_OF_PROCESSORS']) {
        if (process.env[k]) env[k] = process.env[k]
    }
    for (const k of ['HOME','USERPROFILE','LOCALAPPDATA','APPDATA','TEMP','TMP','TMPDIR']) env[k] = run
    return { ...env, CI: 'true', NODE_ENV: 'production', SEED_E2E_BUILD_ROOT: run }
}
function runNode(cwd: string, argv: string[], env: NodeJS.ProcessEnv) {
    const result = spawnSync(process.execPath, argv, { cwd, env, stdio: 'inherit', windowsHide: true, timeout: 5 * 60_000 })
    if (result.error || result.status !== 0) throw new Error('E2E build failed: ' + basename(cwd) + ' (' + (result.error?.message || result.status) + ')')
}
export default function globalSetup() {
    const agent = resolve(process.env.SEED_E2E_AGENT_DIR || join(client, '..', 'seedagent'))
    const hub = resolve(process.env.SEED_E2E_HUB_DIR || join(client, '..', 'seedagent-hub'))
    verifyCheckout(agent, ['src/index.ts','node_modules/tsx/package.json','packages/sdk/package.json','node_modules/typescript/bin/tsc'])
    verifyCheckout(hub, ['scripts/build-official.mjs','src/extensions/project-runtime/package.json','node_modules/typescript/bin/tsc'])
    if (!existsSync(join(hub,'packages/sdk/package.json')) ||
        sdkSourceDigest(join(agent,'packages/sdk')) !== sdkSourceDigest(join(hub,'packages/sdk')))
        throw new Error('Hub SDK copy is stale or missing. Sync it from the selected SeedAgent checkout with npm run sync:sdk in seedagent-hub before running E2E.')
    const run = realpathSync(mkdtempSync(join(tmpdir(), 'seedcode-e2e-run-')))
    const removeRun = () => {
        if (dirname(run) !== realpathSync(tmpdir()) || !basename(run).startsWith('seedcode-e2e-run-')) throw new Error('Unexpected E2E run directory')
        rmSync(run, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 })
    }
    const web = join(run, 'web')
    mkdirSync(web)
    const env = buildEnv(run)
    try {
        // Build from current checkout, but never read production .env or credentials.
        runNode(client, ['--input-type=module','--eval',
            "import {build} from 'vite'; await build({root:process.cwd(),envDir:process.env.SEED_E2E_BUILD_ROOT,mode:'e2e',build:{outDir:process.env.SEED_E2E_BUILD_ROOT+'/web',emptyOutDir:true}})"], env)
        for (const repo of [agent, hub]) {
            const tsc = join(repo, 'node_modules/typescript/bin/tsc')
            for (const config of ['tsconfig.json','tsconfig.ui.json']) {
                if (existsSync(join(repo,'packages/sdk',config))) runNode(repo, [tsc,'-p',join(repo,'packages/sdk',config)], env)
            }
        }
        // Use the same SDK builder as official packaging, but place every test
        // artifact in the disposable run directory rather than modifying Hub dist.
        const builtExtensions=join(run,'extensions')
        mkdirSync(builtExtensions)
        runNode(hub,['--input-type=module','--eval',
            "import {buildExtension} from './packages/sdk/bin/build-ext.mjs'; import {join} from 'node:path'; const ids=JSON.parse(process.env.SEED_E2E_EXTENSION_IDS); for(const id of ids) await buildExtension({extDir:join(process.cwd(),'src','extensions',id),outDir:join(process.env.SEED_E2E_BUILD_ROOT,'extensions',id)})"],
            {...env,SEED_E2E_EXTENSION_IDS:JSON.stringify(extensionIds)})
        for (const id of extensionIds) if (!existsSync(join(builtExtensions,id,'package.json'))) throw new Error('Missing built fixture extension: '+id)
        process.env.SEED_E2E_EXTENSION_DIR = builtExtensions
        // Deterministic research tools are separate built test-only extensions. Only
        // stackOptions.feedResearchFixture selects them inside a disposable DATA_DIR.
        const feedTools=join(run,'feed-tools')
        mkdirSync(feedTools)
        runNode(hub,['--input-type=module','--eval',
            "import {buildExtension} from './packages/sdk/bin/build-ext.mjs'; import {join} from 'node:path'; for(const id of ['web-search','web-fetch']) await buildExtension({extDir:join(process.env.SEED_E2E_FEED_SRC,id),outDir:join(process.env.SEED_E2E_BUILD_ROOT,'feed-tools',id)})"],
            {...env,SEED_E2E_FEED_SRC:join(client,'e2e','feed-fixtures')})
        process.env.SEED_E2E_FEED_TOOLS_DIR=feedTools
        process.env.SEED_E2E_FEED_SRC=join(client,'e2e','feed-fixtures')
        if (!existsSync(join(web,'index.html'))) throw new Error('Fresh web build missing index.html')
        process.env.SEED_E2E_WEB_DIR = web
        process.env.SEED_E2E_AGENT_DIR = agent
        process.env.SEED_E2E_HUB_DIR = hub
        process.env.SEED_E2E_RUN_ROOT = run
        return removeRun
    } catch (e) { removeRun(); throw e }
}
