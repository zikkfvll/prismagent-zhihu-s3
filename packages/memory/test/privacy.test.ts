import assert from 'node:assert/strict'
import test from 'node:test'
import { day, deleted, type Invalidation } from '../src/index.ts'
import { backup, manifest, restore } from '../src/maintenance.ts'
import { add, allow, at, binding, draft, example, first, flag, may } from './example.ts'
import { keyword } from './support.ts'

const q = at('2026-05-06')

test('五权分记，摘录不等于长期保存，推荐不等于本次引用，跨域开关不引入其他域', async () => {
  const { memory: m, lab } = example()
  assert.deepEqual((await m.select(['a'])).sources, [])
  const single = await m.grant(0, { ...allow, retain: false, recommend: false })
  const token = await m.select(['a'])
  assert.equal(token.sources.length, 1)
  assert.equal((await m.add(token, first)).action, 'NOOP')
  await m.grant(single.consentVersion, { ...allow, recommend: false })
  const a = await add(m)
  assert.deepEqual(await m.visible(q), [])
  assert.equal((await m.quote(a.ids[0], q))?.value, '周末')
  await m.grant(2, { ...allow, crossDomain: true })
  const other = lab.open('own', { ...binding, scope: { ...binding.scope, domain: '选课' } })
  await other.grant(0, { ...allow, crossDomain: true })
  assert.deepEqual(await other.visible(q), [])
  assert.equal((await m.visible(q)).length, 1)
  const next = lab.open('own', { ...binding, turn: 'later' })
  assert.equal((await next.visible(q)).length, 1)
  assert.deepEqual((await next.select(['a'])).sources, [])
  assert.equal(await next.quote(a.ids[0], q), null)
  await assert.rejects(next.grant(1, allow), /stale/)
})

test('未选、选后未回访、回访不满意为独立修订；旧账本与不同事项不能冒认', async () => {
  const { memory: m, lab } = example()
  await m.grant(0, allow)
  const a = await add(m)
  const input = draft(a.ids[0])
  input.ledger = [{ objectKey: 'route', revision: 1 }]
  await assert.rejects(m.record(1, input), /ledger/)
  input.ledger[0].revision = 2
  const noChoice = await m.record(1, input)
  const snapshot = await m.replay(noChoice)
  input.choice = '甲'
  input.confirmedReasons = ['就近']
  const chosen = await m.record(1, input, noChoice)
  await assert.rejects(m.record(1, input, noChoice), /stale/)
  lab.clock(day('2026-06-03'))
  input.followUp.visitedAt = day('2026-06-01')
  input.followUp.outcome = 'unsatisfied'
  const result = await m.record(1, input, chosen)
  assert.equal(result.revision, 3)
  assert.deepEqual(await m.replay(noChoice), snapshot)
  assert.ok(snapshot && 'decision' in snapshot)
  assert.equal(snapshot.decision.choice, null)
  assert.equal(snapshot.decision.questions[0].refused, true)
  const second = await m.replay(chosen)
  assert.ok(second && 'decision' in second)
  assert.equal(second.decision.choice, '甲')
  assert.equal(second.decision.followUp.outcome, null)
  assert.equal(await m.replay(result, second.decision.recordedAt), null)
  const third = await m.replay(result)
  assert.ok(third && 'decision' in third)
  assert.equal(third.decision.followUp.outcome, 'unsatisfied')
  assert.equal((await m.deleteDecision(1, result.id)).action, 'DELETE')
  assert.deepEqual(await m.replay(chosen), { ...chosen, removed: deleted })
  assert.equal((await m.visible(q)).length, 1)
})

