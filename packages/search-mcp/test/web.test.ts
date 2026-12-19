import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { createOfflineSearch, deepseekProvider, type DeepseekOptions, type Grant } from '../src/index.ts'
import { credentials, errorIs, limits, now, scope } from './setup.ts'

const query = '读研还是工作'
const grant = (site: string, platform: 'web' | 'zhihu' | 'personal' = 'web'): Grant => ({
  scope,queries:[query],expiresAtMs:now+300_000,maxCalls:20,maxCostMicros:100_000,
  sources:[{ provider:'deepseek',site,platform,termsVersion:'deepseek-2026-12',priceVersion:'deepseek-2026-12' }],
})
// 2026-12-19 实测的真实字段形状：summary 而非 snippet，带 site_name，链接末尾有 #1。
const real = [
  { title:'不读研就会低人一等吗',site_name:'全国高校思想政治工作网',url:'https://sizhengwang.cn/a/1.shtml#1',
    summary:'应届毕业生应该读研还是工作？',authority:4,date:'2025-10-16T16:00:00+00:00' },
  { title:'专栏',site_name:'知乎专栏',url:'https://zhuanlan.zhihu.com/p/2#1',summary:'另一篇',snippet:'',content:null },
  { title:'坏链接',url:'http://insecure.example.com/x',summary:'不是 https' },
  { title:'带账号',url:'https://user:pw@evil.example.com/x',summary:'不允许' },
]
function rig(site: string, body: unknown, options: DeepseekOptions = { enabled:true,apiKey:'sk-test-key' }) {
  const calls: RequestInit[] = []
  const fetch = (async (_: string, init: RequestInit) => {
    calls.push(init)
    return new Response(JSON.stringify(body),{status:200})
  }) as typeof globalThis.fetch
  const service = createOfflineSearch({
    providers:[deepseekProvider({ rate:{second:100,minute:1000,day:1000},...options,fetch })],
    limits,current:() => true,now:() => now,
  })
  return { service,calls,client:service.session(scope),meta:credentials(service,grant(site)) }
}

test('Web · 不限站检索不加 site:，用真实字段 summary 作片段，站名和干净链接保留，非 https 与带账号链接剔除', async () => {
  const r = rig('*',{results:real})
  const result = await r.client.search(r.meta(),{ query,site:'*',count:10 })
  assert.deepEqual(JSON.parse(String(r.calls[0].body)),{ query,count:10,need_content:false })
  assert.equal(result.status,'ok')
  assert.deepEqual(result.hits.map(h => h.originalUrl),['https://sizhengwang.cn/a/1.shtml','https://zhuanlan.zhihu.com/p/2'])
  assert.deepEqual(result.hits.map(h => h.snippet),['应届毕业生应该读研还是工作？','另一篇'])
  assert.deepEqual(result.hits.map(h => h.siteName),['全国高校思想政治工作网','知乎专栏'])
  assert.equal(result.excluded.out_of_scope,2)
  assert.equal(result.settled_micros,5000)
})

test('Web · 限站检索仍加 site: 并只收本站结果', async () => {
  const r = rig('zhihu.com',{results:real})
  const result = await r.client.search(r.meta(),{ query,site:'zhihu.com',count:5 })
  assert.equal(JSON.parse(String(r.calls[0].body)).query,`${query} site:zhihu.com`)
  assert.deepEqual(result.hits.map(h => h.originalUrl),['https://zhuanlan.zhihu.com/p/2'])
})

test('Web · 同一页面带不同片段只留一条', async () => {
  const r = rig('*',{results:[real[0],{...real[0],url:'https://sizhengwang.cn/a/1.shtml#2'}]})
  const result = await r.client.search(r.meta(),{ query,site:'*',count:5 })
  assert.equal(result.hits.length,1)
  assert.equal(result.excluded.duplicate,1)
})

test('Web · * 只能配 web 来源；不限站不能冒充本人材料或知乎平台', () => {
  const service = createOfflineSearch({ providers:[deepseekProvider({ enabled:true,apiKey:'sk-test-key' })],limits,current:() => true,now:() => now })
  assert.throws(() => service.issue(grant('*','zhihu')),errorIs('NO_GRANT'))
  assert.throws(() => service.issue(grant('*','personal')),errorIs('NO_GRANT'))
  assert.ok(service.issue(grant('*','web')))
})
