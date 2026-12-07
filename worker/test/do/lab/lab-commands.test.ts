import { configureFixture, labMembership } from '../helpers/seed-lab'
import { scenarioGuides } from '@prism/shared/domain/scenarios'
import { env } from 'cloudflare:workers'
import { runInDurableObject } from 'cloudflare:test'
import { afterEach, expect, it, vi } from 'vitest'
import { completionFrames, fakeCompletion, sampleOutput } from '../../../src/ai/fake'
import type { Env } from '../../../src/env'
import { uuidv7 } from '../../../src/lib/ids'
import { accepted, openMatter, scenes } from '../dialogue/context-fixture'
import { matterEvents } from '../helpers/matter-events'

vi.mock('../../../src/ai/fake', { spy: true })
afterEach(() => vi.restoreAllMocks())
const config = (route: string, label: string) => ({
  type: 'configure', routes: [{ id: 'a', text: route }, { id: 'b', text: '另一条路线' }],
  conditions: [{ id: 'c', label, values: ['已落实', '待落实'], verified: null }],
})

it.each(scenes)('AT08 $scenario 自定义变量、固定事实、重置与清理后续传', async scene => {
  const f = await openMatter({ ...scene, topic: scenarioGuides[scene.scenario].prompt })
  const send = async (command: object) => accepted(await f.post(command))
  const spec = { label: '每周可用天数', kind: 'number', hint: '', initial: 2, min: 0, max: 7 }
  expect((await f.post({ type: 'labAdd', spec })).status).toBe(422)
  expect((await f.post({ type: 'labReset' })).status).toBe(422)
  await accepted(await configureFixture(f, config(scene.route, scene.label)))
  const { routes, conditions: [c] } = await f.snapshot()
  vi.mocked(fakeCompletion).mockClear()
  await send({ type: 'labAdd', spec: { ...spec, rule: { routeIds: [routes[0].id, 'foreign'], operator: 'min', target: 3 } } })
  expect((await f.post({ type: 'labAdd', spec: { label:'序号', kind:'select', options:['甲','乙'], hint:'', initial:3 } })).status).toBe(400)
  const state = await f.snapshot()
  const variable = state.labV2!.custom[0]
  expect(variable.rule?.routeIds).toEqual([routes[0].id])
  expect((await f.post({ type: 'labAdd', spec })).status).toBe(400)
  expect((await f.post({ type: 'labAdd', spec: { ...spec, label: c.label } })).status).toBe(400)
  await accepted(await f.post({ type: 'correct', condition: c.id, value: 1 }, undefined, c.revision))
  await send({ type: 'labValue', id: variable.id, value: 6 })
  const metric = scene.scenario === 'research' ? 'write' : 'mentor'
  await send({ type: 'labValue', id: 'metric/' + metric, value: 3 })
  await send({ type: 'labReset' })
  const reset = await f.snapshot()
  expect(reset.labV2!.values[variable.id]).toBe(2)
  expect(reset.values[c.id]).toBe(1)
  expect(reset.metrics[metric]).toBe(null)
  expect((await f.post({ type: 'labRemove', id: 'metric/' + metric })).status).toBe(404)
  const removed = await send({ type: 'labRemove', id: variable.id })
  const clean = await f.snapshot(state.seq)
  expect(clean.seq).toBe(removed.data.seq)
  expect(JSON.stringify(clean)).not.toContain(variable.label)
  expect(vi.mocked(fakeCompletion)).not.toHaveBeenCalled()
})

