import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../lib/index.js'

test('plugin: audit, switch modes, filter prompt assembly, skip subagents, fail open, clean up', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tool-diet-plugin-'))
  process.env.DSH_HOME = tmpHome
  delete process.env.DSH_TOOL_DIET_CONFIG
  fs.writeFileSync(path.join(tmpHome, 'dsh-tool-diet.json'), JSON.stringify({
    defaultMode: 'full',
    groups: [
      { id: 'video', label: 'Video', match: ['clip_*', 'mcp__video__*'] },
      { id: 'game', label: 'Game', match: ['mcp__game__*', 'shoot_*'] },
    ],
    modes: {
      full: { hide: [] },
      daily: { label: 'Daily work', hide: ['video', 'game'] },
      minimal: { hide: ['video', 'game', 'mcp:search'] },
    },
  }))

  const def = (name) => ({ name, description: `description for ${name}`, parameters: { type: 'object', properties: { value: { type: 'string' } } } })
  const globalDefs = [
    def('run_code'), def('read_file'), def('clip_add'), def('mcp__video__render'),
    def('mcp__game__shoot'), def('mcp__search__query'),
  ]
  const tokenTable = {
    run_code: 50, read_file: 100, clip_add: 200, mcp__video__render: 300,
    mcp__game__shoot: 400, mcp__search__query: 150, preset_core: 80,
    clip_trim: 250, mcp__game__preset: 350, generate_own: 60, clip_own: 120,
  }

  const handlers = new Map()
  const commands = new Map()
  const records = []
  const projections = new Map()
  let cleanup = null
  let variableProvider = null
  let variableDisposed = false
  let restrictCalls = 0
  const warnings = []

  const ctx = {
    logger: () => ({ info() {}, warn: (...args) => warnings.push(args.join(' ')), debug() {} }),
    tools: {},
    get(name) {
      if (name === 'systemPrompt') {
        return {
          variable(variableName, provider) {
            assert.equal(variableName, 'tool_diet_sync')
            variableProvider = provider
            return () => { variableDisposed = true }
          },
        }
      }
      if (name === 'agents') {
        return { list: () => records.filter((record) => record.live).map((record) => record.agent) }
      }
      if (name === 'sessionProjections') {
        return {
          snapshot(session) {
            return { values: projections.get(session) ?? {} }
          },
        }
      }
      return undefined
    },
    effect(fn) {
      cleanup = fn()
      return cleanup
    },
    on(event, handler) {
      if (!handlers.has(event)) handlers.set(event, [])
      handlers.get(event).push(handler)
      return () => {
        const list = handlers.get(event) ?? []
        const index = list.indexOf(handler)
        if (index >= 0) list.splice(index, 1)
      }
    },
    inject(deps, callback) {
      assert.deepEqual(deps, ['commands'])
      callback({ commands: { register(definition) { commands.set(definition.name, definition) } } })
    },
  }

  function makeAgent(id, { header = {}, preset = [], own = [], failRestrict = false } = {}) {
    const inheritedDefs = [...globalDefs, ...preset.map(def)]
    const ownDefs = own.map(def)
    const denied = new Set()
    let localRestrictCalls = 0
    const inheritedNames = new Set(inheritedDefs.map((item) => item.name))
    const restrictableNames = new Set(inheritedDefs.map((item) => item.name).filter((name) => name !== 'run_code'))
    const knownNames = new Set([...inheritedDefs, ...ownDefs].map((item) => item.name))

    const visibleDefs = () => [
      ...inheritedDefs.filter((item) => !denied.has(item.name)),
      ...ownDefs,
    ]

    const agent = {
      id,
      session: { id, header },
      ctx: {
        tools: {
          names(scope) {
            assert.equal(scope, agent)
            return { restrictable: new Set(restrictableNames), known: new Set(knownNames) }
          },
          visible(scope) {
            assert.equal(scope, agent)
            return new Map(visibleDefs().map((item) => [item.name, item]))
          },
          getAll(scope) {
            assert.equal(scope, agent)
            return visibleDefs()
          },
          restrict(filter) {
            restrictCalls += 1
            localRestrictCalls += 1
            assert.equal(scopeOfRestrict, agent)
            if (failRestrict) throw new Error('simulated restrict failure')
            for (const name of filter.deny ?? []) {
              if (name === 'run_code') throw new Error('run_code must never be denied')
              if (!inheritedNames.has(name)) throw new Error(`unknown inherited tool ${name}`)
              if (ownDefs.some((item) => item.name === name)) throw new Error(`own tool cannot be restricted: ${name}`)
            }
            for (const name of filter.deny ?? []) denied.add(name)
            let active = true
            return () => {
              if (!active) return
              active = false
              for (const name of filter.deny ?? []) denied.delete(name)
            }
          },
        },
      },
    }
    const scopeOfRestrict = agent
    const record = {
      agent,
      live: true,
      localRestrictCalls: () => localRestrictCalls,
      visible: () => visibleDefs().map((item) => item.name),
      has: (name) => visibleDefs().some((item) => item.name === name),
    }
    records.push(record)
    return record
  }

  function setProjection(record, withProjection = true) {
    if (!withProjection) {
      projections.set(record.agent.session, {})
      return
    }
    const tools = Object.entries(tokenTable).map(([name, tokens]) => ({ name, tokens }))
    projections.set(record.agent.session, {
      contextHeaders: { headers: [{ tools }] },
      contextBreakdown: { breakdown: { systemTokens: 1000, messageTokens: 500 } },
      contextPressure: { contextWindow: 128000 },
      tokenUsage: { totals: { uncachedInputTokens: 700, cacheReadTokens: 300, outputTokens: 42 } },
    })
  }

  function fire(event, payload) {
    for (const handler of handlers.get(event) ?? []) handler(payload)
  }

  function sidecar() {
    const file = path.join(tmpHome, 'storages', 'dsh-tool-diet', 'state.json')
    if (!fs.existsSync(file)) return null
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  }

  try {
    apply(ctx, {})
    assert.equal(typeof variableProvider, 'function')
    assert.equal(typeof cleanup, 'function')
    assert.ok(commands.has('tool-diet'))
    assert.ok(commands.has('tool-diet-check'))
    assert.equal(handlers.get('agent/created')?.length, 1)
    assert.equal(warnings.length, 0, `unexpected config warnings: ${warnings.join('; ')}`)

    // A. Default mode is "full": nothing is hidden even when groups exist.
    const root = makeAgent('root-1', {
      preset: ['preset_core', 'clip_trim', 'mcp__game__preset'],
      own: ['generate_own', 'clip_own'],
    })
    setProjection(root)
    fire('agent/created', { agent: root.agent })
    assert.equal(restrictCalls, 0, 'full mode must not call restrict')
    assert.equal(root.visible().length, 11)
    assert.equal(root.has('clip_add'), true)
    assert.equal(root.has('clip_own'), true)

    const listResult = commands.get('tool-diet').handler({ agent: root.agent, rawInput: '', signal: new AbortController().signal })
    assert.equal(listResult.kind, 'success')
    assert.match(listResult.text, /Current mode: full \| default: full/)
    assert.match(listResult.text, /daily.*Daily work.*hides: video, game/)
    assert.match(listResult.text, /Usage: \/tool-diet <mode> \| \/tool-diet-check/)

    // B. Switching to "daily" hides only configured groups; own, ungrouped, and run_code stay.
    const switchResult = commands.get('tool-diet').handler({ agent: root.agent, rawInput: ' daily ', signal: new AbortController().signal })
    assert.equal(switchResult.kind, 'success')
    assert.match(switchResult.text, /Mode set to "daily"/)
    assert.match(switchResult.text, /Tools visible 6\/11 \(hidden 5\)/)
    assert.match(switchResult.text, /tokens 560 \/ 2,060/)
    assert.match(switchResult.text, /saved 1,500/)
    assert.equal(restrictCalls, 1)
    assert.equal(root.has('clip_add'), false)
    assert.equal(root.has('mcp__video__render'), false)
    assert.equal(root.has('clip_trim'), false)
    assert.equal(root.has('mcp__game__shoot'), false)
    assert.equal(root.has('mcp__game__preset'), false)
    assert.equal(root.has('run_code'), true)
    assert.equal(root.has('read_file'), true)
    assert.equal(root.has('mcp__search__query'), true)
    assert.equal(root.has('preset_core'), true)
    assert.equal(root.has('generate_own'), true, 'own ungrouped tool stays')
    assert.equal(root.has('clip_own'), true, 'own tool matching a hidden group still stays')
    assert.equal(sidecar().sessions['root-1'].mode, 'daily')

    // Repeating the same mode/signature is a no-op.
    const beforeRepeat = restrictCalls
    fire('agent/status', { agent: root.agent, status: 'running' })
    assert.equal(restrictCalls, beforeRepeat, 'unchanged signature must not re-restrict')

    // C. /tool-diet-check reports exact tokens/groups/context without changing restrictions.
    const checkResult = commands.get('tool-diet-check').handler({ agent: root.agent, rawInput: '', signal: new AbortController().signal })
    assert.equal(checkResult.kind, 'success')
    assert.match(checkResult.text, /Mode: daily \(Daily work\) — hides: video, game/)
    assert.match(checkResult.text, /Tools: visible 6\/11 \(hidden 5\) \| tokens 560 \/ 2,060 \| saved 1,500 \(exact\)/)
    assert.match(checkResult.text, /Groups \(sorted by tokens\):/)
    assert.match(checkResult.text, /video \(Video\): 4 tools, visible 1, 870 tok/)
    assert.match(checkResult.text, /game \(Game\): 2 tools, visible 0, 750 tok/)
    assert.match(checkResult.text, /ungrouped: 4 tools, visible 4, 290 tok/)
    assert.match(checkResult.text, /mcp:search: 1 tools, visible 1, 150 tok/)
    assert.match(checkResult.text, /Hidden groups: video, game/)
    assert.match(checkResult.text, /Context estimate: system 1,000 \+ tools 560 \+ messages 500 = 2,060 tokens \(window 128,000\)/)
    assert.match(checkResult.text, /Without hiding, current session would be about 3,560 tokens/)
    assert.match(checkResult.text, /Session usage: input 1,000, output 42/)
    assert.match(checkResult.text, /History compression: untouched/)
    assert.equal(restrictCalls, 1, 'check command is read-only')
    assert.equal(commands.get('tool-diet-check').handler({ agent: root.agent, rawInput: 'x', signal: new AbortController().signal }).kind, 'error')

    // D. Prompt assembly filtering removes only denied names; own/ungrouped/run_code survive.
    assert.equal(variableProvider({ scope: root.agent, agent: root.agent, signal: new AbortController().signal }), '')
    const assemble = handlers.get('system-prompt/assemble')[0]
    const assemblyInput = {
      tools: [
        { name: 'run_code' }, { name: 'read_file' }, { name: 'clip_add' },
        { name: 'mcp__game__preset' }, { name: 'clip_own' }, { name: 'generate_own' },
      ],
    }
    const assembled = await assemble(assemblyInput, { scope: root.agent, signal: new AbortController().signal }, async () => assemblyInput)
    assert.deepEqual(assembled.tools.map((item) => item.name), ['run_code', 'read_file', 'clip_own', 'generate_own'])

    // E. Unknown mode is rejected without changing state.
    const badMode = commands.get('tool-diet').handler({ agent: root.agent, rawInput: 'nope', signal: new AbortController().signal })
    assert.equal(badMode.kind, 'error')
    assert.match(badMode.text, /Unknown mode "nope"/)
    assert.equal(sidecar().sessions['root-1'].mode, 'daily')
    assert.equal(restrictCalls, 1)

    // F. Switching to another mode releases the previous restriction and applies the new one.
    const minimal = commands.get('tool-diet').handler({ agent: root.agent, rawInput: 'MINIMAL', signal: new AbortController().signal })
    assert.equal(minimal.kind, 'success')
    assert.match(minimal.text, /Mode set to "minimal"/)
    assert.match(minimal.text, /Tools visible 5\/11 \(hidden 6\)/)
    assert.equal(restrictCalls, 2)
    assert.equal(root.has('mcp__search__query'), false)
    assert.equal(root.has('mcp__game__shoot'), false)
    assert.equal(root.has('clip_own'), true)
    assert.equal(root.has('run_code'), true)
    assert.equal(sidecar().sessions['root-1'].mode, 'minimal')

    // G. Missing projection falls back to estimates and marks them with "~".
    const noProj = makeAgent('root-noproj', { own: ['generate_own'] })
    setProjection(noProj, false)
    fire('agent/created', { agent: noProj.agent })
    const estimated = commands.get('tool-diet-check').handler({ agent: noProj.agent, rawInput: '', signal: new AbortController().signal })
    assert.equal(estimated.kind, 'success')
    assert.match(estimated.text, /No context projection yet/)
    // No projection and full default: schemas come from getAll, so each tool has a schema estimate.
    assert.match(estimated.text, /estimated/)
    assert.match(estimated.text, /tokens ~/)

    // H. Subagents are never masked, changed, or counted in state.
    const sub = makeAgent('sub-1', { header: { origin: 'subagent', delegationDepth: 1 }, preset: ['clip_trim'] })
    const beforeSub = restrictCalls
    fire('agent/created', { agent: sub.agent })
    assert.equal(restrictCalls, beforeSub)
    assert.equal(sub.has('clip_add'), true)
    assert.equal(commands.get('tool-diet').handler({ agent: sub.agent, rawInput: 'daily', signal: new AbortController().signal }).kind, 'error')
    assert.equal(commands.get('tool-diet-check').handler({ agent: sub.agent, rawInput: '', signal: new AbortController().signal }).kind, 'error')
    assert.equal(sidecar().sessions['sub-1'], undefined)
    const subAssembled = await assemble(
      { tools: [{ name: 'clip_add' }, { name: 'mcp__game__shoot' }] },
      { scope: sub.agent, signal: new AbortController().signal },
      async () => ({ tools: [{ name: 'clip_add' }, { name: 'mcp__game__shoot' }] }),
    )
    assert.equal(subAssembled.tools.length, 2)

    // I. Restrict failures never throw out of events or commands.
    const broken = makeAgent('broken-1', { failRestrict: true })
    assert.doesNotThrow(() => fire('agent/created', { agent: broken.agent }))
    const brokenSwitch = commands.get('tool-diet').handler({ agent: broken.agent, rawInput: 'daily', signal: new AbortController().signal })
    assert.equal(brokenSwitch.kind, 'success')
    assert.match(brokenSwitch.text, /Note: 3 tool\(s\) could not be hidden/)
    const throwingAgent = { session: { get id() { throw new Error('boom') } } }
    assert.equal(commands.get('tool-diet').handler({ agent: throwingAgent, rawInput: 'daily', signal: new AbortController().signal }).kind, 'error')
    assert.equal(commands.get('tool-diet-check').handler({ agent: throwingAgent, rawInput: '', signal: new AbortController().signal }).kind, 'error')

    // J. Agent disposal and plugin cleanup release every restriction and listener.
    fire('agent/disposed', { agent: root.agent })
    assert.equal(root.visible().length, 11, 'agent/disposed lifts restrictions')
    // Re-create in daily so cleanup has something to lift.
    fire('agent/created', { agent: root.agent })
    assert.equal(root.visible().length, 5)
    cleanup()
    assert.equal(variableDisposed, true)
    for (const record of records) {
      assert.equal(record.has('clip_add'), true, 'cleanup lifts all restrictions')
      assert.equal(record.has('mcp__game__shoot'), true)
    }
    for (const list of handlers.values()) assert.equal(list.length, 0)
  } finally {
    try { cleanup?.() } catch {}
    fs.rmSync(tmpHome, { recursive: true, force: true })
  }
})