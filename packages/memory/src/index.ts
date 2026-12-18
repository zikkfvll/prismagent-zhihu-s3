import type {
  Change, DecisionInput, DecisionRef, Invalidate, Mark, Purge, Query, Ranker, Rights, Selection, Visible,
} from './types.ts'
import { archive, replay } from './archive.ts'
import { deleteDecision, deleteFact } from './erase.ts'
import { freeze, visible, writeFact } from './facts.ts'
import { check, known, overlaps, sameSlot, sameValue, view } from './rules.ts'
import { candidate, decide, prior, propose } from './preferences.ts'
import type { Tradeoff } from './weights.ts'
import {
  authority, grantFor, mayRead, noop, sameMatter, setRights, type Driver, type Tx,
} from './store.ts'

export * from './types.ts'
export type { Tradeoff, Schema, Proposal, Prior, Weights } from './weights.ts'
export { day } from './rules.ts'
export { createMemoryRanker, type MemoryRanker, type MemoryRankerOptions, type RankMode } from './ranker.ts'
export type { Binding } from './store.ts'
export type Memory = ReturnType<typeof memoryFor>

// 本服务只在可信服务端装配。选择票据保存原始绑定，模型只能在短代号中选择。
export function memoryFor(driver: Driver, notify?: Invalidate) {
  const selections = new WeakMap<Selection, Selection>()
  const read = <T>(work: (tx: Tx) => T | Promise<T>) => driver.transaction(false, work)
  async function flush() {
    if (!notify) return
    for (const event of await read(tx => tx.state.outbox)) {
      // 失败不回滚已提交的撤权。未签收的事件可在重启后重投。
      try { await notify(structuredClone(event)) } catch { return }
      await driver.transaction(true, tx => {
        tx.state.outbox = tx.state.outbox.filter(e => e.eventId !== event.eventId)
      })
    }
  }
  async function change<T>(work: (tx: Tx) => T | Promise<T>) {
    const result = await driver.transaction(true, work)
    await flush()
    return result
  }
  function save(selection: Selection, input: Mark, correction?: readonly string[]): Promise<Change> {
    const token = selections.get(selection)
    const mark = structuredClone(input)
    return change(tx => token ? writeFact(tx, token, mark, correction) : noop(tx, 'invalid-selection'))
  }
  return {
    context: () => read(authority),
    grant(expected: number, rights: Rights) {
      const snapshot = structuredClone(rights)
      return change(tx => setRights(tx, expected, snapshot))
    },
    async select(ids: readonly string[]) {
      const list = [...ids]
      const selection = await read(tx => freeze(tx, list))
      selections.set(selection, structuredClone(selection))
      return selection
    },
    add: (selection: Selection, mark: Mark) => save(selection, mark),
    // 独立的本人确认命令。抽取输入里即使有 confirmed 标记，也没有覆盖权。
    confirmCorrection: (selection: Selection, mark: Mark, replace: readonly string[]) =>
      save(selection, mark, [...replace]),
    visible(query: Query) {
      const q = structuredClone(query)
      return read(tx => visible(tx, q))
    },
    quote(id: string, query: Omit<Query, 'use' | 'selected'>) {
      const q = { ...query, use: 'cite' as const, selected: [id] }
      return read(tx => visible(tx, q)[0] ?? null)
    },
    // 只供本人管理保留的本题原件。展示并不提供引用或召回授权。
    manage: () => read(tx => {
      const grant = grantFor(tx,tx.scope)
      if (!grant?.rights.retain) return []
      const rows = tx.state.facts.filter(f => f.owner === tx.owner && f.domain === tx.scope.domain &&
        f.purpose === tx.scope.purpose && sameMatter(f.scope,tx.scope) && f.consentVersion >= grant.cutoff &&
        known(f,tx.state.tick))
      return rows.map(f=>({...view(f),conflicts:rows.filter(other=>sameSlot(f,other) && overlaps(f,other) &&
        !sameValue(f,other)).map(other=>other.id)}))
    }),
    // 本人可复核时间范围。推荐与引用始终走 visible。
    review: () => read(tx => tx.state.facts.filter(f => sameMatter(f.scope, tx.scope) &&
      mayRead(tx, f, 'cite') && known(f, tx.state.tick)).map(view)),
    async search(text: string, query: Query, rank: Ranker, limit = 3): Promise<Visible[]> {
      check(Number.isSafeInteger(limit) && limit >= 1 && limit <= 3)
      const q = structuredClone(query)
      const before = await read(tx => ({ tick: tx.state.tick, rows: visible(tx, q), version: tx.matterVersion }))
      if (!before.rows.length) return []
      const items = before.rows.map(({ id, subject, slot, value, unit, polarity, exactSpan }) =>
        Object.freeze({ id, subject, slot, value, unit, polarity, quote: exactSpan.quote }))
      const order = [...new Set(await rank(text, Object.freeze(items)))]
      // 不持有连接等待排序。返回后复验整批，拒绝排序器夹带、复制或复活的 ID。
      return read(tx => {
        if (before.tick !== tx.state.tick || before.version !== tx.matterVersion) return []
        const allowed = new Map(visible(tx, q).map(f => [f.id, f]))
        return order.filter(id => allowed.has(id)).slice(0, limit).map(id => allowed.get(id)!)
      })
    },
    record(expected: number, input: DecisionInput, previous?: DecisionRef) {
      const [draft, ref] = structuredClone([input, previous] as const)
      return change(tx => archive(tx, expected, draft, ref))
    },
    replay(ref: DecisionRef, knownAt?: number) {
      const snapshot = { ...ref }
      return read(tx => replay(tx, snapshot, knownAt))
    },
    deleteFact: (expected: number, id: string, range: Purge) => change(tx => deleteFact(tx, expected, id, range)),
    deleteDecision: (expected: number, id: string) => change(tx => deleteDecision(tx, expected, id)),
    proposePreference(expected: number, ref: DecisionRef, input: Tradeoff) {
      const [decision, vote] = structuredClone([ref, input] as const)
      return change(tx => propose(tx, expected, decision, vote))
    },
    pendingPreference: () => change(candidate),
    confirmPreference: (expected: number, id: string, answer: 'approve' | 'skip') =>
      change(tx => decide(tx, expected, id, answer)),
    readDecisionPrior(owner: string, matterVersion: number, domain: string, purpose: string, asOf: number, consentVersion: number) {
      return read(tx => prior(tx, owner, matterVersion, domain, purpose, asOf, consentVersion))
    },
    flush,
  }
}
