import { loadConfig } from './config.js'
import { compileConfig, computeDeny, summarizeTools } from './rules.js'
import { getSessionMode, setSessionMode } from './store.js'

export const name = 'dsh-tool-diet'
export const inject = ['tools']

function unwrap(value) {
  if (value && typeof value === 'object' && 'val' in value) return value.val
  return value
}

function sessionIdOf(agent) {
  if (!agent || typeof agent !== 'object') return ''
  if (typeof agent.session?.id === 'string' && agent.session.id) return agent.session.id
  if (typeof agent.id === 'string' && agent.id) return agent.id
  return ''
}

function agentOfAssemblyContext(context) {
  if (!context || typeof context !== 'object') return null
  if (context.agent && typeof context.agent === 'object' && context.agent.session) return context.agent
  if (context.scope && typeof context.scope === 'object' && context.scope.session) return context.scope
  return null
}

function isStepAssembly(context) {
  return Boolean(context && typeof context === 'object' && context.signal !== undefined)
}

// Subagent sessions are composed with their own tool presets and reporting
// tools. Never mask, inspect as a root session, or write state for them.
function isSubagent(agent) {
  try {
    const header = agent?.session?.header ?? agent?.session?.meta ?? agent?.header
    if (!header || typeof header !== 'object') return false
    if (header.origin === 'subagent') return true
    if (typeof header.delegationDepth === 'number' && header.delegationDepth > 0) return true
  } catch {}
  return false
}

function formatTokens(value) {
  if (!Number.isFinite(value)) return '0'
  return Math.round(value).toLocaleString('en-US')
}

function schemaFromDefinition(def) {
  if (!def || typeof def !== 'object') return null
  const toolName = typeof def.name === 'string' ? def.name : ''
  if (!toolName) return null
  const schema = { name: toolName }
  if (typeof def.description === 'string') schema.description = def.description
  if (def.parameters && typeof def.parameters === 'object') schema.parameters = def.parameters
  if (def.deferLoading === true) schema.deferLoading = true
  return schema
}

