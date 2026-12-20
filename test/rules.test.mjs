import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  DEFAULT_CONFIG,
  loadConfig,
} from '../lib/config.js'
import {
  UNGROUPED,
  autoGroupOf,
  compileConfig,
  compileGlob,
  computeDeny,
  estimateSchemaTokens,
  groupOfTool,
  isToolDenied,
  summarizeTools,
} from '../lib/rules.js'

const tmpDirs = []
function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tmpDirs.push(dir)
  return dir
}
test.after(() => {
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true })
  delete process.env.DSH_TOOL_DIET_CONFIG
})

test('default config is safe and minimal', () => {
  delete process.env.DSH_TOOL_DIET_CONFIG
  process.env.DSH_HOME = tempDir('tool-diet-home-')
  const { config, warnings } = loadConfig()
  assert.deepEqual(warnings, [])
  assert.equal(config.defaultMode, 'full')
  assert.deepEqual(config.modes.full.hide, [])
  assert.deepEqual(config.groups, [])
  assert.equal(DEFAULT_CONFIG.defaultMode, 'full')
})

test('config file is validated and invalid pieces produce warnings, not throws', () => {
  const dir = tempDir('tool-diet-cfg-')
  const file = path.join(dir, 'config.json')
  fs.writeFileSync(file, JSON.stringify({
    defaultMode: 'missing',
    groups: [
      { id: 'video', label: 'Video tools', match: ['mcp__video__*', 'ffmpeg_*'] },
      { id: 'video', match: ['duplicate_*'] },
      { id: 'mcp:reserved', match: ['x_*'] },
      { id: 'ungrouped', match: ['y_*'] },
      { id: 'bad space', match: ['z_*'] },
      { id: 'empty', match: [] },
      'not-an-object',
    ],
    modes: {
      daily: { label: 'Daily', hide: ['video', 'mcp:*'] },
      broken: { hide: 'video' },
      'bad mode': { hide: [] },
    },
  }))
  process.env.DSH_TOOL_DIET_CONFIG = file
  const { config, warnings } = loadConfig()
  assert.ok(warnings.length >= 5)
  assert.equal(config.defaultMode, 'full')
  assert.deepEqual(config.groups.map((g) => g.id), ['video'])
  assert.deepEqual(config.groups[0].match, ['mcp__video__*', 'ffmpeg_*'])
  assert.equal(config.groups[0].label, 'Video tools')
  assert.deepEqual(Object.keys(config.modes).sort(), ['daily', 'full'].sort())
  assert.deepEqual(config.modes.daily.hide, ['video', 'mcp:*'])
  assert.ok(Object.prototype.hasOwnProperty.call(config.modes, 'full'), 'full is always available')
})

test('rawConfig overrides config file values', () => {
  const dir = tempDir('tool-diet-raw-')
  const file = path.join(dir, 'config.json')
  fs.writeFileSync(file, JSON.stringify({
    defaultMode: 'daily',
    modes: { daily: { hide: ['a'] }, full: { hide: [] } },
  }))
  process.env.DSH_TOOL_DIET_CONFIG = file
  const { config } = loadConfig({ defaultMode: 'focus', modes: { focus: { hide: ['mcp:*'] }, full: { hide: [] } } })
  assert.equal(config.defaultMode, 'focus')
  assert.deepEqual(config.modes.focus.hide, ['mcp:*'])
  assert.ok(config.modes.full)
})

test('glob and automatic MCP grouping rules', () => {
  assert.equal(compileGlob('mcp__video__*').test('mcp__video__clip_add'), true)
  assert.equal(compileGlob('mcp__video__*').test('mcp__video__'), true)
  assert.equal(compileGlob('ffmpeg_*').test('ffmpeg_probe'), true)
  assert.equal(compileGlob('ffmpeg_*').test('x_ffmpeg_probe'), false)
  assert.equal(compileGlob('exact.tool').test('exact.tool'), true)
  assert.equal(compileGlob('exact.tool').test('exactXtool'), false)
  assert.equal(autoGroupOf('mcp__video__clip_add'), 'mcp:video')
  assert.equal(autoGroupOf('mcp__server__nested__tool'), 'mcp:server')
  assert.equal(autoGroupOf('mcp__only'), null)
  assert.equal(autoGroupOf('plain_tool'), null)
})

test('custom groups win over automatic MCP grouping; unknown tools stay ungrouped', () => {
  const { config } = loadConfig({
    groups: [{ id: 'editing', match: ['mcp__video__*'] }],
    modes: { full: { hide: [] } },
  })
  const compiled = compileConfig(config)
  assert.equal(groupOfTool('mcp__video__clip_add', compiled), 'editing')
  assert.equal(groupOfTool('mcp__other__do_thing', compiled), 'mcp:other')
  assert.equal(groupOfTool('plain_tool', compiled), UNGROUPED)
})

