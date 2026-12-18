import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { verifyClaim, type Claim, type ClaimVerdict, type EvidenceSource, type Verdict, type VerifyOptions } from '../src/index.ts'
import { runOverlapCheck } from './check-overlap.ts'
import { generatePerturbations, type PerturbationType } from './perturb.ts'

const variants = {
  baseline: {}, unique: { baseline: true }, full: {},
  noNumber: { checks: { number: false } },
  noTime: { checks: { time: false } },
  noNegation: { checks: { negation: false } },
} satisfies Record<string, VerifyOptions>
type Arm = keyof typeof variants
const arms = Object.keys(variants) as Arm[]
const categories = ['supported', 'contradicted', 'insufficient', 'context_mismatch'] as const
type Category = typeof categories[number] | 'preference' | PerturbationType
type Snapshot = Readonly<Record<string, EvidenceSource>>
interface Split {
  split: 'dev' | 'test'
  materials: { materialId: string; claims: (Claim & { category: Category })[]; snapshot: Snapshot }[]
  preferences: (Claim & { materialId: string; category: 'preference' })[]
}
interface Observation {
  id: string
  category: Category
  verdict: Verdict
  reason: string
  ms: number
}
type Count = [hits: number, total: number]

// 预登记的「存在即支持」允许多处命中。已有 baseline 选项要求逐字唯一，另作敏感性对照。
export function quoteExists({ cites }: Claim, snapshot: Snapshot): Pick<ClaimVerdict, 'verdict' | 'reason'> {
  if (!cites.length) return { verdict: 'insufficient', reason: 'no_citations' }
  const present = cites.every(({ ref, quote }) =>
    Object.hasOwn(snapshot, ref) && quote.trim() && snapshot[ref].text.includes(quote))
  return present ? { verdict: 'supported', reason: 'verified_supported' }
    : { verdict: 'insufficient', reason: 'quote_not_found' }
}

export function counts(rows: Observation[]) {
  const selected = (...cats: Category[]) => rows.filter(row => cats.includes(row.category))
  const count = (items: Observation[], hit: (row: Observation) => boolean): Count =>
    [items.filter(hit).length, items.length]
  const passed = (row: Observation) => row.verdict === 'supported'
  const caught = (kind: PerturbationType) => count(selected(kind), row => !passed(row))
  const facts = selected(...categories)
  const unresolved = new Set(['no_citations', 'missing_source', 'invalid_source_version', 'source_mismatch',
    'stale_version', 'quote_not_found', 'quote_ambiguous', 'personal_preference'])
  return {
    falseAccept: count(selected('contradicted', 'insufficient', 'context_mismatch'), passed),
    falseBlock: count(selected('supported'), row => !passed(row)),
    contextFalseAccept: count(selected('context_mismatch'), passed),
    sourceCoverage: count(facts, row => !unresolved.has(row.reason)),
    preference: count(selected('preference'), row => row.verdict === 'non_factual'),
    number: caught('number'), direction: caught('direction'), time: caught('time'), negation: caught('negation'),
  }
}

function percentile(sample: number[], p: number) {
  if (!sample.length) return null
  const sorted = [...sample].sort((a, b) => a - b)
  const x = (sorted.length - 1) * p
  return sorted[Math.floor(x)] + (sorted[Math.ceil(x)] - sorted[Math.floor(x)]) * (x - Math.floor(x))
}

const seed = 121806
const repetitions = 2000

// 每个下标对应一整份材料。所有臂、各项指标和差值共用同一批下标。
export function resample(n: number) {
  if (!Number.isInteger(n) || n < 2) throw new Error('insufficient_materials')
  let x = seed
  return Array.from({ length: repetitions }, () => Array.from({ length: n }, () => {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0
    return Math.floor(x / 2 ** 32 * n)
  }))
}

export function paired(full: Count[], other: Count[], panels: number[][]) {
  assert.equal(full.length, other.length)
  assert.ok(full.every(([, total], i) => total === other[i][1]))
  const indices = full.map((_, i) => i)
  const sum = (items: Count[], ids: number[], slot: 0 | 1) => ids.reduce((s, i) => s + items[i][slot], 0)
  const hits = sum(other, indices, 0), total = sum(other, indices, 1)
  const rates: number[] = [], diffs: number[] = []
  for (const ids of panels) {
    const denominator = sum(other, ids, 1)
    if (!denominator) continue
    const numerator = sum(other, ids, 0)
    rates.push(numerator / denominator)
    diffs.push((sum(full, ids, 0) - numerator) / denominator)
  }
  const ci = (s: number[]) => [percentile(s, 0.025), percentile(s, 0.975)]
  return {
    hits, total, rate: total ? hits / total : null, ci95: ci(rates), valid: rates.length,
    fullMinusArm: total ? (sum(full, indices, 0) - hits) / total : null, difference95: ci(diffs),
  }
}

