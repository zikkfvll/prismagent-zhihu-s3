// 回到前面的题目重新作答（reviseAnswer）与等待超时后的重新思考（rethink）。
// 重点验收：改第 2 题的答后第 3 题的回答保留；rethink 后旧任务晚到也不能覆盖新结果。
import { runInDurableObject } from 'cloudflare:test'
import { afterEach, expect, it, vi } from 'vitest'
import type { A1Chat } from '@prism/shared'
import { completionFrames, fakeCompletion, sampleOutput } from '../../../src/ai/fake'
import { accepted, openMatter, scenes } from './context-fixture'
import { resetMatterEvents } from '../../../src/modules/b1/core/events'
import { projectMatter } from '../../../src/modules/b1/core/projection'

vi.mock('../../../src/ai/fake', { spy: true })
afterEach(() => vi.restoreAllMocks())

type Spec = Parameters<typeof sampleOutput>[0]
type Receipt = { data: { seq: number; taskId: string } }
const chat = (spec: Spec, patch: Partial<A1Chat> = {}) => ({ ...sampleOutput(spec) as A1Chat, ...patch })
const question = (title: string) => ({ slot: 'none' as const, title, why: '', options: [], multi: false })

async function answer(f: Awaited<ReturnType<typeof openMatter>>, value: string): Promise<Receipt> {
  const q = (await f.snapshot()).messages.at(-1)!
  expect(q).toMatchObject({ role: 'ai', kind: 'question', done: true })
  const receipt = await accepted(await f.post({ type: 'answer', question: q.text, text: value, skip: false }))
  await f.wait(receipt.data.taskId)
  return receipt
}

/** 让第 n 次模型调用的输出卡住，直到测试放行；晚到的内容经参数给出。 */
function hungTurn(spec: Spec, release: Promise<void>, title: string): Response {
  return new Response(new ReadableStream({
    async start(controller) {
      await release
      const wire = await completionFrames(spec, chat(spec, { next_question: question(title) })).text()
      for (const piece of wire.match(/[\s\S]{1,512}/g) ?? []) controller.enqueue(new TextEncoder().encode(piece))
      controller.close()
    },
  }), { headers: { 'Content-Type': 'text/event-stream' } })
}

/** ES2022 目标下没有 Promise.withResolvers；测试用的可放行门。 */
function gate(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>(r => { resolve = r })
  return { promise, resolve }
}

const taskStatus = async (f: Awaited<ReturnType<typeof openMatter>>, taskId: string) =>
  runInDurableObject(f.stub, (_, ctx) =>
    String(ctx.storage.sql.exec('SELECT status FROM gen_task WHERE task_id=?', taskId).one().status))

