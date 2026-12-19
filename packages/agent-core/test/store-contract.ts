import assert from 'node:assert/strict'
import { chatRoleLimit, effectiveCallCap, sweepTasks } from '@prism/agent-core'
import { test, type TestContext } from 'node:test'
import type {
  AttemptKey, BeginAttempt, ChatCommit, ChargeReason, FinishAttempt, ModelCall, Receipt, ResolvedSource, RunRecord, RunTarget, Scope, StepUpdate, WriteGuard,
} from '@prism/agent-core/ports'
import { digest, type RecoverableRunStore, type StoreOptions } from '@prism/agent-core/run-store'

export const startMs = Date.parse('2026-12-15T15:59:55Z')
export const firstMessage = { id: 'first', version: 1, text: '📋周六只有半天' }
export const call: ModelCall = {
  provider: 'fake', billingAccountRef: 'team', inputLimit: 13_000, inputTokens: 12_000, maxTokens: 2_500,
  quote: { version: '1', period: 'peak', miss: 200, hit: 4, output: 800 },
}
export const bill = (id?: string, model = call): Receipt => ({
  provider: model.provider, billingAccountRef: model.billingAccountRef,
  ...(id !== undefined && { providerRequestId: id }),
  usage: { inputMissTokens: 3_000, inputHitTokens: 10_000, outputTokens: 2_500 },
})
export const plan: StepUpdate = {
  actions: [{ kind: 'plan', payload: { steps: [{ id: '1', goal: '比较校区', status: 'doing' }], change_reason: '先看距离' } }],
  notes: [{ callId: 'a', text: '计划已更新' }], next: { status: 'running' },
}
export const op = {
  op: 'add_note', text: '只有半天', source: { id: 'first', version: 1, start: 4, end: 8, quote: '只有半天' },
  effects: [{ part: 'content', mode: 'direct' }],
}
export const report: StepUpdate = {
  actions: [{ kind: 'propose', ops: [op] }, { kind: 'report', payload: { summary: '有两条路线', findings: [], open_questions: [] } }],
  notes: [{ callId: 'b', text: '已完成' }], next: { status: 'done' },
}
const pause = {
  action: 'ask_user', payload: { question: '哪天截止？', why: '比较校区', fills: 'deadline', options: [], multi: false },
} as const
const paused: StepUpdate = {
  actions: [{ kind: pause.action, payload: pause.payload }],
  notes: [{ callId: 'p', text: '待回复' }], next: { status: 'paused', pause },
}

export const target = (r: RunRecord): RunTarget => ({ runId: r.runId, scope: r.scope, expectedVersion: r.version })
export const guard = (r: RunRecord): WriteGuard => ({
  ...target(r), owner: r.lease!.owner, generation: r.lease!.generation,
  matterVersion: r.matterVersion, grantVersion: r.grantVersion,
})
export function begin(r: RunRecord, attempt: 1 | 2 = 1, model = call): BeginAttempt {
  const { runId, ...rest } = guard(r)
  return { runId, step: r.step, attempt, guard: rest, call: model }
}
export const key = (r: AttemptKey): AttemptKey => ({ runId: r.runId, step: r.step, attempt: r.attempt })
export const commit = (b: BeginAttempt, receipt: Receipt | null, update = plan): FinishAttempt =>
  ({ ...key(b), guard: b.guard, receipt, kind: 'commit', update })
export const only = (b: AttemptKey, receipt: Receipt | null): FinishAttempt =>
  ({ ...key(b), receipt, kind: 'charge_only', reason: 'reconcile' })
export const input = (scope: Scope, requestId = 'task') => ({
  scope, matterVersion: 1, origin: { kind: 'user', requestId }, grantVersion: 0,
  plan: ['核对条件'], profile: { mode: 'task', tier: 'quick', funding: 'team' },
} as const)
export async function start(store: RecoverableRunStore, scope: Scope, request = 'task', ttl = 60_000) {
  const created = await store.create(input(scope, request))
  return store.claim(target(created), 'worker-a', ttl)
}
export interface Fixture {
  left: RecoverableRunStore
  peer: RecoverableRunStore // 同一访客的另一条连接
  other: RecoverableRunStore // 另一位访客
  a: Scope
  b: Scope
  advance(ms: number): void
  dailyHolds(): Promise<number[][]>
  restart(): Promise<RecoverableRunStore>
  edit(topic: number): Promise<void>
  reply(): Promise<void>
}
type Setup = (t: TestContext, options?: StoreOptions) => Promise<Fixture>

async function chatRun(store:RecoverableRunStore, scope:Scope, id:string, ttl=30_000, matterVersion=1) {
  const created=await store.create({...input(scope,id),matterVersion,profile:{mode:'chat',funding:'team'},plan:[]})
  return store.claim(target(created),'worker',ttl)
}
function lane(r:RunRecord, step=r.step, attempt:1|2=1):BeginAttempt {
  return {...begin(r,attempt,{...call,...chatRoleLimit(step)!,inputTokens:200}),step}
}
const usage = {inputMissTokens:100,inputHitTokens:0,outputTokens:10}
const ticket:Receipt = {...bill(),usage}
const note = {callId:'delivery',text:'done'}
function answerFor(job:AttemptKey,sources:ResolvedSource[]=[]):ChatCommit {
  const payload={text:'完成',cites:sources.map(s=>s.objectKey ?? s.id)}
  return {bodyAttempt:key(job),cursor:{turn:1,checkedMessageIds:{first:1},stopAsking:false},resolvedSources:sources,
    update:{actions:[{kind:'answer',payload}],notes:[],next:{status:'done'}}}
}
async function reserveLane(store:RecoverableRunStore,req:BeginAttempt) {
  const started=await store.beginAttempt(req)
  assert.equal(started.kind,'started')
  return req
}
async function seal(store:RecoverableRunStore,req:BeginAttempt,reason:ChargeReason,stepResult?:string,receipt:Receipt|null=ticket) {
  const result=await store.finishAttempt({...key(req),kind:'charge_only',guard:req.guard,reason,stepResult,receipt})
  assert.equal(result.advanced,false)
  return result.charge
}
async function readStep(store:RecoverableRunStore,r:RunRecord) {
  const job=await reserveLane(store,lane(r))
  const result=await store.finishAttempt(commit(job,ticket,{actions:[{kind:'tool',name:'locate_quote',
    args:{ref:'first',quote:'周六'},callId:'read-'+r.step}],notes:[],next:{status:'running'}}))
  assert.equal(result.advanced,true)
  return result.run!
}

