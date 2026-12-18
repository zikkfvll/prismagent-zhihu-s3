import { randomUUID } from 'node:crypto'
import type { Change, DecisionRef, Fact, Purge } from './types.ts'
import {
  advance, invalidate, matter, noop, refOf, sameMatter, sameRef, type Content, type Erasure, type Tx,
} from './store.ts'
import { check } from './rules.ts'

function depends(f: Fact, roots: Set<string>) {
  return roots.has(f.rootId) || f.dependsOn?.some(root => roots.has(root))
}
// 反向闭包覆盖切片和依赖原话才能成立的补充。独立的显式更正不继承旧文本。
export function closure(facts: Fact[], roots: Set<string>) {
  let size
  do {
    size = roots.size
    for (const f of facts) if (depends(f, roots)) roots.add(f.rootId)
  } while (roots.size !== size)
  return facts.filter(f => roots.has(f.rootId))
}

export function applyErasure(content: Content, entry: Erasure) {
  const removed = new Set(entry.originals)
  const local = new Set(entry.copies)
  content.facts = content.facts.filter(f => !removed.has(f.id))
  for (const f of content.facts) if (local.has(f.id)) f.shared = false
  content.decisions = content.decisions.filter(d => !entry.decisions.some(r => sameRef(r, d)) &&
    !d.factIds.some(id => removed.has(id) || local.has(id)))
}

function erase(tx: Tx, originals: Fact[], copies: Fact[], direct: DecisionRef[]): Change {
  const ids = new Set([...originals, ...copies].map(f => f.id))
  const linked = new Set(tx.state.decisions.filter(d => d.factIds.some(id => ids.has(id))).map(d => d.id))
  // 关联档案里可能还有独立修订，不能靠换一个 revision 找回删掉的旧说明。
  const decisions = tx.state.decisions.filter(d => linked.has(d.id) || direct.some(r => r.id === d.id)).map(refOf)
  const uniqueSources = new Map(originals.map(f => [
    JSON.stringify([f.sourceId, f.sourceVersion]), { id: f.sourceId, version: f.sourceVersion },
  ]))
  const entry: Erasure = {
    id: randomUUID(), scope: matter(tx.scope), version: ++tx.state.version, at: advance(tx),
    originals: originals.map(f => f.id), copies: copies.map(f => f.id), decisions, sources: [...uniqueSources.values()],
  }
  tx.state.erasures.push(entry)
  invalidate(tx, 'delete', [...ids], decisions)
  applyErasure(tx.state, entry)
  return { action: 'DELETE', ids: [...ids, ...new Set(decisions.map(d => d.id))], at: entry.at, consentVersion: entry.version }
}
export function deleteFact(tx: Tx, expected: number, id: string, range: Purge): Change {
  check(range === 'original' || range === 'copies' || range === 'all')
  if (expected !== tx.state.version) return noop(tx, 'stale')
  const target = tx.state.facts.find(f => f.id === id && sameMatter(f.scope, tx.scope))
  if (!target) return noop(tx, 'unavailable')
  const roots = new Set([target.rootId])
  if (range !== 'copies') {
    for (const f of tx.state.facts) if (sameMatter(f.scope, tx.scope) && f.sourceId === target.sourceId &&
      f.sourceVersion === target.sourceVersion && (range === 'all' ||
      (f.exactSpan.start < target.exactSpan.end && target.exactSpan.start < f.exactSpan.end))) roots.add(f.rootId)
  }
  const rows = closure(tx.state.facts, roots)
  return range === 'copies' ? erase(tx, [], rows, []) : erase(tx, rows, [], [])
}
export function deleteDecision(tx: Tx, expected: number, id: string): Change {
  if (expected !== tx.state.version) return noop(tx, 'stale')
  const found = tx.state.decisions.find(d => d.id === id && sameMatter(d.scope, tx.scope))
  if (!found) return noop(tx, 'unavailable')
  return erase(tx, [], [], [refOf(found)])
}