it('AT-REVISE 回到第 2 题改答：原位更新，第 3 题的回答保留，等待中的第 4 问重排并按新上下文出题', async () => {
  const f = await openMatter(scenes[0])
  const release4 = gate()
  const prompts: string[] = []
  let turn = 0
  let hungResponse: Response | undefined
  vi.mocked(fakeCompletion).mockImplementation((spec, payload) => {
    if (payload) prompts.push((payload as { messages: { content?: string }[] }).messages.map(m => m.content ?? '').join('\n'))
    turn++
    if (turn === 3) {
      // 第 4 问长时间无输出，改答就发生在这一轮的等待中。
      hungResponse = hungTurn(spec, release4.promise, '晚到的第四问？')
      return hungResponse
    }
    return completionFrames(spec, chat(spec, { next_question: question(turn < 3 ? ['第二问？', '第三问？'][turn - 1] : '改答后的下一问？') }))
  })
  await answer(f, '回答一')
  await answer(f, '回答二')
  const q3 = (await f.snapshot()).messages.at(-1)!
  expect(q3).toMatchObject({ role: 'ai', kind: 'question', done: true, text: '第三问？' })
  // 第三轮回答之后占位已排上；第 4 问挂着不等待（模拟仍在等待模型输出）。
  const third = await accepted(await f.post({ type: 'answer', question: q3.text, text: '回答三', skip: false }))
  const before = await f.snapshot()
  const pending = before.messages.at(-1)!
  expect(pending).toMatchObject({ role: 'ai', kind: 'question', done: false })
  const target = before.messages.find(m => m.role === 'user' && m.text === '回答二')!
  const kept = before.messages.find(m => m.role === 'user' && m.text === '回答三')!

  const revised = await accepted(await f.post({ type: 'reviseAnswer', target: target.id, text: '改答二', skip: false }))
  await f.wait(revised.data.taskId)
  const after = await f.snapshot()

  // 目标回答原位更新：同一编号、位置不动，其后的问题配对不受影响。
  const updated = after.messages.find(m => m.id === target.id)
  expect(updated).toMatchObject({ role: 'user', kind: 'answer', text: '改答二', done: true })
  // 其后已提交的回答与提问原样保留。
  expect(after.messages.find(m => m.id === kept.id)).toMatchObject({ role: 'user', kind: 'answer', text: '回答三' })
  expect(after.messages.some(m => m.kind === 'question' && m.text === '第三问？' && m.done)).toBe(true)
  // 旧占位收成不显示的空 note：对话里不再有等待中的提问，「晚到的第四问」也永不发布。
  expect(after.messages.filter(m => m.role === 'ai' && !m.done)).toEqual([])
  expect(after.messages.some(m => m.text === '晚到的第四问？')).toBe(false)
  expect(after.messages.some(m => m.kind === 'note' && m.text.includes('回答已更新'))).toBe(true)
  // 新问题已按新上下文发布。
  expect(after.messages.at(-1)).toMatchObject({ role: 'ai', kind: 'question', done: true, text: '改答后的下一问？' })
  // dialogue 顺序不变：第 2 题的答已替换为新文字。
  expect(after.dialogue.map(d => d.answer)).toEqual(['回答一', '改答二', '回答三'])
  // 新任务的提示词带上改后的回答与保留的回答，不再出现旧文字。
  const lastPrompt = prompts.at(-1)!
  expect(lastPrompt).toContain(`"utteranceId":"${target.id}"`)
  expect(lastPrompt).toContain(`<ai_said turn="2">第二问？</ai_said>\n<user_said id="${target.id}" turn="2">改答二</user_said>`)
  expect(lastPrompt).toContain(`<ai_said turn="3">第三问？</ai_said>\n<user_said id="${kept.id}" turn="3">回答三</user_said>`)
  expect(lastPrompt).not.toContain('回答二')
  // 放行旧流后，被改答作废的旧任务按退役收尾。
  release4.resolve()
  await expect.poll(() => taskStatus(f, third.data.taskId), { timeout: 8_000 }).toBe("cancelled")
}, 30_000)

it('AT-REVISE 开题原话与未知回答各有明确拒绝；没有等待中的提问时 rethink 拒绝', async () => {
  const f = await openMatter(scenes[1])
  const opening = (await f.snapshot()).messages.find(m => m.role === 'user' && m.kind === 'answer')!
  expect((await f.post({ type: 'reviseAnswer', target: opening.id, text: '改主张' })).status).toBe(422)
  expect((await f.post({ type: 'reviseAnswer', target: 'no-such-answer', text: '改' })).status).toBe(404)
  // 首问已完成且没有待输出占位。
  expect((await f.post({ type: 'rethink' })).status).toBe(422)
})

