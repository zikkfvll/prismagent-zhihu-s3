import { test } from 'node:test'
import { randomUUID } from 'node:crypto'
import assert from 'node:assert/strict'
import { sql } from 'kysely'
import { accounts, blocker, fixture, provider, quick, scenarios } from '../testing/decisions.ts'

for (const x of scenarios) {
  test(x.id+' · S3 独立双路与本人原文，T13-07 逐层审查、停后重启及审核前禁选',async t=>{
    const pair=blocker(), calls:string[]=[], outbound:string[]=[]
    let peak=0,active=0
    const f=await fixture(t,{providers:{
      alpha:provider('alpha',x.web[0],async q=>{
        outbound.push(JSON.stringify(q.args))
        active++
        peak=Math.max(peak,active)
        if ('query' in q.args) { if (active===2) pair.open(); await pair.hold() }
        active--
        return 'ok' as const
      }),
      beta:provider('beta',x.web[1],async q=>{
        outbound.push(JSON.stringify(q.args))
        active++
        peak=Math.max(peak,active)
        if (active===2) pair.open()
        await pair.hold()
        active--
        return 'unknown' as const
      }),
    },beforeExpert:async name=>{calls.push(name)}})
    const m=f.matter()
    const routes=x.config.routes.map(r=>({...r,accepted:false}))
    const initial=await m.init(x,{...x.config,routes,lean:null})
    const run={...quick,purpose:'profile',pauseBeforeReview:true}
    assert.equal((await m.view()).gate.ready,false)
    assert.equal((await m.post(run)).status,409)
    const basis={messageId:initial.requestId,version:1}
    await m.send({kind:'decision_configure',config:{...x.config,basis}})
    assert.equal((await m.view()).gate.ready,true)
    const material=await m.send({kind:'material_add',text:x.material})
    const research={query:x.query,materials:[material],sites:['alpha.example','beta.example'],approved:true}
    const request={...run,requestId:randomUUID(),research}
    const first=await m.send(request)
    assert.equal(first.status,'paused')
    assert.ok(first.sourceTtlMs && first.sourceTtlMs>0 && first.sourceTtlMs<=60000)
    assert.deepEqual(calls,['research','profile'])
    assert.deepEqual([peak,active],[2,0])
    assert.equal(outbound.length,3)
    assert.ok(outbound.every(row=>!row.includes(x.material) && !row.includes(x.text)))
    assert.deepEqual(first.sources?.map(x=>[x.provider,x.status]),[['alpha','original'],['beta','missing'],['personal','original']])
    for (const source of first.sources!.filter(s=>s.status==='original')) {
      const text=source.provider==='personal'?x.material:x.web[0]
      assert.equal(text.slice(source.start,source.end),source.quote)
      assert.equal(source.relation,'uncertain')
    }
    const paused=await m.view()
    assert.ok(paused.gate.progress>=60)
    assert.deepEqual(paused.board?.layers.map(x=>x.kind),['claim','assumption','evidence','blind','variable'])
    assert.equal(paused.board?.layers[0].nodes[0].text,x.text)
    assert.equal(paused.research?.[0].status,'expired')
    assert.equal(paused.research?.[0].quote,undefined)
    assert.equal(paused.research?.[2].quote,first.sources![2].quote)
    assert.equal(paused.task?.budget.pending,5000)
    assert.equal((await accounts(f.db(),paused.task!)).calls,2)
    const variable=paused.board!.layers[4].nodes[0]
    const select={kind:'decision_node',boardId:paused.board!.id,nodeId:variable.id,action:'select'}
    assert.equal(variable.selectable,false)
    assert.equal((await m.post(select)).status,409)
    const {rows}=await sql<{payload:string,notes:string,result:string}>`
      select d.payload,r.notes,p.result from decision_state d join agent_run r using(owner_id,matter_id,topic)
        join run_step p using(run_id) where r.run_id=${first.runId}`.execute(f.db())
    assert.ok(rows.length>=7)
    for (const text of [x.web[0],first.sources![0].quote!,x.material,first.sources![2].quote!]) assert.ok(!JSON.stringify(rows).includes(text))
    await f.restart()
    const replay=await m.send(request)
    assert.equal(replay.sources,undefined)
    assert.equal(replay.sourceTtlMs,undefined)
    const resume={kind:'decision_resume',approved:true,runId:first.runId,runVersion:paused.task!.runVersion}
    assert.equal((await m.send(resume)).status,'partial')
    assert.equal((await m.post(resume)).status,409)
    assert.equal((await m.send(request)).status,'paused')
    const result=await m.view(), board=result.board!
    assert.deepEqual(calls,['research','profile','review'])
    assert.equal((await accounts(f.db(),result.task!)).calls,3)
    assert.equal(result.task!.steps,3)
    assert.equal(result.versions.length,0)
    assert.equal(result.draft,undefined)
    assert.equal(result.references.length,0)
    assert.ok(board.layers.slice(3).flatMap(x=>x.nodes).every(n=>n.review?.verdict==='pass' && n.review.counter && n.review.support))
    await m.send(select)
    await m.send({...select,action:'seen',nodeId:board.layers[3].nodes[0].id})
    assert.equal((await m.view()).board!.layers[3].nodes[0].choice,undefined)
    await m.send({...select,action:'reject',nodeId:board.layers[3].nodes[0].id})
    await m.send({...select,action:'accept',nodeId:board.layers[3].nodes[1].id})
    await m.send({...select,action:'supplement',nodeId:board.layers[1].nodes[0].id,text:x.revision})
    const updated=(await m.view()).board!
    assert.deepEqual(updated.layers[3].nodes.map(x=>x.choice),['reject','accept'])
    assert.equal(updated.layers[1].nodes[0].supplement,x.revision)
    assert.equal(updated.layers[4].nodes[0].selectable,false)
    assert.equal(updated.layers[4].nodes[0].selected,undefined)
    await m.send({kind:'material_revoke',id:material.id})
    const after=await m.view()
    assert.equal(after.board,undefined)
    assert.equal(after.research,undefined)
    assert.equal((await m.post(select)).status,409)
  })
}

