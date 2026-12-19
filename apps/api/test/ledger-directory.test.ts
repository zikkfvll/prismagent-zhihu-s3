import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { sql, TransactionBuilder } from 'kysely'
import { hash } from '../src/isolation/access.ts'
import { fakeModel } from '@prism/model/fake'
import { startApi } from '../src/start.ts'
import { base, command, enter, http, pathFor } from '../testing/beta-http.ts'
import { rehearsal } from '../testing/isolation.ts'
import { scenes } from '../testing/linked-decisions.ts'
import { fixture, first } from '../testing/wiring.ts'

test('GET /api/p1/matters 访客隔离、删除后消失、含保存版本数与目录排序', async t => {
  const setup = await rehearsal()
  t.after(() => setup.close())
  const env = { ...setup.env, FEATURE_DECISIONS: 'true', MODEL_MODE: 'fake', ZHIHU_MODE: 'fake' }
  const api = await startApi(env, 0)
  t.after(() => api.close())

  // 未登录拒绝 401
  assert.equal((await http(api.origin, base + '/matters', { ip: '2001:db8::201' })).status, 401)

  const guestA = await enter(api.origin, setup.tokens[0], '2001:db8::201')
  const guestB = await enter(api.origin, setup.tokens[1], '2001:db8::202')

  const emptyB = await http(api.origin, base + '/matters', guestB)
  assert.equal(emptyB.status, 200)
  assert.deepEqual(emptyB.body.matters, [])

  const m1 = randomUUID(), m2 = randomUUID()
  const r1 = await http(api.origin, pathFor(m1) + '/commands', { ...guestA, body: command('chat', 0, { text: '先读研还是先工作？' }) })
  assert.equal(r1.status, 200, r1.body?.error)
  const { text, config, draft } = scenes[0]
  assert.equal((await http(api.origin, pathFor(m2) + '/commands', { ...guestA, body: command('decision_init', 0, { text, config }) })).status, 200)
  assert.equal((await http(api.origin, pathFor(m2) + '/commands', { ...guestA, body: command('decision_draft', 1, draft) })).status, 200)
  assert.equal((await http(api.origin, pathFor(m2) + '/commands', { ...guestA, body: command('decision_save', 2) })).status, 200)

  // 访客 B 越权读目录只能看到 0 条
  const stillEmptyB = await http(api.origin, base + '/matters', guestB)
  assert.equal(stillEmptyB.status, 200)
  assert.equal(stillEmptyB.body.matters.length, 0)
  assert.equal(stillEmptyB.body.versions.length, 0)

  // 访客 A 看到两条事项和一条已保存版本
  const listA = await http(api.origin, base + '/matters', guestA)
  assert.equal(listA.status, 200)
  assert.equal(listA.body.matters.length, 2)
  const item1 = listA.body.matters.find((m: { matterId: string }) => m.matterId === m1)
  const item2 = listA.body.matters.find((m: { matterId: string }) => m.matterId === m2)
  assert.equal(item1.title, '先读研还是先工作？')
  assert.equal(item1.messageCount, 1)
  assert.equal(item1.versionCount, 0)
  assert.equal(item2.versionCount, 1)
  assert.equal(listA.body.versions.length, 1)
  assert.equal(listA.body.versions[0].matterId, m2)

  // 真实事务完成后暂停一次，复现快照已包含标题和版本、响应尚未发出的窗口。
  async function duringResponse(change: () => Promise<void>) {
    const execute = TransactionBuilder.prototype.execute
    let applied = false
    const hook = t.mock.method(TransactionBuilder.prototype, 'execute', async function (
      this: TransactionBuilder<unknown>, callback: Parameters<typeof execute>[0],
    ) {
      const result = await execute.call(this, callback)
      if (!applied && result && typeof result === 'object' && 'matters' in result) {
        applied = true
        await change()
      }
      return result
    })
    try {
      const response = await http(api.origin, base + '/matters', guestA)
      assert.ok(applied)
      return response
    } finally { hook.mock.restore() }
  }
  const revoked = await duringResponse(async () => setup.control({ invites:[hash(setup.tokens[1])], operators:[] }))
  assert.equal(revoked.status, 403)
  assert.deepEqual(revoked.body, { error:'access_revoked' })
  setup.control()
  const erasedVersion = await duringResponse(async () => {
    const result = await http(api.origin, pathFor(m2) + '/commands', {
      ...guestA, body:command('decision_delete_version', 3, {versionId:listA.body.versions[0].id}),
    })
    assert.equal(result.status, 200)
  })
  assert.equal(erasedVersion.status, 404)
  assert.deepEqual(erasedVersion.body, {error:'not_found'})
  assert.deepEqual((await http(api.origin, base + '/matters', guestA)).body.versions, [])

  // 删除 m1 后不再出现在目录中
  const priv = await http(api.origin, pathFor(m1) + '/privacy', guestA)
  const erased = await duringResponse(async () => {
    const del = await http(api.origin, pathFor(m1) + '/delete', {
      ...guestA,
      body: { requestId: randomUUID(), expectedVersion: priv.body.version, expectedScopeRevision: priv.body.scopeRevision, confirm: true },
    })
    assert.equal(del.status, 204)
  })
  assert.equal(erased.status, 404)
  assert.deepEqual(erased.body, {error:'not_found'})
  const afterDel = await http(api.origin, base + '/matters', guestA)
  assert.equal(afterDel.status, 200)
  assert.deepEqual(afterDel.body.matters.map((m: { matterId: string }) => m.matterId), [m2])
})