export function storeContract(name: string, setup: Setup) {
  const check = (title: string, fn: (t: TestContext) => Promise<void>) => test(name + ' · ' + title, fn)

  for (const interrupted of [false, true]) check('对话预留后失联，跨日超时转待核，迟到票只结算' +
    (interrupted ? '（回收后再次断线）' : ''), async t => {
    const { left, a, restart, advance, dailyHolds } = await setup(t)
    const created = await left.create({ ...input(a, 'chat'), plan: [], profile: { mode: 'chat', funding: 'team' } })
    const run = await left.claim(target(created), 'chat-worker', interrupted ? 60_000 : 1000)
    const req = begin(run, 1, { ...call, inputTokens: 200, inputLimit: 8000, maxTokens: 2000 })
    assert.equal((await left.beginAttempt(req)).kind, 'started')
    advance(19_999)
    assert.deepEqual(await sweepTasks(left, a), [])
    assert.equal((await left.get(a, run.runId)).budget.money.reserved, 32_000)
    advance(1)
    if (interrupted) await left.expire(target(run))
    const fresh = await restart()
    const swept = await sweepTasks(fresh, a)
    assert.deepEqual(swept.map(x => x.state), interrupted ? [] : ['expired'])
    const ended = await fresh.get(a, run.runId)
    assert.equal(ended.status, 'failed')
    assert.equal(ended.lease, undefined)
    assert.equal(ended.budget.money.reserved, 0)
    assert.equal(ended.budget.money.pending, 32_000)
    assert.deepEqual(await dailyHolds(), [[0, 32_000, 0], [0, 32_000, 0]])
    assert.deepEqual((await fresh.unsettled(a)).map(x => x.state), ['pending'])
    assert.deepEqual(await sweepTasks(fresh, a), [])
    const receipt = { ...bill(run.runId), usage: { inputMissTokens: 100, inputHitTokens: 0, outputTokens: 10 } }
    assert.equal((await fresh.finishAttempt(only(req, receipt))).advanced, false)
    assert.equal((await fresh.finishAttempt(only(req, receipt))).advanced, false)
    const paid = await fresh.get(a, run.runId)
    assert.equal(paid.status, 'failed')
    assert.equal(paid.budget.money.pending, 0)
    assert.equal(paid.budget.money.settled, 280)
    assert.deepEqual(await dailyHolds(), [[0, 0, 280], [0, 0, 280]])
    assert.deepEqual(await fresh.unsettled(a), [])
  })

  check('禁止重试的业务裁定经过断线、补票和转手仍有效', async t => {
    const { left, a, restart, advance } = await setup(t)
    const r = await start(left, a)
    const req = begin(r)
    await left.beginAttempt(req)
    await left.finishAttempt({ ...key(req), kind: 'charge_only', receipt: null, reason: 'failed', retry: 'stop' })
    const db = await restart()
    await db.finishAttempt(only(req, bill()))
    advance(61_000)
    const current = await db.claim(target(r), 'replacement', 10_000)
    assert.equal(current.latest?.retry, 'stop')
    assert.equal(current.latest?.state, 'settled')
    assert.equal((await db.beginAttempt(begin(current, 2))).kind, 'denied')
  })

  check('退避截止时刻按存储端时间记账，重启后同一时刻才允许第二次尝试', async t => {
    const { left, a, restart, advance } = await setup(t)
    const r = await start(left, a)
    const req = begin(r)
    await left.beginAttempt(req)
    await left.finishAttempt({ ...key(req), kind: 'charge_only', receipt: bill(), reason: 'failed',
      retry: { delayMs: 65_000 } })
    const db = await restart()
    advance(64_999)
    const current = await db.claim(target(r), 'replacement', 10_000)
    assert.deepEqual(current.latest?.retry, { atMs: startMs + 65_000 })
    assert.equal((await db.beginAttempt(begin(current, 2))).kind, 'denied')
    advance(1)
    assert.equal((await db.beginAttempt(begin(current, 2))).kind, 'started')
  })

  check('恢复只能消费原暂停之后紧接着新增的同题用户答复，重复唤醒不升代次', async t => {
    const { left, peer, a, reply } = await setup(t)
    const r = await start(left, a)
    const req = begin(r)
    await left.beginAttempt(req)
    const p = (await left.finishAttempt(commit(req, bill(), paused))).run!
    await reply()
    await assert.rejects(left.resume(target(p), 'bad', 'owner', 5000, 'first'))
    const next = await left.resume(target(p), 'continue', 'owner', 5000, 'reply')
    assert.equal(next.matterVersion, 2)
    assert.deepEqual(next.notes, paused.notes)
    assert.equal((await peer.resume(target(p), 'continue', 'owner', 5000, 'reply')).lease?.generation, next.lease?.generation)
    await assert.rejects(peer.resume(target(p), 'continue', 'owner', 5000, 'first'))
  })

  check('换题后可以终止旧任务，不能取回旧内容或错把编辑当作答复', async t => {
    const { left, a, edit } = await setup(t)
    const r = await start(left, a)
    const req = begin(r)
    await left.beginAttempt(req)
    const p = (await left.finishAttempt(commit(req, bill(), paused))).run!
    await edit(2)
    await assert.rejects(left.resume(target(p), 'wake', 'owner', 5000, 'first'))
    const old = await left.expire(target(p))
    assert.deepEqual([old.status, old.notes, old.plan, old.pause], ['failed', [], [], undefined])
  })

  check('运行请求按本人幂等，异参冲突，与活跃指针一起锁定', async t => {
    const { a, left, peer, other } = await setup(t)
    const [one, two] = await Promise.all([left.create(input(a)), peer.create(input(a))])
    assert.equal(one.runId, two.runId)
    await assert.rejects(peer.create({ ...input(a), plan: ['另一个目标'] }))
    await assert.rejects(left.create(input(a, 'second')))
    await assert.rejects(other.get(a, one.runId))
    await assert.rejects(left.get({ ...a, topicRevision: 2 }, one.runId))
    const chat = await left.create({ ...input(a, 'chat'), profile: { mode: 'chat', funding: 'team' }, plan: [] })
    assert.notEqual(chat.runId, one.runId)
    await left.cancel(target(one))
    assert.notEqual((await left.create(input(a, 'second'))).runId, one.runId)
  })

  check('预留、幂等派发、计划与步骤落盘，双收尾只推进一次', async t => {
    const { left, peer, a } = await setup(t)
    const run = await start(left, a)
    const first = begin(run)
    const arrivals = await Promise.all([left.beginAttempt(first), peer.beginAttempt(first)])
    assert.deepEqual(arrivals.map(r => r.kind).sort(), ['replay', 'started'])
    assert.deepEqual(await left.beginAttempt({ ...first, call: { ...call, maxTokens: 10 } }),
      { kind: 'denied', reason: 'conflict' })
    const snapshot = await peer.get(a, run.runId)
    assert.equal(snapshot.budget.calls, 1)
    assert.equal(snapshot.budget.money.reserved, 46_000)
    const results = await Promise.all([left.finishAttempt(commit(first, bill())), peer.finishAttempt(commit(first, bill()))])
    assert.equal(results.filter(r => r.advanced).length, 1)
    const next = await left.get(a, run.runId)
    assert.deepEqual([next.step, next.version, next.latest], [2, run.version + 1, null])
    assert.deepEqual(next.plan, ['比较校区'])
    assert.equal(next.budget.money.settled, 26_400)
    assert.deepEqual(next.notes, plan.notes)
    assert.equal((await left.beginAttempt(first)).kind, 'denied')
    const final = begin(next)
    assert.equal((await left.beginAttempt(final)).kind, 'started')
    assert.ok((await left.finishAttempt(commit(final, bill(), report))).advanced)
    const done = await peer.get(a, run.runId)
    assert.deepEqual([done.status, done.matterVersion, done.budget.actions, done.lease], ['done', 2, 3, undefined])
    assert.deepEqual(done.notes, [...plan.notes, ...report.notes])
    assert.equal((await peer.finishAttempt(commit(final, bill(), report))).advanced, false)
    assert.equal((await left.get(a, run.runId)).matterVersion, 2)
  })

  for (const layer of ['team', 'user'] as const) check('两条独立连接同时争最后一笔' + layer + '日额', async t => {
    const { left, peer, other, a, b } = await setup(t, layer === 'team' ? { teamLimit: 46_000 } : { userLimit: 46_000 })
    const right = layer === 'team' ? other : peer
    const second = layer === 'team' ? b : { ...a, matterId: 'second' }
    const [x, y] = await Promise.all([start(left, a), start(right, second, 'second')])
    const rows = await Promise.all([left.beginAttempt(begin(x)), right.beginAttempt(begin(y))])
    assert.equal(rows.filter(r => r.kind === 'started').length, 1)
    assert.deepEqual(rows.find(r => r.kind === 'denied'), { kind: 'denied', reason: layer })
    const runs = await Promise.all([left.get(a, x.runId), right.get(second, y.runId)])
    assert.deepEqual(runs.map(r => r.budget.calls).sort(), [0, 1])
    assert.deepEqual(runs.map(r => r.budget.money.reserved).sort(), [0, 46_000])
  })

  check('个人自费跳过团队额度，单次运行余额不因跨日而重置', async t => {
    const { left, a, advance } = await setup(t, { teamLimit: 0 })
    const item = await left.create({ ...input(a), profile: { mode: 'task', tier: 'quick', funding: 'personal' } })
    const run = await left.claim(target(item), 'w', 60_000)
    const first = begin(run)
    assert.equal((await left.beginAttempt(first)).kind, 'started')
    const settled = await left.finishAttempt(commit(first, bill()))
    advance(6_000)
    const expensive = begin(settled.run!, 1, { ...call, inputLimit: 130_000 })
    assert.deepEqual(await left.beginAttempt(expensive), { kind: 'denied', reason: 'run' })
  })

  check('迟到票按原日从待核结算一次，跨日用新日账，异值冻结且保留首票', async t => {
    const { left, peer, a, advance } = await setup(t, { userLimit: 46_000 })
    const run = await start(left, a)
    const one = begin(run)
    const begun = await left.beginAttempt(one)
    assert.equal(begun.kind, 'started')
    assert.equal(begun.charge.day, '2026-12-15')
    const missing = await left.finishAttempt(only(one, null))
    assert.equal(missing.charge.state, 'pending')
    assert.deepEqual((await left.get(a, run.runId)).budget.money, { limit: 300_000, settled: 0, pending: 46_000, reserved: 0 })
    assert.deepEqual(await peer.beginAttempt(begin(run, 2)), { kind: 'denied', reason: 'user' })
    advance(6_000)
    const two = await left.beginAttempt(begin(run, 2))
    assert.equal(two.kind, 'started')
    assert.equal(two.charge.day, '2026-12-16')
    const receipt = bill(run.runId)
    const results = await Promise.all([left.finishAttempt(commit(one, receipt, report)), peer.finishAttempt(only(one, receipt))])
    assert.ok(results.every(e => e.charge.state === 'settled' && !e.advanced))
    const check = await left.get(a, run.runId)
    assert.deepEqual(check.budget.money, { limit: 300_000, settled: 26_400, pending: 0, reserved: 46_000 })
    assert.equal(check.latest?.attempt, 2)
    assert.equal(check.matterVersion, 1)
    const conflict = await peer.finishAttempt(only(one, { ...receipt, usage: { ...receipt.usage, outputTokens: 1 } }))
    assert.equal(conflict.charge.state, 'frozen')
    assert.deepEqual(conflict.charge.receipt, receipt)
    assert.ok((await left.get(a, run.runId)).budget.frozen)
  })

  check('过期租约不能续租、派发或提交，双领取只一方成功，新代次也不能冒用旧结果', async t => {
    const { left, peer, a, advance } = await setup(t)
    const run = await start(left, a, 'a', 1_000)
    const first = begin(run)
    await left.beginAttempt(first)
    advance(1_000)
    await assert.rejects(left.renew(guard(run), 30_000))
    await assert.rejects(left.finish(guard(run), 'done', { callId: 'late', text: '不能发布' }))
    assert.equal((await peer.beginAttempt(first)).kind, 'denied')
    assert.deepEqual(await peer.recoverable(a), [target(run)])
    const claims = await Promise.allSettled([left.claim(target(run), 'worker-b', 3_000), peer.claim(target(run), 'worker-c', 3_000)])
    assert.equal(claims.filter(x => x.status === 'fulfilled').length, 1)
    const next = await peer.get(a, run.runId)
    assert.equal(next.lease?.generation, 2)
    const stale = await peer.finishAttempt(commit(begin(next), bill(), report))
    assert.equal(stale.advanced, false)
    assert.equal(stale.charge.state, 'settled')
    const current = await left.get(a, run.runId)
    assert.deepEqual([current.budget.actions, current.step, current.matterVersion], [0, 1, 1])
    assert.equal((await peer.beginAttempt(begin(next, 2))).kind, 'started')
    const newer = await peer.finishAttempt(commit(begin(next, 2), bill(), report))
    assert.equal(newer.advanced, true)
    assert.equal(newer.run?.budget.money.settled, 52_800)
  })

  check('重建连接后能找回 started 和 pending，非本人不能对账或查看', async t => {
    const { left, a, other, b, restart } = await setup(t)
    const run = await start(left, a)
    const first = begin(run)
    await left.beginAttempt(first)
    await assert.rejects(other.finishAttempt(only(first, bill())))
    await assert.rejects(other.unsettled(a))
    assert.deepEqual(await other.unsettled(b), [])
    const fresh = await restart()
    const [unfinished] = await fresh.unsettled(a)
    assert.deepEqual(key(unfinished), key(first))
    assert.equal(unfinished.state, 'started')
    assert.deepEqual((await fresh.get(a, run.runId)).latest, unfinished)
    await fresh.finishAttempt(only(first, null))
    assert.equal((await fresh.unsettled(a))[0].state, 'pending')
    await fresh.finishAttempt(only(first, bill()))
    assert.deepEqual(await fresh.unsettled(a), [])
  })

  check('取消、撤权、事项改版和换题时迟到票只结账', async t => {
    for (const mode of ['cancel', 'grant', 'version', 'topic']) {
      const { left, a, edit } = await setup(t)
      const run = await start(left, a)
      const first = begin(run)
      assert.equal((await left.beginAttempt(first)).kind, 'started')
      if (mode === 'cancel') await left.cancel(target(run))
      if (mode === 'grant') await left.setGrantVersion(a, 0, 1)
      if (mode === 'version' || mode === 'topic') await edit(mode === 'topic' ? 2 : 1)
      const late = await left.finishAttempt(commit(first, bill(), report))
      assert.equal(late.charge.state, 'settled')
      assert.equal(late.advanced, false)
      assert.equal(late.run, undefined)
      if (mode === 'topic') await assert.rejects(left.get(a, run.runId))
      else {
        const updated = await left.get(a, run.runId)
        assert.deepEqual([updated.budget.money.settled, updated.budget.actions, updated.notes.length], [26_400, 0, 0])
      }
    }
  })

  check('请求号由供应商和账号共同划分，真正撞号时只保留第一笔扣款', async t => {
    const { left, a } = await setup(t)
    let run = await start(left, a)
    for (const model of [call, { ...call, provider: 'different' }, { ...call, billingAccountRef: 'second' }]) {
      const input = begin(run, 1, model)
      assert.equal((await left.beginAttempt(input)).kind, 'started')
      const result = await left.finishAttempt(commit(input, bill(run.runId, model)))
      assert.ok(result.advanced)
      run = result.run!
    }
    const duplicate = begin(run)
    await left.beginAttempt(duplicate)
    const result = await left.finishAttempt(commit(duplicate, bill(run.runId)))
    assert.equal(result.charge.state, 'frozen')
    const current = await left.get(a, run.runId)
    assert.equal(current.budget.money.settled, 3 * 26_400)
    assert.equal(current.budget.money.pending, 46_000)
    assert.equal(current.budget.frozen, true)
  })

  check('两位用户同时交回同一供应商票号，跨主体也只能扣一笔', async t => {
    const { left, other, a, b } = await setup(t)
    async function issue(store: RecoverableRunStore, scope: Scope) {
      const record = await store.create({ ...input(scope), profile: { mode: 'task', tier: 'quick', funding: 'personal' } })
      const job = begin(await store.claim(target(record), 'worker', 30_000))
      assert.equal((await store.beginAttempt(job)).kind, 'started')
      return job
    }
    const [one, two] = await Promise.all([issue(left, a), issue(other, b)])
    const receipt = bill(one.runId)
    const results = await Promise.all([left.finishAttempt(commit(one, receipt)), other.finishAttempt(commit(two, receipt))])
    assert.deepEqual(results.map(x => x.charge.state).sort(), ['frozen', 'settled'])
    assert.equal(results.filter(x => x.advanced).length, 1)
    const budgets = await Promise.all([left.get(a, one.runId), other.get(b, two.runId)])
    assert.deepEqual(budgets.map(x => x.budget.money.settled).sort(), [0, 26_400])
    assert.deepEqual(budgets.map(x => x.budget.money.pending).sort(), [0, 46_000])
  })

  check('租约可续期，活动时间含宕机，超时仅结算且可回收', async t => {
    const { left, a, advance, restart } = await setup(t)
    const run = await start(left, a)
    const job = begin(run)
    advance(50_000)
    const renewed = await left.renew(guard(run), 100_000)
    assert.equal(renewed.generation, run.lease!.generation)
    assert.equal(renewed.untilMs, startMs + 150_000)
    advance(11_000)
    assert.equal((await left.beginAttempt(job)).kind, 'started')
    advance(59_000)
    const fresh = await restart()
    assert.deepEqual(await fresh.recoverable(a), [target(run)])
    const result = await fresh.finishAttempt(commit(job, bill(), report))
    assert.deepEqual([result.advanced, result.charge.state], [false, 'settled'])
    const stopped = await fresh.expire(target(run))
    assert.deepEqual([stopped.status, stopped.activeMs, stopped.budget.actions], ['failed', 120_000, 0])
    assert.equal((await fresh.recoverable(a)).length, 0)
  })

  check('对话回执丢失后再补票也不得重发，明确的校验失败才可另试', async t => {
    const { left, a, restart } = await setup(t)
    const model = { ...call, inputTokens: 7_000, inputLimit: 8_000, maxTokens: 2_000 }
    const receipt = { ...bill(), usage: { inputMissTokens: 2_000, inputHitTokens: 4_000, outputTokens: 1_500 } }
    async function chat(store: RecoverableRunStore, requestId: string) {
      const record = await store.create({ ...input(a, requestId), profile: { mode: 'chat', funding: 'team' }, plan: [] })
      return store.claim(target(record), 'worker', 10_000)
    }
    const run = await chat(left, 'missing')
    const job = begin(run, 1, model)
    assert.equal((await left.beginAttempt(job)).kind, 'started')
    await left.finishAttempt(only(job, null))
    assert.equal((await left.beginAttempt(begin(run, 2, model))).kind, 'denied')
    await left.finishAttempt(only(job, receipt))
    const fresh = await restart()
    assert.equal((await fresh.beginAttempt(begin(run, 2, model))).kind, 'denied')
    const retry = await chat(fresh, 'retry')
    const original = begin(retry, 1, model)
    await fresh.beginAttempt(original)
    await fresh.finishAttempt({ ...key(original), receipt, kind: 'charge_only', reason: 'invalid' })
    const second = begin(retry, 2, model)
    assert.equal((await fresh.beginAttempt(second)).kind, 'started')
    const cc = answerFor(second)
    await seal(fresh,second,'body_ready',digest(cc),receipt)
    assert.equal((await fresh.get(a,retry.runId)).budget.calls,2)
    await seal(fresh,await reserveLane(fresh,lane(retry,101)),'side_valid')
    const result = await fresh.finish(guard(retry),'done',note,cc)
    assert.deepEqual([result.status,result.budget.calls],['done',3])
  })

  check('同批保留无引文的待确认假设与真实疑问 ID，拒绝跨提案改写同一槽', async t => {
    const { left, a } = await setup(t)
    const run = await start(left, a)
    const first = begin(run)
    await left.beginAttempt(first)
    const fact = { op: 'set_fact', slot: 'time', value: '半天', source: op.source, effects: op.effects }
    const duplicate = { ...fact, value: '1天' }
    const invalid = await left.finishAttempt(commit(first, bill(), {
      ...report, actions: [{ kind: 'propose', ops: [fact] }, { kind: 'propose', ops: [duplicate] }, report.actions[1]],
    }))
    assert.deepEqual([invalid.charge.state, invalid.advanced], ['settled', false])
    const retry = begin(run, 2)
    await left.beginAttempt(retry)
    const condition = {
      op: 'add_condition', name: '场地', routes: ['east'], values: ['开放', '关闭'],
      effects: [{ part: 'content', mode: 'confirm' }],
    }
    const gap = {
      op: 'resolve_gap', gap: 'slot:time', status: 'resolved', source: op.source, effects: [{ part: 'gap', mode: 'direct' }],
    }
    const valid = await left.finishAttempt(commit(retry, bill(), {
      ...report, actions: [{ kind: 'propose', ops: [condition, fact, gap] }, report.actions[1]],
    }))
    assert.deepEqual([valid.advanced, valid.run?.matterVersion], [true, 2])
  })

  check('暂停停表并保留任务指针，恢复和取消只成功一个', async t => {
    const { left, peer, a, advance } = await setup(t)
    const run = await start(left, a)
    const first = begin(run)
    await left.beginAttempt(first)
    advance(2_000)
    const waiting = (await left.finishAttempt(commit(first, bill(), paused))).run!
    assert.equal(waiting.status, 'paused')
    assert.equal(waiting.activeMs, 2_000)
    assert.equal(waiting.lease, undefined)
    advance(6 * 86_400_000)
    assert.equal((await peer.get(a, run.runId)).activeMs, 2_000)
    await assert.rejects(left.create(input(a, 'blocked')))
    const races = await Promise.allSettled([peer.cancel(target(waiting)), left.resume(target(waiting), 'continue', 'w', 8_000)])
    assert.equal(races.filter(r => r.status === 'fulfilled').length, 1)
  })

  check('恢复命令幂等且增加代次，暂停满七天不可恢复并回收指针', async t => {
    const { left, a, advance } = await setup(t)
    const run = await start(left, a)
    const first = begin(run)
    await left.beginAttempt(first)
    const pausedRun = (await left.finishAttempt(commit(first, bill(), paused))).run!
    advance(1_000)
    const resume = () => left.resume(target(pausedRun), 'user-continue', 'worker-b', 5_000)
    const resumed = await resume()
    assert.equal((await resume()).version, resumed.version)
    assert.equal(resumed.lease?.generation, 2)
    assert.equal(resumed.activeMs, 0)
    const second = begin(resumed)
    await left.beginAttempt(second)
    const again = (await left.finishAttempt(commit(second, bill(), paused))).run!
    advance(7 * 86_400_000)
    await assert.rejects(left.resume(target(again), 'too-late', 'worker-c', 5_000))
    assert.deepEqual(await left.recoverable(a), [target(again)])
    assert.equal((await left.expire(target(again))).status, 'failed')
    await left.create(input(a, 'valid'))
  })

  check('旧授权不再展示历史存档，也不能通过重复创建、续租或下一次预留绕过', async t => {
    const { left, a } = await setup(t)
    const run = await start(left, a)
    const first = begin(run)
    await left.beginAttempt(first)
    const next = (await left.finishAttempt(commit(first, bill()))).run!
    await left.setGrantVersion(a, 0, 1)
    for (const row of [await left.get(a, run.runId), await left.create(input(a))]) {
      assert.deepEqual(row.plan, [])
      assert.deepEqual(row.notes, [])
      assert.equal(row.budget.money.settled, 26_400)
    }
    await assert.rejects(left.renew(guard(next), 10_000))
    assert.deepEqual(await left.beginAttempt(begin(next)), { kind: 'denied', reason: 'permission' })
    const stop = await left.expire(target(next))
    assert.deepEqual([stop.status, stop.notes], ['failed', []])
  })

  check('存档仅接受已知字段，额外推理字段只结费，计量字段不携带密钥', async t => {
    const { left, a } = await setup(t)
    const run = await start(left, a)
    const tagged = { ...call, apiKey: 'private', quote: { ...call.quote, messages: ['private'] } }
    const first = begin(run, 1, tagged)
    const started = await left.beginAttempt(first)
    assert.equal(started.kind, 'started')
    assert.deepEqual(started.charge.call, call)
    const update = { ...plan, notes: [{ callId: 'a', text: '摘要', reasoning_content: 'private' }] }
    const receipt = { ...bill(), raw: 'private' }
    const invalid = await left.finishAttempt(commit(first, receipt, update))
    assert.equal(invalid.advanced, false)
    assert.deepEqual(invalid.charge.receipt, bill())
    assert.doesNotMatch(JSON.stringify(await left.get(a, run.runId)), /private/)
    const second = begin(run, 2)
    await left.beginAttempt(second)
    const malformed = await left.finishAttempt(commit(second, bill(), {
      ...report, actions: [{ kind: 'report', payload: { summary: '小结', findings: [], open_questions: [], reasoning: 'private' } }],
    }))
    assert.deepEqual([malformed.advanced, malformed.charge.state], [false, 'settled'])
  })

  check('无效引文和超额回执都不能推进，已收费的无效批次仍会结算', async t => {
    const { left, a } = await setup(t)
    const run = await start(left, a)
    const first = begin(run)
    await left.beginAttempt(first)
    const invalid = { ...op, source: { ...op.source, start: 1 } }
    const update: StepUpdate = { ...report, actions: [{ kind: 'propose', ops: [op, invalid] }, report.actions[1]] }
    const settled = await left.finishAttempt(commit(first, bill(), update))
    assert.equal(settled.advanced, false)
    assert.equal(settled.charge.state, 'settled')
    const retry = begin(run, 2)
    await left.beginAttempt(retry)
    const receipt = bill()
    receipt.usage.outputTokens++
    assert.equal((await left.finishAttempt(commit(retry, receipt))).charge.state, 'frozen')
    const check = await left.get(a, run.runId)
    assert.deepEqual([check.budget.money.settled, check.budget.money.pending, check.budget.actions, check.matterVersion],
      [26_400, 46_000, 0, 1])
  })

  check('C1 并发预留、按已提交读步扩容，重启后重答与改写各限一次',async t=>{
    const {left,peer,a,dailyHolds,restart}=await setup(t)
    let r=await chatRun(left,a,'caps')
    const [body,side]=await Promise.all([reserveLane(left,lane(r)),reserveLane(peer,lane(r,101))])
    assert.deepEqual(await dailyHolds(),[[44_000,0,0],[44_000,0,0]])
    assert.equal((await left.beginAttempt(lane(r,102))).kind,'denied')
    assert.equal((await peer.beginAttempt(body)).kind,'replay')
    await seal(peer,side,'side_valid')
    const result=await left.finishAttempt(commit(body,ticket,{actions:[{kind:'tool',name:'read_source',args:{ref:'first'},callId:'a'}],
      notes:[],next:{status:'running'}}))
    assert.equal(result.advanced,true)
    r=result.run!
    for(let i=1;i<3;i++) r=await readStep(left,r)
    const main=await reserveLane(left,lane(r))
    await seal(left,main,'body_ready')
    await seal(left,await reserveLane(left,lane(r,102)),'guard_reject')
    const rewrite=await reserveLane(left,lane(r,103))
    await seal(left,rewrite,'rewrite_ready',digest('draft'))
    const fresh=await restart()
    assert.equal((await fresh.beginAttempt(lane(r,r.step,2))).kind,'denied')
    const check=await reserveLane(fresh,lane(r,104)), cc=answerFor(main)
    await seal(fresh,check,'guard_pass',digest([digest('draft'),cc]))
    assert.equal((await fresh.beginAttempt(lane(r,105))).kind,'denied')
    const done=await fresh.finish(guard(r),'done',note,cc)
    assert.deepEqual([done.budget.calls,done.budget.actions,done.step,done.version],[8,4,5,6])
    assert.deepEqual([0,1,2,3,4].map(n=>effectiveCallCap(r.budget.profile,n)),[5,6,7,8,7])
    const other=await chatRun(fresh,a,'shared-extra')
    await seal(fresh,await reserveLane(fresh,lane(other)),'invalid')
    await seal(fresh,await reserveLane(fresh,lane(other,1,2)),'body_ready')
    await seal(peer,await reserveLane(peer,lane(other,102)),'guard_reject')
    assert.equal((await peer.get(a,other.runId)).budget.calls,3)
    await seal(peer,await reserveLane(peer,lane(other,103)),'rewrite_ready',digest('draft'))
    assert.equal((await fresh.beginAttempt(lane(other,1,2))).kind,'replay')
    assert.equal((await peer.beginAttempt(lane(other,103))).kind,'replay')
    await seal(peer,await reserveLane(peer,lane(other,104)),'guard_reject')
    assert.equal((await peer.beginAttempt(lane(other,105))).kind,'denied')
    assert.deepEqual([0,1,2,3,4].map(n=>effectiveCallCap(r.budget.profile,n,true)),[6,7,8,8,7])
    // 读过三步再重答，剩余次数放不下改写加复审，仍拒绝。
    let full=await chatRun(fresh,a,'retry-full')
    await seal(fresh,await reserveLane(fresh,lane(full,101)),'side_valid')
    for(let i=0;i<3;i++) full=await readStep(fresh,full)
    await seal(fresh,await reserveLane(fresh,lane(full)),'invalid')
    await seal(fresh,await reserveLane(fresh,lane(full,full.step,2)),'body_ready')
    await seal(fresh,await reserveLane(fresh,lane(full,102)),'guard_reject')
    assert.deepEqual(await fresh.beginAttempt(lane(full,103)),{kind:'denied',reason:'conflict'})
  })
  check('C2 真实终答位于读步之后，跨代接管和失败尝试不得冒充，终态游标越过 winner',async t=>{
    const {left,peer,a,advance}=await setup(t)
    const r=await chatRun(left,a,'chain')
    await seal(left,await reserveLane(left,lane(r,101)),'side_valid')
    const read=await readStep(left,r), job=await reserveLane(peer,lane(read))
    const cc=answerFor(job)
    await seal(peer,job,'body_ready',digest(cc))
    await assert.rejects(left.finish(guard(read),'done',note,{...cc,bodyAttempt:key(lane(r))}),/conflict/)
    // 即使主路持有完整终稿摘要，已提交过读取时也不能绕过审核。
    await assert.rejects(left.finish(guard(read),'done',note,cc),/conflict/)
    await seal(peer,await reserveLane(peer,lane(read,102)),'guard_pass',digest(cc))
    const final=await left.finish(guard(read),'done',note,cc)
    assert.deepEqual([final.step,final.version,final.latest,final.status],[3,4,null,'done'])
    assert.deepEqual(await peer.get(a,r.runId),final)
    // 补答可以是同一步第二次尝试。重启/并发连接仍须能从持久记录辨认它。
    const retry = await chatRun(left,a,'direct')
    await seal(left,await reserveLane(left,lane(retry,101)),'side_valid')
    await seal(left,await reserveLane(left,lane(retry)),'invalid')
    const direct = await reserveLane(peer,{...lane(retry,1,2),logicalKey:'chat-direct-1'})
    const directReply = answerFor(direct)
    await seal(peer,direct,'body_ready',digest(directReply))
    await assert.rejects(left.finish(guard(retry),'done',note,directReply),/conflict/)
    await seal(peer,await reserveLane(peer,lane(retry,102)),'guard_pass',digest(directReply))
    assert.equal((await left.finish(guard(retry),'done',note,directReply)).status,'done')
    const failed=await chatRun(left,a,'failed')
    await seal(left,await reserveLane(left,lane(failed,101)),'side_valid')
    const first=await reserveLane(left,lane(failed)), forgery=answerFor(first)
    await seal(left,first,'invalid',digest(forgery))
    await assert.rejects(peer.finish(guard(failed),'done',note,forgery),/conflict/)
    const old=await chatRun(left,a,'stolen',100)
    await seal(left,await reserveLane(left,lane(old,101)),'side_valid')
    const body=await reserveLane(left,lane(old)), answer=answerFor(body)
    advance(101)
    const fresh=await peer.claim(target(old),'next',10_000)
    assert.equal((await seal(left,body,'body_ready',digest(answer))).state,'settled')
    await assert.rejects(peer.finish(guard(fresh),'done',note,answer),/conflict/)
    await assert.rejects(left.finish(guard(old),'done',note,answer),/permission/)
  })
  check('C3 漏票封锁，补票只结费，长裁定不能写入 varchar(64)，共享日账冻结阻断终态',async t=>{
    const {left,peer,a,restart}=await setup(t)
    const r=await chatRun(left,a,'late')
    const job=await reserveLane(left,lane(r)), side=await reserveLane(peer,lane(r,101))
    const cc=answerFor(job)
    await seal(left,job,'body_ready',digest(cc))
    assert.equal((await seal(peer,side,'side_valid',undefined,null)).state,'pending')
    assert.equal((await peer.beginAttempt(lane(r,102))).kind,'denied')
    const fresh=await restart()
    await seal(fresh,side,'side_valid')
    await assert.rejects(fresh.finish(guard(r),'done',note,cc),/conflict/)
    assert.equal((await fresh.beginAttempt(lane(r,102))).kind,'denied')
    const ready=await chatRun(fresh,a,'ready'), targetJob=await reserveLane(fresh,lane(ready))
    const answer=answerFor(targetJob)
    await seal(fresh,await reserveLane(fresh,lane(ready,101)),'side_valid')
    await seal(fresh,targetJob,'body_ready',digest(answer))
    const outsider=await chatRun(fresh,a,'other'), sibling=await reserveLane(peer,lane(outsider))
    await seal(peer,sibling,'x'.repeat(82) as ChargeReason)
    assert.equal((await fresh.get(a,outsider.runId)).budget.money.settled,280)
    const conflict=await peer.finishAttempt(only(sibling,{...ticket,usage:{...usage,outputTokens:9}}))
    assert.equal(conflict.charge.state,'frozen')
    await assert.rejects(fresh.finish(guard(ready),'done',note,answer),/permission/)
    assert.equal((await fresh.get(a,ready.runId)).status,'running')
  })
  check('C4 跨日失联对账覆盖主路与旁路，过期对话回收且另一个任务仍 ready',async t=>{
    const {left,a,restart,advance,dailyHolds}=await setup(t)
    const r=await chatRun(left,a,'offline')
    const task=await start(left,a,'task',100)
    const body=await reserveLane(left,lane(r)),side=await reserveLane(left,lane(r,101))
    advance(20_001)
    const fresh=await restart()
    const recovered=await sweepTasks(fresh,a)
    assert.deepEqual(recovered.map(x=>x.state).sort(),['expired','ready'])
    assert.equal(recovered.find(x=>x.state==='ready')!.target.runId,task.runId)
    assert.deepEqual(await dailyHolds(),[[0,44_000,0],[0,44_000,0]])
    await Promise.all([fresh.finishAttempt(only(body,ticket)),fresh.finishAttempt(only(side,ticket))])
    assert.deepEqual(await dailyHolds(),[[0,0,560],[0,0,560]])
    assert.equal((await fresh.get(a,r.runId)).status,'failed')
    assert.deepEqual(await fresh.unsettled(a),[])
  })
  check('C5 换题后双扫幂等，取消与未终止旧预留都可回收，只暴露计量信息',async t=>{
    const {left,peer,other,a,b,edit,dailyHolds}=await setup(t)
    const old=await chatRun(left,a,'old'),lost=await chatRun(left,a,'lost')
    const reqs=[await reserveLane(left,lane(old)),await reserveLane(peer,lane(lost,101))]
    await left.cancel(target(old))
    await edit(2)
    const next={...a,topicRevision:2}
    await assert.rejects(left.unsettled(a),/not_found/)
    await assert.rejects(left.get(a,old.runId),/not_found/)
    await assert.rejects(peer.get(next,old.runId),/not_found/)
    await assert.rejects(left.chatHistory(a),/not_found/)
    assert.deepEqual(await other.unsettled(b),[])
    const items=await left.unsettled(next)
    assert.equal(items.length,2)
    assert.ok(items.every(x=>x.reconcilable && x.state==='started'))
    assert.doesNotMatch(JSON.stringify(items),/quoteText|周六|originalText|notes|scope|generation|plan|stepResult/)
    const sweep=await Promise.all([sweepTasks(left,next),sweepTasks(peer,next)])
    assert.equal(sweep.flat().filter(x=>x.state==='expired').length,1)
    assert.deepEqual(await dailyHolds(),[[0,44_000,0],[0,44_000,0]])
    for(const req of reqs) await peer.finishAttempt(only(req,ticket))
    assert.deepEqual(await dailyHolds(),[[0,0,560],[0,0,560]])
    assert.deepEqual(await left.unsettled(next),[])
    assert.deepEqual(await left.chatHistory(next),[])
  })
  check('C6 不同主体并发创建共享日账，短事务冲突后重试，严守三层额度',async t=>{
    const {left,other,a,b}=await setup(t,{teamLimit:44_000,userLimit:40_000})
    const [one,two]=await Promise.all([chatRun(left,a,'new-a'),chatRun(other,b,'new-b')])
    const results=await Promise.all([left.beginAttempt(lane(one)),other.beginAttempt(lane(two))])
    assert.deepEqual(results.map(x=>x.kind).sort(),['denied','started'])
    assert.deepEqual(results.find(x=>x.kind==='denied'),{kind:'denied',reason:'team'})
    const i=results.findIndex(x=>x.kind==='started')
    const [owner,loser]=i===0?[left,other]:[other,left], [ok,no]=i===0?[one,two]:[two,one]
    assert.deepEqual(await owner.beginAttempt(lane(ok,101)),{kind:'denied',reason:'user'})
    await reserveLane(loser,lane(no,101))
    assert.equal((await owner.get(ok.scope,ok.runId)).budget.money.reserved,32_000)
    assert.equal((await loser.get(no.scope,no.runId)).budget.money.reserved,12_000)
    await Promise.all([owner.finishAttempt(only(lane(ok),ticket)),loser.finishAttempt(only(lane(no,101),ticket))])
    assert.equal((await owner.get(ok.scope,ok.runId)).budget.money.reserved,0)
    assert.equal((await loser.get(no.scope,no.runId)).budget.money.reserved,0)
  })
  check('C7 终答核对本人消息、UTF-16 偏移、版本和账本绑定，跨事项引用拒收',async t=>{
    const {left,a,other}=await setup(t)
    const source=op.source
    for(const [i,bad] of [{...source,version:2},{...source,id:'other-matter-message'},{...source,start:3,end:7},
      {...source,quote:'实际整天'},{...source,objectKey:digest('unknown'),revision:1}].entries()){
      const r=await chatRun(left,a,'invalid-'+i)
      const body=await reserveLane(left,lane(r)), cc=answerFor(body,[bad])
      await seal(left,await reserveLane(left,lane(r,101)),'side_valid')
      await seal(left,body,'body_ready',digest(cc))
      await assert.rejects(left.finish(guard(r),'done',note,cc),/conflict/)
      await assert.rejects(other.finish(guard(r),'done',note,cc),/not_found/)
      assert.equal((await left.get(a,r.runId)).budget.actions,0)
    }
    const r=await chatRun(left,a,'current')
    const body=await reserveLane(left,lane(r)), cc=answerFor(body,[source])
    cc.update.actions=[{kind:'propose',ops:[op]},...cc.update.actions]
    await seal(left,await reserveLane(left,lane(r,101)),'side_valid')
    await seal(left,body,'body_ready',digest(cc))
    assert.equal((await left.finish(guard(r),'done',note,cc)).matterVersion,2)
    const objectKey=digest([r.runId,101,0])
    for(const [n,src] of [{...source,quote:'周六',start:2,end:4},{...source}].entries()){
      const u=await chatRun(left,a,'reference-'+n,20_000,2)
      const j=await reserveLane(left,lane(u)), result=answerFor(j,[{...src,objectKey,revision:1}])
      await seal(left,await reserveLane(left,lane(u,101)),'side_valid')
      await seal(left,j,'body_ready',digest(result))
      if(!n) await assert.rejects(left.finish(guard(u),'done',note,result),/conflict/)
      else assert.equal((await left.finish(guard(u),'done',note,result)).status,'done')
    }
  })
  check('C8 错绑审核、漏报、改写未复验或审后改字均拒收，双审只接受原摘要链',async t=>{
    const {left,peer,a}=await setup(t)
    for(const mode of ['wrong','omit','changed','rewrite','double']){
      const r=await chatRun(left,a,'proof-'+mode),main=await reserveLane(left,lane(r)),cc=answerFor(main)
      await seal(left,await reserveLane(left,lane(r,101)),'side_valid')
      await seal(left,main,'body_ready',digest(cc))
      const check=await reserveLane(left,lane(r,102))
      const prefix=digest([main.runId,'prefix'])
      const reject=mode==='omit'||mode==='rewrite'
      await seal(left,check,reject?'guard_reject':'guard_pass',reject?undefined:mode==='changed'?digest(cc):prefix)
      if(mode==='rewrite') await seal(peer,await reserveLane(peer,lane(r,103)),'rewrite_ready',digest('draft'))
      if(mode==='wrong'||mode==='double')
        await seal(peer,await reserveLane(peer,lane(r,105)),'guard_pass',digest([mode==='wrong'?digest('other'):prefix,cc]))
      if(mode==='changed')cc.update.actions=[{kind:'answer',payload:{cites:[],text:'改字'}}]
      if(mode==='double') assert.equal((await left.finish(guard(r),'done',note,cc)).status,'done')
      else {
        await assert.rejects(left.finish(guard(r),'done',note,cc),/conflict/)
        assert.equal((await peer.get(a,r.runId)).budget.actions,0)
      }
    }
  })
}
