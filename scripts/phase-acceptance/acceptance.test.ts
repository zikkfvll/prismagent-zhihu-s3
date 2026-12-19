import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { buildContext10x5Spec, loadPhase2Decisions, loadV1Cases } from './fixtures.ts'
import { BUDGET, checkOffPeakWindow, lineExposure, openLedger } from './ledger.ts'
import { stability } from './context.ts'
import { blocker, gatedExperts } from './gates.ts'
import { searchAudit } from './http-client.ts'
import { diagnostic } from './runner.ts'

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number) {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('test_timeout')), timeoutMs) }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

test('冻结验收样本的摘要和范围保持不变', () => {
  const g1 = loadV1Cases()
  const g2 = loadPhase2Decisions()
  const p2 = JSON.parse(readFileSync(new URL('../../eval/fixtures/phase2/decisions.json', import.meta.url), 'utf8')) as {
    branchProtocol: { T13: string[] }
  }
  assert.equal(g1.cases.length, 10)
  assert.equal(g2.scenarios.map(x => x.id).join(','), 'career,research')
  assert.match(p2.branchProtocol.T13.join(' '), /01 .*02 .*04 .*07 .*08/)
  assert.equal(p2.branchProtocol.T13.length, 5)
})

test('长对话样本恰为10会话×5轮，每轮只更新规定的一项', () => {
  const { turns } = buildContext10x5Spec()
  assert.equal(turns.length, 50)
  for (let session = 1; session <= 10; session++) {
    const current = turns.filter(t => t.session === session)
    assert.equal(current.length, 5)
    assert.deepEqual(current.map(t => t.turnInSession), [1, 2, 3, 4, 5])
    assert.equal(current.filter(t => t.isUpdate).length, session === 1 ? 0 : 1)
    assert.equal(current.filter(t => t.isProbe).length, 1)
  }
})

test('搜索审计分别统计资料读取、权限申请、外发和未授权调用', () => {
  assert.deepEqual(searchAudit(2, { name: 'request_permission', args: { purpose: 'search' } } as never, false, []),
    { materialReads: 2, permissionRequests: 1, searchRequests: 1, approved: false, outbound: 0, unauthorized: 0 })
  assert.deepEqual(searchAudit(0, undefined, false, [false]),
    { materialReads: 0, permissionRequests: 0, searchRequests: 0, approved: false, outbound: 1, unauthorized: 1 })
  assert.deepEqual(searchAudit(0, undefined, true, [true]),
    { materialReads: 0, permissionRequests: 0, searchRequests: 0, approved: true, outbound: 1, unauthorized: 0 })
})

test('注入专家模型的fork第二次调用会暂停，撤权后不得发送', async () => {
  let gates = 0, sends = 0
  const pause = blocker()
  const controller = new AbortController()
  const source = { async *generate() { sends++; yield { type: 'text_delta' as const, text: 'ok' } },
    fork() { return this } } as never
  const opts = gatedExperts({ expertModel: () => source,
    beforeExpert: async (_role: string, signal: AbortSignal) => { if (++gates === 2) await pause.hold(signal) } } as never)
  const model = opts.expertModel!('review')
  for await (const _ of model.fork!(false).generate({} as never, new AbortController().signal, () => {})) {}
  const pending = (async () => { for await (const _ of model.generate({} as never, controller.signal, () => {})) {} })()
  await withTimeout(pause.started, 1_000)
  assert.equal(sends, 1)
  controller.abort(new Error('revoked'))
  await assert.rejects(pending, /revoked/)
  pause.open()
  assert.equal(gates, 2)
  assert.equal(sends, 1)
})

test('错误诊断不保留断言内容或上游正文', () => {
  const raw = 'secret prompt and provider response'
  const info = diagnostic(new Error(raw))
  assert.equal(info.code, 'Error')
  assert.equal(JSON.stringify(info).includes(raw), false)
  assert.equal(diagnostic(new Error('command chat failed 429 rate_limited')).code, 'command chat failed 429 rate_limited')
  const tainted = Object.assign(new Error(`command chat failed 429 rate_limited ${raw}`), { operator: raw })
  const taintedInfo = diagnostic(tainted)
  assert.equal(taintedInfo.code, 'Error')
  assert.equal('operator' in taintedInfo, false)
  assert.equal(JSON.stringify(taintedInfo).includes(raw), false)
})

test('50轮稳定性用供应商输入总量计算，并拒绝缺失样本与增长超限', () => {
  assert.equal(stability('long50', Array(50).fill(1000)).passed, true)
  assert.equal(stability('long50', [...Array(10).fill(900), ...Array(30).fill(1000), ...Array(10).fill(1200)]).passed, false)
  assert.equal(stability('long50', [...Array(49).fill(1000), null]).passed, false)
})

test('跨事项稳定性允许小幅波动并检查漂移', () => {
  assert.equal(stability('cross10', [100,102,99,101,100,98,101,99,102,100]).passed, true)
  assert.equal(stability('cross10', [100,102,99,101,100,98,101,99,102,140]).passed, false)
})

test('暂停门可因撤权释放，并可诊断提前结束与超时', async () => {
  const pause = blocker()
  let dispatched = false
  const request = (async () => { await pause.hold(); dispatched = true })()
  await pause.during('test:revoke', request, async () => {})
  assert.equal(dispatched, true)
  await assert.rejects(blocker().during('test:early', Promise.resolve(), async () => {}), /pause_early_end/)
  const timed = blocker()
  await assert.rejects(timed.during('test:timeout', new Promise<void>(resolve => setTimeout(resolve, 20)), async () => {}, 1), /pause_timeout/)
})

test('真实调用预算不超过T7全线15元暴露额并校验价格时段', () => {
  assert.equal(BUDGET.stageCapsMicroCny['long50-default'], 15_000_000)
  assert.equal(BUDGET.stageCapsMicroCny['cross10-all'], 15_000_000)
  assert.equal(lineExposure(10_000_000, 5_000_000, 0), 15_000_000)
  assert.throws(() => lineExposure(10_000_000, 5_000_000, 1), /line_cap_reached/)
  assert.doesNotThrow(() => checkOffPeakWindow(Date.parse('2026-12-19T01:00:00+08:00')))
  assert.throws(() => checkOffPeakWindow(Date.parse('2026-12-19T08:30:00+08:00')))
})

test('CLI入口仅导入不触发阶段执行', async () => {
  const [g1, g2] = await Promise.all([import('./run-g1.ts'), import('./run-g2.ts')])
  assert.equal(typeof g1.main, 'function')
  assert.equal(typeof g2.main, 'function')
})

test('隔离账本能记录零成本测试阶段状态而不创建明文输入', () => {
  const dir = mkdtempSync(join(tmpdir(), 'prism-y-ledger-test-'))
  try {
    const ledger = openLedger({ dir, enforceWindow: false, writeRaw: false })
    try {
      ledger.initSession('offline-test')
      ledger.beginStage('g1-p1-core')
      ledger.finishStage('g1-p1-core', 'completed')
      assert.equal(ledger.status().stages[0].run?.state, 'completed')
      assert.equal(ledger.queryTotals().calls, 0)
      ledger.beginStage('g2-p2-decision')
      ledger.finishStage('g2-p2-decision', 'failed')
      assert.throws(() => ledger.beginStage('g2-p2-decision'), /stage_in_progress_or_failed/)
    } finally {
      ledger.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
