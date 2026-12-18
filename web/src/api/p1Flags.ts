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
  }
}

const buildBackend: 'legacy' | 'p1' =
  typeof __PRISM_BACKEND__ !== 'undefined' && __PRISM_BACKEND__ === 'p1' ? 'p1' : 'legacy'

let current: BetaFlags = defaultFlags(buildBackend)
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
  for (const listener of listeners) listener()
  return current
}

export function subscribeBetaFlags(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
