import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { createOfflineSearch, personalProvider, type PersonalMaterial, type Read, type Scope } from '../src/index.ts'
import { withinSite } from '../src/providers.ts'
import { args, credentials, doc, errorIs, grant, limits, now, rig, scope, source } from './setup.ts'

test('令牌绑定七个主体与版本字段，跨人、换题、换用途或重签不得复用',async () => {
  const r = rig(), token = r.meta()
  for (const [key,value] of Object.entries(scope)) {
    const other:Scope = {...scope,[key]:typeof value === 'number' ? value+1 : value+'2'}
    await assert.rejects(r.service.session(other).search(token,args),errorIs('NO_GRANT'))
  }
  assert.throws(() => r.service.issue(grant),errorIs('NO_GRANT'))
  await assert.rejects(r.client.search({...token,token:'0'.repeat(64)},args),errorIs('NO_GRANT'))
  assert.equal(r.calls.length,0)
})

test('精确词与域名、价表和条款版本在派发前复核；词错不影响后续合法请求',async () => {
  const r = rig()
  for (const query of ['未获批','本周 site:extra.test','本周\n聊天记录']) {
    try { await r.client.search(r.meta(),{...args,query}); assert.fail('不应派发') }
    catch (e) { assert(e instanceof Error && ['NO_GRANT','ZodError'].some(v => e.message === v || e.name === v)) }
  }
  await assert.rejects(r.client.search(r.meta(),{...args,site:'child.evidence.test'}),errorIs('SITE_NOT_PERMITTED'))
  for (const change of [{priceVersion:'v2'},{termsVersion:'v2'},{platform:'zhihu' as const}]) {
    const bad = rig({},{sources:[{...source,...change}]})
    await assert.rejects(bad.client.search(bad.meta(),args),errorIs('TERMS_DENIED'))
    assert.equal(bad.calls.length,0)
  }
  const noFilter = rig({siteFilter:'none'})
  await assert.rejects(noFilter.client.search(noFilter.meta(),args),errorIs('UNSUPPORTED_FILTER'))
  assert.equal(noFilter.calls.length,0)
  assert.equal(r.calls.length,0)
  assert.equal((await r.client.search(r.meta(),args)).status,'ok')
})

test('签发时复制数组，授权范围不因宿主对象被修改而扩大',async () => {
  const queries = [args.query], allowed = {...source,original:{...source.original!}}
  const r = rig({},{sources:[allowed],queries})
  queries.push('新增词')
  allowed.site = 'outside.test'
  allowed.original.max_length = 10_000
  await assert.rejects(r.client.search(r.meta(),{...args,query:'新增词'}),errorIs('NO_GRANT'))
  await assert.rejects(r.client.search(r.meta(),{...args,site:'outside.test'}),errorIs('SITE_NOT_PERMITTED'))
  const ref = (await r.client.search(r.meta(),args)).hits[0].ref
  await assert.rejects(r.client.readSource(r.meta(),{ref,start_index:0,max_length:201}),errorIs('NO_GRANT'))
  assert.equal(r.calls.length,1)
})

test('同一结果只能在当前授权快照内读，错代号或任意地址均拒绝',async () => {
  const r = rig(), ref = (await r.client.search(r.meta(),args)).hits[0].ref
  const s = {...scope,grantVersion:2}, second = r.service.session(s), next = credentials(r.service,{...grant,scope:s})
  const read = {ref,start_index:0,max_length:2}
  await assert.rejects(second.readSource(next(),read),errorIs('INVALID_SOURCE'))
  await assert.rejects(r.client.readSource(r.meta(),{...read,ref:'s_'+'0'.repeat(24)}),errorIs('INVALID_SOURCE'))
  assert.throws(() => r.client.readSource(r.meta(),{...read,url:'https://evidence.test'} as Read))
  assert.throws(() => r.client.readSource(r.meta(),{...read,ref:'https://evidence.test'}))
  assert.equal(r.calls.length,1)
})

test('已审批的原文按 UTF-16 分块，拒绝越界或拆分代理对；外发仅含短指纹与允许字段',async () => {
  const r = rig({},{sources:[{...source,original:{start_index:1,max_length:8}}]})
  const meta = r.meta()
  const [hit] = (await r.client.search(meta,args)).hits
  assert.equal(hit.kind,'snippet')
  assert.doesNotMatch(JSON.stringify(hit),/请备好/)
  const read = (start_index:number,max_length:number) => r.client.readSource(r.meta(),{ref:hit.ref,start_index,max_length})
  await assert.rejects(read(0,2),errorIs('NO_GRANT'))
  await assert.rejects(read(1,10),errorIs('NO_GRANT'))
  await assert.rejects(read(3,1),errorIs('INVALID_INPUT'))
  const part = await read(1,5)
  assert.equal(part.kind,'original')
  assert.equal(part.text,doc.text.slice(1,6))
  assert.equal(part.total_length,doc.text.length)
  assert.equal(part.truncated,true)
  assert.equal(part.version,doc.version)
  assert.equal(part.start_index,1)
  assert.equal(r.calls.length,2)
  for (const outgoing of r.calls) {
    assert.match(outgoing.user_id,/^[a-f0-9]{64}$/)
    assert.equal(outgoing.user_id,r.calls[0].user_id)
    assert.notEqual(outgoing.request_id,meta.request_id)
    assert.equal(JSON.stringify(outgoing).includes(meta.token),false)
    assert.doesNotMatch(JSON.stringify(outgoing),/scope\.|请备好|https:/)
  }
  assert.notEqual(r.calls[0].request_id,r.calls[1].request_id)
  assert.deepEqual(r.calls[1].args,{sourceId:doc.sourceId,version:doc.version,start_index:1,max_length:5})
})