it.each(scenes)('AT08 $scenario 助手添加路线和条件，带入实体并改挂理由', async scene => {
  const f = await openMatter(scene)
  const send = async (command: object) => accepted(await f.post(command))
  vi.mocked(fakeCompletion).mockClear()
  await send({ type: 'assist', mode: 'add', place: 'board', kind: '可能没想到', text: scene.label })
  await send({ type: 'assist', mode: 'add', place: 'board', kind: '可选方向', text: scene.route })
  const { clues } = await f.snapshot()
  expect(clues[0]).toMatchObject({ text: scene.label, depth: '深层', status: '已认可', picked: false, source: 'user' })
  // Arrange a single linked variable, matching what A3.v5 would have produced.
  await runInDurableObject(f.stub, (_, ctx) => {
    const sql = ctx.storage.sql, now = Date.now(), id = uuidv7(now)
    sql.exec(`INSERT INTO lab_condition(condition_id,matter_id,label,value_a,value_b,origin,status,sort_order,created_at,updated_at)
      VALUES(?,?,?,'明确','不明','ai','candidate',0,?,?)`,id,f.id,scene.label,now,now)
    sql.exec("UPDATE strata_node SET is_picked=1,condition_id=?,layer='variable' WHERE node_id=?",id,clues[0].id)
  })
  expect((await f.post({type:'labCarry'})).status).toBe(422)
  await accepted(await f.post({type:'route',op:'add',label:'另一选择'},undefined,0))
  await send({type:'labCarry'})
  expect((await f.snapshot()).routes.map(r=>r.text)).toEqual([scene.route,'另一选择'])
  await send({ type: 'assist', mode: 'add', place: 'lab', text: '有额外时间' })
  const duplicate = await f.post({ type: 'assist', mode: 'add', place: 'lab', text: '有额外时间' })
  expect(duplicate.status).toBe(422)
  expect(await duplicate.json()).toMatchObject({ error: { details: { reason: 'duplicate_condition_label' } } })
  await send({ type: 'labCarry' })
  await send({ type: 'labCarry' })
  const state = await f.snapshot()
  expect(state.boardCarry.sort()).toEqual([...state.routes.map(r=>r.id),state.conditions[0].id].sort())
  expect(state.conditions).toHaveLength(2)
  expect(state.reasons).toHaveLength(1)
  const reason = state.reasons[0]
  expect(reason.links).toEqual([{ condition: state.conditions[0].id, value: 0 }])
  const link = { type: 'reason', op: 'link', id: reason.id, condition: state.conditions[1].id, value: 1 }
  expect((await f.post({ ...link, condition: uuidv7() }, undefined, reason.revision)).status).toBe(404)
  await accepted(await f.post(link, undefined, reason.revision))
  expect((await f.post(link, undefined, reason.revision)).status).toBe(409)
  const linked = (await f.snapshot()).reasons[0]
  expect(linked.links).toEqual([{ condition: state.conditions[1].id, value: 1 }])
  await accepted(await f.post({ type: 'reason', op: 'link', id: reason.id }, undefined, linked.revision))
  await send({ type: 'labCarry' })
  const unlinked = (await f.snapshot()).reasons[0]
  expect(unlinked.links).toEqual([])
  await runInDurableObject(f.stub, (_,ctx) => ctx.storage.sql.exec("UPDATE lab_reason SET check_kind='weeks' WHERE reason_id=?",reason.id).toArray())
  await accepted(await f.post({ type: 'reason', op: 'remove', id: reason.id }, undefined, unlinked.revision))
  expect(await runInDurableObject(f.stub, (_,ctx) => ctx.storage.sql.exec('SELECT status,check_kind FROM lab_reason WHERE reason_id=?',reason.id).one()))
    .toEqual({status:'removed',check_kind:'weeks'})
  await send({ type: 'labCarry' })
  const removed = await f.snapshot()
  expect(removed.reasons).toEqual([])
  expect(removed.audit).toContainEqual({ id: 'reason-removed:' + reason.id, text: '已取消理由 · ' + reason.text })
  // AI action suggestions must never turn into extra routes or conditions.
  await runInDurableObject(f.stub, (_,ctx) => {
    const now = Date.now()
    ctx.storage.sql.exec(`INSERT INTO strata_node(node_id,matter_id,kind,depth,origin,text,status,is_picked,created_at,updated_at)
      VALUES(?,?,'trial','middle','ai','先查政策','accepted',1,?,?)`, uuidv7(now),f.id,now,now)
  })
  await send({type:'labCarry'})
  const merged = await f.snapshot()
  expect(merged.routes).toHaveLength(2)
  expect(merged.conditions).toHaveLength(2)
  expect(merged.routes.map(r => r.text)).not.toContain('先查政策')
  expect(vi.mocked(fakeCompletion)).not.toHaveBeenCalled()
})