it('AT-RETHINK 重新思考：旧任务作废，晚到的旧问题不发布，连续点击后仍只有一个新结果', async () => {
  const f = await openMatter(scenes[1])
  const release2 = gate()
  const release3 = gate()
  let turn = 0
  vi.mocked(fakeCompletion).mockImplementation(spec => {
    turn++
    if (turn === 1) return completionFrames(spec, chat(spec, { next_question: question('第二问？') }))
    if (turn === 2) return hungTurn(spec, release2.promise, '晚到的第三问？')
    if (turn === 3) return hungTurn(spec, release3.promise, '更晚的第三问？')
    return completionFrames(spec, chat(spec, { next_question: question('重试后的第三问？') }))
  })
  const first = await answer(f, '第一轮回答')
  const q2 = (await f.snapshot()).messages.at(-1)!
  // 第二轮回答之后占位已排上；任务挂着不等待（模拟 30 秒仍无输出）。
  const second = await accepted(await f.post({ type: 'answer', question: q2.text, text: '第二轮回答', skip: false }))
  const stuck = (await f.snapshot()).messages.at(-1)!
  expect(stuck).toMatchObject({ role: 'ai', kind: 'question', done: false })

  // 第一次重新思考：占位换成新的，旧任务作废。
  const retry = await accepted(await f.post({ type: 'rethink' }))
  expect(retry.data.taskId).not.toBe(second.data.taskId)
  // 连续点击：再点一次也安全，前一个重新思考的任务同样作废。
  const again = await accepted(await f.post({ type: 'rethink' }))
  await f.wait(again.data.taskId)
  const after = await f.snapshot()
  expect(after.messages.at(-1)).toMatchObject({ role: 'ai', kind: 'question', done: true, text: '重试后的第三问？' })
  expect(after.messages.some(m => m.kind === 'question' && (m.text === '晚到的第三问？' || m.text === '更晚的第三问？'))).toBe(false)
  expect(after.messages.filter(m => m.role === 'ai' && !m.done)).toEqual([])

  // 放行两个旧流：晚到的收尾都按退役处理，不覆盖新问题。
  release2.resolve()
  release3.resolve()
  await f.wait(first.data.taskId)
  await expect.poll(() => taskStatus(f, second.data.taskId), { timeout: 8_000 }).toBe("cancelled")
  await expect.poll(() => taskStatus(f, retry.data.taskId), { timeout: 8_000 }).toBe("cancelled")
  const settled = await f.snapshot()
  expect(settled.messages.at(-1)).toMatchObject({ role: 'ai', kind: 'question', done: true, text: '重试后的第三问？' })
  // 新问题仍挂在第二条回答上。
  await runInDurableObject(f.stub, (_, ctx) => {
    const task = ctx.storage.sql.exec('SELECT target_id FROM gen_task WHERE task_id=?', again.data.taskId).one()
    const reply = ctx.storage.sql.exec('SELECT reply_to_message_id FROM message WHERE message_id=?', String(task.target_id)).one()
    expect(String(reply.reply_to_message_id)).toBe(String(settled.messages.find(m => m.text === '第二轮回答')!.id))
  })
}, 30_000)

/** 每一轮把回答记成一条「限制」笔记；words 给出 A1 改写后的措辞，没给就逐字记下。跳过不记。 */
function noteEveryAnswer(words: Record<string, string> = {}) {
  let n = 0
  vi.mocked(fakeCompletion).mockImplementation(spec => {
    const id = (spec.state as { utteranceId?: string }).utteranceId
    const user = id ? spec.transcript?.find(entry => entry.id === id) : undefined
    const opening = spec.transcript?.find(entry => entry.role === 'user')
    const noted = user && user !== opening && !user.skip
    // 「没有」按台账操作标记整项，其余按笔记记下。
    const none = noted && user.text === '没有'
    const notes = noted && !none ? [{ slot: 'limit' as const, value: words[user.text] ?? user.text, status: 'answered' as const, source_message_id: id! }] : []
    const ledger_ops = none ? [{ op: 'mark_none' as const, slot: 'limit' as const, route_id: '', label: '', detail: '', quote: user.text,
      source_message_id: id!, route_quote: '', condition: { label: '', values: [], effects: [] } }] : []
    return completionFrames(spec, chat(spec, { next_question: question('第' + ++n + '问？'), notes, ledger_ops }))
  })
}

async function revise(f: Awaited<ReturnType<typeof openMatter>>, text: string, value: string, skip = false) {
  const target = (await f.snapshot()).messages.find(m => m.role === 'user' && m.text === text)!
  const receipt = await accepted(await f.post({ type: 'reviseAnswer', target: target.id, text: value, skip }))
  await f.wait(receipt.data.taskId)
  return (await f.snapshot()).known.limit
}

