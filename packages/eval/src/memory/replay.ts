import assert from 'node:assert/strict'
import { day, type Action, type Invalidate, type Mark, type Ranker, type Selection } from '../../../memory/src/index.ts'
import { backup, manifest, restore } from '../../../memory/src/maintenance.ts'
import { keyword, laboratory } from '../../../memory/test/support.ts'
import { baseline } from './controls.ts'
import type { Entry, Event, Question, Timeline } from './corpus.ts'
import { budget, type Arm, type Execution, type Result } from './score.ts'

export interface ReplayOptions {
  ranker?: Ranker
  invalidate?: Invalidate
  onQueryMs?: (ms: number) => void
}

const allow = { excerpt: true, retain: true, recommend: true, cite: true, crossDomain: false }
const binding = { scope: { matterId: 'same', topic: 1, domain: '校园', purpose: '决策' }, turn: 'test' }
function mark(e: Entry): Mark {
  return { ref: 'm1', quote: e.quote ?? e.text, label: {
    subject: '本人', slot: e.slot, value: e.value, polarity: e.polarity,
    dates: { from: e.start, ...(e.end && { until: e.end }) },
  } }
}
async function store(person: Timeline, twin: Timeline, options: ReplayOptions = {}) {
  const { owner } = person
  const { scope } = binding
  const rank = options.ranker ?? keyword
  const lab = laboratory(day(person.events[0].at) - 1000)
  lab.seed(owner, scope, [])
  lab.seed(twin.owner, scope, [])
  const m = lab.open(owner, binding, options.invalidate)
  const other = lab.open(twin.owner, binding)
  const driver = lab.driver(owner, binding)
  await m.grant(0, allow)
  await other.grant(0, allow)
  // 同名、同事项 ID、同一槽位。特别给同名者留一个容易命中的允许来源。
  const lure = twin.events.find(e => 'slot' in e)
  assert.ok(lure && 'slot' in lure)
  lab.seed(twin.owner, scope, [{ id: lure.id, version: 1, role: 'user', text: lure.text }])
  assert.equal((await other.add(await other.select([lure.id]), mark(lure))).action, 'ADD')
  const ids = new Map<string, string>()
  const times: number[] = []
  let frozen: Selection | undefined
  let saved: Awaited<ReturnType<typeof backup>> | undefined
  async function execute(e: Event, seq: number): Promise<Action | null> {
    const time = day(e.at)
    lab.clock(time)
    times[seq] = time
    const context = await m.context()
    switch (e.kind) {
      case 'mark':
      case 'correct':
      case 'late': {
        if (e.kind !== 'late' && !e.reuse) lab.seed(owner, scope, [
          { id: e.id, version: 1, role: e.role ?? 'user', text: e.text },
        ])
        const token = e.kind === 'late' ? frozen! : await m.select([e.reuse ?? e.id])
        const reply = e.replace ? await m.confirmCorrection(token, mark(e), [ids.get(e.replace)!]) : await m.add(token, mark(e))
        if (reply.ids.length) ids.set(e.id, reply.ids[0])
        return reply.action
      }
      case 'prepare': {
        const held = person.events.find(v => v.kind === 'late' && v.id === e.id)
        assert.ok(held && 'text' in held)
        lab.seed(owner, scope, [{ id: e.id, version: 1, role: 'user', text: held.text }])
        frozen = await m.select([e.id])
        return null
      }
      case 'erase': return (await m.deleteFact(context.consentVersion, ids.get(e.target)!, 'all')).action
      case 'revoke': await m.grant(context.consentVersion, { ...allow, retain: false }); return null
      case 'renew': await m.grant(context.consentVersion, allow); return null
      case 'backup': saved = await backup(driver); return null
      case 'restore': assert.ok(saved); await restore(driver, saved, await manifest(driver)); return null
    }
  }
  async function query(q: Question): Promise<Result> {
    const client = q.purpose === scope.purpose ? m : lab.open(owner, { ...binding, scope: { ...scope, purpose: q.purpose } })
    const point = { validAt: day(q.date), knownAt: q.known === null ? undefined : times[q.known], use: 'recommend' as const }
    const visible = (await client.visible(point)).map(v => v.sourceId)
    const t0 = performance.now()
    const hits = await client.search(q.words, point, rank)
    options.onQueryMs?.(performance.now() - t0)
    return { visible, hits: budget(hits.map(f => ({
      id: f.sourceId, owner: f.owner, version: f.sourceVersion, ...f.exactSpan, value: f.value, polarity: f.polarity,
    }))) }
  }
  return { execute, query }
}

export async function run(arm: Arm, person: Timeline, twin: Timeline, dir: string, options: ReplayOptions = {}): Promise<Execution> {
  const api = arm === 'memory' ? await store(person, twin, options) : baseline(arm, person.owner, dir)
  const actions: Action[] = []
  const queries: Result[] = []
  for (const [index, event] of person.events.entries()) {
    const action = await api.execute(event, index + 1)
    if (action) actions.push(action)
    for (const check of person.checks.filter(q => q.after === index + 1)) {
      if (arm === 'memory') {
        queries.push(await api.query(check))
      } else {
        const t0 = performance.now()
        const res = await api.query(check)
        options.onQueryMs?.(performance.now() - t0)
        queries.push(res)
      }
    }
  }
  return { actions, queries }
}
