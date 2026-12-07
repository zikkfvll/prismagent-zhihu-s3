import { env } from 'cloudflare:workers'
import type { Env } from '../../../src/env'
import type { RunSpec } from '../../../src/ai/attempt'
import type { PiRunDO } from '../../../src/do/pi-run'
import { registerComparison } from '../model/comparison-fixture'
import { runInDurableObject } from 'cloudflare:test'
import { expect, it, vi } from 'vitest'
import { completionFrames, fakeCompletion, sampleOutput } from '../../../src/ai/fake'
import { cases, referenceFixture } from './reference-fixture'
import { uuidv7 } from '../../../src/lib/ids'

vi.mock('../../../src/ai/fake', { spy: true })
it.each(cases)('AT09 $scenario T15 同义改写、T16 保存后得知及单次授权', async (example) => {
  const { target, matterId, explain, visitor, post, source } = await referenceFixture(example)
  const args = { type: 'explainChanges', target, authorized: true, matterId: null }
  const denied = await explain({ ...args, authorized: false })
  expect(denied.status).toBe(422)
  const denial = await denied.json() as { traceId: string; error: { details: { reason: string } } }
  expect((await explain({ ...args, target: uuidv7() })).status).toBe(404)
  const original = vi.mocked(fakeCompletion).getMockImplementation()!
  let sends = 0
  vi.mocked(fakeCompletion).mockImplementation((spec) => {
    if (spec.kind !== 'A6') return completionFrames(spec, sampleOutput(spec))
    sends++
    expect(JSON.stringify(spec.state)).toContain(example.after)
    return completionFrames(spec, {
      items: [
        { diff_id: 'reasonsr', suggested_type: 'condition_changed', basis: '措辞调整，仍需核实' },
        { diff_id: 'conditionsc', suggested_type: 'misunderstood', basis: example.news },
      ],
    })
  })
  try {
    const request = uuidv7()
    const response = await explain(args, request)
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      data: {
        suggestions: [
          { id: 'reasonsr', type: 'condition_changed', basis: expect.stringContaining('措辞调整') },
          { id: 'conditionsc', type: 'condition_changed', basis: '无法证明当时已知' },
        ],
      },
    })
    const replay = await (await explain(args, request)).json() as { data: { suggestions: unknown[] } }
    expect(replay.data.suggestions).toEqual([])
    console.info('T13_OBS '+JSON.stringify({part:'revoke-authorization',scenario:example.scenario,runId:request,
      traceId:denial.traceId,unauthorized:[denied.status,denial.error.details.reason],replayedSuggestions:replay.data.suggestions}))
    expect((await explain({ ...args, target: 'matter', matterId }, request)).status).toBe(409)
    expect(sends).toBe(1)
    await runInDurableObject(visitor, (_, ctx) => {
      expect(
        ctx.storage.sql.exec("SELECT status FROM authorization_record WHERE purpose='judgment_comparison'").one()
          .status,
      ).toBe('consumed')
      expect(ctx.storage.sql.exec("SELECT status FROM gen_task WHERE call_kind='A6'").one().status).toBe('completed')
      expect(
        JSON.stringify(ctx.storage.sql.exec('SELECT result_json FROM idempotency_record').toArray()),
      ).not.toContain('措辞调整')
    })
    expect((await post('/commands', { type: 'deleteVersion', id: source })).status).toBe(200)
    expect((await explain(args, request)).status).toBe(404)
  } finally {
    vi.mocked(fakeCompletion).mockImplementation(original)
  }
})

it.each(cases)('AT09 $scenario 有关联、已取得的依据；旧版无关联或仅已发表时保守分类', async (example) => {
  const original = vi.mocked(fakeCompletion).getMockImplementation()!
  vi.mocked(fakeCompletion).mockImplementation((spec) =>
    spec.kind === 'A6'
      ? completionFrames(spec, {
          items: [
            { diff_id: 'reasonsr', suggested_type: 'misunderstood', basis: example.news },
            { diff_id: 'conditionsc', suggested_type: 'condition_changed', basis: '后续安排变动' },
          ],
        })
      : completionFrames(spec, sampleOutput(spec)),
  )
  try {
    for (const [nodeIds, when, expected] of [
      [['r'], -1, '原先理解有误'],
      [['r'], 1, '无法证明当时已知'],
      [['other'], -1, '无法证明当时已知'],
      [undefined, -1, '无法证明当时已知'],
    ] as const) {
      const { target, explain } = await referenceFixture(example, { nodeIds, acquiredOffset: when })
      const response = await explain({ type: 'explainChanges', target, authorized: true, matterId: null })
      expect(response.status).toBe(200)
      const body = (await response.json()) as {
        data: { suggestions: { id: string; type: string; basis: string }[] }
      }
      const reasonable = body.data.suggestions.find((item) => item.id === 'reasonsr')!
      expect(reasonable.type).toBe(expected === '原先理解有误' ? 'misunderstood' : 'condition_changed')
      if (expected === '无法证明当时已知') expect(reasonable.basis).toBe('无法证明当时已知')
      expect(body.data.suggestions.find((item) => item.id === 'conditionsc')).toMatchObject({
        type: 'condition_changed',
        basis: '后续安排变动',
      })
    }
  } finally {
    vi.mocked(fakeCompletion).mockImplementation(original)
  }
})

