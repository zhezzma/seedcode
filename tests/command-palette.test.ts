import { test } from 'node:test'
import assert from 'node:assert/strict'
import { filterPaletteItems, nextPaletteIndex } from '../src/utils/command-palette.ts'

const actions = [
    { id: 'theme', label: '切换到深色主题', keywords: 'Theme dark appearance' },
    { id: 'nav:models', label: '模型', keywords: 'models providers' },
    { id: 'ext:workspace:tool', label: '运行', detail: '项目工具', keywords: 'project-runtime' },
]

test('command filtering preserves existing action order and finds localized labels and keywords', () => {
    assert.deepEqual(filterPaletteItems(actions, ''), actions)
    assert.equal(filterPaletteItems(actions, 'DARK theme')[0]?.id, 'theme')
    assert.equal(filterPaletteItems(actions, '模型')[0]?.id, 'nav:models')
    assert.equal(filterPaletteItems(actions, 'ＰＲＯＪＥＣＴ 工具')[0]?.id, 'ext:workspace:tool')
    assert.deepEqual(filterPaletteItems(actions, 'no matching'), [])
})

test('keyboard navigation wraps within actual filtered rows only', () => {
    assert.equal(nextPaletteIndex(0, -1, 3), 2)
    assert.equal(nextPaletteIndex(2, 1, 3), 0)
    assert.equal(nextPaletteIndex(-1, 1, 3), 0)
    assert.equal(nextPaletteIndex(5, -1, 2), 1)
    assert.equal(nextPaletteIndex(0, 1, 0), -1)
})