for (const action of ['revoke', 'delete'] as const) test(action + ' · 先挡住所有读取和迟到的写入，再异步失效；失败可重投', async () => {
  const { lab, driver } = example()
  const events: Invalidation[] = []
  let verify = true
  const peer = lab.open('own', binding)
  const m = lab.open('own', binding, async event => {
    events.push(event)
    if (verify) throw new Error('hook failed')
  })
  await m.grant(0, allow)
  const a = await add(m)
  const ref = await m.record(1, draft(a.ids[0]))
  const frozen = await peer.select(['c'])
  const rankStarted = Promise.withResolvers<void>()
  const gate = Promise.withResolvers<string[]>()
  const ranking = peer.search('周末', q, (_, items) => {
    assert.deepEqual(items.map(i => i.id), a.ids)
    rankStarted.resolve()
    return gate.promise
  })
  await rankStarted.promise
  if (action === 'revoke') await m.grant(1, { ...allow, retain: false })
  else assert.equal((await m.deleteFact(1, a.ids[0], 'all')).action, 'DELETE')
  gate.resolve(a.ids)
  assert.deepEqual(await ranking, [])
  assert.deepEqual(await peer.visible({ ...q, knownAt: a.at }), [])
  assert.deepEqual(await peer.search('周末', q, keyword), [])
  assert.deepEqual(await peer.review(), [])
  assert.equal(await peer.quote(a.ids[0], q), null)
  const hidden = await peer.replay(ref)
  assert.deepEqual(hidden, action === 'revoke' ? null : { ...ref, removed: deleted })
  assert.equal((await peer.add(frozen, flag('周五'))).action, 'NOOP')
  await assert.rejects(peer.record(1, draft(a.ids[0])), /stale/)
  assert.equal(events.length, 1)
  assert.deepEqual(events[0].targets, ['summary', 'vector', 'cache', 'prior', 'task'])
  assert.deepEqual(events[0].decisions, [ref])
  assert.equal(events[0].reason, action)
  assert.doesNotMatch(JSON.stringify(events), /周末|到岗/)
  verify = false
  await m.flush()
  await m.flush()
  assert.equal(events.length, 2)
  assert.deepEqual(events[0], events[1])
  if (action === 'revoke') {
    await m.grant(2, allow)
    assert.deepEqual(await peer.visible(q), [])
    assert.equal(await peer.replay(ref), null)
  } else {
    assert.doesNotMatch(JSON.stringify(await backup(driver)), /周末|到岗/)
    assert.deepEqual((await peer.select(['a'])).sources, [])
  }
})

test('旧备份恢复先核独立删除清单；切片、依赖补充和档案都不能复活，错误人或旧清单拒绝', async () => {
  const { memory: m, lab, driver } = example()
  await m.grant(0, allow)
  const a = await add(m)
  const ref = await m.record(1, draft(a.ids[0]))
  const b = await m.confirmCorrection(await m.select(['b']), may, a.ids)
  assert.equal(b.action, 'UPDATE')
  const snapshot = await backup(driver)
  const stale = await manifest(driver)
  const token = await m.select(['c'])
  await m.deleteFact(1, a.ids[0], 'original')
  assert.deepEqual(await m.visible(q), [])
  await assert.rejects(restore(driver, snapshot, stale), /stale-manifest/)
  const current = await manifest(driver)
  await assert.rejects(restore(driver, { ...snapshot, owner: 'other' }, current), /wrong-partition/)
  const target = lab.driver('own', binding)
  await restore(target, snapshot, current)
  assert.deepEqual(await m.replay(ref), { ...ref, removed: deleted })
  assert.deepEqual(await m.visible({ ...q, knownAt: a.at }), [])
  assert.equal((await m.add(token, flag('周五'))).action, 'NOOP')
  assert.doesNotMatch(JSON.stringify(await backup(driver)), /周末|周三|到岗/)
})

test('只删关联副本，原事项仍可查原件，其他事项不能看或重新跨事项存档', async () => {
  const { memory: m, lab } = example()
  await m.grant(0, allow)
  const a = await add(m)
  const other = { ...binding, scope: { ...binding.scope, matterId: 'fall' } }
  lab.seed('own', other.scope, [])
  const peer = lab.open('own', other)
  await peer.grant(1, allow)
  assert.equal((await peer.visible(q)).length, 1)
  const ref = await peer.record(2, draft(a.ids[0]))
  assert.equal((await peer.deleteFact(2, a.ids[0], 'all')).action, 'NOOP')
  await m.deleteFact(2, a.ids[0], 'copies')
  assert.deepEqual(await peer.visible(q), [])
  assert.deepEqual(await peer.replay(ref), { ...ref, removed: deleted })
  assert.equal((await m.quote(a.ids[0], q))?.value, '周末')
  await assert.rejects(m.record(3, draft(a.ids[0])), /evidence/)
})

