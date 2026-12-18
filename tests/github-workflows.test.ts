import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'

const root = path.resolve(import.meta.dirname, '..')

function readWorkflow(name: string): string {
    return readFileSync(path.join(root, '.github', 'workflows', name), 'utf8')
}

test('deploy-web workflow installs from lockfile and builds before deploy', () => {
    const content = readWorkflow('deploy-web.yml')

    assert.match(content, /npm ci/)
    assert.match(content, /npm run tcs/)
    assert.match(content, /npm run build/)
    assert.match(content, /cloudflare\/wrangler-action@v3/)
})

test('ci and release workflows share reusable _publish-artifacts workflow with deterministic install and bundled server overlay', () => {
    const ci = readWorkflow('ci.yml')
    const release = readWorkflow('release.yml')
    const shared = readWorkflow('_publish-artifacts.yml')

    assert.match(ci, /uses:\s*\.\/\.github\/workflows\/_publish-artifacts\.yml/)
    assert.match(release, /uses:\s*\.\/\.github\/workflows\/_publish-artifacts\.yml/)

    assert.match(shared, /on:\s*\n\s*workflow_call:/)
    assert.match(shared, /npm ci/)
    assert.doesNotMatch(shared, /clone openclaw repo/)
    assert.doesNotMatch(shared, /git clone https:\/\/github\.com\/openclaw\/openclaw\.git/)
    assert.match(shared, /libwebkit2gtk-4\.1-dev/)
    assert.match(shared, /libayatana-appindicator3-dev/)
    assert.match(shared, /src-tauri\/tauri\.bundled\.conf\.json/)
    assert.match(shared, /src-tauri\/tauri\.server-edition\.conf\.json/)
    assert.match(shared, /NODE_OPTIONS:\s*"--max-old-space-size=6144"/)
    assert.match(shared, /cache:\s*npm/)

    const stageStepMatch = shared.match(/- name:\s*Stage bundled server[\s\S]*?(?=\n\s*- name:\s*Build Desktop App)/)
    assert.ok(stageStepMatch, 'Stage bundled server step should exist before Build Desktop App')
    const stageStep = stageStepMatch[0]
    assert.match(stageStep, /env:\s*\n\s*NODE_OPTIONS:\s*"--max-old-space-size=6144"/)
    assert.match(
        stageStep,
        /\.\/scripts\/package-desktop\.ps1 -StageOnly[^\n]*\n\s*if \(\$LASTEXITCODE -ne 0\) \{ throw "package-desktop\.ps1 -StageOnly failed \(exit \$LASTEXITCODE\)" \}/,
    )
    assert.match(stageStep, /cfg\.app\.windows\[0\]\.title = "SeedCode Server"/)

    const buildStepMatch = shared.match(/- name:\s*Build Desktop App[\s\S]*?(?=\n\s*- name:\s*Package Windows portable build)/)
    assert.ok(buildStepMatch, 'Build Desktop App step should exist')
    const buildStep = buildStepMatch[0]
    assert.doesNotMatch(buildStep, /\btagName:/)
    assert.doesNotMatch(buildStep, /\breleaseName:/)
    assert.match(shared, /uses:\s*softprops\/action-gh-release@v3/)
    assert.match(shared, /src-tauri\/target\/release\/bundle\/rpm\/\*\.rpm/)
    assert.match(shared, /src-tauri\/target\/release\/bundle\/rpm\/\*\.rpm\.sig/)
})
