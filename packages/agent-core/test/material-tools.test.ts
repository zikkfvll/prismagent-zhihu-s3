import assert from 'node:assert/strict'
import test from 'node:test'
import { answer, play, plain, seg, tools } from './chat-fixture.ts'
import { call, message } from './turn-fixture.ts'

const search = (query:string) => tools(call('search_materials',{query}))
const rows = () => [message('核对这份记录')]
test('无材料不下发检索；有材料每读一步一笔，强制审核，第四次仅直答和一次审', async () => {
  const blank = await play(rows(),[answer('说明')])
  assert.ok(!blank.sent.body[0].tools.some(t => t.function.name === 'search_materials'))
  for (const n of [1,2,3,4]) {
    let reads = 0
    const r = await play(rows(), [
      ...Array.from({length:n},(_,i) => search('查询'+i)), n === 4 ? plain('我的判断') : answer('我的判断'),
    ], {setup(h) {
      h.access.tools = [{name:'search_materials',kind:'read'}]
      h.access.allowedTools = ['search_materials']
      const read = h.ports.read
      h.ports.read = {scoped(s) {
        return {...read.scoped(s), async searchMaterials() { reads++; return {hits:[],rerank:'off' as const} }}
      }}
    }})
    assert.equal(reads,n)
    assert.equal(r.body,'我的判断')
    assert.equal(r.stats?.readSteps,n)
    assert.equal(r.guards.length,1)
    assert.equal(r.events.filter(e => e.type === 'reading_material').length,n)
    assert.equal(r.final.budget.calls,n + 3)
    assert.equal(r.final.budget.actions,n + 1)
    if (n === 4) assert.deepEqual(r.sent.body[4].tools,[])
  }
})

test('同轮重复检索不再派发；核查器在出段前仅取得所引片段，偏好与事实分别检查', async () => {
  let reads = 0
  const repeated = await play(rows(),[search('材料'),search('材料'),plain('已停止')],{setup(h) {
    h.access.tools = [{name:'search_materials',kind:'read'}]
    h.access.allowedTools = ['search_materials']
    const read = h.ports.read
    h.ports.read = {scoped(s) { return {...read.scoped(s), async searchMaterials() {
      reads++
      return {hits:[],rerank:'off' as const}
    }}}}
  }})
  assert.equal(reads,1)
  assert.ok(repeated.trace.includes('retry:repeated_tool'))
  const seen:string[] = []
  const denied = await play(rows(),[answer(seg('我喜欢这个。记录已经过期。','m1'))],{input:{
    async claimChecker({segment,evidences}) {
      seen.push(segment.text)
      assert.equal(evidences.length,1)
      assert.equal(evidences[0].text,'核对这份记录')
      return {verdict:seen.length === 1 ? 'preference' : 'contradicted'}
    },
  }})
  assert.deepEqual(seen,['我喜欢这个。','记录已经过期。'])
  assert.equal(denied.displayed,'')
  assert.equal(denied.out.source,'program')
  assert.equal(denied.final.status,'failed')
})

test('材料问题不追问路线，丢失出处只重答一次，强制使用已获准的结果',async()=>{
  const source = {...message('保险费用每月两百元'),kind:'source' as const,id:'file',allowed:true,purpose:'decision',
    evidence:{kind:'source' as const,id:'file',version:1,start:0,end:9,quote:'保险费用每月两百元'}}
  const f=await play([message('按上传的计划，保险费用多少？'),source],[
    search('保险费用'),answer('漏引。'),answer(seg('每月两百元。','s1')),
  ],{input:{riskStreaming:true,materialCount:1,independent:false},setup(h){
    h.access.tools=[{name:'search_materials',kind:'read'}]
    h.access.allowedTools=['search_materials']
    const read=h.ports.read
    h.ports.read={scoped(s){return {...read.scoped(s),async searchMaterials(){
      return {hits:[{ref:'s1',kind:'material',excerpt:source.text,start:0,end:9,score:1}],rerank:'off' as const}
    }}}}
  }})
  assert.deepEqual(f.sent.body[0].toolChoice,{type:'function',function:{name:'search_materials'}})
  assert.equal(f.sent.body.length,3)
  assert.deepEqual(f.sent.body[2].tools.map(t=>t.function.name),['answer'])
  assert.equal(f.displayed,'每月两百元。',JSON.stringify(f.trace))
  assert.equal(f.guards.length,1)
})
