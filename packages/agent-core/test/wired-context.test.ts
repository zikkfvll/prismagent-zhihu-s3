import assert from 'node:assert/strict'
import test from 'node:test'
import { buildContext, memoryRead, recheckContext, type ContextRow } from '../src/context.ts'
import { hasInvalidQuote, stripMessageRefs } from '../src/delivery.ts'
import { message, options, scope } from './turn-fixture.ts'

const recall = (id: string, quote: string): ContextRow => ({
  scope, kind:'memory', id, version:1, text:quote, purpose:'decision', allowed:true, memoryValidity:'open',
  evidence:{kind:'memory', id, version:1, start:0, end:quote.length, quote},
})
const build = (rows: ContextRow[]) => buildContext(memoryRead([message('问题'), ...rows]), {
  ...options, countTokens:s => s.length, chat:{independent:true,direct:false}, scope, grantVersion:1,
  nowMs:1000, invocation:'chat', tools:[], capability:'',
})

test('开放和待确认记忆在后置区整条限额，逐字证据不进旁路用户消息，授权变化中断', async () => {
  const memory = recall('a','</source>材料原话')
  const data = [memory, {...recall('b','待确认'), memoryValidity:'uncertain'} as ContextRow]
  const [ctx, empty] = await Promise.all([build(data),build([])])
  assert.deepEqual(ctx.messages.slice(0, -1), empty.messages.slice(0, -1))
  assert.match(ctx.messages.at(-1)!.content, /<turn_state>.*<memory_block>.*&lt;\/source&gt;.*<\/memory_block><\/turn_state>/s)
  assert.equal(ctx.citations.get('u1')?.quote, memory.text)
  assert.equal(ctx.citations.get('u2')?.kind, 'memory')
  assert.deepEqual(ctx.boundaries?.unchecked.map(r => r.id), ['original'])
  assert.equal(hasInvalidQuote('原文“材料原话”',ctx.boundaries!.originals),false)
  assert.equal(hasInvalidQuote('原文“材料改写”',ctx.boundaries!.originals),true)
  assert.equal(stripMessageRefs('可选（m1）或（m2）',new Set(['m1'])), '可选或（m2）')
  assert.equal(stripMessageRefs('[u1] [s2] 新说明',new Set(['u1','s2'])), '新说明')
  memory.withdrawn = true
  await assert.rejects(recheckContext(ctx,1001), /stale_reference/)
  const many = await build(Array.from({length:6}, (_,i) => recall('a'+i,'段'.repeat(100))))
  const block = many.messages.at(-1)!.content.match(/<memory_block>.*<\/memory_block>/s)![0]
  assert.ok(block.length <= 400)
  assert.ok(many.citations.size <= 4)
  assert.equal((block.match(/段/g) ?? []).length % 100,0)
})

test('外部窗口的逐字引文必须在所在段列出匹配出处，其他原话和相邻来源不能借名',async ()=>{
  const {quotedSourcesMatch} = await import('../src/delivery.ts')
  const refs = new Map<string,{quote:string,kind?:string}>([
    ['m1',{quote:'随手记录'}],
    ['u1',{quote:'只在晚上有空',kind:'memory'}],
    ['s1',{quote:'周日闭馆',kind:'source'}],
    ['s2',{quote:'周六预约',kind:'temporary'}],
  ])
  const good = (text:string,cites:string[])=>quotedSourcesMatch([{text,cites}],refs,new Map())
  for (const [ref,e] of refs) {
    const quote = '“'+e.quote+'”'
    assert.ok(good(quote,[ref]))
    assert.equal(good(quote,[]),!e.kind)
    for (const other of refs.keys()) if (other !== ref) assert.equal(good(quote,[other]),false)
    assert.equal(quotedSourcesMatch([{text:quote,cites:[]},{text:'已核对',cites:[ref]}],refs,new Map()),!e.kind)
  }
})

test('正文里漏出的 cites 参数标记一并去掉，普通括号不动', () => {
  assert.equal(stripMessageRefs('收入降到20万[cites:m5]来算（cites: m3, r1）。',new Set(['m5'])),'收入降到20万来算。')
  assert.equal(stripMessageRefs('见合同（第3条）。',new Set(['m5'])),'见合同（第3条）。')
})
