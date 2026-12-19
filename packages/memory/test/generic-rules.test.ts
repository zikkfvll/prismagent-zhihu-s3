import assert from 'node:assert/strict'
import test from 'node:test'
import { day, type Mark } from '../src/index.ts'
import { backup, manifest, restore } from '../src/maintenance.ts'
import { add, allow, at, binding, example, src } from './example.ts'

const plain = (quote: string): Mark => ({ ref: 'm1', quote, shared: true })
const labeled = (quote: string, slot: string, value: string): Mark => ({
  ...plain(quote), label: { subject: '本人', polarity: 'positive', slot, value },
})

test('课程提交 · 学期限制与扩展值沿用所选槽位，月末包含在内，结束后恢复原集合', async () => {
  const { lab, memory: m } = example()
  const base = '本学期交稿格式选 PDF。'
  const extra = '从 5 月起，Markdown 也可以，到 5 月 31 日为止。'
  lab.seed('own', binding.scope, [src('format', base), src('more', extra)])
  await m.grant(0, allow)
  const a = await add(m, 'format', plain(base))
  const token = await m.select(['more'])
  assert.equal((await m.add(token, plain(extra))).action, 'NOOP')
  lab.clock(day('2026-05-06'))
  const b = await m.confirmCorrection(token, plain(extra), a.ids)
  assert.equal(b.action, 'UPDATE')
  const values = async (d: string) => (await m.visible(at(d))).map(f => f.value)
  assert.deepEqual(await values('2026-01-31'), [])
  assert.deepEqual(await values('2026-04-30'), ['PDF'])
  assert.deepEqual(await values('2026-05-01'), ['PDF、Markdown'])
  assert.deepEqual(await values('2026-05-31'), ['PDF、Markdown'])
  assert.deepEqual(await values('2026-06-01'), ['PDF'])
  assert.deepEqual(await values('2026-07-01'), [])
  const q = at('2026-05-20')
  const row = (await m.visible(q))[0]
  assert.equal(row.slot, '交稿格式')
  assert.equal(row.exactSpan.quote, extra)
  assert.deepEqual(row.dependsOn, a.ids)
  assert.equal((await m.visible({ ...q, knownAt: a.at }))[0].value, 'PDF')
})

test('出行 · 任意显式槽位识别日期，无起日用来源时间，连续扩展去重，删除基句后恢复也不重现', async () => {
  const { lab, memory: m, driver } = example()
  const a = labeled('到六月为止，我坐高铁', '交通工具', '高铁')
  const b = labeled('从五月起，轮渡也行', '交通工具', '轮渡')
  const c = plain('骑行也可以')
  const d = plain('高铁也行')
  const start = day('2026-04-08') + 1234
  lab.clock(start)
  lab.seed('own', binding.scope, [src('rail', a.quote), src('boat', b.quote)])
  await m.grant(0, allow)
  const rail = await add(m, 'rail', a)
  const boat = await m.confirmCorrection(await m.select(['boat']), b, rail.ids)
  assert.equal(boat.action, 'UPDATE')
  assert.equal((await m.visible(at('2026-04-09')))[0].validFrom, start)
  assert.equal((await m.visible(at('2026-05-01')))[0].value, '高铁、轮渡')
  lab.clock(day('2026-05-10'))
  lab.seed('own', binding.scope, [src('bike', c.quote), src('again', d.quote)])
  const bike = await m.confirmCorrection(await m.select(['bike']), c, boat.ids)
  assert.equal(bike.action, 'UPDATE')
  assert.equal((await m.confirmCorrection(await m.select(['again']), d, bike.ids)).action, 'NOOP')
  const row = (await m.visible(at('2026-06-30')))[0]
  assert.deepEqual([row.value, row.slot, row.validTo], ['高铁、轮渡、骑行', '交通工具', day('2026-07-01')])
  assert.deepEqual(await m.visible(at('2026-07-01')), [])
  const saved = await backup(driver)
  await m.deleteFact(1, rail.ids[0], 'original')
  await restore(driver, saved, await manifest(driver))
  assert.deepEqual(await m.visible(at('2026-06-30')), [])
})

test('不带日期的自然偏好与否定同槽冲突，终点未知的补充不能冒充长期授权', async () => {
  const { lab, memory: m } = example()
  const first = '我喜欢乌龙茶'
  const second = '我不喜欢乌龙茶'
  lab.seed('own', binding.scope, [src('tea', first), src('other', second), src('extra', '红茶也行')])
  await m.grant(0, allow)
  const a = await add(m, 'tea', plain(first))
  assert.equal((await m.visible(at('2026-04-04')))[0].value, '乌龙茶')
  assert.equal((await m.visible(at('2026-05-04')))[0].endUncertain, true)
  const b = await add(m, 'other', plain(second))
  assert.equal(b.reason, 'conflict')
  const extra = await m.select(['extra'])
  assert.equal((await m.confirmCorrection(extra, plain('红茶也行'), b.ids)).action, 'NOOP')
  assert.equal((await m.confirmCorrection(extra, plain('红茶也行'), [...a.ids, ...b.ids])).action, 'NOOP')
  const mismatch = labeled('红茶也行', '付款方式', '红茶')
  assert.equal((await m.confirmCorrection(extra, mismatch, a.ids)).action, 'NOOP')
  const c = await m.confirmCorrection(extra, plain('红茶也行'), a.ids)
  assert.equal(c.action, 'UPDATE')
  const combined = await m.quote(c.ids[0], at('2026-05-04'))
  assert.equal(combined?.value, '乌龙茶、红茶')
  assert.equal(combined?.endUncertain, true)
  assert.deepEqual(combined?.conflicts, b.ids)
})

