import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { before, test, type TestContext } from 'node:test'
import { sql } from 'kysely'
import { changeMatter, connect, migrate, mysqlRunStore, type Db, type Session } from '@prism/db'
import {
  memoryRead, modelCircuit, restoreTask, resumeTask, runChat, runTask, taskProtocol,
  type ContextRow, type TaskPorts,
} from '@prism/agent-core'
import { fakeModel } from '@prism/model/fake'
import { opObjectKey, type RecoverableRunStore, type StoreOptions } from '@prism/agent-core/run-store'
import {
  begin, bill, commit, firstMessage, input as createTask, only, op, report, start, startMs, storeContract, target,
} from '@prism/api/testing/store-contract'
import { ask, authority, call, message, options, script, taskReport } from '@prism/api/testing'
import type { RunTables } from '../../../packages/db/src/run/schema.ts'
import { up } from '../../../packages/db/migrations/002.ts'
import { sessionFor } from '../src/session/index.ts'

before(async () => {
  const db = connect()
  try { await migrate(db) } finally { await db.destroy() }
})

// 每个参与者使用自己的池。只在测试连接上设置数据库会话时间，生产接口无法传入时间戳。
async function fixture(t: TestContext, options?: StoreOptions) {
  let ms = startMs
  const teamId = randomUUID()
  const pools = new Set<Db>()
  function pool() {
    const db = connect()
    pools.add(db)
    return db
  }
  t.after(async () => { await Promise.all([...pools].map(db => db.destroy())) })
  const first = pool(), second = pool()
  const { session } = await sessionFor(first)
  const { session: another } = await sessionFor(second)
  async function open(db: Db, binding: Session, matterId: string) {
    const { owner_id } = await db.selectFrom('guest_session').select('owner_id')
      .where('token_hash', '=', binding.tokenHash).executeTakeFirstOrThrow()
    await changeMatter(db, binding, 'open-' + matterId, {
      kind: 'open', matterId, messageId: firstMessage.id, text: firstMessage.text,
    })
    return { userId: owner_id, matterId, topicRevision: 1 }
  }
  const a = await open(first, session, 'same')
  const b = await open(second, another, 'same')
  await open(first, session, 'second')
  function client(db: Db, binding: Session): RecoverableRunStore {
    function withClock<T>(fn: (store: RecoverableRunStore) => Promise<T>) {
      return db.connection().execute(async connection => {
        await sql`set timestamp = ${ms / 1000}`.execute(connection)
        return fn(mysqlRunStore(connection, binding, { ...options, teamId }))
      })
    }
    return {
      revokeLedger: (...args) => withClock(s => s.revokeLedger(...args)),
      chatHistory: (...args) => withClock(s => s.chatHistory(...args)),
      create: (...args) => withClock(s => s.create(...args)),
      get: (...args) => withClock(s => s.get(...args)),
      claim: (...args) => withClock(s => s.claim(...args)),
      renew: (...args) => withClock(s => s.renew(...args)),
      beginAttempt: (...args) => withClock(s => s.beginAttempt(...args)),
      finishAttempt: (...args) => withClock(s => s.finishAttempt(...args)),
      resume: (...args) => withClock(s => s.resume(...args)),
      cancel: (...args) => withClock(s => s.cancel(...args)),
      finish: (...args) => withClock(s => s.finish(...args)),
      expire: (...args) => withClock(s => s.expire(...args)),
      setGrantVersion: (...args) => withClock(s => s.setGrantVersion(...args)),
      unsettled: (...args) => withClock(s => s.unsettled(...args)),
      recoverable: (...args) => withClock(s => s.recoverable(...args)),
    }
  }
  return {
    a, b, first, second, teamId, session, client,
    left: client(first, session), peer: client(second, session), other: client(second, another),
    advance(amount: number) { ms += amount },
    async reply() {
      await changeMatter(second, session, 'reply-cmd', { kind: 'append', matterId: a.matterId, topic: 1,
        expectedVersion: 1, messageId: 'reply', text: '周日' })
    },
    async dailyHolds() {
      const rows = await second.withTables<RunTables>().selectFrom('budget_bucket').select(['reserved', 'pending', 'settled'])
        .where('layer', 'in', ['user', 'team']).where('subject_key', 'in', [teamId, a.userId]).execute()
      return rows.map(b => [b.reserved, b.pending, b.settled])
    },
    async restart() {
      await first.destroy()
      pools.delete(first)
      return client(pool(), session)
    },
    async edit(topic: number) {
      await first.updateTable('matter').set({ topic, version: 2 }).where('owner_id', '=', a.userId)
        .where('matter_id', '=', a.matterId).execute()
    },
  }
}

