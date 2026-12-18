import assert from 'node:assert/strict'
import test from 'node:test'
import { recoverTask, restoreTask, resumeTask, runTask, taskVersionPin } from '../src/run-task.ts'
import { target } from './store-contract.ts'
import { report, script, taskFixture } from './task-fixture.ts'
import { call, scope } from './turn-fixture.ts'

const pause = call('request_permission', { request: { purpose: 'search', reason: '核对',
  search: { queries: ['原始资料'], platforms: ['web'] } } })

async function pinned() {
  const f = await taskFixture([script(pause), script(report)])
  const { ports, input } = f
  await ports.runs.cancel(target(f.run))
  const profile = { mode: 'task', tier: 'quick', funding: 'team' } as const
  const base = { scope, profile, origin: { kind: 'user', requestId: 'pinned' } as const, matterVersion: 1, plan: ['核验'] }
  const pin = taskVersionPin({ ...input, promptVersion: 'task-1' }, profile, 'old', 50_000)
  const create = () => ports.runs.create({ ...base, taskPin: pin })
  const created = await create()
  assert.equal(created.notes.filter(n => n.callId === 'task-pin').length, 1)
  assert.equal(created.budget.money.limit, pin.approvedCostLimit)
  const run = await ports.runs.claim(target(created), 'first', 10_000)
  assert.equal((await runTask(run, ports, input)).status, 'paused')
  const paused = await create()
  assert.equal(paused.pause?.protocolHash, pin.protocolHash)
  assert.equal(paused.pause?.runVersion, paused.version)
  assert.equal(paused.notes.filter(n => n.callId === 'task-pin').length, 1)
  return { ...f, pin, paused, key: target(paused), restore: () => restoreTask(scope, paused.runId, ports, input) }
}

test('旧版只固定一次，升级和回滚按原提示续跑、现价扣费，旧报告跨版本可读', async () => {
  for (const promptVersion of ['task-2','task-1'] as const) {
    const { ports, key, sent, input, restore } = await pinned()
    input.promptVersion = promptVersion
    const result = await resumeTask(key, 'ok', 'next', ports, input)
    assert.equal(result.status, 'done')
    assert.equal(sent.length, 2)
    assert.equal(sent[1].system, sent[0].system)
    const after = await ports.runs.get(scope, key.runId)
    assert.equal(after.notes.filter(n => n.callId === 'task-pin').length, 1)
    assert.equal(after.budget.money.settled, 282)
    input.capability = '新包'
    assert.deepEqual(await restore(), result)
  }
})

test('协议不兼容或现价超过批准余量，仅交差异与进度，保留暂停、无新调用', async () => {
  for (const change of ['pricingVersion','modelId','capabilityVersion']) {
    const { ports, key, sent, input, restore } = await pinned()
    if (change === 'pricingVersion') ports.pricing = { quote: () => ({ version:'new', period:'all', miss:500, hit:0, output:500 }) }
    if (change === 'modelId') input.modelId = 'other'
    if (change === 'capabilityVersion') input.capability = '另一版'
    const result = await resumeTask(key, 'ok', 'next', ports, input)
    assert.equal(result.status, 'migration_required')
    assert.ok(result.diffFields?.includes(change))
    assert.equal(result.progress?.length, 1)
    assert.deepEqual(await restore(), result)
    assert.equal((await ports.runs.get(scope, key.runId)).status, 'paused')
    assert.equal(sent.length, 1)
  }
})

test('禁用版本、坏存档、暂停错绑、七日或撤权立即关闭，无模型调用', async () => {
  for (const kind of ['blocked','archive','binding','expired','grant']) {
    const { ports, key, sent, input, advance, database } = await pinned()
    const run = database.runs.get(key.runId)!.record
    if (kind === 'blocked') ports.blockedVersions = ['task-1']
    if (kind === 'archive') run.notes[0].text = run.notes[0].text.replace('"archiveFormat":1','"archiveFormat":2')
    if (kind === 'binding') run.pause!.runVersion!++
    if (kind === 'expired') advance(7 * 86_400_000)
    if (kind === 'grant') await ports.runs.setGrantVersion(scope, 1, 2)
    const result = await resumeTask(key, 'ok', 'next', ports, input)
    assert.equal(result.status, 'stale', kind)
    assert.equal((await ports.runs.get(scope, key.runId)).status, 'failed', kind)
    assert.equal(sent.length, 1)
  }
})

test('旧运行恢复前仍核对禁用表，终止观察不可伪造第二张版本票', async () => {
  const { ports, key, input, sent } = await pinned()
  const resumed = await ports.runs.resume(key, 'ok', 'second', 10)
  await assert.rejects(async () => ports.runs.finish({ ...target(resumed), generation: resumed.lease!.generation, owner:'second',
    grantVersion: resumed.grantVersion, matterVersion: resumed.matterVersion }, 'failed', { callId:'task-pin', text:'{}' }))
  ports.blockedVersions = ['task-1']
  assert.equal((await recoverTask(target(resumed), 'third', ports, input)).status, 'stale')
  assert.equal(sent.length, 1)
})

test('旧 task-spec 仍校验禁用表与现价，未通过时不会先领取任务', async () => {
  for (const mode of ['blocked','price']) {
    const f = await taskFixture([script(pause),script(report)])
    assert.equal((await runTask(f.run,f.ports,f.input)).status,'paused')
    const before = await f.get()
    if (mode === 'blocked') f.ports.blockedVersions = ['task-1']
    else f.ports.pricing = {quote:() => ({version:'peak',period:'now',miss:5000,hit:0,output:5000})}
    f.ports.runs = {...f.ports.runs, async resume(){throw new Error('unexpected_claim')}}
    const result = await resumeTask(target(before),'yes','next',f.ports,f.input)
    assert.equal(result.status,mode === 'blocked' ? 'stale' : 'migration_required')
    assert.equal(f.sent.length,1)
  }
})
