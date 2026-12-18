// 本机独立测试库，P1_DB_PORT 可覆盖默认端口 33084。迁移时仅启用既有的记忆和检索表。
// FEATURE_MEMORY_CHAT=true FEATURE_RETRIEVAL_CHAT=true npm run migrate:p1
// node --test --test-concurrency=1 apps/api/testing/j5/offline.test.ts
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { aggregate,nearest,type Row } from './accounting.ts'
import { memory,retrieval,tasks,timing } from './cases.ts'
import { checkPlan,digest,spec,verify } from './frozen.ts'
import { group,preflight } from './loopback.ts'

test('冻结样本和统计口径，拒绝改写与替换清单',()=>{
  checkPlan()
  const read=(name:string)=>readFileSync(new URL(name,import.meta.url))
  const sums=read('SHA256SUMS'),a=read('scenarios.json'),b=read('protocol.json')
  assert.throws(()=>verify([a,Buffer.from('changed')],sums))
  assert.throws(()=>verify([Buffer.from('changed'),b],sums))
  assert.throws(()=>verify([a,b],Buffer.from('changed')))
})
test('最近秩保留慢尾，缺值与空集不可通过',()=>{
  assert.equal(nearest([4,2,1,3],0.5),2)
  assert.equal(nearest([3,4,2,1],0.9),4)
  assert.equal(nearest([12,3,1,11,6,7,8,2,10,5,9,4],0.9),11)
  assert.throws(()=>nearest([],0.5))
  assert.throws(()=>nearest([0,NaN],0.9))
})
test('P1.8 离线全链路，合成访客，回环服务与 MySQL 8.4',async t=>{
  checkPlan()
  const mysql=await preflight(),rows:Row[]=[]
  await group('M1',rows,memory)
  const visitors=await group('R1',rows,retrieval)
  const taskEntries=await tasks(rows,visitors)
  await group('L1',rows,timing)
  const stats=aggregate(rows)
  await preflight()
  assert.equal(stats.total.zeroUsage,2)
  assert.deepEqual(stats.total.readCounts,{r0:22,r1:8,r2:2})
  assert.throws(()=>aggregate(rows.slice(1)))
  assert.throws(()=>aggregate([...rows.slice(1),rows.at(-1)!]))
  assert.throws(()=>aggregate(rows.map(r=>r.time ? {...r,time:{...r.time,first:0}} : r)))
  const report=JSON.stringify({digest,mysql,taskEntries,...stats,future:spec.future})
  assert.ok(rows.every(r=>!report.includes(r.id)))
  t.diagnostic(report)
})