it.each(scenes)('AT08 $scenario 引用范围、重复采用、八项上限及访客先撤权', async scene => {
  const f = await openMatter(scene)
  await accepted(await configureFixture(f, config(scene.route, scene.label)))
  const scope = { conditions: [{ id:'old',text:'此前已确认' }, { id:'extra',text:'历史中的另一条件' }] }
  const ref = uuidv7(), auth = uuidv7(), version = uuidv7(), judgment = uuidv7(), now = Date.now()
  const user = await runInDurableObject(f.stub, (_, ctx) => {
    const sql = ctx.storage.sql
    sql.exec(`INSERT INTO history_reference(reference_id,matter_id,judgment_id,version_id,authorization_id,label,scope_json,status,referenced_at)
      VALUES(?,?,?,?,?,'历史',?,'active',?)`, ref,f.id,judgment,version,auth,JSON.stringify(scope),now)
    return String(sql.exec('SELECT user_id FROM matter_state').one().user_id)
  })
  const owner = (env as unknown as Env).VISITORS.getByName(user)
  await runInDurableObject(owner, (_, ctx) => {
    const sql = ctx.storage.sql
    sql.exec(`INSERT INTO judgment_record(judgment_id,user_id,matter_id,title,last_version_number,created_at,updated_at)
      VALUES(?,?,?,'旧判断',1,?,?)`,judgment,user,f.id,now,now)
    sql.exec(`INSERT INTO judgment_version(version_id,judgment_id,user_id,matter_id,version_number,title,stance_text,snapshot_schema_version,snapshot_json,saved_at)
      VALUES(?,?,?,?,1,'旧判断','判断',1,?,?)`,version,judgment,user,f.id,JSON.stringify(scope),now)
    sql.exec(`INSERT INTO authorization_record(authorization_id,user_id,purpose,judgment_id,version_id,matter_id,scope_json,status,authorized_at,created_at)
      VALUES(?,?,'exploration_context',?,?,?,?,'authorized',?,?)`,auth,user,judgment,version,f.id,JSON.stringify({conditions:true,reasons:false}),now,now)
  })
  await runInDurableObject(f.stub, (_,ctx) => ctx.storage.sql.exec(`INSERT INTO strata_node(node_id,matter_id,kind,depth,origin,text,status,
    is_picked,reference_id,created_at,updated_at) VALUES(?,?,'cause','surface','reference','历史节点','accepted',1,?,?,?)`,
    uuidv7(),f.id,ref,now,now).toArray())
  const use = { type:'useReference',id:ref,condition:'old' }
  expect((await f.post({ ...use, condition: 'not-authorized' })).status).toBe(404)
  await accepted(await f.post(use))
  const condition = (await f.snapshot()).conditions.find(c => c.ref === ref)!
  expect(condition).toMatchObject({ label:'此前已确认', values:['成立','不成立'], verified:null })
  const configured = await f.snapshot(), own = configured.conditions[0]
  const select = async (conditionIds:string[]) => accepted(await f.post({type:'configure',
    routeIds:configured.routes.map(r=>r.id),conditionIds},undefined,(await f.snapshot()).seq))
  await accepted(await f.post({type:'condition',op:'edit',id:condition.id,label:'已改名的历史条件',values:['否','是']},undefined,condition.revision))
  await select([own.id])
  await accepted(await f.post(use))
  const readmitted = (await f.snapshot()).conditions.find(c => c.ref === ref)!
  expect(readmitted).toMatchObject({id:condition.id,label:'已改名的历史条件',values:['否','是']})
  await select([own.id,readmitted.id])
  const asked = await accepted(await f.post({type:'assist',mode:'ask',place:'lab',text:'解释这项比较'}))
  await f.wait(asked.data.taskId)
  for (let i = 0; i < 6; i++) await accepted(await f.post({type:'assist',mode:'add',place:'lab',text:'条件 ' + i}))
  await accepted(await f.post(use))
  expect((await f.snapshot()).conditions.filter(c => c.ref === ref)).toEqual([readmitted])
  const ninthReference = await f.post({ ...use, condition: 'extra' })
  expect(ninthReference.status).toBe(422)
  expect(await ninthReference.json()).toMatchObject({error:{details:{reason:'condition_limit'}}})
  const limit = await f.post({type:'assist',mode:'add',place:'lab',text:'第九项'})
  expect(await limit.json()).toMatchObject({error:{details:{reason:'condition_limit'}}})
  await runInDurableObject(owner, (_,ctx) => ctx.storage.sql.exec("UPDATE authorization_record SET status='revoked',revoked_at=? WHERE authorization_id=?",now,auth).toArray())
  expect((await f.post(use)).status).toBe(404)
  vi.mocked(fakeCompletion).mockClear()
  const denied = await accepted(await f.post({type:'assist',mode:'ask',place:'lab',text:'重新说明'}))
  await f.wait(denied.data.taskId)
  expect(vi.mocked(fakeCompletion)).not.toHaveBeenCalled()
  const revoke = await f.stub.fetch(new Request('https://matter/revoke-reference',{method:'POST',body:JSON.stringify({referenceId:ref})}))
  expect(revoke.ok).toBe(true)
  const cleaned = await f.snapshot()
  expect(cleaned.messages.filter(m => m.kind === 'explain')[0].text).toContain('已撤销')
  expect(JSON.stringify(cleaned.conditions)).not.toContain(readmitted.label)
})

