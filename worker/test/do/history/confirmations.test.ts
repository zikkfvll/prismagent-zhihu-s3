import { runInDurableObject } from 'cloudflare:test'
import { expect, it } from 'vitest'
import { changes, comparisonSignature, type Judgment } from '@prism/shared/domain'
import { sha256Hex } from '../../../src/lib/json'
import { revokeDraftComparisons } from '../../../src/modules/b1/lifecycle/expiry'
import { cases, referenceFixture } from './reference-fixture'

type Snapshot = { reasons: { id: string; text: string }[]; conditions: { id: string; text: string }[] }

function judgment(snapshot: Snapshot): Judgment {
  return {
    reasons: snapshot.reasons,
    conditions: snapshot.conditions,
    stance: '',
    confidence: '',
    next: '',
  }
}

/** 与 reference-fixture 写入的两份快照保持一致，浏览器端也是这样算签名的。 */
function pair(example: (typeof cases)[number]) {
  const left: Snapshot = { reasons: [{ id: 'r', text: example.before }], conditions: [{ id: 'c', text: '安排已确认' }] }
  const right: Snapshot = { reasons: [{ id: 'r', text: example.after }], conditions: [{ id: 'c', text: example.news }] }
  return { left, right, diffs: changes(judgment(left), judgment(right)) }
}

it.each(cases)('AT09 $scenario 确认写回后刷新仍在，差异内容变化后失效', async (example) => {
  const { source, target, explain, visitor, post } = await referenceFixture(example)
  const { left, right, diffs } = pair(example)
  const signature = await sha256Hex(comparisonSignature(diffs))
  const base = { target, matterId: null }
  const read = (value = signature) => explain({ ...base, type: 'readChangeConfirmations', signature: value })
  const confirm = (diffId: string, classification: string, value = signature) =>
    explain({ ...base, type: 'confirmChange', signature: value, diffId, classification })

  // 签名和实际差异对不上时不允许读或写，避免把确认挂到别的对照上。
  expect((await read('a'.repeat(64))).status).toBe(409)
  expect((await confirm('reasonsr', 'condition_changed')).status).toBe(200)
  expect(await (await read()).json()).toMatchObject({ data: { confirmations: [{ id: 'reasonsr', type: 'condition_changed' }] } })

  // 重新进入对照（刷新）后仍由后端回读，而不是组件状态。
  expect(await (await read()).json()).toMatchObject({ data: { confirmations: [{ id: 'reasonsr', type: 'condition_changed' }] } })

  // 用户改选后覆盖同一条差异，不产生第二行。
  expect(await (await confirm('reasonsr', 'preference_changed')).json()).toMatchObject({
    data: { confirmations: [{ id: 'reasonsr', type: 'preference_changed' }] },
  })
  expect((await confirm('missing', 'fact_changed')).status).toBe(409)
  expect((await confirm('reasonsr', 'not_a_type')).status).toBe(400)

  // 对照的目标版本内容变了：旧签名作废，按新差异读不到旧确认。
  const changed = { ...right, reasons: [{ id: 'r', text: example.after + '（再改一次）' }] }
  await runInDurableObject(visitor, (_, ctx) => {
    const row = ctx.storage.sql.exec('SELECT snapshot_json FROM judgment_version WHERE version_id=?', target).one()
    const snapshot = JSON.parse(String(row.snapshot_json)) as Record<string, unknown>
    snapshot.reasons = changed.reasons
    ctx.storage.sql.exec(
      'UPDATE judgment_version SET snapshot_json=? WHERE version_id=?',
      JSON.stringify(snapshot),
      target,
    )
  })
  expect((await read()).status).toBe(409)
  const nextSignature = await sha256Hex(comparisonSignature(changes(judgment(left), judgment(changed))))
  expect(await (await read(nextSignature)).json()).toMatchObject({ data: { confirmations: [] } })

  // 来源版本被删除后，对照和确认一起消失。
  expect((await confirm('reasonsr', 'fact_changed', nextSignature)).status).toBe(200)
  expect((await post('/commands', { type: 'deleteVersion', id: source })).status).toBe(200)
  expect((await read(nextSignature)).status).toBe(404)
})

it.each(cases)('AT09 $scenario 撤权或过期时删掉当前事项上已确认的变化类型', async (example) => {
  const { source, matterId, userId, visitor } = await referenceFixture(example)
  await runInDurableObject(visitor, (_, ctx) => {
    ctx.storage.sql.exec(`INSERT INTO comparison_confirmation
      (user_id,source_version_id,target_kind,target_id,diff_id,diff_digest,confirmed_type)
      VALUES(?,?,'matter',?,?,?,'fact_changed')`, userId, source, matterId, 'reasonsr', 'digest')
  })
  await runInDurableObject(visitor, (_, ctx) => {
    revokeDraftComparisons(ctx.storage.sql, userId, matterId, Date.now())
    expect(ctx.storage.sql.exec('SELECT COUNT(*) AS n FROM comparison_confirmation').one().n).toBe(0)
  })
})