storeContract('MySQL', fixture)

function response(value:unknown):ReturnType<typeof script> {
  return {events:[{type:'text_delta',text:JSON.stringify(value)},
    {type:'usage',usage:{inputMissTokens:100,inputHitTokens:10,outputTokens:20}},{type:'done',stopReason:'stop'}]}
}

async function loop(t: TestContext) {
  const f = await fixture(t)
  const { a: scope, left: runs } = f
  const clock = {
    now: () => startMs,
    sleep: (_: number, signal: AbortSignal) => new Promise<void>(resolve =>
      signal.addEventListener('abort', () => resolve(), { once: true })),
  }
  const rows: ContextRow[] = [{ ...message(firstMessage.text), ...firstMessage, scope }]
  const access = { ...authority(), grantVersion: 0, scope }
  const ports: TaskPorts = {
    runs, read: memoryRead(rows), authority: () => access, circuit: modelCircuit(clock), clock,
    pricing: { quote: () => ({ version: 'test', period: 'day', miss: 100, hit: 10, output: 200 }) },
    trace: { emit() {} }, model: fakeModel([]),
  }
  const args = { ...options, currentId: firstMessage.id, billing: { provider: 'fake', billingAccountRef: 'test' }, modelId: 'test' }
  return { ...f, ports, rows, access, args }
}

test('任务从 MySQL 暂停、重建连接，用 #8 的新增原话接续，终态可重新交付', async t => {
  const { left, a, reply, restart, ports, rows, access, args } = await loop(t)
  const created = await left.create({ ...createTask(a), protocolHash: taskProtocol(args) })
  const current = await left.claim(target(created), 'owner', 10_000)
  ports.model = fakeModel([script(ask('g2', '你目前更倾向哪条路线，还是没有倾向？'))])
  assert.equal((await runTask(current, ports, args)).status, 'paused')
  const paused = await left.get(a, current.runId)
  ports.runs = await restart()
  await reply()
  access.matterVersion = 2
  args.currentId = 'reply'
  rows.push({ ...message('周日'), id: 'reply', scope: a })
  ports.model = fakeModel([script(taskReport)])
  const done = await resumeTask(target(paused), 'resume', 'next', ports, args)
  assert.equal(done.status, 'done')
  assert.deepEqual(await restoreTask(a, current.runId, ports, args), done)
  const final = await ports.runs.get(a, current.runId)
  assert.equal(final.budget.calls, 2)
  assert.equal(final.budget.money.settled, 282)
  assert.equal(final.budget.money.pending, 0)
  assert.equal(final.matterVersion, 2)
  assert.equal(final.step, 3)
})

test('对话主旁路分别结票，MySQL 终态同事务提交逐字候选和答复，读取新版本再交付', async t => {
  const { left, a, ports, access, args, first } = await loop(t)
  const created = await left.create({ ...createTask(a), profile: { mode: 'chat', funding: 'team' }, plan: [] })
  const current = await left.claim(target(created), 'owner', 10_000)
  ports.runs = { ...left, async finish(...input) {
    const result = await left.finish(...input)
    access.matterVersion = (await left.get(a, current.runId)).matterVersion
    return result
  } }
  const side={boundaries:{corrections:[],refusals:[],reopened:[],stop_asking:false},
    ops:[{op:'add_route',label:'周六',from:{ref:'m1',quote:'周六'}}]}
  ports.modelFor = lane => fakeModel([lane==='body' ?
    script(call('answer',{segments:[{cites:['m1'],text:'收到。'}],next:[]})) : response(side)])
  assert.equal((await runChat(current, ports, {...args,independent:true})).source, 'model')
  const final = await left.get(a, current.runId)
  assert.equal(final.status, 'done')
  assert.equal(final.matterVersion, 2)
  assert.equal(final.budget.calls, 2)
  assert.equal(final.budget.money.settled, 282)
  assert.equal(final.step,2)
  assert.equal((await left.chatHistory(a))[0].checkedMessageIds?.first,1)
  const saved = await first.withTables<RunTables>().selectFrom('op_source').select(['message_id', 'quote'])
    .where('run_id', '=', current.runId).execute()
  assert.deepEqual(saved, [{ message_id: firstMessage.id, quote: '周六' }])
})