test('排序器仅收到可见字段；返回的越权 ID、重复项、调用方改动均不影响存储', async () => {
  const { memory: m } = example()
  await m.grant(0, allow)
  const a = await add(m)
  const ranked = await m.search('周末', q, (_, items) => {
    assert.equal('owner' in items[0], false)
    assert.throws(() => Object.assign(items[0], { value: '随便' }))
    return ['other', ...a.ids, ...a.ids]
  })
  assert.equal(ranked.length, 1)
  ranked[0].exactSpan.quote = '篡改'
  assert.equal((await m.quote(a.ids[0], q))?.exactSpan.quote, first.quote)
})

test('补充句的跨事项范围取两条原话的交集，删副本后不得通过更正带回原条件', async () => {
  for (const mode of ['base-private', 'new-private', 'withdrawn', 'both'] as const) {
    const { memory: m, lab, driver } = example()
    await m.grant(0, allow)
    const a = await add(m, 'a', { ...first, shared: mode !== 'base-private' })
    const other = { ...binding, scope: { ...binding.scope, matterId: 'fall' } }
    lab.seed('own', other.scope, [])
    const peer = lab.open('own', other)
    await peer.grant(1, allow)
    if (mode === 'withdrawn') await m.deleteFact(2, a.ids[0], 'copies')
    const b = await m.confirmCorrection(await m.select(['b']), { ...may, shared: mode !== 'new-private' }, a.ids)
    assert.equal(b.action, 'UPDATE')
    const id = b.ids[0]
    const shared = mode === 'both'
    assert.equal((await m.quote(id, q))?.value, '周末、周三')
    assert.equal((await m.quote(id, q))?.shared, shared)
    const local = await m.record(b.consentVersion, { ...draft(id), shared })
    if (!shared) await assert.rejects(m.record(b.consentVersion, draft(id)), /evidence/)
    const verify = async () => {
      const expected = shared ? b.ids : []
      assert.deepEqual((await peer.visible(q)).map(f => f.id), expected)
      assert.deepEqual((await peer.search('周三', q, keyword)).map(f => f.id), expected)
      assert.equal(!!await peer.quote(id, q), shared)
      assert.equal(!!await peer.replay(local), shared)
    }
    await verify()
    await restore(driver, await backup(driver), await manifest(driver))
    await verify()
  }
})

test('本人管理与模型读权分离，单轮摘录自然过期不撤销保留，显式撤权不复活',async ()=>{
  const {memory:m,lab} = example()
  const saveOnly = {...allow,cite:false,recommend:false}
  await m.grant(0,saveOnly)
  const stored = await add(m)
  const here = lab.open('own',{...binding,turn:'new'})
  const scope = {...binding.scope,matterId:'other'}
  lab.seed('own',scope,[])
  const peer = lab.open('own',{...binding,scope})
  await peer.grant(1,allow)
  assert.deepEqual(await peer.manage(),[])
  assert.deepEqual((await here.manage()).map(f=>f.id),stored.ids)
  assert.deepEqual(await here.review(),[])
  assert.deepEqual(await here.visible(q),[])
  assert.equal(await here.quote(stored.ids[0],q),null)
  await here.grant(2,{...saveOnly,excerpt:false,cite:true})
  assert.equal((await here.quote(stored.ids[0],q))?.id,stored.ids[0])
  await here.grant(3,{...saveOnly,excerpt:false,retain:false})
  assert.deepEqual(await here.manage(),[])
  await here.grant(4,allow)
  assert.deepEqual(await here.manage(),[])
  assert.deepEqual(await here.visible(q),[])
})
