import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createMemoryRanker, type Invalidate, type Ranker } from '../../../memory/src/index.ts'
import { keyword } from '../../../memory/test/support.ts'
import { onnxEncoder } from '../../../retrieval/src/index.ts'
import { blind, HOLDOUT_V2_SHA256, load, loadHoldoutV2, splits, type Person } from './corpus.ts'
import { run } from './replay.ts'
import { enforce, join as pair, metrics, type Sample } from './score.ts'

export const VECTOR_ARMS = ['memory-keyword', 'memory-vector', 'memory-rrf', 'file', 'memory-bm25'] as const
export type VectorArm = typeof VECTOR_ARMS[number]
export type DatasetName = 'holdout-v2' | 'orig-120' | 'orig-holdout'
const SEED = 20261218

// 排序同分时会比较事实 ID。不同进程写入的 UUID 不同，仅在离线排序端口做可逆映射。
// 顺序只取决于该人各次可见候选的首次出现次序，与分数、标签和臂名无关。
export function stableIds(owner: string, rank: Ranker, notify?: Invalidate) {
  const aliases = new Map<string, string>()
  const ranker: Ranker = async (text, items) => {
    const current = new Map<string, string>()
    const renamed = items.map(item => {
      if (!aliases.has(item.id)) {
        aliases.set(item.id, createHash('sha256').update(JSON.stringify([SEED, owner, aliases.size])).digest('hex'))
      }
      const id = aliases.get(item.id)!
      current.set(id, item.id)
      return Object.freeze({ ...item, id })
    })
    return (await rank(text, Object.freeze(renamed))).map(id => {
      assert.ok(current.has(id), '排序器返回了不可见 ID')
      return current.get(id)!
    })
  }
  const invalidate: Invalidate = async event => {
    // 未进入过候选集的 ID 不可能已在缓存中。
    const factIds = event.factIds.flatMap(id => aliases.get(id) ?? [])
    await notify?.({ ...event, factIds })
  }
  return { ranker, invalidate }
}

function loadDataset(name: DatasetName): Person[] {
  if (name === 'holdout-v2') return loadHoldoutV2()
  if (name === 'orig-holdout') return load('holdout')
  return splits.flatMap(s => load(s))
}

function quantile(values: number[], p: number): number {
  assert.ok(values.length > 0)
  const sorted = [...values].sort((a, b) => a - b)
  const pos = p * (sorted.length - 1)
  const lo = Math.floor(pos)
  const hi = Math.ceil(pos)
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo)
}

function mulberry32(seed: number) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export interface WorkerPayload {
  dataset: DatasetName
  arm: VectorArm
  runAt: string
  metrics: ReturnType<typeof metrics>
  latencyMs: { p50: number, p95: number, mean: number, count: number }
  memoryMiB: { peakRss: number, endRss: number }
  encoderVersion: string | null
  samples: Sample[]
}

// 只输出整人重抽样的充分统计量，按冻结顺序配对，不落原话、用户或来源 ID。
function totals(sample: Sample) {
  const m = metrics([sample])
  const rows = sample.observations
  const answerable = rows.filter(r => !r.query.refuse).length
  return {
    answerable, recallSum: m.recall3 * answerable,
    returned: m.returned, correct: Math.round(m.provenance * m.returned),
    queries: m.queries, wrongTime: Math.round(m.wrongTime * m.queries),
    refused: rows.filter(r => r.query.refuse && !r.actual.hits.length).length,
    refusalErrors: rows.filter(r => r.query.refuse !== !r.actual.hits.length).length,
  }
}