it('AT-REVISE-NOTE 这一项只来自被改的回答：改后只剩新值，A1 改写过措辞也一样', async () => {
  const f = await openMatter(scenes[0])
  noteEveryAnswer()
  await answer(f, '存款大概 2 万')
  expect((await f.snapshot()).known.limit).toBe('存款大概 2 万')
  expect(await revise(f, '存款大概 2 万', '存款大概 5 万')).toBe('存款大概 5 万')

  const g = await openMatter(scenes[1])
  noteEveryAnswer({ '我手上存款大概 2 万': '存款约 2 万', '我手上存款大概 5 万': '存款约 5 万' })
  await answer(g, '我手上存款大概 2 万')
  expect((await g.snapshot()).known.limit).toBe('存款约 2 万')
  expect(await revise(g, '我手上存款大概 2 万', '我手上存款大概 5 万')).toBe('存款约 5 万')
}, 30_000)

it('AT-REVISE-NOTE 这一项由两条回答合并：改前一条，只换掉它的那部分，另一条的内容保留', async () => {
  const f = await openMatter(scenes[0])
  noteEveryAnswer()
  await answer(f, '存款大概 2 万')
  await answer(f, '家里每月补贴 1 千')
  expect((await f.snapshot()).known.limit).toBe('存款大概 2 万；家里每月补贴 1 千')
  expect(await revise(f, '存款大概 2 万', '存款大概 5 万')).toBe('家里每月补贴 1 千；存款大概 5 万')
}, 30_000)

it('AT-REVISE-NOTE 改成跳过：撤掉这条回答贡献的内容，其他回答的内容保留', async () => {
  const f = await openMatter(scenes[0])
  noteEveryAnswer()
  await answer(f, '存款大概 2 万')
  await answer(f, '家里每月补贴 1 千')
  expect(await revise(f, '家里每月补贴 1 千', '跳过', true)).toBe('存款大概 2 万')
  // 唯一来源也改成跳过：这一项整条撤掉。
  expect(await revise(f, '存款大概 2 万', '跳过', true)).toBeUndefined()
  // 「没有」的整项标记来自这条回答，改成跳过后同样撤掉。
  await answer(f, '没有')
  expect((await f.snapshot()).knownNotes?.limit?.status).toBe('none')
  await revise(f, '没有', '跳过', true)
  expect((await f.snapshot()).knownNotes?.limit).toBeUndefined()
}, 30_000)

it('AT-REVISE-NOTE A1 改写过的较早回答按来源替换，同文片段属于另一条回答时保留', async () => {
  const f = await openMatter(scenes[0])
  noteEveryAnswer({ '现金大概两万': '手头约两万元', '现金变成五万': '手头约五万元' })
  await answer(f, '现金大概两万')
  await answer(f, '项目需要现金大概两万')
  expect(await revise(f, '现金大概两万', '现金变成五万')).toBe('项目需要现金大概两万；手头约五万元')
}, 30_000)

it('AT-REVISE-NOTE 跳过最后一条后，来源和可改答入口指回仍在的那条回答，连续跳过也不误删', async () => {
  const f = await openMatter(scenes[1])
  noteEveryAnswer({ '有一周空档': '可用七天' })
  await answer(f, '有一周空档')
  await answer(f, '每周要进实验室')
  const before = await f.snapshot()
  const first = before.messages.find(m => m.text === '有一周空档')!
  expect(await revise(f, '每周要进实验室', '跳过', true)).toBe('可用七天')
  expect((await f.snapshot()).knownNotes?.limit?.source).toBe(first.id)
  expect(await revise(f, '跳过', '暂时略过', true)).toBe('可用七天')
  expect(await revise(f, '有一周空档', '跳过', true)).toBeUndefined()
}, 30_000)

it('AT-REVISE-NOTE 旧库无事件时不沿用无法核实的段落，并明确提醒本人复核', async () => {
  const f = await openMatter(scenes[0])
  noteEveryAnswer()
  await answer(f, '前期要加班')
  await answer(f, '前期要加班两个月')
  await runInDurableObject(f.stub, (_, ctx) => {
    const sql = ctx.storage.sql
    sql.exec('UPDATE checklist_item SET background_sources_json=NULL')
    sql.exec('DELETE FROM event_log')
    sql.exec('UPDATE matter_state SET event_floor_seq=seq_high+1')
  })
  expect(await revise(f, '前期要加班', '跳过', true)).toBe('前期要加班两个月')
  expect((await f.snapshot()).messages.some(m => m.kind === 'note' && m.text.includes('复核'))).toBe(true)
}, 30_000)

