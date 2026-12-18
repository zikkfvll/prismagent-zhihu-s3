import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { createOfflineSearch, deepseekProvider, deepseekSearchUrl, type DeepseekOptions, type Grant } from '../src/index.ts'
import { credentials, errorIs, limits, now, scope } from './setup.ts'

const site = 'zhihu.com', query = '秋招怎么选'
const args = { query,site,count:5 }
const grant: Grant = {
  scope,queries:[query,'秋招 site:douyin.com'],expiresAtMs:now+300_000,maxCalls:20,maxCostMicros:100_000,
  sources:[{ provider:'deepseek',site,platform:'web',termsVersion:'deepseek-2026-12',priceVersion:'deepseek-2026-12' }],
}
const results = [
  { title:'如何选 offer',url:'https://www.zhihu.com/question/1',snippet:'片段一',summary:'长摘要',content:'',date:'2026-06-01T00:00:00+00:00' },
  { title:'专栏',url:'https://zhuanlan.zhihu.com/p/2',snippet:'片段二',date:null },
  { title:'站外',url:'https://example.com/x',snippet:'站外片段' },
]
type Reply = Response | Promise<Response> | ((signal: AbortSignal) => Promise<Response>)
const json = (status: number, value: unknown) => new Response(JSON.stringify(value),{status})

function rig(replies: Reply[], options: DeepseekOptions = { enabled:true,apiKey:'sk-test-key' }) {
  const calls: { url:string, init:RequestInit }[] = []
  const fetch = (async (url: string, init: RequestInit) => {
    calls.push({ url,init })
    const reply = replies.shift() ?? json(200,{results:[]})
    return typeof reply === 'function' ? reply(init.signal!) : reply
  }) as typeof globalThis.fetch
  const service = createOfflineSearch({
    providers:[deepseekProvider({ rate:{second:100,minute:1000,day:1000},...options,fetch })],
    limits,current:() => true,now:() => now,
  })
  return { service,calls,client:service.session(scope),meta:credentials(service,grant) }
}

test('DeepSeek · 未显式启用或缺 key 时不出网、不计费', async () => {
  for (const options of [{ apiKey:'sk-test-key' },{ enabled:true },{}] as DeepseekOptions[]) {
    const r = rig([],options)
    const result = await r.client.search(r.meta(),args)
    assert.equal(result.status,'failed')
    assert.equal(result.error,'PROVIDER_STOPPED')
    assert.equal(result.settled_micros,0)
    assert.equal(r.calls.length,0)
    assert.deepEqual(r.service.totals(scope).run,{ limit:limits.run,settled:0,reserved:0,pending:0 })
  }
})

test('DeepSeek · 成功只发批准的词、站点和条数，站外结果剔除，片段不当原话，按本地账计 5000 微元', async () => {
  const r = rig([json(200,{results})])
  const key = r.meta()
  const result = await r.client.search(key,args)
  assert.equal(r.calls.length,1)
  const [{ url,init }] = r.calls
  assert.equal(url,deepseekSearchUrl)
  assert.equal(init.method,'POST')
  assert.equal(init.redirect,'error')
  assert.deepEqual(JSON.parse(String(init.body)),{ query:`${query} site:${site}`,count:5,need_content:false })
  assert.equal((init.headers as Record<string,string>).authorization,'Bearer sk-test-key')
  assert.equal(result.status,'ok')
  assert.deepEqual(result.hits.map(h => [h.originalUrl,h.kind]),[[results[0].url,'snippet'],[results[1].url,'snippet']])
  assert.equal(result.hits[0].publishedAt,Date.parse(results[0].date!))
  assert.equal(result.excluded.out_of_scope,1)
  assert.equal(result.settled_micros,5000)
  const [receipt] = r.service.attempts(scope,key.request_id)
  assert.equal(receipt.status,'estimated')
  assert.equal(receipt.amount,5000)
  // 供应商后台账单金额一致时确认，不一致冻结。
  const proof = { providerReceiptId:'bill-1',billed:true,inputHit:0,inputMiss:0,output:0 }
  assert.equal(r.service.reconcile(scope,'deepseek',receipt.requestId,proof).status,'reconciled')
  // 不请求正文，读取只回摘要，不再出网。
  const read = await r.client.readSource(r.meta(),{ ref:result.hits[0].ref,start_index:0,max_length:100 })
  assert.deepEqual(read,{ kind:'summary_only',ref:result.hits[0].ref,error:'SUMMARY_ONLY' })
  assert.equal(r.calls.length,1)
})

