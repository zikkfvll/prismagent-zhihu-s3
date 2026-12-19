import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { type TestContext } from 'node:test'
import { sql } from 'kysely'
import { searchLedger } from '@prism/db'
import { fakeProvider, type FakeOptions } from '@prism/search-mcp'
import { sweepSearch } from '../src/adapters/search.ts'
import type { ApiOptions } from '../src/routes/types.ts'
import { barrier, first, fixture, listen, paragraph, scripted } from '../testing/wiring.ts'

process.env.FEATURE_WEB_SEARCH = 'true'

const title = '博物馆周六仅开放月影展厅'
const records = [
  { sourceId:'a',url:'https://news.example.com/a?utm_source=x#1',title,snippet:'公告称周六仅开放月影展厅。',siteName:'示例新闻' },
  { sourceId:'b',url:'https://zhuanlan.zhihu.com/p/1',title:title+'（知乎）',snippet:'有人整理了开放时间。' },
]
const request = { purpose:'search',reason:'是否同意联网搜索这些词？',search:{queries:['博物馆周六'],platforms:['web','zhihu']} }
const second = { ...first,requestId:'second',expectedVersion:1,text:'博物馆周六' }

interface Setup { respond?:FakeOptions['respond'], extra?:Partial<ApiOptions>, offer?:boolean }
async function rig(t:TestContext,setup:Setup = {}) {
  const calls:string[] = []
  let offer = setup.offer ?? true
  const respond:NonNullable<FakeOptions['respond']> = async out => {
    calls.push(JSON.stringify('query' in out.args ? [out.args.query,out.args.site] : out.args))
    return setup.respond?.(out) ?? 'ok'
  }
  const f = await fixture(t,{
    modelFor:({lane}) => lane === 'body' && offer ? scripted(() => ({name:'request_permission',args:{request}})) : undefined,
    webSearch:{ providers:() => [fakeProvider({provider:'deepseek',records,respond})],now:() => Date.now() },
    ...setup.extra,
  })
  const owner = async () => (await sql<{o:string}>`select owner_id o from matter where matter_id=${f.matterId}`.execute(f.server.db)).rows[0].o
  const ledger = () => searchLedger(f.server.db)
  const buckets = async () => {
    const {rows} = await sql<{layer:string,settled:number,pending:number,reserved:number}>`select layer,settled,pending,reserved
      from budget_bucket where subject_key=${await owner()} and layer='user'`.execute(f.server.db)
    return rows[0]
  }
  const ask = async () => { const r = await f.send(first); offer = false; return r }
  return {...f,calls,owner,ledger,buckets,ask,setOffer:(v:boolean) => { offer = v }}
}

test('同意前不外发：只出现带搜索词的授权卡，账本和搜索账都为空',async t => {
  const r = await rig(t)
  const reply = await r.ask()
  assert.equal(reply.reply.name,'request_permission')
  assert.deepEqual(reply.reply.args.search.queries,['博物馆周六'])
  assert.equal(r.calls.length,0)
  const {rows} = await sql`select 1 from search_request where owner_id=${await r.owner()}`.execute(r.server.db)
  assert.equal(rows.length,0)
  // 没有对应授权卡的批准直接拒绝，同样不外发。
  assert.equal((await r.post({...second,searchApproval:'bad'})).status,403)
  assert.equal(r.calls.length,0)
})

