// Pure rules for grouping tools, resolving modes, and summarising token use.
// No DSH runtime objects are imported here, which keeps the rules easy to test.

export const UNGROUPED = 'ungrouped'
const NAME_ONLY_FALLBACK_TOKENS = 400

export function compileGlob(pattern) {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')
  return new RegExp(`^${escaped}$`)
}

export function compileConfig(config) {
  const groups = (config.groups ?? []).map((group) => ({
    ...group,
    regexes: group.match.map(compileGlob),
  }))
  const modeHides = {}
  for (const [modeId, spec] of Object.entries(config.modes ?? {})) {
    modeHides[modeId] = (spec.hide ?? []).map(compileGlob)
  }
  return { groups, modeHides }
}

export function autoGroupOf(toolName) {
  const parts = String(toolName).split('__')
  if (parts.length >= 3 && parts[0] === 'mcp' && parts[1]) return `mcp:${parts[1]}`
  return null
}

export function groupOfTool(toolName, compiled) {
  for (const group of compiled.groups ?? []) {
    if (group.regexes.some((regex) => regex.test(toolName))) return group.id
  }
  return autoGroupOf(toolName) ?? UNGROUPED
}

function groupLabel(groupId, config) {
  const custom = (config.groups ?? []).find((group) => group.id === groupId)
  return custom?.label ?? groupId
}

function isHiddenGroup(groupId, hideRegexes) {
  // Unknown tools are never hidden implicitly.
  if (groupId === UNGROUPED) return false
  return hideRegexes.some((regex) => regex.test(groupId))
}

export function computeDeny(toolNames, compiled, modeId) {
  const patterns = compiled.modeHides?.[modeId] ?? []
  const out = []
  if (patterns.length === 0) return out
  for (const name of toolNames) {
    if (typeof name !== 'string' || !name || name === 'run_code') continue
    const groupId = groupOfTool(name, compiled)
    if (isHiddenGroup(groupId, patterns)) out.push(name)
  }
  return out
}

export function isToolDenied(toolName, compiled, modeId) {
  const patterns = compiled.modeHides?.[modeId] ?? []
  if (patterns.length === 0) return false
  if (toolName === 'run_code') return false
  return isHiddenGroup(groupOfTool(toolName, compiled), patterns)
}

export function estimateSchemaTokens(schema) {
  if (!schema) return 0
  try {
    return Math.ceil(JSON.stringify(schema).length / 3.5)
  } catch {
    return 0
  }
}

export function summarizeTools({ visibleNames, allSchemas, tokenByName, config, compiled }) {
  const defs = new Map()
  const allNames = []
  const seen = new Set()
  for (const schema of allSchemas ?? []) {
    if (!schema || typeof schema.name !== 'string' || !schema.name || seen.has(schema.name)) continue
    seen.add(schema.name)
    allNames.push(schema.name)
    defs.set(schema.name, schema)
  }
  for (const name of visibleNames ?? []) {
    if (typeof name !== 'string' || !name || seen.has(name)) continue
    seen.add(name)
    allNames.push(name)
    defs.set(name, { name })
  }
  const visibleSet = new Set((visibleNames ?? []).filter((name) => typeof name === 'string' && name))

  const exactValues = []
  if (tokenByName instanceof Map) {
    for (const value of tokenByName.values()) {
      if (typeof value === 'number' && Number.isFinite(value) && value > 0) exactValues.push(value)
    }
  }
  const avgExact = exactValues.length > 0
    ? Math.round(exactValues.reduce((sum, value) => sum + value, 0) / exactValues.length)
    : 0

  function tokenInfo(name) {
    const real = tokenByName instanceof Map ? tokenByName.get(name) : undefined
    if (typeof real === 'number' && Number.isFinite(real)) return { tokens: real, exact: true }
    const schema = defs.get(name)
    let fallback = estimateSchemaTokens(schema)
    const nameOnly = !schema || Object.keys(schema).length <= 1
    if (nameOnly) fallback = Math.max(avgExact || NAME_ONLY_FALLBACK_TOKENS, NAME_ONLY_FALLBACK_TOKENS)
    return { tokens: fallback, exact: false }
  }

  const groups = new Map()
  const toolRows = []
  let allTokens = 0
  let visibleTokens = 0
  let estimated = false
  let visibleCount = 0
  for (const name of allNames) {
    const groupId = groupOfTool(name, compiled)
    const info = tokenInfo(name)
    const isVisible = visibleSet.has(name)
    if (isVisible) {
      visibleCount += 1
      visibleTokens += info.tokens
    }
    if (!info.exact) estimated = true
    allTokens += info.tokens
    toolRows.push({ name, groupId, tokens: info.tokens, exact: info.exact, visible: isVisible })
    let group = groups.get(groupId)
    if (!group) {
      group = {
        id: groupId,
        label: groupLabel(groupId, config),
        count: 0,
        visibleCount: 0,
        hiddenCount: 0,
        tokens: 0,
        exact: true,
      }
      groups.set(groupId, group)
    }
    group.count += 1
    if (isVisible) group.visibleCount += 1
    else group.hiddenCount += 1
    group.tokens += info.tokens
    if (!info.exact) group.exact = false
  }
  const groupList = [...groups.values()].sort((a, b) => b.tokens - a.tokens || a.id.localeCompare(b.id))
  toolRows.sort((a, b) => b.tokens - a.tokens || a.name.localeCompare(b.name))
  return {
    totalCount: allNames.length,
    visibleCount,
    hiddenCount: allNames.length - visibleCount,
    visibleTokens,
    allTokens,
    savedTokens: Math.max(0, allTokens - visibleTokens),
    estimated,
    groups: groupList,
    hiddenGroups: groupList.filter((group) => group.hiddenCount > 0).map((group) => group.id),
    tools: toolRows,
  }
}