import { strict as assert } from 'node:assert'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { connectSearch, createOfflineSearch, fakeProvider, SearchError, type FakeOptions } from '../src/index.ts'
import { credentials, grant, limits, now, scope, source } from './setup.ts'

const file = (path:string) => readFileSync(new URL(path,import.meta.url),'utf8')
const raw = file('./cases.json')
assert.equal(createHash('sha256').update(raw).digest('hex'),file('./cases.sha256').split(' ')[0])
type Case = {
  id:string,first:Awaited<ReturnType<NonNullable<FakeOptions['respond']>>>,fallback:boolean,
  out:string,called:string[],settled:number,pending:number,hits:string[],cap?:number,query?:string,site?:string
}
const suite = JSON.parse(raw) as {site:string,query:string,records:FakeOptions['records'],cases:Case[]}
for (const c of suite.cases) test('固定样本 · ' + c.id,async t => {
  const called:string[] = []
  const service = createOfflineSearch({current:() => true,limits,now:() => now,providers:[
    fakeProvider({provider:'a',cacheMs:300_000,records:suite.records,respond() {called.push('a'); return c.first}}),
    fakeProvider({provider:'b',records:[{sourceId:'b1',url:'https://evidence.test/b',title:suite.query}],
      price:{basis:'per_request',version:'v1',search:12000,read:0,emptyBilled:true},
      respond() {called.push('b'); return 'ok'}}),
  ]})
  const client = await connectSearch(service,scope)
  t.after(() => client.close())
  const sources = c.fallback ? [source,{...source,provider:'b'}] : [source]
  const meta = credentials(service,{...grant,sources,queries:[suite.query]})({max_cost_micros:c.cap ?? 17_000})
  const args = {query:c.query ?? suite.query,site:c.site ?? suite.site,count:5}
  for (let replay = 0; replay <= 1; replay++) {
    try {
      const result = await client.search(meta,args)
      assert.equal(result.status,c.out)
      assert.equal(result.settled_micros,c.settled)
      assert.equal(result.pending_micros,c.pending)
      assert.deepEqual(result.attempts.map(row => row.provider),c.called)
      assert.deepEqual(result.hits.map(row => row.sourceId),c.hits)
      for (const hit of result.hits) {
        assert(result.attempts.some(a => a.provider === hit.provider && a.requestId === hit.requestId))
        assert.equal(service.receipt(scope,hit.provider,hit.requestId).state,'settled')
        assert(hit.originalUrl && new URL(hit.originalUrl).hostname.endsWith(suite.site))
      }
      if (c.hits.includes('a1')) {
        assert.deepEqual(result.excluded,{out_of_scope:1,duplicate:1})
        assert.equal(result.hits[0].originalUrl,suite.records[0].url)
      }
    } catch (error) {
      if (!(error instanceof SearchError)) throw error
      if (!replay || error.code !== 'REPLAY_EXPIRED') assert.equal(error.code,c.out)
    }
    assert.deepEqual(called,c.called)
    assert.equal(service.attempts(scope,meta.request_id).length,c.called.length)
    for (const [layer,account] of Object.entries(service.totals(scope))) {
      assert.equal(account.settled,c.settled,layer)
      assert.equal(account.pending,c.pending,layer)
      assert.equal(account.reserved,0,layer)
    }
  }
})