test('MySQL 8.4 争抢测试使用两条不同的数据库连接', async t => {
  const { first, second } = await fixture(t)
  const probe = (db: Db) => sql<{ pid: number, version: string }>`select connection_id() pid, version() version`.execute(db)
  const [a, b] = await Promise.all([probe(first), probe(second)])
  assert.match(a.rows[0].version, /^8\.4\./)
  assert.notEqual(a.rows[0].pid, b.rows[0].pid)
})

test('002 重跑保留已有运行、原日三层占用和未结算索引', async t => {
  const { first, left, a } = await fixture(t)
  const run = await start(left, a)
  await left.beginAttempt(begin(run))
  await up(first)
  assert.equal((await left.unsettled(a)).length, 1)
  const rows = await first.withTables<RunTables>().selectFrom('attempt_hold').selectAll().where('run_id', '=', run.runId).execute()
  assert.equal(rows.length, 3)
  assert.ok(rows.every(row => row.reserved === 46_000 && row.original === 46_000))
})

test('三层流水能独立复算每层占用，异值原票分开，实付只记一份', async t => {
  const { first, left, a, advance } = await fixture(t)
  const db = first.withTables<RunTables>()
  const run = await start(left, a)
  const attempt = begin(run)
  await left.beginAttempt(attempt)
  await left.finishAttempt(only(attempt, null))
  advance(6_000)
  const receipt = bill(run.runId)
  await left.finishAttempt(only(attempt, receipt))
  await left.finishAttempt(only(attempt, receipt))
  await left.finishAttempt(only(attempt, { ...receipt, usage: { ...receipt.usage, outputTokens: 2 } }))
  const paid = await db.selectFrom('attempt_receipt').select('paid').where('run_id', '=', run.runId).execute()
  assert.deepEqual(paid, [{ paid: 26_400 }])
  const conflict = await db.selectFrom('attempt_conflict').select('incoming').where('run_id', '=', run.runId).executeTakeFirstOrThrow()
  assert.equal(JSON.parse(conflict.incoming).usage.outputTokens, 2)
  const holds = await db.selectFrom('attempt_hold').selectAll().where('run_id', '=', run.runId).execute()
  const events = await db.selectFrom('budget_event').selectAll().where('run_id', '=', run.runId).execute()
  assert.deepEqual(holds.map(h => h.layer).sort(), ['run', 'team', 'user'])
  for (const h of holds) {
    const { layer, payer, subject_key, period } = h
    const bucket = await db.selectFrom('budget_bucket').selectAll()
      .where(e => e.and({ layer, payer, subject_key, period })).executeTakeFirstOrThrow()
    assert.equal(period, layer === 'run' ? 'all' : '2026-12-15')
    assert.deepEqual([h.original, h.released, h.settled, h.state, bucket.frozen], [46_000, 19_600, 26_400, 'frozen', 1])
    const ledger = events.filter(e => e.layer === layer)
    assert.deepEqual(ledger.map(e => e.kind).sort(), ['freeze', 'pending', 'release', 'reserve', 'settle'])
    for (const field of ['reserved', 'pending', 'settled'] as const) {
      const sum = ledger.reduce((value, row) => value + row[`${field}_delta`], 0)
      assert.equal(sum, h[field])
      assert.equal(sum, bucket[field])
    }
  }
})