test('站点采用解析后的完整域或子域，原址不变，只在去重时去跟踪参数',() => {
  const site = source.site
  assert.equal(withinSite('https://news.evidence.test/a?b=2&utm_source=x&a=1#top',site),'https://news.evidence.test/a?a=1&b=2')
  for (const url of ['https://evidence.test.extra.test','https://newevidence.test','https://admin@evidence.test',
    'https://evidence.test:8443','http://evidence.test','https://127.0.0.1','file:///etc/hosts','javascript:alert(1)','bad url']) {
    assert.equal(withinSite(url,site),null)
  }
})

test('只有摘要、robots 未知或 5xx、私网解析、混合解析及超量正文都不触发二次调用',async () => {
  for (const [patch,expected] of [
    [{text:undefined},'SUMMARY_ONLY'],[{robots:undefined},'ROBOTS_DISALLOW'],[{robots:503},'ROBOTS_DISALLOW'],
    [{robots:'disallow'},'ROBOTS_DISALLOW'],[{addresses:[]},'INVALID_SOURCE'],
    [{addresses:['192.168.0.1','93.184.216.34']},'INVALID_SOURCE'],[{addresses:['169.254.169.254']},'INVALID_SOURCE'],
    [{addresses:['::1']},'INVALID_SOURCE'],[{addresses:['127.0.0.1']},'INVALID_SOURCE'],
    [{text:'字'.repeat(1_750_000)},'TOO_LARGE'],
  ] as const) {
    const r = rig({records:[{...doc,...patch,addresses:[...('addresses' in patch ? patch.addresses : doc.addresses)]}]})
    const ref = (await r.client.search(r.meta(),args)).hits[0].ref
    const response = await r.client.readSource(r.meta(),{ref,start_index:0,max_length:1})
    assert.deepEqual(response,{kind:'summary_only',ref,error:expected})
    assert.equal(r.calls.length,1)
  }
})

test('没有单独原文许可时摘要不能升格为证据',async () => {
  const r = rig({records:[{...doc,addresses:[...doc.addresses],summary:true}]},{sources:[{...source,original:undefined}]})
  const hit = (await r.client.search(r.meta(),args)).hits[0]
  assert.equal(hit.kind,'summary')
  const reply = await r.client.readSource(r.meta(),{ref:hit.ref,start_index:0,max_length:20})
  assert.equal(reply.kind,'summary_only')
  assert.equal(reply.error,'SUMMARY_ONLY')
  assert(!('text' in reply))
  assert.equal(r.calls.length,1)
})

test('缓存命中须重验，过期查询重新记账，旧请求不能冒领新结果，撤权后无缓存和原文',async () => {
  const r = rig({cacheMs:2000}), original = r.meta()
  const a = await r.client.search(original,args)
  a.hits[0].title = '篡改'
  const replay = await r.client.search(original,args)
  assert.equal(replay.hits[0].title,doc.title)
  const b = await r.client.search(r.meta(),args)
  assert.equal(b.cached_micros,5000)
  assert.deepEqual(b.attempts,[])
  assert.equal(b.settled_micros,0)
  assert.equal(b.hits[0].ref,a.hits[0].ref)
  assert.equal(r.calls.length,1)
  r.tick(2000)
  const c = await r.client.search(r.meta(),args)
  assert.notEqual(c.hits[0].ref,a.hits[0].ref)
  await assert.rejects(r.client.search(original,args),errorIs('REPLAY_EXPIRED'))
  r.invalidate()
  await assert.rejects(r.client.search(r.meta(),args),errorIs('NO_GRANT'))
  await assert.rejects(r.client.readSource(r.meta(),{ref:c.hits[0].ref,start_index:0,max_length:1}),errorIs('NO_GRANT'))
  assert.equal(r.calls.length,2)
})

test('材料有效期先于缓存与授权过期，过期后不得展示或读取',async () => {
  const r = rig({records:[{...doc,addresses:[...doc.addresses],expiresAt:now+50}],cacheMs:1000})
  const [hit] = (await r.client.search(r.meta(),args)).hits
  assert.equal(hit.expiresAt,now+50)
  r.tick(50)
  assert.throws(() => r.client.verify(r.meta(),[hit.ref]),errorIs('INVALID_SOURCE'))
  await assert.rejects(r.client.readSource(r.meta(),{ref:hit.ref,start_index:0,max_length:1}),errorIs('INVALID_SOURCE'))
  assert.equal((await r.client.search(r.meta(),args)).hits.length,0)
})

