declare const __PRISM_BACKEND__: string | undefined

export interface BetaFlags {
  backend: 'legacy' | 'p1'
  readonly: boolean
  isolated: boolean
  board: boolean
  reframe: boolean
  routeEdit: boolean
  retract: boolean
  confirmCandidate: boolean
  profile: boolean
  personalApi: boolean
  retrieval: boolean
  decisions: boolean
  labCustom: boolean
  aiExplain: boolean
  /** 收口批次新能力：服务端 FEATURE_* 打开后才出现入口。 */
  memory: boolean
  taskMode: boolean
  webSearch: boolean
}

function defaultFlags(backend: 'legacy' | 'p1'): BetaFlags {
  if (backend === 'legacy') {
    return {
      backend: 'legacy',
      readonly: false,
      isolated: false,
      board: true,
      reframe: true,
      routeEdit: true,
      retract: true,
      confirmCandidate: true,
      profile: true,
      personalApi: true,
      retrieval: true,
      decisions: true,
      labCustom: true,
      aiExplain: true,
      memory: false,
      taskMode: false,
      webSearch: false,
    }
  }
  return {
    backend: 'p1',
    readonly: false,
    isolated: false,
    board: false,
    reframe: false,
    routeEdit: false,
    retract: false,
    confirmCandidate: false,
    profile: false,
    personalApi: false,
    retrieval: false,
    decisions: false,
    labCustom: false,
    aiExplain: false,
    memory: false,
    taskMode: false,
    webSearch: false,
  }
}

export type ServerFeatures = { memory?: boolean; retrieval?: boolean; taskMode?: boolean; decisions?: boolean; webSearch?: boolean }

/** 把 /api/p1/access 或 /api/p1/features 的开关落到前端：剖面生成随决策能力一起开放。 */
export function featureFlags(features: ServerFeatures | undefined): Partial<BetaFlags> {
  const decisions = !!features?.decisions
  return {
    decisions,
    board: decisions,
    memory: !!features?.memory,
    retrieval: !!features?.retrieval,
    taskMode: !!features?.taskMode,
    webSearch: !!features?.webSearch && !!features?.retrieval,
  }
}

const buildBackend: 'legacy' | 'p1' =
  typeof __PRISM_BACKEND__ !== 'undefined' && __PRISM_BACKEND__ === 'p1' ? 'p1' : 'legacy'

let current: BetaFlags = defaultFlags(buildBackend)
// 门禁页已经确认过会话时，适配层不再重复请求 /access（UX-08）。
let sessionConfirmed = false
export function confirmBetaSession(ok = true) { sessionConfirmed = ok }
export function betaSessionConfirmed() { return sessionConfirmed }
const listeners = new Set<() => void>()

export function isP1Backend(): boolean {
  return current.backend === 'p1'
}

export function getBetaFlags(): BetaFlags {
  return current
}

export function updateBetaFlags(patch: Partial<BetaFlags>): BetaFlags {
  const next: BetaFlags = { ...current, ...patch }
  let changed = false
  for (const key of Object.keys(next) as (keyof BetaFlags)[]) {
    if (next[key] !== current[key]) {
      changed = true
      break
    }
  }
  if (!changed) return current
  current = next
  for (const listener of listeners) listener()
  return current
}

export function resetBetaFlags(backend: 'legacy' | 'p1' = buildBackend): BetaFlags {
  current = defaultFlags(backend)
  sessionConfirmed = false
  for (const listener of listeners) listener()
  return current
}

export function subscribeBetaFlags(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
