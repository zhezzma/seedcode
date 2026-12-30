import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(new URL('../scripts/package-desktop.ps1', import.meta.url))

test('Windows desktop deploy replaces only program files and keeps user-owned root files', { skip: process.platform !== 'win32' }, () => {
    const root = mkdtempSync(path.join(tmpdir(), 'seedcode-deploy-test-'))
    const portable = path.join(root, 'portable')
    const deployed = path.join(root, 'deployed')
    const retained = ['data/session.json', 'remote-data/session.json', 'custom-data/prefs.json', '.env', '.data.credential-operation.owner.json', 'notes.txt']
    const put = (base: string, relative: string, content: string) => {
        const target = path.join(base, relative)
        mkdirSync(path.dirname(target), { recursive: true })
        writeFileSync(target, content)
    }
    const psLiteral = (value: string) => "'" + value.replaceAll("'", "''") + "'"
    try {
        put(portable, 'seedcode.exe', 'new-exe')
        put(portable, 'resources/web/index.html', 'new-ui')
        put(deployed, 'seedcode.exe', 'old-exe')
        put(deployed, 'resources/web/index.html', 'old-ui')
        put(deployed, 'resources/old.js', 'obsolete')
        for (const item of retained) put(deployed, item, item)
        // Extract the actual production function declarations, without running the build,
        // starting an application or accessing the installed application.
        const command = [
            "$ErrorActionPreference = 'Stop'",
            '$tokens = $null; $errors = $null',
            '$ast = [System.Management.Automation.Language.Parser]::ParseFile(' + psLiteral(script) + ', [ref]$tokens, [ref]$errors)',
            'if ($errors.Count) { throw ($errors | Out-String) }',
            "foreach ($name in @('Get-DeploymentTarget', 'Copy-PortableDeployment')) {",
            '    $fn = $ast.Find({ param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $name }, $false)',
            '    if (!$fn) { throw "Missing function: $name" }',
            '    . ([scriptblock]::Create($fn.Extent.Text))',
            '}',
            // Simulate stopping the app; no process operation is performed by the test.
            '$script:stopCount = 0',
            'function Stop-ProcessesUnder($Dir, $Reason) { $script:stopCount++ }',
            'Copy-PortableDeployment ' + psLiteral(portable) + ' ' + psLiteral(deployed),
            // Refuse an accidentally nested deployment that would be cleaned with the portable output.
            '$refused = $false',
            'try { Copy-PortableDeployment ' + psLiteral(portable) + ' ' + psLiteral(path.join(portable, 'bad')) + ' } catch { $refused = $true }',
            'if (!$refused) { throw "Overlapping deployment was not rejected" }',
            'if ($script:stopCount -ne 1) { throw "Invalid deployment stopped the application" }',
        ].join('\n')
        execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')], { timeout: 30_000 })
        assert.equal(readFileSync(path.join(deployed, 'seedcode.exe'), 'utf8'), 'new-exe')
        assert.equal(readFileSync(path.join(deployed, 'resources/web/index.html'), 'utf8'), 'new-ui')
        assert.equal(existsSync(path.join(deployed, 'resources/old.js')), false)
        for (const item of retained) assert.equal(readFileSync(path.join(deployed, item), 'utf8'), item)
    } finally {
        rmSync(root, { recursive: true, force: true })
    }
})
