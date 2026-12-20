import fs from 'node:fs'
import { configFilePath } from './store.js'

export const DEFAULT_CONFIG = Object.freeze({
  defaultMode: 'full',
  groups: [],
  modes: Object.freeze({
    full: Object.freeze({ label: 'Full tool surface', hide: Object.freeze([]) }),
  }),
})

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function readConfigFile(file, warn) {
  try {
    if (!fs.existsSync(file)) return null
    const raw = fs.readFileSync(file, 'utf8')
    const parsed = JSON.parse(raw)
    if (!isPlainObject(parsed)) {
      warn(`config file ${file} must contain a JSON object; using defaults`)
      return null
    }
    return parsed
  } catch (error) {
    warn(`could not read config file ${file}: ${error instanceof Error ? error.message : String(error)}`)
    return null
  }
}

function normalizeGroups(raw, warn) {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) {
    warn('"groups" must be an array; ignoring it')
    return []
  }
  const groups = []
  const seen = new Set()
  for (const item of raw) {
    if (!isPlainObject(item) || typeof item.id !== 'string' || !item.id.trim()) {
      warn('ignoring a group without a non-empty string "id"')
      continue
    }
    const id = item.id.trim()
    if (/\s/.test(id)) {
      warn(`ignoring group id "${id}": whitespace is not allowed`)
      continue
    }
    if (id === 'ungrouped' || id.startsWith('mcp:')) {
      warn(`ignoring group id "${id}": ids starting with "mcp:" and the id "ungrouped" are reserved`)
      continue
    }
    if (seen.has(id)) {
      warn(`ignoring duplicate group id "${id}"`)
      continue
    }
    if (!Array.isArray(item.match) || item.match.length === 0 ||
        item.match.some((pattern) => typeof pattern !== 'string' || !pattern.trim())) {
      warn(`ignoring group "${id}": "match" must be a non-empty array of strings`)
      continue
    }
    const label = typeof item.label === 'string' && item.label.trim() ? item.label.trim() : id
    groups.push({
      id,
      label,
      match: item.match.map((pattern) => pattern.trim()),
    })
    seen.add(id)
  }
  return groups
}

function normalizeModes(raw, warn) {
  if (raw === undefined || raw === null) {
    return { full: { label: 'Full tool surface', hide: [] } }
  }
  if (!isPlainObject(raw)) {
    warn('"modes" must be an object; using the default "full" mode')
    return { full: { label: 'Full tool surface', hide: [] } }
  }
  const modes = {}
  for (const [rawId, rawMode] of Object.entries(raw)) {
    const id = rawId.trim()
    if (!id || /\s/.test(id)) {
      warn(`ignoring mode with invalid id "${rawId}"`)
      continue
    }
    if (!isPlainObject(rawMode)) {
      warn(`ignoring mode "${id}": value must be an object`)
      continue
    }
    const hide = []
    if (rawMode.hide !== undefined) {
      if (!Array.isArray(rawMode.hide) || rawMode.hide.some((pattern) => typeof pattern !== 'string' || !pattern.trim())) {
        warn(`ignoring mode "${id}": "hide" must be an array of non-empty strings`)
        continue
      }
      for (const pattern of rawMode.hide) hide.push(pattern.trim())
    }
    const label = typeof rawMode.label === 'string' && rawMode.label.trim() ? rawMode.label.trim() : id
    modes[id] = { label, hide }
  }
  if (!Object.prototype.hasOwnProperty.call(modes, 'full')) {
    modes.full = { label: 'Full tool surface', hide: [] }
  }
  if (Object.keys(modes).length === 0) {
    modes.full = { label: 'Full tool surface', hide: [] }
  }
  return modes
}

/**
 * Load and validate configuration.
 * Precedence: DEFAULT_CONFIG < config file < rawConfig (Cordis row config).
 * Invalid pieces are skipped with warnings; this function never throws.
 */
export function loadConfig(rawConfig = {}) {
  const warnings = []
  const warn = (message) => warnings.push(String(message))
  const fileConfig = readConfigFile(configFilePath(), warn)
  const extra = isPlainObject(rawConfig) ? rawConfig : {}
  const merged = { ...DEFAULT_CONFIG, ...(fileConfig ?? {}), ...extra }

  const groups = normalizeGroups(merged.groups, warn)
  const modes = normalizeModes(merged.modes, warn)
  let defaultMode = typeof merged.defaultMode === 'string' ? merged.defaultMode.trim() : ''
  if (!defaultMode || !Object.prototype.hasOwnProperty.call(modes, defaultMode)) {
    if (defaultMode) warn(`defaultMode "${defaultMode}" is not defined; falling back to "full"`)
    defaultMode = Object.prototype.hasOwnProperty.call(modes, 'full') ? 'full' : Object.keys(modes)[0]
  }
  return {
    config: { defaultMode, groups, modes },
    warnings,
  }
}