import { randomUUID } from 'node:crypto'
import type {
  Authority, Change, Decision, DecisionRef, Fact, Invalidation, LedgerRef, Matter, Rights, Scope, Source, Term,
} from './types.ts'
import { denied } from './types.ts'
import { check, instant, validText } from './rules.ts'
import { withdraw, type Profile, type Schema } from './weights.ts'

export type Grant = { scope: Matter, rights: Rights, turn: string, cutoff: number }
export type Erasure = {
  id: string, scope: Matter, version: number, at: number, originals: string[], copies: string[],
  decisions: DecisionRef[], sources: { id: string, version: number }[],
}
export type Content = { facts: Fact[], decisions: Decision[] }
// 授权、失效事件和删除清单独立于可恢复的内容。恢复不能把三者一起回滚。
export type State = Content & {
  version: number, tick: number, grants: Grant[], erasures: Erasure[], outbox: Invalidation[], profiles: Profile[],
}
export const empty = (): State => ({
  version: 0, tick: 0, grants: [], facts: [], decisions: [], erasures: [], outbox: [], profiles: [],
})
export type Binding = { scope: Scope, turn: string, term?: Term, preference?: Schema }
export type Tx = Binding & {
  owner: string, matterVersion: number, now: number, state: State,
  source(id: string): Promise<Source | undefined>
  ledger(ref: LedgerRef): Promise<boolean>
}
export interface Driver {
  transaction<T>(write: boolean, work: (tx: Tx) => T | Promise<T>): Promise<T>
}
export const matter = (s: Matter): Matter => ({ matterId: s.matterId, topic: s.topic })
export const sameMatter = (a: Matter, b: Matter) => a.matterId === b.matterId && a.topic === b.topic
export const sameScope = (a: Scope, b: Scope) => sameMatter(a, b) && a.domain === b.domain && a.purpose === b.purpose
export const refOf = ({ id, revision }: DecisionRef): DecisionRef => ({ id, revision })
export const sameRef = (a: DecisionRef, b: DecisionRef) => a.id === b.id && a.revision === b.revision
export const grantFor = (tx: Tx, scope: Matter) => tx.state.grants.find(g => sameMatter(g.scope, scope))
export function validateBinding({ scope, turn }: Binding) {
  check([scope.matterId, scope.domain, scope.purpose, turn].every(s => validText(s, 64) && s === s.trim()))
  check(Number.isSafeInteger(scope.topic) && scope.topic > 0)
}
export function rights(tx: Tx): Rights {
  const grant = grantFor(tx, tx.scope)
  if (!grant) return { ...denied }
  return grant.turn === tx.turn ? { ...grant.rights } : { ...grant.rights, excerpt: false, cite: false }
}
export function authority(tx: Tx): Authority {
  return { ...tx.scope, owner: tx.owner, matterVersion: tx.matterVersion, consentVersion: tx.state.version, rights: rights(tx) }
}
export function mayRead(tx: Tx, item: Fact | Decision, use: 'cite' | 'recommend') {
  const here = rights(tx)
  const origin = grantFor(tx, item.scope)
  if (!here[use] || !origin?.rights.retain || item.consentVersion < origin.cutoff ||
    item.owner !== tx.owner || item.domain !== tx.scope.domain || item.purpose !== tx.scope.purpose) return false
  if (use === 'recommend' && !origin.rights.recommend) return false
  return sameMatter(tx.scope, item.scope) || (item.shared && origin.rights.recommend)
}
export function advance(tx: Tx) {
  check(instant(tx.now))
  tx.state.tick = Math.max(tx.now, tx.state.tick + 1)
  return tx.state.tick
}
export const noop = (tx: Tx, reason: string): Change => ({
  action: 'NOOP', reason, ids: [], at: tx.state.tick, consentVersion: tx.state.version,
})

export function invalidate(tx: Tx, reason: Invalidation['reason'], factIds: string[], decisions: DecisionRef[]) {
  const { domain, purpose } = tx.scope
  const affected = tx.state.decisions.filter(d => d.factIds.some(id => factIds.includes(id)))
  const refs = [...decisions]
  for (const d of affected) if (!refs.some(r => sameRef(r, d))) refs.push(refOf(d))
  const event: Invalidation = {
    eventId: randomUUID(), owner: tx.owner, domain, purpose, scope: matter(tx.scope),
    consentVersion: tx.state.version, reason, factIds, decisions: refs,
    targets: ['summary', 'vector', 'cache', 'prior', 'task'],
  }
  withdraw(tx.state.profiles, event)
  tx.state.outbox.push(event)
}

export function setRights(tx: Tx, expected: number, input: Rights): Authority {
  check(expected === tx.state.version, 'stale')
  const keys = Object.keys(denied) as (keyof Rights)[]
  check(keys.every(key => typeof input[key] === 'boolean'))
  const next = Object.fromEntries(keys.map(k => [k, input[k]])) as Rights
  const previous = grantFor(tx, tx.scope)
  if (previous && previous.turn === tx.turn && keys.every(k => previous.rights[k] === next[k])) return authority(tx)
  // 换轮后摘录和单次引用已经自然失效。只对当前仍生效的权限判定撤销。
  const active = rights(tx)
  const revoked = previous && keys.some(k => active[k] && !next[k])
  const version = ++tx.state.version
  advance(tx)
  const grant = { scope: matter(tx.scope), rights: next, turn: tx.turn, cutoff: revoked ? version : previous?.cutoff ?? 0 }
  if (previous) Object.assign(previous, grant)
  else tx.state.grants.push(grant)
  if (revoked) {
    const local = (v: Fact | Decision) => sameMatter(tx.scope, v.scope)
    invalidate(tx, 'revoke', tx.state.facts.filter(local).map(f => f.id), tx.state.decisions.filter(local).map(refOf))
  }
  return authority(tx)
}