export function apply(ctx, rawConfig = {}) {
  const { config, warnings } = loadConfig(rawConfig)
  const compiled = compileConfig(config)

  const log = (level, ...args) => {
    try {
      const logger = typeof ctx.logger === 'function' ? ctx.logger('dsh-tool-diet') : null
      const fn = logger?.[level] ?? console?.[level] ?? console?.log
      if (typeof fn === 'function') fn.call(logger ?? console, ...args)
    } catch {}
  }
  for (const warning of warnings) log('warn', `config: ${warning}`)

  let alive = true
  const restrictions = new Map() // agent -> { signature, dispose, mode }

  function releaseAgent(agent) {
    const held = restrictions.get(agent)
    if (!held) return
    restrictions.delete(agent)
    const disposers = Array.isArray(held.dispose) ? held.dispose : (held.dispose ? [held.dispose] : [])
    for (let i = disposers.length - 1; i >= 0; i -= 1) {
      try { disposers[i]?.() } catch {}
    }
  }

  function releaseAll() {
    for (const agent of [...restrictions.keys()]) releaseAgent(agent)
  }

  function asNameSet(raw) {
    if (raw instanceof Set || Array.isArray(raw)) {
      return new Set([...raw].filter((toolName) => typeof toolName === 'string' && toolName))
    }
    return null
  }

  function toolsApis(agent) {
    const list = []
    try { if (agent?.ctx?.tools) list.push(agent.ctx.tools) } catch {}
    try { if (ctx.tools) list.push(ctx.tools) } catch {}
    return list
  }

  // Current DSH exposes names(scope) / visible(scope) / getAll(scope).
  // Older hosts exposed schemas() / view(); keep those as read-only fallbacks.
  function namesInfoForAgent(agent) {
    for (const tools of toolsApis(agent)) {
      if (typeof tools?.names !== 'function') continue
      try {
        const res = tools.names(agent)
        if (!res || typeof res !== 'object') continue
        const restrictable = asNameSet(res.restrictable)
        const known = asNameSet(res.known)
        if (!restrictable && !known) continue
        const restrict = restrictable ?? known
        return { restrictable: restrict, known: known ?? restrict }
      } catch {}
    }
    return null
  }

  function legacyToolView(agent) {
    for (const tools of toolsApis(agent)) {
      if (typeof tools?.view !== 'function') continue
      try {
        const view = tools.view(agent)
        if (view && typeof view === 'object') return view
      } catch {}
    }
    return null
  }

  function globalSchemas() {
    for (const tools of toolsApis(null)) {
      if (typeof tools?.schemas !== 'function') continue
      try {
        const list = tools.schemas()
        if (Array.isArray(list)) return list
      } catch {}
    }
    return []
  }

  function restrictableToolNames(agent) {
    const info = namesInfoForAgent(agent)
    if (info) {
      return [...info.restrictable].filter((toolName) => typeof toolName === 'string' && toolName && toolName !== 'run_code')
    }
    const view = legacyToolView(agent)
    if (view) {
      const raw = asNameSet(view.restrictableNames)
      if (raw) return [...raw].filter((toolName) => typeof toolName === 'string' && toolName && toolName !== 'run_code')
    }
    return globalSchemas()
      .map((schema) => schema?.name)
      .filter((toolName) => typeof toolName === 'string' && toolName && toolName !== 'run_code')
  }

  function visibleSchemas(agent) {
    for (const tools of toolsApis(agent)) {
      if (typeof tools?.schemas !== 'function') continue
      try {
        const list = tools.schemas(agent)
        if (Array.isArray(list)) return list
      } catch {}
    }
    const map = new Map()
    for (const tools of toolsApis(agent)) {
      if (typeof tools?.getAll !== 'function') continue
      try {
        const list = tools.getAll(agent)
        if (Array.isArray(list)) {
          for (const def of list) {
            const schema = schemaFromDefinition(def)
            if (schema) map.set(schema.name, schema)
          }
          break
        }
      } catch {}
    }
    let sawVisible = false
    for (const tools of toolsApis(agent)) {
      if (typeof tools?.visible !== 'function') continue
      try {
        const visible = tools.visible(agent)
        if (visible && typeof visible.keys === 'function') {
          sawVisible = true
          for (const toolName of visible.keys()) {
            if (typeof toolName !== 'string' || !toolName) continue
            if (!map.has(toolName)) map.set(toolName, { name: toolName })
          }
          break
        }
      } catch {}
    }
    if (map.size > 0 || sawVisible) return [...map.values()]
    return globalSchemas()
  }

  function allSchemasForAgent(agent, visible) {
    const map = new Map()
    for (const schema of globalSchemas()) {
      if (schema && typeof schema.name === 'string') map.set(schema.name, schema)
    }
    const info = namesInfoForAgent(agent)
    if (info) {
      for (const toolName of new Set([...info.known, ...info.restrictable])) {
        if (typeof toolName !== 'string' || !toolName || map.has(toolName)) continue
        map.set(toolName, { name: toolName })
      }
    }
    const view = legacyToolView(agent)
    if (view) {
      for (const key of ['knownNames', 'restrictableNames']) {
        const raw = asNameSet(view[key])
        if (!raw) continue
        for (const toolName of raw) {
          if (typeof toolName !== 'string' || !toolName || map.has(toolName)) continue
          map.set(toolName, { name: toolName })
        }
      }
    }
    for (const schema of visible) {
      if (schema && typeof schema.name === 'string') map.set(schema.name, schema)
    }
    return [...map.values()]
  }

  function resolveMode(agent) {
    const sessionId = sessionIdOf(agent)
    const stored = getSessionMode(sessionId, config.defaultMode)
    if (stored && Object.prototype.hasOwnProperty.call(config.modes, stored)) return stored
    return config.defaultMode
  }

  function syncAgent(agent) {
    if (!alive || !agent || typeof agent !== 'object') {
      return { ok: false, mode: config.defaultMode, deny: [], error: 'no agent' }
    }
    if (isSubagent(agent)) {
      releaseAgent(agent)
      return { ok: true, skipped: true, mode: null, deny: [] }
    }
    const mode = resolveMode(agent)
    const restrictable = restrictableToolNames(agent)
    const deny = computeDeny(restrictable, compiled, mode)
    const signature = `${mode}|${deny.join('\u0000')}`
    const held = restrictions.get(agent)
    if (held?.signature === signature) return { ok: true, mode, deny, unchanged: true }
    releaseAgent(agent)
    if (deny.length === 0) {
      restrictions.set(agent, { signature, dispose: null, mode })
      return { ok: true, mode, deny }
    }
    const agentTools = agent.ctx?.tools
    if (typeof agentTools?.restrict !== 'function') {
      log('warn', 'agent.ctx.tools.restrict is unavailable; tool mask skipped')
      return { ok: false, mode, deny, error: 'agent.ctx.tools.restrict is unavailable' }
    }
    try {
      const dispose = agentTools.restrict({ deny })
      restrictions.set(agent, { signature, dispose: typeof dispose === 'function' ? dispose : null, mode })
      return { ok: true, mode, deny }
    } catch (error) {
      if (error?.code === 'INACTIVE_EFFECT') {
        return { ok: false, mode, deny, error: 'session scope is no longer active' }
      }
      // Some hosts validate deny atomically; retry one tool at a time and keep
      // whatever restrictions succeeded so a single bad name cannot break the session.
      const disposers = []
      const failed = []
      for (const toolName of deny) {
        try {
          const dispose = agentTools.restrict({ deny: [toolName] })
          if (typeof dispose === 'function') disposers.push(dispose)
        } catch {
          failed.push(toolName)
        }
      }
      if (disposers.length > 0) {
        restrictions.set(agent, { signature, dispose: disposers, mode })
      }
      if (failed.length > 0) {
        log('warn', `failed to hide ${failed.length} tool(s): ${failed.slice(0, 8).join(', ')}`)
      }
      return {
        ok: failed.length === 0 && disposers.length > 0,
        mode,
        deny,
        failed,
        error: failed.length ? `${failed.length} tool(s) could not be hidden` : undefined,
      }
    }
  }

  function readSessionStats(agent) {
    const result = {
      systemTokens: 0,
      messageTokens: 0,
      tokenByName: new Map(),
      contextWindow: null,
      tokenUsage: null,
      hasProjection: false,
      error: null,
    }
    try {
      const registry = ctx.get?.('sessionProjections')
      if (!registry || typeof registry.snapshot !== 'function' || !agent?.session) return result
      const snapshot = registry.snapshot(agent.session, [
        'contextHeaders', 'contextBreakdown', 'contextPressure', 'tokenUsage',
      ])
      const values = snapshot?.values ?? {}
      const headers = unwrap(values.contextHeaders)?.headers
      if (Array.isArray(headers) && headers.length > 0) {
        const last = headers[headers.length - 1]
        if (Array.isArray(last?.tools)) {
          for (const item of last.tools) {
            if (item && typeof item.name === 'string' && Number.isFinite(item.tokens)) {
              result.tokenByName.set(item.name, item.tokens)
            }
          }
          result.hasProjection = true
        }
      }
      const breakdown = unwrap(values.contextBreakdown)
      const parts = breakdown?.breakdown
      if (parts && typeof parts === 'object') {
        result.systemTokens = Number(parts.systemTokens) || 0
        result.messageTokens = Number(parts.messageTokens) || 0
        if (result.systemTokens || result.messageTokens) result.hasProjection = true
      }
      const pressure = unwrap(values.contextPressure)
      if (pressure && Number.isFinite(pressure.contextWindow)) result.contextWindow = pressure.contextWindow
      const usage = unwrap(values.tokenUsage)
      if (usage?.totals && typeof usage.totals === 'object') {
        const totals = usage.totals
        result.tokenUsage = {
          input: (Number(totals.uncachedInputTokens) || 0) + (Number(totals.cacheReadTokens) || 0),
          output: Number(totals.outputTokens) || 0,
        }
      }
    } catch (error) {
      result.error = error instanceof Error ? error.message : String(error)
    }
    return result
  }

  function collectStats(agent) {
    const mode = resolveMode(agent)
    const visible = visibleSchemas(agent)
    const all = allSchemasForAgent(agent, visible)
    const session = readSessionStats(agent)
    const summary = summarizeTools({
      visibleNames: visible.map((schema) => schema?.name).filter((toolName) => typeof toolName === 'string' && toolName),
      allSchemas: all,
      tokenByName: session.tokenByName,
      config,
      compiled,
    })
    const totalTokens = session.systemTokens + summary.visibleTokens + session.messageTokens
    const fullTotalTokens = session.systemTokens + summary.allTokens + session.messageTokens
    return { mode, summary, session, totalTokens, fullTotalTokens }
  }

  function modeSummaryText(mode) {
    const spec = config.modes[mode]
    const hide = spec?.hide?.length ? spec.hide.join(', ') : 'none'
    return `${mode}${spec?.label && spec.label !== mode ? ` (${spec.label})` : ''} — hides: ${hide}`
  }

  function formatModeList(agent) {
    const mode = resolveMode(agent)
    const lines = ['[Tool Diet]']
    lines.push(`Current mode: ${mode} | default: ${config.defaultMode}`)
    lines.push('Modes:')
    for (const [id, spec] of Object.entries(config.modes)) {
      const marks = []
      if (id === config.defaultMode) marks.push('default')
      if (id === mode) marks.push('current')
      const hide = spec.hide?.length ? spec.hide.join(', ') : 'nothing'
      lines.push(`  ${id}${marks.length ? ` [${marks.join(', ')}]` : ''}: ${spec.label}; hides: ${hide}`)
    }
    lines.push('Usage: /tool-diet <mode> | /tool-diet-check')
    lines.push('State is local to this session in $DSH_HOME/storages/dsh-tool-diet/state.json.')
    return lines.join('\n')
  }

  function formatCheck(agent) {
    const stats = collectStats(agent)
    const { summary, session, mode } = stats
    const lines = ['[Tool Diet] check']
    lines.push(`Mode: ${modeSummaryText(mode)} | default: ${config.defaultMode}`)
    const tokenPrefix = summary.estimated ? '~' : ''
    lines.push(
      `Tools: visible ${summary.visibleCount}/${summary.totalCount} (hidden ${summary.hiddenCount}) | ` +
      `tokens ${tokenPrefix}${formatTokens(summary.visibleTokens)} / ${tokenPrefix}${formatTokens(summary.allTokens)} | ` +
      `saved ${tokenPrefix}${formatTokens(summary.savedTokens)}${summary.estimated ? ' (estimated)' : ' (exact)'}`,
    )
    lines.push('Groups (sorted by tokens):')
    const MAX_GROUPS = 40
    for (const group of summary.groups.slice(0, MAX_GROUPS)) {
      const label = group.label && group.label !== group.id ? ` (${group.label})` : ''
      const prefix = group.exact ? '' : '~'
      lines.push(`  ${group.id}${label}: ${group.count} tools, visible ${group.visibleCount}, ${prefix}${formatTokens(group.tokens)} tok`)
    }
    if (summary.groups.length > MAX_GROUPS) {
      lines.push(`  ... ${summary.groups.length - MAX_GROUPS} more group(s)`)
    }
    lines.push(`Hidden groups: ${summary.hiddenGroups.length ? summary.hiddenGroups.join(', ') : 'none'}`)
    const topTools = summary.tools.slice(0, 5)
    if (topTools.length > 0) {
      lines.push('Top tools by tokens: ' + topTools.map((tool) => `${tool.name} ${tool.exact ? '' : '~'}${formatTokens(tool.tokens)}`).join(', '))
    }
    if (session.hasProjection) {
      lines.push(
        `Context estimate: system ${formatTokens(session.systemTokens)} + tools ${tokenPrefix}${formatTokens(summary.visibleTokens)} + messages ${formatTokens(session.messageTokens)}` +
        ` = ${tokenPrefix}${formatTokens(stats.totalTokens)} tokens` +
        (session.contextWindow ? ` (window ${formatTokens(session.contextWindow)})` : ''),
      )
      lines.push(`Without hiding, current session would be about ${tokenPrefix}${formatTokens(stats.fullTotalTokens)} tokens.`)
    } else {
      lines.push('No context projection yet: send one model request to populate system/message token usage.')
    }
    if (session.tokenUsage) {
      lines.push(`Session usage: input ${formatTokens(session.tokenUsage.input)}, output ${formatTokens(session.tokenUsage.output)}`)
    }
    if (session.error) lines.push(`Projection note: ${session.error}`)
    lines.push('History compression: untouched (DSH handles it). No model request, no network requests, no forced folding.')
    return lines.join('\n')
  }

  let syncTimer = null
  function syncAllAgents() {
    if (!alive) return
    try {
      const registry = ctx.get?.('agents')
      const agents = typeof registry?.list === 'function' ? registry.list() : []
      if (Array.isArray(agents)) {
        for (const agent of agents) {
          try { syncAgent(agent) } catch {}
        }
      }
    } catch {}
  }

  function scheduleSyncAllAgents(delay = 80) {
    if (!alive) return
    if (syncTimer) clearTimeout(syncTimer)
    syncTimer = setTimeout(() => {
      syncTimer = null
      syncAllAgents()
    }, delay)
    if (typeof syncTimer?.unref === 'function') syncTimer.unref()
  }

  function handleAssemblyContext(context) {
    if (!isStepAssembly(context)) return
    const agent = agentOfAssemblyContext(context)
    if (!agent || isSubagent(agent)) return
    syncAgent(agent)
  }

  let disposeVariable = null
  try {
    const systemPrompt = ctx.get?.('systemPrompt')
    if (typeof systemPrompt?.variable === 'function') {
      disposeVariable = systemPrompt.variable('tool_diet_sync', (context) => {
        try { handleAssemblyContext(context) } catch (error) {
          log('warn', `auto sync failed: ${error instanceof Error ? error.message : String(error)}`)
        }
        return ''
      })
    }
  } catch (error) {
    log('warn', `prompt variable hook unavailable: ${error instanceof Error ? error.message : String(error)}`)
  }

  const offs = []
  const on = (event, handler, options) => {
    try {
      const off = ctx.on?.(event, handler, options)
      if (typeof off === 'function') offs.push(off)
      return off
    } catch (error) {
      log('warn', `failed to hook ${event}: ${error instanceof Error ? error.message : String(error)}`)
      return null
    }
  }

  ctx.effect(() => {
    alive = true
    const timer = setTimeout(syncAllAgents, 1200)
    if (typeof timer?.unref === 'function') timer.unref()
    return () => {
      alive = false
      clearTimeout(timer)
      if (syncTimer) clearTimeout(syncTimer)
      for (let i = offs.length - 1; i >= 0; i -= 1) {
        try { offs[i]?.() } catch {}
      }
      offs.length = 0
      try { if (typeof disposeVariable === 'function') disposeVariable() } catch {}
      disposeVariable = null
      releaseAll()
    }
  }, 'dsh-tool-diet: lifecycle')

  on('agent/created', (payload) => {
    try { if (payload?.agent) syncAgent(payload.agent) } catch (error) {
      log('warn', `created sync failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }, { global: true })
  on('agent/status', (payload) => {
    try { if (payload?.status === 'running') syncAgent(payload.agent) } catch (error) {
      log('warn', `status sync failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }, { global: true })
  on('agent/disposed', (payload) => {
    try { releaseAgent(payload?.agent) } catch {}
  }, { global: true })
  on('agent/pre-step', async (payload, next) => {
    try {
      if (payload?.agent) syncAgent(payload.agent)
    } catch (error) {
      log('warn', `pre-step sync failed: ${error instanceof Error ? error.message : String(error)}`)
    }
    return typeof next === 'function' ? next() : undefined
  }, { global: true })
  on('system-prompt/assemble', async (assembly, context, next) => {
    const result = typeof next === 'function' ? await next() : assembly
    try {
      if (!result || !Array.isArray(result.tools) || !isStepAssembly(context)) return result
      const agent = agentOfAssemblyContext(context)
      if (!agent || isSubagent(agent)) return result
      const mode = resolveMode(agent)
      const denied = new Set(syncAgent(agent).deny ?? [])
      if (denied.size === 0) return result
      const tools = result.tools.filter((tool) => {
        const toolName = typeof tool?.name === 'string' ? tool.name : undefined
        return toolName === undefined || toolName === 'run_code' || !denied.has(toolName)
      })
      return tools.length === result.tools.length ? result : { ...result, tools }
    } catch {
      return result
    }
  }, { global: true })
  on('tools/change', () => { scheduleSyncAllAgents(80) }, { global: true })
  syncAllAgents()

  // ---- slash commands (local only; no model request) ----
  function runModeCommand(agent, rawInput, signal) {
    if (signal?.aborted) return { kind: 'error', text: 'Cancelled.' }
    if (isSubagent(agent)) {
      return { kind: 'error', text: 'Subagent sessions are not managed by dsh-tool-diet.' }
    }
    const input = typeof rawInput === 'string' ? rawInput.trim() : ''
    if (!input || ['list', 'status', 'show', 'ls'].includes(input.toLowerCase())) {
      return { kind: 'success', text: formatModeList(agent) }
    }
    let nextMode = Object.prototype.hasOwnProperty.call(config.modes, input) ? input : null
    if (!nextMode) {
      const lower = input.toLowerCase()
      nextMode = Object.keys(config.modes).find((id) => id.toLowerCase() === lower) ?? null
    }
    if (!nextMode) {
      const available = Object.keys(config.modes).join(', ')
      return { kind: 'error', text: `Unknown mode "${input}". Available modes: ${available}` }
    }
    const sessionId = sessionIdOf(agent)
    if (!sessionId) return { kind: 'error', text: 'No current session found; cannot change mode.' }
    try {
      setSessionMode(sessionId, nextMode)
    } catch (error) {
      return { kind: 'error', text: `Failed to save mode: ${error instanceof Error ? error.message : String(error)}` }
    }
    const synced = syncAgent(agent)
    const stats = collectStats(agent)
    const lines = [`Mode set to "${nextMode}" for this session.`]
    if (!synced.ok) lines.push(`Note: ${synced.error ?? 'some tool masks did not apply'}`)
    const prefix = stats.summary.estimated ? '~' : ''
    lines.push(
      `Tools visible ${stats.summary.visibleCount}/${stats.summary.totalCount} (hidden ${stats.summary.hiddenCount}) | ` +
      `tokens ${prefix}${formatTokens(stats.summary.visibleTokens)} / ${prefix}${formatTokens(stats.summary.allTokens)} | ` +
      `saved ${prefix}${formatTokens(stats.summary.savedTokens)}.`,
    )
    lines.push(`Hidden groups: ${stats.summary.hiddenGroups.length ? stats.summary.hiddenGroups.join(', ') : 'none'}.`)
    lines.push('Session mode is persisted locally; switch back with /tool-diet <mode>.')
    return { kind: 'success', text: lines.join('\n') }
  }

  function runCheckCommand(agent, rawInput, signal) {
    if (signal?.aborted) return { kind: 'error', text: 'Cancelled.' }
    if (isSubagent(agent)) {
      return { kind: 'error', text: 'Subagent sessions are not managed by dsh-tool-diet.' }
    }
    if (typeof rawInput === 'string' && rawInput.trim()) {
      return { kind: 'error', text: '/tool-diet-check takes no arguments.' }
    }
    return { kind: 'success', text: formatCheck(agent) }
  }

  try {
    ctx.inject?.(['commands'], (scope) => {
      try {
        const commands = scope?.commands
        if (!commands || typeof commands.register !== 'function') return

        commands.register({
          name: 'tool-diet',
          description: 'Inspect or switch the tool diet mode for this session',
          input: { hint: Object.keys(config.modes).join('|') },
          handler: (args = {}) => {
            try {
              return runModeCommand(args.agent, args.rawInput, args.signal)
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error)
              log('warn', `/tool-diet failed: ${message}`)
              return { kind: 'error', text: `Tool diet command failed; existing state was kept: ${message}` }
            }
          },
        })

        commands.register({
          name: 'tool-diet-check',
          description: 'Show tool groups and token usage for this session (no model request)',
          handler: (args = {}) => {
            try {
              return runCheckCommand(args.agent, args.rawInput, args.signal)
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error)
              log('warn', `/tool-diet-check failed: ${message}`)
              return { kind: 'error', text: `Tool diet check failed: ${message}` }
            }
          },
        })
      } catch (error) {
        log('warn', `command registration unavailable: ${error instanceof Error ? error.message : String(error)}`)
      }
    })
  } catch (error) {
    log('warn', `command inject unavailable: ${error instanceof Error ? error.message : String(error)}`)
  }
}