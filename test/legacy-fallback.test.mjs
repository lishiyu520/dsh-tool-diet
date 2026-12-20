import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../lib/index.js'

test('legacy view/schemas fallback works and partial restrict failures keep successful hides', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tool-diet-legacy-'))
  process.env.DSH_HOME = tmpHome
  delete process.env.DSH_TOOL_DIET_CONFIG

  const schema = (name) => ({ name, description: `legacy ${name}`, parameters: { type: 'object' } })
  const globalSchemas = [schema('read_file'), schema('legacy_ok'), schema('legacy_bad')]
  const handlers = new Map()
  const commands = new Map()
  let cleanup = null
  const warnings = []

  const ctx = {
    logger: () => ({ info() {}, warn: (...args) => warnings.push(args.join(' ')), debug() {} }),
    tools: {
      schemas() { return globalSchemas },
    },
    get(name) {
      if (name === 'systemPrompt') return { variable() { return () => {} } }
      if (name === 'agents') return { list: () => [] }
      return undefined
    },
    effect(fn) { cleanup = fn(); return cleanup },
    on(event, handler) {
      if (!handlers.has(event)) handlers.set(event, [])
      handlers.get(event).push(handler)
      return () => {}
    },
    inject(_deps, callback) {
      callback({ commands: { register(definition) { commands.set(definition.name, definition) } } })
    },
  }

  const denied = new Set()
  let restrictCalls = 0
  const ownSchema = schema('legacy_own')
  const agent = {
    id: 'legacy-1',
    session: { id: 'legacy-1', header: {} },
    ctx: {
      tools: {
        view(scope) {
          assert.equal(scope, agent)
          return {
            knownNames: new Set([...globalSchemas.map((item) => item.name), 'legacy_own']),
            restrictableNames: new Set(globalSchemas.map((item) => item.name).filter((name) => name !== 'run_code')),
            visible: new Map(),
          }
        },
        schemas(scope) {
          assert.equal(scope, agent)
          return [...globalSchemas.filter((item) => !denied.has(item.name)), ownSchema]
        },
        restrict(filter) {
          restrictCalls += 1
          const deny = filter.deny ?? []
          // Bulk call fails; individual retries succeed for legacy_ok and fail for legacy_bad.
          if (deny.length > 1) throw new Error('bulk restrict rejected')
          if (deny.includes('legacy_bad')) throw new Error('bad tool cannot be restricted')
          for (const name of deny) denied.add(name)
          let active = true
          return () => {
            if (!active) return
            active = false
            for (const name of deny) denied.delete(name)
          }
        },
      },
    },
  }

  try {
    apply(ctx, {
      defaultMode: 'full',
      groups: [{ id: 'legacy', match: ['legacy_*'] }],
      modes: { full: { hide: [] }, daily: { hide: ['legacy'] } },
    })
    assert.equal(warnings.length, 0)
    for (const handler of handlers.get('agent/created') ?? []) handler({ agent })
    assert.equal(denied.size, 0, 'full mode hides nothing')
    assert.equal(restrictCalls, 0)

    const result = commands.get('tool-diet').handler({ agent, rawInput: 'daily', signal: new AbortController().signal })
    assert.equal(result.kind, 'success')
    assert.match(result.text, /Note: 1 tool\(s\) could not be hidden/)
    assert.equal(denied.has('legacy_ok'), true, 'successful per-tool restriction is kept')
    assert.equal(denied.has('legacy_bad'), false)
    assert.equal(agent.ctx.tools.schemas(agent).some((item) => item.name === 'legacy_ok'), false)
    assert.equal(agent.ctx.tools.schemas(agent).some((item) => item.name === 'legacy_bad'), true)
    assert.equal(agent.ctx.tools.schemas(agent).some((item) => item.name === 'legacy_own'), true, 'own tool stays visible')

    const check = commands.get('tool-diet-check').handler({ agent, rawInput: '', signal: new AbortController().signal })
    assert.equal(check.kind, 'success')
    assert.match(check.text, /Mode: daily — hides: legacy/)
    assert.match(check.text, /legacy: 3 tools, visible 2/)
    assert.match(check.text, /Tools: visible 3\/4 \(hidden 1\)/)

    cleanup()
    assert.equal(denied.size, 0, 'cleanup releases partial restrictions')
  } finally {
    try { cleanup?.() } catch {}
    fs.rmSync(tmpHome, { recursive: true, force: true })
  }
})