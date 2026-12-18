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
