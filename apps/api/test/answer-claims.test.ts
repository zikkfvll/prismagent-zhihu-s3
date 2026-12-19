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

test('追问即使带「因为」也不算待核事实；问句里夹带数字或断言时仍核对',()=>{
  const quote='我目前更倾向回石家庄，主要是怕孩子在北京上学太折腾。'
  const source=[{id:'m1',version:1,quote,start:0,end:quote.length}]
  const asked=checkAnswerClaims('你倾向于回石家庄，主要是因为什么？',source)
  assert.deepEqual(asked.claims.map(c=>[c.verdict,c.reason]),[['preference','advice_or_question']])
  assert.equal(asked.verdict,'preference')
  assert.equal(checkAnswerClaims('数据显示北京学位紧张，你还要留下吗？',[]).verdict,'insufficient')
  assert.equal(checkAnswerClaims('房租每月9000元，你能接受吗？',[]).verdict,'insufficient')
})