it('AT-REVISE-NOTE 合并截短的首段仍属于之前的回答，撤掉末段不连带删除', async () => {
  const f = await openMatter(scenes[1])
  noteEveryAnswer()
  const first = '甲'.repeat(280), next = '乙'.repeat(30)
  await answer(f, first)
  await answer(f, next)
  expect((await f.snapshot()).known.limit).toHaveLength(300)
  expect(await revise(f, next, '跳过', true)).toBe('甲'.repeat(269))
}, 30_000)

it('AT-REVISE-NOTE 改题后仍带有旧题背景，更正新题的相似回答不清掉沿用内容', async () => {
  const f = await openMatter(scenes[0])
  noteEveryAnswer()
  await answer(f, '本月要出差两周')
  const original = (await f.snapshot()).knownNotes?.limit?.source
  await accepted(await f.post({ type: 'editClaim', text: '是否明年再决定？', changeType: 'decision' }, undefined, 1))
  await accepted(await f.post({ type: 'reframeTopic' }, undefined, 2))
  await answer(f, '本月要出差')
  expect(await revise(f, '本月要出差', '跳过', true)).toBe('本月要出差两周')
  expect((await f.snapshot()).knownNotes?.limit).toMatchObject({ source: original, carriedFromTopicRevision: 1 })
}, 30_000)

it('AT-REVISE-NOTE 日志重置后从快照还原末段来源，无法核实的段落留在对话供复核', async () => {
  const f = await openMatter(scenes[0])
  noteEveryAnswer()
  await answer(f, 'A；B')
  await answer(f, 'C')
  await runInDurableObject(f.stub, (_, ctx) => {
    const sql = ctx.storage.sql
    sql.exec('UPDATE checklist_item SET background_sources_json=NULL')
    resetMatterEvents(sql, f.id, projectMatter(sql, f.id, 0))
  })
  await answer(f, 'D')
  expect(await revise(f, 'C', '跳过', true)).toBe('D')
  expect((await f.snapshot()).messages.some(m => m.role === 'user' && m.text === 'A；B')).toBe(true)
}, 30_000)

it('AT-REVISE-NOTE 清理全部事件后，仍能撤回改写过的多段旧值，保留相邻回答', async () => {
  const f = await openMatter(scenes[0])
  noteEveryAnswer({ '下周只能抽空': '下周不在；仅晚上' })
  await answer(f, '下周只能抽空')
  await answer(f, '周末有事')
  const ids = (await f.snapshot()).messages.filter(m => m.role === 'user').slice(-2).map(m => m.id)
  await runInDurableObject(f.stub, (_, ctx) => {
    const sql = ctx.storage.sql
    expect(sql.exec("SELECT background_sources_json FROM checklist_item WHERE slot='limit'").one().background_sources_json)
      .toBe(JSON.stringify([[ids[0]], [ids[0]], [ids[1]]]))
    sql.exec('DELETE FROM event_log')
    sql.exec('UPDATE matter_state SET event_floor_seq=seq_high+1')
  })
  expect(await revise(f, '下周只能抽空', '下周有空')).toBe('周末有事；下周有空')
  expect((await f.snapshot()).messages.some(m => m.kind === 'note' && m.text.includes('复核'))).toBe(false)
}, 30_000)

it('AT-REVISE-NOTE 同文两处来源不互相覆盖，撤回最近一次回答只移除它贡献的部分', async () => {
  const f = await openMatter(scenes[1])
  noteEveryAnswer()
  await answer(f, '白天要上课')
  const first = (await f.snapshot()).knownNotes?.limit?.source
  await answer(f, '白天要上课；周末兼职')
  expect((await f.snapshot()).known.limit).toBe('白天要上课；周末兼职')
  await accepted(await f.post({ type: 'undoAnswer' }))
  const kept = await f.snapshot()
  expect(kept.known.limit).toBe('白天要上课')
  expect(kept.knownNotes?.limit?.source).toBe(first)
}, 30_000)