async function runWorker(dataset: DatasetName, arm: VectorArm, threads: number): Promise<WorkerPayload> {
  const people = loadDataset(dataset)
  const timelines = people.map(blind)
  const root = join(homedir(), '.prismagent', 'g-verify')
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const needsModel = arm === 'memory-vector' || arm === 'memory-rrf'
  const handle = needsModel ? await onnxEncoder({ threads }) : null
  const dir = mkdtempSync(join(root, 'prism-mem-vec-'))
  const dummyEncoder = {
    version: 'lexical-only',
    dimensions: 1,
    query: async () => new Float32Array([1]),
    documents: async (t: string[]) => t.map(() => new Float32Array([1])),
  }

  try {
    if (handle) {
      // Warm up ONNX session before timing queries
      for (let i = 0; i < 3; i++) {
        await handle.encoder.query('预热查询')
        await handle.encoder.documents(['预热文档内容'])
      }
    }
    const latencies: number[] = []
    const samples: Sample[] = []
    for (const [index, p] of timelines.entries()) {
      const twin = timelines.find(t => t.owner === p.twin)!
      let output
      if (arm === 'file') {
        output = await run('file', p, twin, dir, { onQueryMs: ms => latencies.push(ms) })
      } else {
        const mode = arm === 'memory-vector' ? 'vector' : arm === 'memory-rrf' ? 'rrf' : 'lexical'
        const ranker = arm === 'memory-keyword' ? null : createMemoryRanker(handle ? handle.encoder : dummyEncoder, { mode })
        output = await run('memory', p, twin, dir, {
          ...stableIds(p.owner, ranker?.rank ?? keyword, ranker?.invalidate),
          onQueryMs: ms => latencies.push(ms),
        })
      }
      samples.push(pair(people[index], output))
    }
    const result = metrics(samples)
    const mean = latencies.reduce((a, b) => a + b, 0) / latencies.length
    return {
      dataset,
      arm,
      runAt: new Date().toISOString(),
      metrics: result,
      latencyMs: {
        p50: +quantile(latencies, 0.5).toFixed(3),
        p95: +quantile(latencies, 0.95).toFixed(3),
        mean: +mean.toFixed(3),
        count: latencies.length,
      },
      memoryMiB: {
        peakRss: +(process.resourceUsage().maxRSS / 1024).toFixed(2),
        endRss: +(process.memoryUsage().rss / 1048576).toFixed(2),
      },
      encoderVersion: handle?.encoder.version ?? null,
      samples,
    }
  } finally {
    await handle?.close()
    rmSync(dir, { recursive: true, force: true })
  }
}

type MetricKey = 'recall3' | 'refusalF1' | 'provenance' | 'wrongTime'
const METRIC_KEYS: readonly MetricKey[] = ['recall3', 'refusalF1', 'provenance', 'wrongTime']

function pairedBootstrap(byArm: Record<VectorArm, Sample[]>, resamples = 2000, seed = SEED) {
  const n = byArm['memory-keyword'].length
  const users = byArm['memory-keyword'].map(s => s.observations[0].owner)
  assert.equal(new Set(users).size, n)
  for (const arm of VECTOR_ARMS) assert.deepEqual(byArm[arm].map(s => s.observations[0].owner), users)
  const rand = mulberry32(seed)
  const draws: number[][] = Array.from({ length: resamples }, () =>
    Array.from({ length: n }, () => Math.floor(rand() * n)),
  )

  const boot: Record<string, Record<MetricKey, number[]>> = Object.fromEntries(
    VECTOR_ARMS.map(arm => [arm, { recall3: [], refusalF1: [], provenance: [], wrongTime: [] }]),
  )

  for (const idx of draws) {
    for (const arm of VECTOR_ARMS) {
      const m = metrics(idx.map(i => byArm[arm][i]))
      for (const k of METRIC_KEYS) boot[arm][k].push(m[k])
    }
  }

  const ci95 = (xs: number[]) => [
    +quantile(xs, 0.025).toFixed(4),
    +quantile(xs, 0.975).toFixed(4),
  ] as [number, number]

  const armCi = Object.fromEntries(VECTOR_ARMS.map(arm => [
    arm,
    Object.fromEntries(METRIC_KEYS.map(k => [k, ci95(boot[arm][k])])),
  ]))

  const pairs: [VectorArm, VectorArm][] = [
    ['memory-rrf', 'memory-keyword'],
    ['memory-vector', 'memory-keyword'],
    ['memory-rrf', 'file'],
    ['memory-rrf', 'memory-vector'],
    ['memory-rrf', 'memory-bm25'],
    ['memory-bm25', 'memory-keyword'],
  ]
  const diffs = Object.fromEntries(pairs.map(([a, b]) => {
    const pointA = metrics(byArm[a])
    const pointB = metrics(byArm[b])
    return [`${a}_minus_${b}`, Object.fromEntries(METRIC_KEYS.map(k => {
      const delta = boot[a][k].map((v, i) => v - boot[b][k][i])
      return [k, { point: +(pointA[k] - pointB[k]).toFixed(4), ci95: ci95(delta) }]
    }))]
  }))

  return { resamples, seed, users: n, armCi, diffs }
}