test('DeepSeek · 本地账与回执金额不一致时冻结', async () => {
  const r = rig([json(200,{results:[]})])
  const key = r.meta()
  await r.client.search(key,args)
  const [receipt] = r.service.attempts(scope,key.request_id)
  const proof = { providerReceiptId:'bill-2',billed:true,inputHit:0,inputMiss:0,output:0 }
  assert.throws(() => r.service.reconcile(scope,'deepseek',receipt.requestId,proof),errorIs('FROZEN'))
})

test('DeepSeek · 200 空结果不计费', async () => {
  const r = rig([json(200,{results:[]})])
  const result = await r.client.search(r.meta(),args)
  assert.equal(result.status,'empty')
  assert.equal(result.error,'UPSTREAM_EMPTY')
  assert.equal(result.settled_micros,0)
  assert.equal(r.service.totals(scope).run.settled,0)
})

test('DeepSeek · 408/429/5xx 记临时故障且不重试，连续三次开路', async () => {
  for (const status of [408,429,500,503,504]) {
    const r = rig([json(status,{error:{message:'x'}})])
    const result = await r.client.search(r.meta(),args)
    assert.deepEqual([result.status,result.error,result.settled_micros,r.calls.length],['failed','UPSTREAM_FAILED',0,1])
  }
  const r = rig([500,503,429].map(s => json(s,{})))
  for (let i = 0; i < 3; i++) await r.client.search(r.meta(),args)
  await assert.rejects(r.client.search(r.meta(),args),errorIs('CIRCUIT_OPEN'))
  assert.equal(r.calls.length,3)
})

test('DeepSeek · 其他 4xx 不重试；401/402/403 停止且之后不再出网', async () => {
  for (const status of [400,404,413,422]) {
    const r = rig([json(status,{})])
    const result = await r.client.search(r.meta(),args)
    assert.deepEqual([result.status,result.error,r.calls.length],['failed','INVALID_INPUT',1])
  }
  for (const status of [401,402,403]) {
    const r = rig([json(status,{}),json(200,{results})])
    const first = await r.client.search(r.meta(),args)
    const again = await r.client.search(r.meta(),args)
    assert.deepEqual([first.error,again.error,r.calls.length],['PROVIDER_STOPPED','PROVIDER_STOPPED',1])
    assert.equal(r.service.totals(scope).run.settled,0)
  }
})

test('DeepSeek · 超时中止请求，费用按最坏留待核', async () => {
  const hang = (signal: AbortSignal) => new Promise<Response>((_,reject) =>
    signal.addEventListener('abort',() => reject(signal.reason),{once:true}))
  const r = rig([hang])
  const key = r.meta({ deadline_ms:now+30 })
  await assert.rejects(r.client.search(key,args),errorIs('DEADLINE'))
  assert.equal(r.calls[0].init.signal!.aborted,true)
  assert.deepEqual(r.service.totals(scope).run,{ limit:limits.run,settled:0,reserved:0,pending:5000 })
  assert.equal(r.service.attempts(scope,key.request_id)[0].status,'estimated')
})

test('DeepSeek · 200 但响应读不全记未知；词内自带 site: 拒绝且不出网', async () => {
  const r = rig([new Response('{"results":[',{status:200})])
  const broken = await r.client.search(r.meta(),args)
  assert.deepEqual([broken.status,broken.pending_micros],['unknown',5000])
  const sneaky = await r.client.search(r.meta(),{ ...args,query:'秋招 site:douyin.com' })
  assert.deepEqual([sneaky.error,r.calls.length],['INVALID_INPUT',1])
})