test('分别中断预留和效果写入都完整回滚，再投同一回执仅应用获准部分', async t => {
  const { first, left, session, client, a } = await fixture(t)
  const db = first.withTables<RunTables>()
  const run = await start(left, a)
  const attempt = begin(run)
  function failOn(table: 'budget_event' | 'ledger_head') {
    return client(first.withPlugin({
      transformQuery({ node }) {
        if (node.kind === 'InsertQueryNode' && node.into?.table.identifier.name === table) {
          throw new Error('injected interruption')
        }
        return node
      },
      async transformResult({ result }) { return result },
    }), session)
  }
  await assert.rejects(failOn('budget_event').beginAttempt(attempt), /injected interruption/)
  assert.deepEqual(await left.unsettled(a), [])
  assert.deepEqual((await left.get(a, run.runId)).budget, run.budget)
  assert.equal((await left.beginAttempt(attempt)).kind, 'started')
  const reason = {
    ...op, op: 'add_reason', route: 'east-campus',
    effects: [...op.effects, { part: 'assignment', mode: 'confirm' }],
  }
  const input = commit(attempt, bill(run.runId), {
    ...report, actions: [{ kind: 'propose', ops: [reason] }, report.actions[1]],
  })
  await assert.rejects(failOn('ledger_head').finishAttempt(input), /injected interruption/)
  assert.equal((await left.get(a, run.runId)).latest?.state, 'started')
  assert.deepEqual(await db.selectFrom('attempt_receipt').selectAll().where('run_id', '=', run.runId).execute(), [])
  assert.deepEqual(await db.selectFrom('matter_op').selectAll().where('run_id', '=', run.runId).execute(), [])
  assert.equal((await left.finishAttempt(input)).advanced, true)
  assert.equal((await left.finishAttempt(input)).advanced, false)
  const effects = await db.selectFrom('op_effect').select(['part', 'state']).where('run_id', '=', run.runId).orderBy('part').execute()
  assert.deepEqual(effects, [{ part: 'assignment', state: 'pending' }, { part: 'content', state: 'applied' }])
  const revisions = await db.selectFrom('ledger_revision').select('part').where('run_id', '=', run.runId).execute()
  assert.deepEqual(revisions, [{ part: 'content' }])
  const source = await db.selectFrom('op_source').select(['message_id', 'start_offset', 'end_offset', 'quote'])
    .where('run_id', '=', run.runId).execute()
  assert.deepEqual(source, [{ message_id: 'first', start_offset: 4, end_offset: 8, quote: '只有半天' }])
})

test('MySQL 新拒谈经审核入账，本人撤销是幂等事件，不造来源或付费尝试', async t=>{
  const {left,a,ports,access,args,first}=await loop(t)
  const initial=await left.create({...createTask(a),profile:{mode:'chat',funding:'team'},plan:[]})
  const r=await left.claim(target(initial),'owner',20_000)
  ports.runs={...left,async finish(...input){
    const saved=await left.finish(...input)
    access.matterVersion=saved.matterVersion
    return saved
  }}
  const side={boundaries:{corrections:[],refusals:[{topic:'时长',from:{ref:'m1',quote:'只有半天'}}],reopened:[],stop_asking:false},ops:[]}
  const verdict={s:[{i:0,f:0,st:0,sr:'ok',rf:0,rr:'ok',hq:0,hr:'ok'}],q:null,fq:null,ro:[]}
  ports.modelFor=lane=>fakeModel([lane==='body'?script(call('answer',{segments:[{cites:[],text:'已了解。'}],next:[]})):
    response(lane==='side'?side:verdict)])
  const out=await runChat(r,ports,{...args,independent:true})
  assert.equal(out.source,'model')
  const [record]=await left.chatHistory(a)
  const key=opObjectKey(r.runId,101,0,record.ops[0])
  const command={scope:a,requestId:'withdraw',expectedMatterVersion:2,targetObjectKey:key,targetRevision:1,action:'withdraw' as const}
  const result=await left.revokeLedger(command)
  assert.deepEqual(result,{matterVersion:3,revision:2})
  assert.deepEqual(await left.revokeLedger(command),result)
  assert.equal((await left.chatHistory(a))[1].ops[0].op,'revoke_ledger')
  const db=first.withTables<RunTables>()
  const event=await db.selectFrom('run_request').select('run_id').where('owner_id','=',a.userId)
    .where('request_id','=','withdraw').executeTakeFirstOrThrow()
  assert.equal((await left.get(a,event.run_id)).step,2)
  for(const table of ['op_source','run_attempt'] as const){
    assert.deepEqual(await db.selectFrom(table).select('run_id').where('run_id','=',event.run_id).execute(),[])
  }
})
test('MySQL 在创建日账时遭遇死锁，仅重试短事务，不重发模型或重复占用',async t=>{
  const {first,client,session,left,a,dailyHolds}=await fixture(t)
  const r=await start(left,a)
  let count=0
  const injected=client(first.withPlugin({
    transformQuery({node}){
      if(node.kind==='InsertQueryNode'&&node.into?.table.identifier.name==='budget_bucket'&&++count===1)
        throw Object.assign(new Error('retry transaction'),{code:'ER_LOCK_DEADLOCK'})
      return node
    },async transformResult({result}){return result},
  }),session)
  assert.equal((await injected.beginAttempt(begin(r))).kind,'started')
  assert.equal(count,3)
  assert.deepEqual(await dailyHolds(),[[46000,0,0],[46000,0,0]])
  assert.equal((await left.get(a,r.runId)).budget.calls,1)
})