test('撤回材料后另批独立核查不能复活旧剖面，纯问答剖面不受无关授权影响',async t=>{
  const x=scenarios[0], f=await fixture(t), m=f.matter()
  await m.init(x)
  const add=()=>m.send({kind:'material_add',text:x.material})
  const revoke=(id:string)=>m.send({kind:'material_revoke',id})
  const first=await add()
  const body={query:x.query,materials:[first],sites:[],approved:true}
  await m.send({...quick,purpose:'profile',research:body})
  assert.ok((await m.view()).board)
  await revoke(first.id!)
  assert.equal((await m.view()).board,undefined)
  const second=await add()
  await m.send({...quick,purpose:'research',research:{...body,materials:[second]}})
  assert.equal((await m.view()).board,undefined)
  assert.ok((await m.view()).research?.[0].quote)
  await f.restart()
  await m.send({...quick,purpose:'profile'})
  const pure=(await m.view()).board!
  assert.ok(pure)
  await revoke(second.id!)
  assert.equal((await m.view()).research,undefined)
  assert.deepEqual((await m.view()).board,pure)
  const variable=pure.layers[4].nodes[0]
  await m.send({kind:'decision_node',boardId:pure.id,nodeId:variable.id,action:'select'})
  assert.ok((await m.view()).board!.layers[4].nodes[0].selected)
})

test('暂停与反方审查中可标已阅，驳回主张后级联撤下选用，旧依据不猜归属',async t=>{
  const hold=blocker()
  const f=await fixture(t,{async beforeExpert(role){if (role==='review') await hold.hold()}})
  const m=f.matter()
  await m.init(scenarios[0])
  await m.send({...quick,purpose:'profile',pauseBeforeReview:true})
  const {board,task}=await m.view()
  assert.ok(board && task)
  const [claim,premise,,,variables]=board.layers
  const node=(nodeId:string,action:string)=>({kind:'decision_node',action,nodeId,boardId:board.id})
  const before=m.version()
  await m.send(node(claim.nodes[0].id,'seen'))
  assert.equal(m.version(),before)
  assert.equal((await m.view()).task?.status,'paused')
  const resumed=m.send({kind:'decision_resume',runId:task.runId,runVersion:task.runVersion,approved:true})
  try {
    await hold.started
    await m.send(node(premise.nodes[0].id,'seen'))
    assert.equal(m.version(),before)
  } finally {hold.open()}
  assert.equal((await resumed).status,'done')
  const reviewed=(await m.view()).board!
  assert.ok(reviewed.layers.slice(0,2).every(l=>l.nodes[0].seen))
  const pick=node(variables.nodes[0].id,'select')
  await m.send(pick)
  const {rows:[stored]}=await sql<{payload:string}>`select payload from decision_state where matter_id=${m.id}`.execute(f.db())
  await m.send(node(claim.nodes[0].id,'reject'))
  const after=(await m.view()).board!
  assert.ok(after.layers[4].nodes.every(n=>!n.selected && !n.selectable))
  assert.equal((await m.post(pick)).status,409)

  // 老格式的同名 key 无法证明指向的是哪一种依据。
  const legacy=JSON.parse(stored.payload)
  for (const layer of legacy.board.layers) for (const item of layer.nodes) delete item.basisKind
  await sql`update decision_state set payload=${JSON.stringify(legacy)} where matter_id=${m.id}`.execute(f.db())
  const historical=(await m.view()).board!
  assert.equal(historical.readOnly,true)
  assert.ok(historical.layers[4].nodes.every(n=>!n.selected && !n.selectable))
  assert.equal((await m.post(node(premise.nodes[0].id,'accept'))).status,409)
})