test('同意后按批准的词外发：回答引用带标题、链接、站点和抓取时间，账本与日额一致，事件有序',async t => {
  const r = await rig(t)
  const reply = await r.ask()
  const events = await listen(r.root,r.cookie)
  t.after(events.close)
  const answer = await r.send({...second,searchApproval:reply.runId})
  // 批准的词 × （不限站、知乎限站）= 2 次外发，各自只发批准的词。
  assert.deepEqual(r.calls.sort(),[JSON.stringify(['博物馆周六','*']),JSON.stringify(['博物馆周六','zhihu.com'])].sort())
  assert.equal(answer.search.state,'done')
  assert.equal(answer.search.sources.length,2)
  const cited = answer.citations[0]
  assert.equal(cited.local,false)
  assert.ok(cited.origin)
  assert.match(cited.origin.url,/^https:\/\//)
  assert.doesNotMatch(cited.origin.url,/#|utm_/)
  assert.ok(cited.origin.title && cited.origin.site && cited.origin.fetchedAt > 0 && cited.origin.expiresAt > cited.origin.fetchedAt)
  const seen:string[] = []
  for (let i = 0; i < 12 && !seen.includes('search_done'); i++) {
    const e = await events.next()
    if (e.type.startsWith('search_')) seen.push(e.type)
  }
  assert.equal(seen[0],'search_started')
  assert.equal(seen.at(-1),'search_done')
  const row = await r.ledger().get(await r.owner(),second.requestId)
  assert.equal(row?.state,'done')
  assert.equal(row?.queryCount,1)
  assert.equal(row?.paidMicros,10_000)
  assert.equal(row?.pendingMicros,0)
  const attempts = await r.ledger().attempts(await r.owner(),second.requestId)
  assert.deepEqual(attempts.map(a => a.state),['settled','settled'])
  // 钱进的是现有个人日额，不另起账：日额已结 ≥ 搜索花费，没有遗留预留。
  const user = await r.buckets()
  assert.ok(user.settled >= 10_000)
  assert.equal(user.reserved + user.pending,0)
  // 账本不存词原文、标题、链接和片段。
  const dump = JSON.stringify((await sql`select * from search_request`.execute(r.server.db)).rows) +
    JSON.stringify((await sql`select * from search_attempt`.execute(r.server.db)).rows)
  assert.doesNotMatch(dump,/博物馆|example\.com|zhihu\.com|月影/)
})

test('重复请求不重复外发也不重扣：同一请求号重放、同一账本请求号再次进入',async t => {
  const r = await rig(t)
  const reply = await r.ask()
  const approved = {...second,searchApproval:reply.runId}
  await r.send(approved)
  const before = await r.buckets()
  const replayed = await r.send(approved)
  assert.equal(replayed.source,'model')
  assert.equal(replayed.search?.state,'done')
  assert.equal(r.calls.length,2)
  assert.deepEqual(await r.buckets(),before)
  // 账本层：已处理过的请求号再进入，只回读，不派发。
  const {runSearch,searchConfig} = await import('../src/adapters/search.ts')
  const scope = {userId:await r.owner(),matterId:r.matterId,topicRevision:1}
  const again = await runSearch(searchConfig(r.env),{providers:() => [fakeProvider({provider:'deepseek',records})]},r.env,{
    db:r.server.db,session:{tokenHash:'x'},scope,requestId:second.requestId,permissionRunId:reply.runId,queries:['博物馆周六'],
    platforms:['web','zhihu'],funding:'team',signal:new AbortController().signal,publish() {},
  })
  assert.equal(again.view.reason,'replayed')
  assert.equal(again.originals.length,0)
  assert.equal(r.calls.length,2)
  assert.deepEqual(await r.buckets(),before)
  // 同号不同参数视为冲突。
  await assert.rejects(r.ledger().open({ownerId:scope.userId,requestId:second.requestId,matterId:r.matterId,topic:1,
    permissionRunId:reply.runId,grantVersion:1,funding:'team',queries:['别的词'],platforms:['web']}),/conflict/)
})

test('空结果不计费，如实说明没有来源，回答不含网页引用',async t => {
  const r = await rig(t,{respond:() => 'empty'})
  const reply = await r.ask()
  const answer = await r.send({...second,searchApproval:reply.runId})
  assert.equal(answer.search.state,'empty')
  assert.equal(answer.search.sources.length,0)
  assert.ok(answer.search.gaps.length)
  assert.equal(answer.search.paidMicros,0)
  assert.ok(!answer.citations?.some((c:{origin?:unknown}) => c.origin))
  const row = await r.ledger().get(await r.owner(),second.requestId)
  assert.deepEqual([row?.state,row?.paidMicros,row?.pendingMicros],['empty',0,0])
  const user = await r.buckets()
  assert.equal(user.pending + user.reserved,0)
})

test('供应商失败不计费，不造来源',async t => {
  const failed = await rig(t,{respond:() => 'failed'})
  const reply = await failed.ask()
  const answer = await failed.send({...second,searchApproval:reply.runId})
  assert.equal(answer.search.state,'empty')
  assert.equal(answer.search.sources.length,0)
  assert.equal(answer.search.reason,'upstream_failed')
  assert.equal((await failed.ledger().get(await failed.owner(),second.requestId))?.paidMicros,0)
  const user = await failed.buckets()
  assert.equal(user.pending + user.reserved,0)
})

test('超时：费用按最坏留待核，不重发，回答不含网页来源并说明',async t => {
  // 供应商一直不回，每次外发在期限到时中止。
  const r = await rig(t,{respond:() => new Promise(() => {}),extra:{webSearch:{
    providers:() => [fakeProvider({provider:'deepseek',records,respond:() => new Promise(() => {})})],deadlineMs:300,
  }}})
  const reply = await r.ask()
  const answer = await r.send({...second,searchApproval:reply.runId})
  assert.equal(answer.search.state,'empty')
  assert.equal(answer.search.reason,'timeout')
  assert.equal(answer.search.pendingMicros,10_000)
  assert.equal(answer.search.paidMicros,0)
  assert.equal(answer.search.sources.length,0)
  const user = await r.buckets()
  assert.equal(user.pending,10_000)
  assert.deepEqual((await r.ledger().attempts(await r.owner(),second.requestId)).map(a => a.state),['pending','pending'])
})

for (const layer of ['user','team']) test(`超过日限拒绝（${layer === 'user' ? '个人' : '团队'}日额）：额度不够时不外发，说明原因`,async t => {
  const r = await rig(t)
  const reply = await r.ask()
  // 把该层今日额度压到只剩 1000 微元，一次最坏费用 5000 放不下。
  const subject = layer === 'user' ? await r.owner() : 'team'
  const {numAffectedRows} = await sql`update budget_bucket set settled=cap-1000-reserved-pending
    where layer=${layer} and subject_key=${subject} and period=${new Date(Date.now()+8*3_600_000).toISOString().slice(0,10)}`.execute(r.server.db)
  assert.ok(numAffectedRows)
  const answer = await r.send({...second,searchApproval:reply.runId})
  assert.equal(r.calls.length,0)
  assert.equal(answer.search.reason,'budget_exceeded')
  assert.equal(answer.search.state,'empty')
  assert.match(answer.search.gaps.join(''),/额度/)
  assert.equal((await r.ledger().attempts(await r.owner(),second.requestId)).every(a => a.state === 'skipped'),true)
  await sql`update budget_bucket set settled=0 where layer=${layer} and subject_key=${subject}`.execute(r.server.db)
})

test('中途取消：外发中收到取消，不再派发后续的词、不建对话运行、不写用户消息',async t => {
  const gate = barrier()
  const r = await rig(t,{respond:async () => { await gate.wait; return 'ok' as const }})
  const reply = await r.ask()
  const approve = {...second,searchApproval:reply.runId}
  const pending = r.post(approve)
  for (let i = 0; i < 100 && r.calls.length < 2; i++) await new Promise(ok => setTimeout(ok,20))
  assert.equal(r.calls.length,2)
  const cancel = await r.send({kind:'chat_cancel',requestId:'stop',targetRequestId:second.requestId})
  assert.equal(cancel.source,'cancelled')
  gate.open()
  const body = await (await pending).json()
  assert.equal(body.source,'cancelled')
  assert.equal(body.search.state,'cancelled')
  assert.equal(r.calls.length,2)
  const row = await r.ledger().get(await r.owner(),second.requestId)
  assert.equal(row?.state,'cancelled')
  const snap = await r.snapshot()
  assert.equal(snap.version,1)
  assert.equal(snap.messages.length,1)
})

test('撤权：在途结果作废，不再派发，授权版本推进',async t => {
  const gate = barrier()
  const r = await rig(t,{respond:async () => { await gate.wait; return 'ok' as const }})
  const reply = await r.ask()
  const pending = r.post({...second,searchApproval:reply.runId})
  for (let i = 0; i < 100 && r.calls.length < 2; i++) await new Promise(ok => setTimeout(ok,20))
  const revoke = await r.send({kind:'search_revoke',expectedVersion:1})
  assert.ok(revoke)
  gate.open()
  const body = await (await pending).json()
  assert.equal(body.source,'stale')
  assert.notEqual(body.search?.state,'done')
  assert.equal(body.search?.sources?.length ?? 0,0)
  assert.equal(r.calls.length,2)
  assert.equal((await r.ledger().get(await r.owner(),second.requestId))?.state,'revoked')
})

test('重启恢复：在途预留转待核、请求记中断，同号重发不再外发',async t => {
  const gate = barrier()
  const r = await rig(t,{respond:async () => { await gate.wait; return 'ok' as const }})
  const reply = await r.ask()
  const pending = r.post({...second,searchApproval:reply.runId})
  for (let i = 0; i < 100 && r.calls.length < 2; i++) await new Promise(ok => setTimeout(ok,20))
  const owner = await r.owner()
  // 模拟进程在外发途中消失：租约过期、请求停在 running。
  await sql`update agent_run set lease_until=1 where owner_id=${owner} and mode='task'`.execute(r.server.db)
  await sql`update search_request set updated_at=1 where owner_id=${owner}`.execute(r.server.db)
  assert.equal(await sweepSearch(r.server.db),1)
  await r.server.sweep()
  const row = await r.ledger().get(owner,second.requestId)
  assert.deepEqual([row?.state,row?.reason],['failed','interrupted'])
  assert.equal((await r.ledger().attempts(owner,second.requestId)).every(a => a.state === 'pending'),true)
  const held = await r.buckets()
  assert.equal(held.pending,10_000)
  gate.open()
  await pending
  const calls = r.calls.length
  // 同一请求号重来：回读为中断，不重新外发。
  const retry = await (await r.post({...second,searchApproval:reply.runId})).json()
  assert.equal(r.calls.length,calls)
  assert.ok(retry)
})

test('跨用户隔离：他人的批准不能触发搜索，两人同号请求互不影响，各记各的账',async t => {
  const a = await rig(t)
  const replyA = await a.ask()
  const cookieB = await a.session()
  const matterB = randomUUID()
  const rootB = a.base+'/matters/'+matterB
  const postB = (input:object) => fetch(rootB+'/commands',{method:'POST',headers:{cookie:cookieB,'content-type':'application/json'},
    body:JSON.stringify({requestId:randomUUID(),topic:1,...input})})
  // B 先拿 A 的授权卡运行号去批准：B 没有对应的上一轮搜索请求，拒绝，且不外发。
  a.setOffer(true)
  const askB = await (await postB({...first,requestId:'b-first'})).json()
  a.setOffer(false)
  assert.equal(askB.reply.name,'request_permission')
  const stolen = await postB({...second,requestId:'b-steal',searchApproval:replyA.runId})
  assert.equal(stolen.status,403)
  assert.equal(a.calls.length,0)
  // 两人各自批准，用同一个请求号，互不覆盖。
  const bodyA = await a.send({...second,searchApproval:replyA.runId})
  const bodyB = await (await postB({...second,searchApproval:askB.runId})).json()
  assert.equal(bodyA.search.state,'done')
  assert.equal(bodyB.search.state,'done')
  assert.equal(a.calls.length,4)
  const ownerA = await a.owner()
  const ownerB = (await sql<{o:string}>`select owner_id o from matter where matter_id=${matterB}`.execute(a.server.db)).rows[0].o
  assert.notEqual(ownerA,ownerB)
  for (const owner of [ownerA,ownerB]) {
    assert.equal((await a.ledger().get(owner,second.requestId))?.state,'done')
    assert.equal(await a.ledger().recent(owner,0),1)
    assert.equal((await a.ledger().attempts(owner,second.requestId)).length,2)
  }
})

test('名额有限时知乎优先但不独占：网页来源也要进入回答，知乎仍排在每一名的前面',async t => {
  const rows = [
    ...[1,2,3,4].map(n => ({ sourceId:'w'+n,url:`https://site${n}.example.com/p`,title:'博物馆周六网页来源'+n,snippet:'网页片段'+n })),
    ...[1,2,3,4].map(n => ({ sourceId:'z'+n,url:`https://zhuanlan.zhihu.com/p/${n}`,title:'博物馆周六知乎来源'+n,snippet:'知乎片段'+n })),
  ]
  const r = await rig(t,{extra:{webSearch:{providers:() => [fakeProvider({provider:'deepseek',records:rows})],now:() => Date.now(),maxSources:4}}})
  const reply = await r.ask()
  const answer = await r.send({...second,searchApproval:reply.runId})
  const titles = answer.search.sources.map((x:{title:string}) => x.title)
  assert.equal(titles.length,4)
  assert.ok(titles.some((x:string) => x.includes('网页来源')),'有网页来源：'+titles)
  assert.ok(titles.some((x:string) => x.includes('知乎来源')))
  assert.ok(titles[0].includes('知乎来源'),'同名次里知乎在前：'+titles)
})

test('搜索做完的那一轮不再提供任何许可申请：模型只能直接回答，不会再要一次授权，也不会因被拒而交不出回答',async t => {
  const offered:string[][] = []
  const r = await rig(t,{extra:{modelFor:({lane}) => lane === 'body' ? scripted(req => {
    offered.push(req.tools.map(x => x.function.name))
    return req.tools.some(x => x.function.name === 'request_permission') ? {name:'request_permission',args:{request}} : paragraph(req,'已按来源回答。')
  }) : undefined}})
  const reply = await r.send(first)
  assert.equal(reply.reply.name,'request_permission')
  assert.ok(offered[0].includes('request_permission'))
  const before = offered.length
  const answer = await r.send({...second,searchApproval:reply.runId})
  assert.notEqual(answer.reply.name,'request_permission')
  assert.ok(offered.length > before)
  assert.ok(offered.slice(before).every(names => !names.includes('request_permission')),'同意后的轮次不含许可申请：'+JSON.stringify(offered.slice(before)))
})

test('每条来源只留标题加开头一段：很长的搜索摘要不会占满模型的输入额度',async t => {
  const {toOriginal,SOURCE_TEXT_LIMIT} = await import('../src/adapters/search.ts')
  const hit = {provider:'deepseek',sourceId:'x',canonicalKey:'k'.repeat(40),originalUrl:'https://news.example.com/a#1',title:'标题',snippet:'长'.repeat(5000),fetchedAt:1} as never
  const original = toOriginal(hit,'词',1000,1)
  assert.ok(original)
  assert.equal(Array.from(original.text).length,SOURCE_TEXT_LIMIT)
  assert.ok(original.text.startsWith('标题\n长'))
  void t
})

test('搜索词清洗：站点算子、控制字符和过多的词被拒，不外发',async t => {
  const {cleanQueries} = await import('../src/adapters/search.ts')
  assert.deepEqual(cleanQueries(['  博物馆  周六 ','博物馆 周六'],3),['博物馆 周六'])
  assert.equal(cleanQueries(['秋招 site:douyin.com'],3),undefined)
  assert.equal(cleanQueries(['x'],3),undefined)
  assert.equal(cleanQueries(['博物馆\u0000周六'],3),undefined)
  assert.equal(cleanQueries(['甲乙','丙丁','戊己','庚辛'],3),undefined)
  assert.equal(cleanQueries(['甲乙','丙丁','戊己','庚辛','壬癸','子丑'],5),undefined)
  assert.equal(cleanQueries([],3),undefined)
  assert.equal(cleanQueries('x',3),undefined)
  void t
})

test('账本：同请求号只能收尾一次；超时认领把外发中的记录转待核且不重发',async t => {
  const r = await rig(t)
  await r.ask()
  const owner = await r.owner(), ledger = r.ledger()
  const input = {ownerId:owner,requestId:'ledger-1',matterId:r.matterId,topic:1,permissionRunId:'p',grantVersion:1,funding:'team' as const,
    queries:['甲乙'],platforms:['web']}
  assert.equal((await ledger.open(input)).created,true)
  assert.equal((await ledger.open(input)).created,false)
  await ledger.attempt(owner,'ledger-1',{seq:1,provider:'deepseek',platform:'web',queryDigest:'a'.repeat(64),stepNo:201,state:'reserved',
    heldMicros:5000,paidMicros:0,resultCount:0})
  // 太新的请求不认领。
  assert.equal(await ledger.interrupt(Date.now()-60_000),0)
  assert.equal(await ledger.interrupt(Date.now()+60_000),1)
  const row = await ledger.get(owner,'ledger-1')
  assert.deepEqual([row?.state,row?.reason,row?.pendingMicros],['failed','interrupted',5000])
  assert.equal(await ledger.close(owner,'ledger-1','done',{paidMicros:0,pendingMicros:0,sourceCount:0}),false)
  assert.equal((await ledger.get(owner,'ledger-1'))?.state,'failed')
  assert.equal((await ledger.attempts(owner,'ledger-1'))[0].state,'pending')
})

test('网页来源刷新后持久可见，不存网页正文/摘要，撤权后按授权版本失效显示',async t => {
  const r = await rig(t)
  const reply = await r.ask()
  const answer = await r.send({...second,searchApproval:reply.runId})
  assert.equal(answer.search.state,'done')
  const snap = await r.snapshot()
  const persisted = snap.answers.find((a:{requestId:string}) => a.requestId === second.requestId)
  assert.ok(persisted,'刷新后快照应保留带网页来源的回答')
  assert.equal(persisted.search?.state,'done')
  assert.equal(persisted.search?.sources?.length,2)
  assert.ok(persisted.citations[0]?.origin?.url)
  assert.equal(persisted.citations[0]?.origin?.query,'博物馆周六')
  // search_source 只存元数据，不存网页摘要/正文。
  const srcDump = JSON.stringify((await sql`select * from search_source where owner_id=${await r.owner()}`.execute(r.server.db)).rows)
  assert.doesNotMatch(srcDump,/公告称周六仅开放月影展厅|有人整理了开放时间/)
  // 撤权后这些出处按授权版本失效显示，不暴露旧链接和摘录。
  await r.send({kind:'search_revoke',expectedVersion:2})
  const after = await r.snapshot()
  const revoked = after.answers.find((a:{requestId:string}) => a.requestId === second.requestId)
  assert.ok(revoked)
  assert.equal(revoked.search?.state,'revoked')
  assert.equal(revoked.search?.sources?.[0]?.revoked,true)
  assert.equal(revoked.search?.sources?.[0]?.url,'')
  assert.equal(revoked.citations[0]?.origin?.revoked,true)
  assert.equal(revoked.citations[0]?.quote,'')
})
