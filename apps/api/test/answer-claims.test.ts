import assert from 'node:assert/strict'
import test from 'node:test'
import { checkAnswerClaims } from '../src/adapters/claim-check.ts'

test('有引用的复述与建议、追问分开核查，数值矛盾和无来源断言不可跳过',()=>{
  const quote='我每月房租2300元，交通费400元。'
  const source=[{id:'m1',version:1,quote,start:0,end:quote.length}]
  const result=checkAnswerClaims('建议先整理账单。你每月房租2300元，交通费400元。你更倾向哪条路线？',source)
  assert.deepEqual(result.claims.map(c=>c.verdict),['preference','supported','preference'])
  assert.equal(result.verdict,'supported')
  assert.equal(checkAnswerClaims('你每月房租3300元。',source).verdict,'contradicted')
  assert.equal(checkAnswerClaims('建议搬家，因为每月房租只要800元。',[]).verdict,'insufficient')
  assert.equal(checkAnswerClaims('不妨先列一份时间表。',[]).verdict,'preference')
})

test('正反问不能当成否定，也不能当成已决定的证明',()=>{
  const quote='我纠结要不要搬到公司附近？'
  const source=[{id:'m1',version:1,quote,start:0,end:quote.length}]
  assert.equal(checkAnswerClaims('你在考虑是否搬到公司附近。',source).verdict,'supported')
  assert.equal(checkAnswerClaims('你决定搬到公司附近。',source).verdict,'insufficient')
})