test('撤权立即中止在途请求，宿主仍可按请求号核账，迟到结果绝不恢复业务',async () => {
  const started = Promise.withResolvers<void>(), late = Promise.withResolvers<'ok'>()
  const r = rig({cacheMs:1000,respond:() => { started.resolve(); return late.promise }})
  const meta = r.meta(), pending = r.client.search(meta,args)
  await started.promise
  r.service.revoke(scope)
  await assert.rejects(pending,errorIs('NO_GRANT'))
  assert.equal(r.calls[0].signal.aborted,true)
  assert.equal(r.service.attempts(scope,meta.request_id)[0].state,'pending')
  late.resolve('ok')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(r.service.attempts(scope,meta.request_id)[0].state,'settled')
  await assert.rejects(r.client.search(meta,args),errorIs('NO_GRANT'))
  assert.throws(() => r.service.issue(grant),errorIs('NO_GRANT'))
  assert.equal(r.calls.length,1)
})

test('授权与时限到期、预先取消和次数耗尽均禁止新增尝试',async () => {
  const r = rig({},{maxCalls:1})
  await assert.rejects(r.client.search(r.meta({deadline_ms:now}),args),errorIs('DEADLINE'))
  await assert.rejects(r.client.search(r.meta(),args,AbortSignal.abort()),errorIs('CANCELLED'))
  await r.client.search(r.meta(),args)
  await assert.rejects(r.client.search(r.meta(),args),errorIs('BUDGET_EXCEEDED'))
  r.tick(300_000)
  await assert.rejects(r.client.search(r.meta(),args),errorIs('GRANT_EXPIRED'))
  assert.equal(r.calls.length,1)
})

test('本人材料只在授权事项、题目和用途内使用，按当前版本检查删除，费用为零',async () => {
  const item:PersonalMaterial = {
    userId:scope.userId,matterId:scope.matterId,topicRevision:scope.topicRevision,purpose:scope.purpose,
    sourceId:'own-id',version:1,title:doc.title,text:doc.text,expiresAt:now+1000,
  }
  const records = [item,{...item,userId:'u2'},{...item,matterId:'m2'},{...item,topicRevision:2},{...item,purpose:'p2'}]
  const service = createOfflineSearch({providers:[personalProvider(() => records)],current:() => true,limits,now:() => now})
  const client = service.session(scope)
  const key = credentials(service,{...grant,maxCostMicros:0,sources:[{
    ...source,provider:'personal',site:'personal',platform:'personal',
  }]})
  const result = await client.search(key(),{...args,site:'personal'})
  assert.equal(result.hits.length,1)
  const [hit] = result.hits
  assert.equal(hit.originalUrl,null)
  assert.equal(hit.kind,'metadata')
  assert.equal(hit.snippet,'')
  const read = {ref:hit.ref,start_index:0,max_length:100}
  const body = await client.readSource(key(),read)
  assert.equal(body.kind,'original')
  assert.equal(body.text,doc.text)
  assert.equal(service.totals(scope).run.settled,0)
  item.version++
  await assert.rejects(client.readSource(key(),read),errorIs('INVALID_SOURCE'))
  records.shift()
  await assert.rejects(client.readSource(key(),read),errorIs('INVALID_SOURCE'))
})

test('本人材料按授权清单和原文区间检索，不从未授权范围推断内容',async () => {
  const records:PersonalMaterial[] = ['first','second'].map(sourceId => ({
    userId:scope.userId,matterId:scope.matterId,topicRevision:scope.topicRevision,purpose:scope.purpose,
    sourceId,version:1,title:'材料',text:'允许的词不应外泄',expiresAt:now+5000,
  }))
  const service = createOfflineSearch({providers:[personalProvider(() => records)],current:() => true,limits,now:() => now})
  const client = service.session(scope), site = 'personal'
  const key = credentials(service,{...grant,maxCostMicros:0,queries:['允许','外泄'],sources:[{
    ...source,provider:'personal',site,platform:'personal',sourceIds:['first'],original:{start_index:0,max_length:4},
  }]})
  const search = (query:string) => client.search(key(),{...args,site,query})
  assert.deepEqual((await search('允许')).hits.map(h => h.sourceId),['first'])
  assert.equal((await search('外泄')).status,'empty')
})

test('重复来源同版同文只给一个代号，重复 ID 内容冲突时拒绝使用',async () => {
  const item = {...doc,addresses:[...doc.addresses]}
  const r = rig({records:[item,{...item}]})
  const result = await r.client.search(r.meta(),args)
  assert.equal(result.hits.length,1)
  assert.equal(result.excluded.duplicate,1)
  const conflict = rig({records:[item,{...item,text:'另一份内容'}]})
  await assert.rejects(conflict.client.search(conflict.meta(),args),errorIs('INVALID_SOURCE'))
})
