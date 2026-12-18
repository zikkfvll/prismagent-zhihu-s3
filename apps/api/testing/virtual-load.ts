import assert from 'node:assert/strict'
import { Admission, type SlotSample } from '../src/isolation/admission.ts'
import { arrivals, plan, summarize, type Record } from './pressure.ts'

export async function replayRate() {
  const { sameIpVisitors, chatPerVisitor, newSessionsPerIp, retryAttempts } = plan.rate
  const gate = new Admission({ now: () => 0 })
  const ip = '192.0.2.1'
  const denied = async (n: number, run: (i: number) => void | Promise<void>) => {
    let rejected = 0
    for (let i = 0; i < n; i++) {
      try { await run(i) }
      catch (err) { assert.equal((err as { statusCode: number }).statusCode, 429); rejected++ }
    }
    return { rejected, n, rate: rejected / n }
  }
  return {
    campus: await denied(sameIpVisitors * chatPerVisitor, i => gate.command(String(i % sameIpVisitors), ip, 'chat')!()),
    rotation: await denied(newSessionsPerIp, () => gate.session(ip)),
    attempts: await denied(retryAttempts, async i => {
      const release = await gate.reserve({
        scope: { userId: 'visitor', matterId: 'matter', topicRevision: 1 }, runId: String(Math.floor(i/2)),
        step: 1, attempt: i % 2 + 1, profile: { mode: 'chat', funding: 'team' },
        signal: new AbortController().signal,
      })
      release()
    }),
  }
}

// The virtual run isolates the queue itself. Each arrival makes one service
// request. The HTTP benchmark also measures the extra lanes of an actual turn.
export async function virtualLoad(level: number) {
  const { load } = plan
  const next = arrivals()
  let now = 0, blockedAfterGrant = 0
  const cancelled = new Set<number>()
  const sentAfterCancel:number[] = []
  function dispatch(serial:number,finish:()=>void,duration:number) {
    if (cancelled.has(serial)) sentAfterCancel.push(serial)
    events.push({at:now+duration,run:finish})
  }
  const records: Record[] = [], slots: SlotSample[] = []
  const fresh = () => new Admission({ now: () => now, sample: s => slots.push(s) })
  let gate = fresh()
  type Event = { at: number, run: () => void }
  const events: Event[] = []
  const active = new Set<(state: 'restart' | 'cancelled') => void>()
  function worker() {
    if (now >= load.durationMs) return
    const row = next()
    const control = new AbortController()
    const start = now
    let done = false
    let release: (() => void) | undefined
    function end(state: Record['state']) {
      if (done) return
      done = true
      active.delete(end)
      if (state==='cancelled' || state==='restart') cancelled.add(row.serial)
      records.push({ ...row, state, elapsedMs: now - start })
      control.abort()
      release?.()
      events.push({ at: now + (state === 'denied' ? 1000 : 0), run: worker })
    }
    active.add(end)
    gate.reserve({
      scope: { userId: String(row.serial), matterId: 'matter', topicRevision: 1 },
      profile: row.kind === 'chat' ? { mode: 'chat', funding: 'team' } : { mode: 'task', tier: 'quick', funding: 'team' },
      runId: String(row.serial), step: 1, attempt: 1, signal: control.signal,
    }).then(fn => {
      // A slot can be granted synchronously just as the process is stopped.
      // Model admission rechecks its signal before reaching the dispatch port.
      if (control.signal.aborted) { blockedAfterGrant++; return fn() }
      release = fn
      dispatch(row.serial,()=>end('served'),row.duration)
    }, () => end('denied'))
    if (row.kind === 'chat') events.push({ at: now + 8000, run: () => gate.sweep() })
  }
  events.push({ at: load.interruptAtMs, run() {
    const [victim, ...rest] = active
    victim?.('cancelled')
    gate.close()
    rest.forEach(abort => abort('restart'))
    gate = fresh()
  } })
  for (let i = 0; i < level; i++) worker()
  for (;;) {
    await Promise.resolve()
    if (!events.length) break
    events.sort((a,b) => a.at - b.at)
    const { at, run } = events.shift()!
    now = at
    run()
  }
  gate.close()
  assert.equal(active.size, 0)
  return {...summarize(level, records, slots, sentAfterCancel.length),blockedAfterGrant}
}

if (import.meta.main) console.log(JSON.stringify({
  clock: 'virtual', rate: await replayRate(),
  levels: await Promise.all(plan.load.levels.map(virtualLoad)),
}))