it.each(cases)('AT09 $scenario A6 当前事项与外部访客、显式授权、撤权后的迟到响应', async (example) => {
  const { source, matterId, command, explain } = await referenceFixture(example)
  const other = await referenceFixture(example)
  const original = vi.mocked(fakeCompletion).getMockImplementation()!
  let release!: () => void
  const barrier = new Promise<void>((resolve) => {
    release = resolve
  })
  let sends = 0
  vi.mocked(fakeCompletion).mockImplementation((spec) => {
    if (spec.kind !== 'A6') return completionFrames(spec, sampleOutput(spec))
    sends++
    const pending = completionFrames(spec, sampleOutput(spec))
    return new Response(
      new ReadableStream({
        async start(controller) {
          await barrier
          controller.enqueue(new Uint8Array(await pending.arrayBuffer()))
          controller.close()
        },
      }),
      { headers: pending.headers },
    )
  })
  try {
    const args = { type: 'explainChanges', target: 'matter', matterId, authorized: true }
    expect((await other.post('/versions/' + source + '/explanations', args)).status).toBe(404)
    expect((await other.command({ type: 'reference', version: source })).status).toBe(404)
    expect((await explain({ ...args, authorized: false })).status).toBe(422)
    expect((await explain({ ...args, matterId: other.matterId })).status).toBe(404)
    expect(sends).toBe(0)
    const add = await command({ type: 'reference', version: source })
    const {
      data: { id },
    } = (await add.json()) as { data: { id: string } }
    const pending = explain(args)
    await expect.poll(() => sends).toBe(1)
    expect((await command({ type: 'revoke', id })).status).toBe(200)
    release()
    expect((await pending).status).toBe(422)
    expect(sends).toBe(1)
  } finally {
    release()
    vi.mocked(fakeCompletion).mockImplementation(original)
  }
})

it.each(cases)('AT09 $scenario A6 错误差异编号重试一次并结算', async (example) => {
  const { explain, target, visitor, bindings } = await referenceFixture(example)
  const original = vi.mocked(fakeCompletion).getMockImplementation()!
  let attempts = 0
  vi.mocked(fakeCompletion).mockImplementation((spec) =>
    spec.kind === 'A6' && ++attempts === 1
      ? completionFrames(spec, { items: [{ diff_id: 'unrelated', suggested_type: 'misunderstood', basis: '忽略' }] })
      : completionFrames(spec, sampleOutput(spec)),
  )
  try {
    const res = await explain({ type: 'explainChanges', target, matterId: null, authorized: true })
    expect(res.status).toBe(200)
    expect(attempts).toBe(2)
    const runs = await runInDurableObject(visitor, (_, ctx) =>
      ctx.storage.sql.exec('SELECT run_id,status,runtime_purged_at FROM gen_run ORDER BY attempt').toArray(),
    )
    expect(runs.map((r) => r.status)).toEqual(['failed', 'completed'])
    await runInDurableObject(bindings.METRICS.getByName('global'), (_, ctx) => {
      for (const run of runs) {
        expect(run.runtime_purged_at).toEqual(expect.any(Number))
        expect(ctx.storage.sql.exec('SELECT COUNT(*) AS n FROM turn_metric WHERE run_id=?', run.run_id).one().n).toBe(1)
      }
    })
  } finally {
    vi.mocked(fakeCompletion).mockImplementation(original)
  }
})

it('旧 A6 当前事项运行没有持久化来源清单时禁止派发', async () => {
  const spec: RunSpec = {
    runId: uuidv7(),
    kind: 'A6',
    instructions: '对照',
    promptVersion: 'A6.v1',
    state: {},
    blocks: [],
    manifest: { messages: [], profiles: [], references: [], materials: [], nodes: [] },
    task: '核对差异',
    ids: { diffs: ['r'] },
  }
  const { visitor, authorization, grant } = await registerComparison(spec)
  const matterId = await runInDurableObject(visitor, (_, ctx) => {
    const matterId = String(
      ctx.storage.sql.exec('SELECT matter_id FROM judgment_version WHERE version_id=?', grant.versionId).one()
        .matter_id,
    )
    ctx.storage.sql.exec(
      "UPDATE authorization_record SET target_kind='matter',target_id=? WHERE authorization_id=?",
      matterId,
      authorization,
    )
    return matterId
  })
  const run = ((env as unknown as Env).PI_RUNS as DurableObjectNamespace<PiRunDO>).getByName(spec.runId)
  vi.mocked(fakeCompletion).mockClear()
  await run.start({ ...spec, comparison: { ...grant, targetKind: 'matter', targetId: matterId } })
  await (await run.stream(0)).pipeTo(new WritableStream())
  expect(await run.result()).toMatchObject({ status: 'failed', code: 'RULE_VIOLATION', reserved: false })
  expect(fakeCompletion).not.toHaveBeenCalled()
  await run.purge()
})