test('快照 ledger 与 progress：准确投影事实/拒谈、改答保留历史且失效旧引、撤回消失、换题隔离', async t => {
  let turn = 0
  const usage = () => ({ type: 'usage' as const, providerRequestId: randomUUID(), usage: { inputMissTokens: 40, inputHitTokens: 0, outputTokens: 20 } })
  const f = await fixture(t, {
    modelFor(ctx) {
      if (ctx.lane !== 'side') return undefined
      turn++
      if (turn === 1) {
        return fakeModel([{
          events: [{
            type: 'text_delta',
            text: JSON.stringify({
              boundaries: {
                corrections: [],
                refusals: [{ topic: '家庭收入', from: { ref: 'm1', quote: '家里收入先不谈' } }],
                reopened: [],
                stop_asking: false,
              },
              ops: [
                { op: 'set_fact', slot: 'limit', value: '存款两万', from: { ref: 'm1', quote: '存款两万' } },
              ],
            }),
          }, usage(), { type: 'done', stopReason: 'stop' }],
        }])
      }
      if (turn === 2) {
        return {
          async *generate(req) {
            const payload = JSON.parse(req.messages[0].content) as { user_messages: { ref: string; text: string }[] }
            const ref = payload.user_messages.at(-1)!.ref
            yield {
              type: 'text_delta' as const,
              text: JSON.stringify({
                boundaries: { corrections: [], refusals: [], reopened: [], stop_asking: false },
                ops: [
                  { op: 'set_fact', slot: 'deadline', value: '年底前', from: { ref, quote: '年底前' } },
                ],
              }),
            }
            yield usage()
            yield { type: 'done' as const, stopReason: 'stop' as const }
          },
          discardReasoning() {},
        }
      }
      return undefined
    },
  }, false)

  const msgText = '读研还是工作？存款两万，家里收入先不谈。'
  const r = await f.send({ ...first, text: msgText })
  assert.equal(r.source, 'model')

  const snap1 = await f.snapshot()
  assert.equal(typeof snap1.progress.understanding, 'number')
  assert.ok(snap1.progress.understanding >= 0 && snap1.progress.understanding <= 100)
  // 含问号的句子按规则降为待确认候选
  assert.equal(snap1.ledger.facts.length, 1)
  assert.equal(snap1.ledger.facts[0].slot, 'limit')
  assert.equal(snap1.ledger.facts[0].text, '存款两万')
  assert.equal(snap1.ledger.facts[0].status, 'pending')
  assert.equal(snap1.ledger.facts[0].source.quote, '存款两万')
  assert.equal(msgText.slice(snap1.ledger.facts[0].source.start, snap1.ledger.facts[0].source.end), '存款两万')
  assert.equal(snap1.ledger.refusals.length, 1)
  assert.equal(snap1.ledger.refusals[0].topic, '家庭收入')
  assert.deepEqual(snap1.ledger.messageHistory, {})

  // 第二轮纯陈述句直录为 confirmed
  const r2 = await f.send({ ...first, requestId: 'second', expectedVersion: snap1.version, text: '最迟年底前要决定。' })
  assert.equal(r2.source, 'model')
  const snap1b = await f.snapshot()
  const deadlineFact = snap1b.ledger.facts.find((x: { slot: string }) => x.slot === 'deadline')
  assert.ok(deadlineFact)
  assert.equal(deadlineFact.text, '年底前')
  assert.equal(deadlineFact.status, 'confirmed')

  // 撤回拒谈边界后不再出现
  const boundary = snap1b.boundaries.find((b: { quote: string }) => b.quote === '家里收入先不谈')
  assert.ok(boundary)
  await f.send({
    kind: 'revoke_ledger',
    requestId: 'revoke-refusal',
    topic: 1,
    expectedVersion: snap1b.version,
    targetObjectKey: boundary.targetObjectKey,
    targetRevision: boundary.targetRevision,
    action: 'withdraw',
  })
  const snap2 = await f.snapshot()
  assert.equal(snap2.ledger.refusals.length, 0)

  // 改答 m1 后：旧版文本保存在 ledger.messageHistory，依赖 v1 原话的 limit 失效，m2 的 deadline 仍有效
  await f.send({
    kind: 'edit',
    requestId: 'edit-m1',
    topic: 1,
    expectedVersion: snap2.version,
    messageId: 'start',
    sourceVersion: 1,
    text: '读研还是工作？存款五万。',
  })
  const snap3 = await f.snapshot()
  assert.equal(snap3.messages[0].version, 2)
  assert.equal(snap3.messages[0].text, '读研还是工作？存款五万。')
  assert.deepEqual(snap3.ledger.messageHistory.start, [{ version: 1, text: msgText }])
  assert.equal(snap3.ledger.facts.find((x: { slot: string }) => x.slot === 'limit'), undefined)
  assert.equal(snap3.ledger.facts.find((x: { slot: string }) => x.slot === 'deadline')?.status, 'confirmed')

  // 换题隔离：topic 升至 2 后，topic 1 的消息历史与账本均不可见
  await sql`update matter set topic = 2, version = 0 where matter_id = ${f.matterId}`.execute(f.server.db)
  const snap4 = await f.snapshot()
  assert.equal(snap4.topic, 2)
  assert.deepEqual(snap4.ledger.facts, [])
  assert.deepEqual(snap4.ledger.refusals, [])
  assert.deepEqual(snap4.ledger.messageHistory, {})
})