it.each(scenes)('AT08 $scenario 助手提问经 A5 推送文本和历史入口，重放只派发一次', async scene => {
  const f = await openMatter(scene)
  await accepted(await configureFixture(f, config(scene.route, scene.label)))
  const before = await f.snapshot(), rid = uuidv7()
  const command = { type:'assist',mode:'ask',place:'lab',text:'上次的判断也适用吗？' }
  vi.mocked(fakeCompletion).mockClear()

  const receipt = await accepted(await f.post(command, rid))
  await f.wait(receipt.data.taskId)
  expect((await accepted(await f.post(command,rid))).data).toEqual(receipt.data)
  const calls = vi.mocked(fakeCompletion).mock.calls.map(([spec]) => spec)
  expect(calls.map(s => s.kind)).toEqual(['A5'])
  expect(calls[0].blocks).toContainEqual(expect.objectContaining({tag:'user_said',text:command.text}))
  expect(JSON.stringify(calls[0].state)).toContain(scene.route)
  const after = await f.snapshot()
  expect(after.messages.slice(-2)).toMatchObject([{role:'user',via:'assistant',text:command.text},
    {role:'ai',kind:'explain',via:'assistant',done:true,action:'history'}])
  expect(after.pins).toEqual(before.pins)
  expect(after.conditions).toEqual(before.conditions)
  expect(after.values).toEqual(before.values)
  const explanation = after.messages.at(-1)!
  // 三项不确定性随消息持久化，刷新后仍能区分依据与待核实事项。
  expect(explanation.explanation).toMatchObject({
    basis: '本次保存的条件取值',
    cannotJudge: '尚未核实的前提',
    howToVerify: '向当事人核实条件。',
  })
  let streamed = ''
  for await (const frame of matterEvents(f.cookie, f.id, before.seq)) {
    if (frame.type === 'text' && frame.message === explanation.id) {
      expect(frame.offset).toBe(streamed.length)
      streamed += frame.chunk
    }
    if (frame.type === 'message') {
      const message = frame.message as typeof explanation
      if (message.id === explanation.id && message.done) break
    }
  }
  expect(streamed).toBe(explanation.text)
})