function keyed<K extends string, T>(keys: readonly K[], make: (key: K) => T): Record<K, T> {
  return Object.fromEntries(keys.map(key => [key, make(key)])) as Record<K, T>
}

function measure(data: Split) {
  const ids = new Set(data.materials.map(m => m.materialId))
  const isTest = data.split === 'test'
  assert.equal(ids.size, isTest ? 12 : 18)
  assert.equal(data.materials.length, ids.size)
  assert.equal(data.preferences.length, isTest ? 8 : 12)
  assert.ok(data.preferences.every(p => p.category === 'preference' && ids.has(p.materialId)))
  const allIds = new Set<string>()
  const rows = new Map<Arm, Observation[]>(arms.map(arm => [arm, []]))
  const perturbations = data.materials.map(({ claims }) => {
    assert.deepEqual(claims.map(c => c.category).sort(), [...categories].sort())
    const supported = claims.find(c => c.category === 'supported')!
    const mutations = generatePerturbations(supported)
    assert.deepEqual(mutations.map(c => c.perturbation), ['number', 'direction', 'time', 'negation'])
    return mutations
  })
  const perturbationHash = createHash('sha256').update(JSON.stringify(perturbations.flat())).digest('hex')
  assert.equal(perturbationHash, isTest
    ? '1f1dca9e2299a1ae4715f0539c58895acd44fdc8d31a4ff659f2fe6579382405'
    : 'f83d37befc36b33e0e8e59873f6e723953145d8ac6f9b7a1b02b19dbe0c7fb56')
  const byMaterial = data.materials.map(({ materialId, claims, snapshot }, index) => {
    const inputs = [...claims, ...data.preferences.filter(c => c.materialId === materialId),
      ...perturbations[index].map(m => ({ ...m, category: m.perturbation }))]
    const groups = new Map<Arm, Observation[]>(arms.map(arm => [arm, []]))
    for (const { id, text, cites, category } of inputs) {
      assert.ok(!allIds.has(id))
      allIds.add(id)
      // 每条、每臂只核一次。去掉题号、标签与扰动类别，轮换各臂的调用顺序。
      const input = { id: 'claim', text, cites }
      for (let i = 0; i < arms.length; i++) {
        const arm = arms[(i + allIds.size - 1) % arms.length]
        const start = performance.now()
        const { verdict, reason } = arm === 'baseline' ? quoteExists(input, snapshot)
          : verifyClaim(input, snapshot, variants[arm])
        const row = { id, category, verdict, reason, ms: performance.now() - start }
        groups.get(arm)!.push(row)
        rows.get(arm)!.push(row)
      }
    }
    return keyed(arms, arm => counts(groups.get(arm)!))
  })
  const panels = resample(ids.size)
  const metrics = Object.keys(byMaterial[0].full) as (keyof ReturnType<typeof counts>)[]
  const reports = keyed(arms, arm => {
    const latency = rows.get(arm)!.filter(row => categories.some(c => c === row.category)).map(row => row.ms)
    const scores = keyed(metrics, metric =>
      paired(byMaterial.map(m => m.full[metric]), byMaterial.map(m => m[arm][metric]), panels))
    return { scores, latencyMs: { n: latency.length, p50: percentile(latency, .5), p95: percentile(latency, .95) } }
  })
  const failures = rows.get('full')!.filter(row => row.category === 'supported' ? row.verdict !== 'supported'
    : row.category === 'preference' ? row.verdict !== 'non_factual' : row.verdict === 'supported')
    .map(({ id, category, verdict, reason }) => ({ id, category, verdict, reason }))
  return { perturbationHash, reports, failures, byMaterial }
}

if (import.meta.main) {
  const overlap = runOverlapCheck()
  if (!overlap.passed) throw new Error('hash_or_overlap_failed')
  const read = (name: Split['split']): Split => {
    const data = JSON.parse(readFileSync(new URL(`../data/${name}.json`, import.meta.url), 'utf8'))
    assert.equal(data.split, name)
    return data
  }
  const dev = measure(read('dev'))
  const test = measure(read('test'))
  const upper = test.reports.baseline.scores.falseAccept.difference95[1]
  const full = test.reports.full.scores
  const targets = {
    falseAccept: upper !== null && upper < 0,
    falseBlock: (full.falseBlock.rate ?? 1) <= 0.15,
    perturbations: (['number', 'direction', 'time', 'negation'] as const).every(k => (full[k].rate ?? 0) >= 0.85),
  }
  console.log(JSON.stringify({ sha256: overlap.actualSha256, seed, repetitions, targets, dev, test }, null, 2))
}