test('computeDeny hides only configured grouped tools and never run_code or ungrouped tools', () => {
  const { config } = loadConfig({
    groups: [{ id: 'editing', match: ['clip_*'] }],
    modes: {
      daily: { hide: ['editing', 'mcp:video', 'mcp:game'] },
      allGrouped: { hide: ['*'] },
      mcpOnly: { hide: ['mcp:*'] },
      full: { hide: [] },
    },
  })
  const compiled = compileConfig(config)
  const names = [
    'run_code',
    'plain_tool',
    'clip_add',
    'mcp__video__trim',
    'mcp__game__shoot',
    'mcp__search__query',
    'clip_add',
  ]
  assert.deepEqual(computeDeny(names, compiled, 'daily'), ['clip_add', 'mcp__video__trim', 'mcp__game__shoot', 'clip_add'])
  assert.deepEqual(computeDeny(names, compiled, 'mcpOnly'), ['mcp__video__trim', 'mcp__game__shoot', 'mcp__search__query'])
  assert.deepEqual(computeDeny(names, compiled, 'full'), [])
  assert.deepEqual(computeDeny(names, compiled, 'allGrouped'), ['clip_add', 'mcp__video__trim', 'mcp__game__shoot', 'mcp__search__query', 'clip_add'])
  assert.equal(isToolDenied('run_code', compiled, 'allGrouped'), false)
  assert.equal(isToolDenied('plain_tool', compiled, 'allGrouped'), false)
  assert.equal(isToolDenied('clip_add', compiled, 'daily'), true)
  assert.equal(isToolDenied('clip_add', compiled, 'missing-mode'), false)
})

test('summarizeTools reports counts, per-group tokens, and exact vs estimated values', () => {
  const { config } = loadConfig({
    groups: [{ id: 'editing', label: 'Editing', match: ['clip_*'] }],
    modes: {
      daily: { hide: ['editing', 'mcp:video'] },
      full: { hide: [] },
    },
  })
  const compiled = compileConfig(config)
  const schemas = [
    { name: 'read_file', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } } } },
    { name: 'clip_add', description: 'Add a clip', parameters: { type: 'object' } },
    { name: 'clip_trim', description: 'Trim a clip', parameters: { type: 'object' } },
    { name: 'mcp__video__render', description: 'Render video', parameters: { type: 'object' } },
    { name: 'plain_tool', description: 'Plain', parameters: { type: 'object' } },
  ]
  const tokenByName = new Map([
    ['read_file', 420],
    ['clip_add', 500],
    ['clip_trim', 700],
  ])
  const visibleNames = ['read_file', 'plain_tool']
  const summary = summarizeTools({ visibleNames, allSchemas: schemas, tokenByName, config, compiled })

  assert.equal(summary.totalCount, 5)
  assert.equal(summary.visibleCount, 2)
  assert.equal(summary.hiddenCount, 3)
  assert.equal(summary.estimated, true)
  assert.equal(summary.visibleTokens, 420 + estimateSchemaTokens(schemas[4]))
  assert.equal(summary.allTokens, 420 + 500 + 700 + estimateSchemaTokens(schemas[3]) + estimateSchemaTokens(schemas[4]))

  const editing = summary.groups.find((group) => group.id === 'editing')
  assert.equal(editing.label, 'Editing')
  assert.equal(editing.count, 2)
  assert.equal(editing.visibleCount, 0)
  assert.equal(editing.hiddenCount, 2)
  assert.equal(editing.exact, true)
  assert.equal(editing.tokens, 1200)

  const video = summary.groups.find((group) => group.id === 'mcp:video')
  assert.equal(video.exact, false, 'hidden tool without a projected token value is marked estimated')
  assert.equal(video.tokens, estimateSchemaTokens(schemas[3]))

  const plain = summary.groups.find((group) => group.id === UNGROUPED)
  assert.equal(plain.visibleCount, 2)
  assert.equal(plain.hiddenCount, 0)
  assert.deepEqual(summary.hiddenGroups.sort(), ['editing', 'mcp:video'].sort())
  assert.equal(summary.tools[0].name, 'clip_trim')
  assert.equal(summary.savedTokens, summary.allTokens - summary.visibleTokens)

  // When every tool has an exact token entry, nothing is marked estimated.
  const exactTokens = new Map([
    ['read_file', 420],
    ['clip_add', 500],
    ['clip_trim', 700],
    ['mcp__video__render', 540],
    ['plain_tool', 80],
  ])
  const exactSummary = summarizeTools({
    visibleNames: ['read_file', 'plain_tool'],
    allSchemas: schemas,
    tokenByName: exactTokens,
    config,
    compiled,
  })
  assert.equal(exactSummary.estimated, false)
  assert.equal(exactSummary.allTokens, 2240)
  assert.equal(exactSummary.visibleTokens, 500)
  assert.equal(exactSummary.savedTokens, 1740)
  assert.ok(exactSummary.groups.every((group) => group.exact))
})

test('name-only tools fall back to 400 tokens when no exact average exists', () => {
  const { config } = loadConfig()
  const compiled = compileConfig(config)
  const summary = summarizeTools({
    visibleNames: ['plain_tool'],
    allSchemas: [{ name: 'plain_tool' }],
    tokenByName: new Map(),
    config,
    compiled,
  })
  assert.equal(summary.allTokens, 400)
  assert.equal(summary.estimated, true)
  assert.equal(summary.tools[0].exact, false)
})