it.each(scenes)('AT08 $scenario 结果旁按路线提问只解释该路线，结果变化后拒绝', async scene => {
  const f = await openMatter(scene)
  await accepted(await configureFixture(f, config(scene.route, scene.label)))
  const before = await f.snapshot()
  const route = before.routes[0]
  vi.mocked(fakeCompletion).mockClear()
  const command = { type: 'assist', mode: 'ask', place: 'lab', text: '请解释这条路线的结果。', routeId: route.id }
  const receipt = await accepted(await f.post(command, uuidv7(), before.seq))
  await f.wait(receipt.data.taskId)
  const after = await f.snapshot()
  const answer = after.messages.at(-1)!
  expect(answer.labAsk).toEqual({ routeId: route.id, signature: expect.any(String) })
  expect(answer.explanation).toMatchObject({
    basis: expect.any(String), cannotJudge: expect.any(String), howToVerify: expect.any(String),
  })
  const spec = vi.mocked(fakeCompletion).mock.calls.at(-1)![0]
  expect(JSON.stringify((spec.state as { plans?: unknown }).plans)).toContain(route.text)
  // 路线结果变了还拿旧修订号提问：拒绝，而不是解释一个已经过期的结果。
  const condition = before.conditions[0]
  await accepted(await f.post({ type: 'correct', condition: condition.id, value: 1 }, undefined, condition.revision))
  expect((await f.post(command, uuidv7(), before.seq)).status).toBe(409)
})

it.each(scenes)('AT08 $scenario 助手 A5 非法输出重试后回到同一条模板解释', async scene => {
  const f = await openMatter(scene)
  vi.mocked(fakeCompletion).mockClear()
  vi.mocked(fakeCompletion).mockImplementation(spec => completionFrames(spec,{ ...sampleOutput(spec), text:'推荐选择。' }))
  const receipt = await accepted(await f.post({type:'assist',mode:'ask',place:'board',text:'怎么看现有线索？'}))
  await f.wait(receipt.data.taskId)
  const failed = await f.snapshot()
  expect(vi.mocked(fakeCompletion)).toHaveBeenCalledTimes(2)
  expect(failed.messages.filter(m => m.kind === 'explain')).toEqual([expect.objectContaining({
    text:expect.stringContaining('尚未核实'), place:'board', done:true,
  })])
  expect(failed.pins).toEqual([])
  expect(failed.generating).toBe(false)
})

it.each(scenes)('AT08 $scenario 岔路配置原子接收复核草稿、周数和新路线编号',async scene=>{
  const f=await openMatter({ ...scene, topic: scenarioGuides[scene.scenario].prompt })
  const metric=scene.scenario==='career'?'mentor':'write'
  const configure=await labMembership(f,config(scene.route,scene.label))
  const spec={draftId:'draft-1',label:'每周可用天数',kind:'number',hint:'',initial:2,min:0,max:7,
    rule:{routeIds:[configure.routeIds[0]],operator:'min',target:3}}
  const patch=(review:object,revision:number)=>f.post({type:'geoAnnotate',key:'decision-review',review},undefined,revision)
  await accepted(await patch({metricIds:['metric/'+metric],metricDraft:{[metric]:3},stagedVariables:[spec,{...spec,draftId:'draft-2'}]},0))
  expect((await f.post(configure,undefined,(await f.snapshot()).seq)).status).toBe(400)
  const failed=await f.snapshot()
  expect(failed.labReady).toBe(false)
  expect(failed.geoV2!.annotations['decision-review'].review?.stagedVariables).toHaveLength(2)
  await accepted(await patch({stagedVariables:[spec]},1))
  const request=uuidv7()
  const expected=(await f.snapshot()).seq
  const first=await accepted(await f.post(configure,request,expected))
  expect((await accepted(await f.post(configure,request,expected))).data).toEqual(first.data)
  const state=await f.snapshot()
  expect(state.labV2!.custom).toHaveLength(1)
  expect(state.labV2!.custom[0].rule?.routeIds).toEqual([state.routes[0].id])
  expect(state.metrics[metric]).toBe(3)
  expect(state.geoV2!.annotations['decision-review']).toMatchObject({reviewRevision:3,review:{metricIds:['metric/'+metric]}})
  expect(state.geoV2!.annotations['decision-review'].review?.metricDraft).toBeUndefined()
  await accepted(await f.post(configure,undefined,state.seq))
  expect((await f.snapshot()).geoV2!.annotations['decision-review'].reviewRevision).toBe(3)
})
