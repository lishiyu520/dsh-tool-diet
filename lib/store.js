import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const DEFAULT_MODE = 'full'

export function dshHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
}

export function configFilePath() {
  if (process.env.DSH_TOOL_DIET_CONFIG) return process.env.DSH_TOOL_DIET_CONFIG
  return path.join(dshHome(), 'dsh-tool-diet.json')
}

export function stateStorePath() {
  return path.join(dshHome(), 'storages', 'dsh-tool-diet', 'state.json')
}

function ensureParent(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
}

function readJsonSafe(file, fallback) {
  try {
    if (!fs.existsSync(file)) return fallback
    const raw = fs.readFileSync(file, 'utf8')
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : fallback
  } catch {
    return fallback
  }
}

function atomicWriteText(file, text) {
  ensureParent(file)
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  try {
    fs.writeFileSync(tmp, text, 'utf8')
    try {
      fs.renameSync(tmp, file)
    } catch {
      // Some Windows systems briefly refuse rename-over-existing.
      fs.copyFileSync(tmp, file)
      try { fs.unlinkSync(tmp) } catch {}
    }
  } catch (error) {
    try { fs.unlinkSync(tmp) } catch {}
    throw error
  }
}

function loadStore() {
  const data = readJsonSafe(stateStorePath(), { version: 1, sessions: {} })
  if (!data.sessions || typeof data.sessions !== 'object' || Array.isArray(data.sessions)) data.sessions = {}
  return { version: 1, ...data }
}

export function getSessionMode(sessionId, fallback = DEFAULT_MODE) {
  if (!sessionId) return fallback
  const entry = loadStore().sessions[sessionId]
  if (typeof entry === 'string' && entry) return entry
  if (entry && typeof entry === 'object' && typeof entry.mode === 'string' && entry.mode) return entry.mode
  return fallback
}

export function setSessionMode(sessionId, mode) {
  if (!sessionId) return
  const store = loadStore()
  store.sessions[sessionId] = {
    mode,
    updatedAt: new Date().toISOString(),
  }
  // Keep the local sidecar bounded if a long-lived DSH home accumulates sessions.
  const entries = Object.entries(store.sessions)
  if (entries.length > 500) {
    entries.sort((a, b) => String(b[1]?.updatedAt ?? '').localeCompare(String(a[1]?.updatedAt ?? '')))
    store.sessions = Object.fromEntries(entries.slice(0, 500))
  }
  atomicWriteText(stateStorePath(), JSON.stringify(store, null, 2) + '\n')
}

export function clearSessionMode(sessionId) {
  if (!sessionId) return
  const store = loadStore()
  if (!Object.prototype.hasOwnProperty.call(store.sessions, sessionId)) return
  delete store.sessions[sessionId]
  atomicWriteText(stateStorePath(), JSON.stringify(store, null, 2) + '\n')
}