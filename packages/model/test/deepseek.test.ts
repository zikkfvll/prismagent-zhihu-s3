import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { deepSeekModel, measureWire } from '@prism/model/deepseek'
import { rawFinishReason, type ModelEvent, type ModelMessage, type ModelRequest } from '@prism/model'

const req: ModelRequest = { system: '系统', messages: [{ role: 'user', content: '你好' }],
  tools: [], effort: 'low', timeoutMs: 1500, maxTokens: 200 }
const usage = { prompt_tokens: 15, prompt_cache_hit_tokens: 5, prompt_cache_miss_tokens: 10,
  completion_tokens: 11, total_tokens: 26 }
function sse(events: object[], done = true) {
  const data = ': keepalive\r\n\r\n' + events.map(e => 'data: ' + JSON.stringify(e) + '\r\n\r\n').join('') +
    (done ? 'data: [DONE]\n\n' : '')
  const bytes = Buffer.from(data)
  return new Response(new ReadableStream({ start(controller) {
    for (let i = 0; i < bytes.length; i += 3) controller.enqueue(bytes.subarray(i, i + 3))
    controller.close()
  } }), { headers: { 'x-request-id': 'header' } })
}
function stub(t: TestContext, handler: typeof fetch) {
  const previous = process.env.DEEPSEEK_API_KEY
  process.env.DEEPSEEK_API_KEY = 'offline-test'
  t.after(() => {
    if (previous === undefined) delete process.env.DEEPSEEK_API_KEY
    else process.env.DEEPSEEK_API_KEY = previous
  })
  t.mock.method(globalThis, 'fetch', handler)
  return deepSeekModel()
}
const chunk = (delta: object, finish_reason?: string) => ({ id: 'response1', choices: [{ index: 0, delta, finish_reason }] })

test('流式 UTF-8、分帧原生调用、单独计量、推理按回执续传后清除', async t => {
  const requests: { messages: { reasoning_content?: string, tool_call_id?: string }[] }[] = []
  const model = stub(t, async (url, options) => {
    assert.equal(url, 'https://api.deepseek.com/beta/chat/completions')
    assert.equal(options?.redirect, 'error')
    requests.push(JSON.parse(String(options?.body)))
    if (requests.length > 1) return sse([{ ...chunk({ content: '完成' }, 'stop'), usage }])
    return sse([chunk({ reasoning_content: '仅内存' }),
      chunk({ tool_calls: [{ index: 0, id: 'c', function: { name: 'foo', arguments: '{"字":' } }] }),
      chunk({ tool_calls: [{ index: 0, function: { arguments: '1}' } }] }, 'tool_calls'),
      { choices: [], usage }])
  })
  async function run(messages: readonly ModelMessage[]) {
    const out: ModelEvent[] = []
    for await (const e of model.generate({ ...req, messages }, new AbortController().signal)) out.push(e)
    return out
  }
  const events = await run(req.messages)
  assert.doesNotMatch(JSON.stringify(events), /仅内存/)
  assert.deepEqual(events.slice(-2), [{ type: 'usage', providerRequestId: 'response1',
    usage: { inputHitTokens: 5, inputMissTokens: 10, outputTokens: 11 } }, { type: 'done', stopReason: 'tool_calls' }])
  const call = events[2]
  assert.ok(call.type === 'tool_call' && call.argsJson === '{"字":1}')
  const tail: ModelMessage[] = [{ role: 'assistant', content: '', calls: [call] },
    { role: 'tool', callId: 'c', content: '已完成' }]
  assert.deepEqual((await run(tail))[0], { type: 'text_delta', text: '完成' })
  assert.equal(requests[1].messages[1].reasoning_content, '仅内存')
  assert.equal(requests[1].messages[2].tool_call_id, 'c')
  model.discardReasoning()
  await run(tail)
  assert.equal(requests[2].messages[1].reasoning_content, undefined)
})

test('同帧用户取消先交嵌套用量，缺少 DONE 的流交票后报错', async t => {
  const model = stub(t, async () => sse([{ choices: [{ index: 0, delta: { content: '末帧' }, finish_reason: 'stop' }], usage }], false))
  for (const abort of [true, false]) {
    const ac = new AbortController(), out: ModelEvent[] = []
    await assert.rejects(async () => {
      for await (const e of model.generate(req, ac.signal)) {
        out.push(e)
        if (abort) ac.abort()
      }
    }, abort ? { name: 'AbortError' } : /stream_interrupted/)
    assert.equal(out.length, 2)
    assert.ok(out[1].type === 'usage' && out[1].providerRequestId === 'header')
  }
})
test('错误只交状态与重试时长，不回显供应商正文或请求', async t => {
  const model = stub(t, async () => new Response('private echo', { status: 429, headers: { 'Retry-After': '3' } }))
  await assert.rejects(model.generate(req, new AbortController().signal)[Symbol.asyncIterator]().next(),
    { message: 'upstream_http', status: 429, retryAfterMs: 3000 })
})

