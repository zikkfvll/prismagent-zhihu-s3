import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

const read = (path:string) => readFileSync(new URL(path,import.meta.url))
const hash = (data:Buffer) => createHash('sha256').update(data).digest('hex')
const manifest = '4e7f0a5e1e2e47b5e57262432d3c7f89d06a8adda9c84450eb10a1e8884991e8'

export function verify(files:Buffer[],sums:Buffer) {
  assert.equal(hash(sums),manifest,'冻结清单已变化')
  const names = ['scenarios.json','protocol.json']
  assert.equal(files.length,names.length)
  assert.equal(files.map((b,i)=>hash(b)+'  '+names[i]+'\n').join(''),sums.toString(),'样本或口径已变化')
}

const files = [read('scenarios.json'),read('protocol.json')]
verify(files,read('SHA256SUMS'))
export const sample:typeof import('./scenarios.json') = JSON.parse(files[0].toString())
export const spec:typeof import('./protocol.json') = JSON.parse(files[1].toString())
export type Group = keyof typeof sample
export type Lane = 'plain'|'memory'|'retrieval'
export const digest = manifest

export function checkPlan() {
  assert.deepEqual(sample.M1.map(x=>x.turns.length),[6,6])
  assert.deepEqual(sample.R1.paste.map(x=>x.reads.length),[1,1])
  assert.deepEqual(sample.R1.temporary.map(x=>[x.turns.length,x.reads.length]),[[2,2],[2,2]])
  assert.deepEqual(sample.T1.map(x=>x.entry),['task_start','store'])
  assert.deepEqual(sample.L1.map(x=>[x.turns.length,x.reads.length]),Array(4).fill([3,1]))
  const {projection,total,retrySensitivity,hardStop} = spec.future
  for (const k of ['chats','tasks','calls','cost'] as const)
    assert.equal(Object.values(projection).reduce((n,x)=>n+x[k],0),total[k])
  assert.equal(total.calls*6,retrySensitivity.calls*5)
  assert.equal(total.cost*6,retrySensitivity.cost*5)
  assert.ok(retrySensitivity.cost<hardStop)
}