test('跨年校历和独立年月日适用于任意槽位，不允许无效日期、互斥时间或跨期补充', async () => {
  const { lab } = example()
  const m = lab.open('own', { ...binding, term: { from: '2025-09-01', until: '2026-02-01' } })
  const base = plain('本学期只有线上能参会')
  const month = plain('从1月起线下也行')
  const range = labeled('从2028年2月28日起到2028年2月29日为止，优先空运', '配送', '空运')
  const no = ['从 13 月起邮寄也行', '从2026-02-29起邮寄也行', '从2026-04-01起邮寄也行',
    '从某月起邮寄也行', '到开学为止邮寄也行']
  lab.seed('own', binding.scope, [src('conf', base.quote), src('venue', month.quote), src('air', range.quote),
    ...no.map((text, i) => src('no' + i, text))])
  await m.grant(0, allow)
  const a = await add(m, 'conf', base)
  for (const [i, text] of no.entries()) {
    assert.equal((await m.confirmCorrection(await m.select(['no' + i]), plain(text), a.ids)).action, 'NOOP')
  }
  const b = await m.confirmCorrection(await m.select(['venue']), month, a.ids)
  assert.equal(b.action, 'UPDATE')
  assert.equal((await m.visible(at('2026-01-01')))[0].value, '线上、线下')
  assert.deepEqual(await m.visible(at('2026-02-01')), [])
  await add(m, 'air', range)
  assert.equal((await m.visible(at('2028-02-29')))[0].value, '空运')
  assert.deepEqual(await m.visible(at('2028-03-01')), [])
})

test('任意槽位的标记和自然语言共用时间解析，不能用较宽的显式范围越过原句', async () => {
  const { lab } = example()
  const m = lab.open('own', { ...binding, term: undefined })
  const marks = [
    labeled('从 5 月起，选静音', '通知设置', '静音'),
    labeled('快递放前台，到2026-05-02为止', '收件位置', '前台'),
    labeled('从4月到五月为止，投影看原版', '字幕', '原版'),
    labeled('本学期我选篮球', '运动', '篮球'),
  ]
  marks[2].label!.dates = { from: '2026-01-01', until: 'open' }
  lab.seed('own', binding.scope, marks.map((m, i) => src('custom' + i, m.quote)))
  await m.grant(0, allow)
  for (const [i, mark] of marks.entries()) await add(m, 'custom' + i, mark)
  const fields = async (date: string) => (await m.visible(at(date))).map(f => [f.slot, f.endUncertain])
  assert.deepEqual(await fields('2026-04-03'), [['字幕', false]])
  assert.deepEqual(await fields('2026-05-02'), [
    ['通知设置', true], ['收件位置', false], ['字幕', false], ['运动', true],
  ])
  assert.deepEqual(await fields('2026-05-03'), [['通知设置', true], ['字幕', false], ['运动', true]])
  assert.deepEqual(await fields('2026-06-01'), [['通知设置', true], ['运动', true]])
})

test('自由文本原话：规则抽不出槽位时接受整句，权限、删除与撤权规则不变', async () => {
  const { lab, memory: m } = example()
  const sentence = '我在上海工作三年，想考虑回成都发展，但担心薪资落差太大。'
  lab.seed('own', binding.scope, [src('free1', sentence)])
  await m.grant(0, allow)
  const token = await m.select(['free1'])
  const added = await m.add(token, plain(sentence))
  assert.equal(added.action, 'ADD')
  const rows = await m.visible(at('2026-05-01'))
  assert.equal(rows.length, 1)
  assert.equal(rows[0].slot, '原话')
  assert.equal(rows[0].exactSpan.quote, sentence)
  // 撤权后不可见且重新授权也不复活
  await m.grant(1, { ...allow, recommend: false, cite: false })
  assert.deepEqual(await m.visible(at('2026-05-01')), [])
  await m.grant(2, allow)
  assert.deepEqual(await m.visible(at('2026-05-01')), [])
  // 新授权下再次记住并删除后彻底消失
  const added2 = await m.add(await m.select(['free1']), plain(sentence))
  assert.equal(added2.action, 'ADD')
  assert.equal((await m.visible(at('2026-05-01'))).length, 1)
  const del = await m.deleteFact(3, added2.ids[0], 'all')
  assert.equal(del.action, 'DELETE')
  assert.deepEqual(await m.visible(at('2026-05-01')), [])
})