test('缺少供应商请求号、用量有矛盾时不能签发回执', async t => {
  let missing = true
  const model = stub(t, async () => {
    if (!missing) return sse([{ ...chunk({}, 'stop'), usage: { ...usage, total_tokens: 42 } }])
    const res = sse([{ choices: [], usage }])
    res.headers.delete('x-request-id')
    return res
  })
  const first = () => model.generate(req, new AbortController().signal)[Symbol.asyncIterator]().next()
  await assert.rejects(first(), /invalid_provider_request_id/)
  missing = false
  await assert.rejects(first(), /invalid_usage/)
})

test('只有显式要求 JSON 的无工具请求启用 JSON 输出，并计入派发估算', async t => {
  const formats: unknown[] = []
  const model = stub(t, async (_, options) => {
    formats.push(JSON.parse(String(options?.body)).response_format)
    return sse([{ ...chunk({ content: '{}' }, 'stop'), usage }])
  })
  const guard = {...req, jsonObject:true}
  assert.ok(measureWire(guard) > measureWire(req))
  for (const request of [guard,req]) {
    for await (const event of model.generate(request,new AbortController().signal)) assert.ok(event.type)
  }
  assert.deepEqual(formats,[{type:'json_object'},undefined])
})

test('禁用工具补答不发任何工具定义，保留未经归类的供应商停止原因供核验', async t => {
  const model = stub(t, async (_, options) => {
    const sent = JSON.parse(String(options?.body))
    assert.equal(Object.hasOwn(sent, 'tools'), false)
    assert.equal(sent.tool_choice, 'none')
    assert.equal(sent.reasoning_effort, 'low')
    return sse([{ ...chunk({ content: '自然答复' }, 'other_stop'), usage }])
  })
  const out: ModelEvent[] = []
  for await (const event of model.generate({ ...req, tools: [] }, new AbortController().signal)) out.push(event)
  const last = out.at(-1)!
  assert.deepEqual(last, { type: 'done', stopReason: 'unknown' })
  assert.ok(last.type === 'done')
  assert.equal(rawFinishReason(last), 'other_stop')
})

test('主旁审同名调用隔离，清理兄弟不中断主路，续传仅在本轮，测量含续传字节', async t=>{
  const sent:{messages:{reasoning_content?:string}[],thinking:{type:string},tool_choice:unknown}[]=[]
  const root=stub(t,async(_,options)=>{
    const body=JSON.parse(String(options?.body))
    sent.push(body)
    const part={index:0,id:'same',function:{name:'lookup',arguments:'{}'}}
    return sse([chunk({reasoning_content:body.messages[0].content+'-仅本实例'}),
      {...chunk({tool_calls:[part]},'tool_calls'),usage}])
  })
  const main=root.fork!(),side=root.fork!(false),guard=root.fork!(false)
  const signal=new AbortController().signal
  const call={index:0,callId:'same',name:'lookup',argsJson:'{}'}
  const tail:ModelRequest={...req,messages:[{role:'assistant',content:'',calls:[call]},{role:'tool',callId:'same',content:'返回'}]}
  async function run(model:typeof root,request:ModelRequest) {
    for await(const event of model.generate(request,signal)) assert.doesNotMatch(JSON.stringify(event),/仅本实例/)
  }
  const tools:ModelRequest['tools']=[{type:'function',function:{name:'ask_user',strict:true,description:'',parameters:{}}}]
  const forced={type:'function' as const,function:{name:'ask_user'}}
  const stream=main.generate({...req,system:'主',tools,toolChoice:forced},signal)[Symbol.asyncIterator]()
  assert.equal((await stream.next()).done,false)
  await run(side,{...req,system:'旁'})
  await run(guard,{...req,system:'审'})
  side.discardReasoning()
  guard.discardReasoning()
  while(!(await stream.next()).done) { /* 收到末帧后才能续传 */ }
  assert.deepEqual(sent[0].tool_choice,forced)
  assert.equal(sent[0].thinking.type,'enabled')
  assert.ok(sent.slice(1).every(r=>r.thinking.type==='disabled'&&r.tool_choice==='none'))
  assert.ok(measureWire(tail,main)>measureWire(tail,side))
  assert.equal(measureWire(tail,side),measureWire(tail))
  await run(main,tail)
  assert.equal(sent.at(-1)?.messages[1].reasoning_content,'主-仅本实例')
  await run(root.fork!(),tail)
  assert.equal(sent.at(-1)?.messages[1].reasoning_content,undefined)
  main.discardReasoning()
  assert.equal(measureWire(tail,main),measureWire(tail))
})