if (import.meta.main) {
  const self = fileURLToPath(import.meta.url)
  const workerMode = process.argv.includes('--worker')
  const threads = Number(process.argv.find(a => a.startsWith('--threads='))?.slice('--threads='.length) ?? '2')

  if (workerMode) {
    const dataset = (process.argv.find(a => a.startsWith('--dataset='))?.slice('--dataset='.length) ?? 'holdout-v2') as DatasetName
    const arm = (process.argv.find(a => a.startsWith('--arm='))?.slice('--arm='.length) ?? 'memory-keyword') as VectorArm
    const payload = await runWorker(dataset, arm, threads)
    process.stdout.write(JSON.stringify(payload) + '\n')
  } else {
    const outArg = process.argv.find(a => a.startsWith('--out='))?.slice('--out='.length)
    // 原 30 问已包含在 120 问内，不重复跑同一子集。
    const datasets: DatasetName[] = ['holdout-v2', 'orig-120']
    const report: Record<string, unknown> = {
      holdoutV2Sha256: HOLDOUT_V2_SHA256,
      threads,
      generatedAt: new Date().toISOString(),
      datasets: {},
    }
    const datasetReports: Record<string, unknown> = {}
    const checks: { arm: VectorArm, result: ReturnType<typeof metrics> }[] = []
    for (const ds of datasets) {
      const armsOut: Record<string, Omit<WorkerPayload, 'samples'>> = {}
      const samplesByArm = {} as Record<VectorArm, Sample[]>
      for (const arm of VECTOR_ARMS) {
        const raw = execFileSync(process.execPath, [self, '--worker', `--dataset=${ds}`, `--arm=${arm}`, `--threads=${threads}`], {
          encoding: 'utf8',
          maxBuffer: 64 * 1024 * 1024,
        })
        const parsed = JSON.parse(raw) as WorkerPayload
        const { samples, ...summary } = parsed
        checks.push({ arm, result: summary.metrics })
        armsOut[arm] = summary
        samplesByArm[arm] = samples
      }
      const bootstrap = pairedBootstrap(samplesByArm)
      const byUser = Object.fromEntries(VECTOR_ARMS.map(arm => [arm, samplesByArm[arm].map(totals)]))
      datasetReports[ds] = { arms: armsOut, bootstrap, byUser }
    }
    report.datasets = datasetReports
    const text = JSON.stringify(report, null, 2) + '\n'
    if (outArg) {
      const target = resolve(outArg)
      mkdirSync(resolve(target, '..'), { recursive: true })
      writeFileSync(target, text, 'utf8')
    }
    process.stdout.write(text)
    // 一遍回放须能留下所有臂的失败计数。先写脱敏摘要，再以同一零容忍门槛退出。
    for (const { arm, result } of checks) {
      enforce(result)
      if (arm !== 'file') assert.equal(result.visibilityErrors, 0, '双时间与授权可见集合错误')
    }
  }
}
