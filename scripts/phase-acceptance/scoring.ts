import assert from 'node:assert/strict'
import { PRICE_VERSION, costMicroCny } from '../../worker/src/ops/deepseek-price.ts'

export function nearestRank(values: readonly number[], p: number): number {
  assert.ok(values.length > 0 && p > 0 && p <= 1, 'invalid quantile input')
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.ceil(p * sorted.length) - 1]
}

export function median(values: readonly number[]): number {
  assert.ok(values.length > 0)
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

export function latencyStats(values: readonly number[]) {
  if (!values.length) {
    return { n: 0, p50: null, p90: null, p95: null, min: null, max: null }
  }
  const sorted = [...values].sort((a, b) => a - b)
  return {
    n: sorted.length,
    p50: +nearestRank(sorted, 0.5).toFixed(1),
    p90: +nearestRank(sorted, 0.9).toFixed(1),
    p95: +nearestRank(sorted, 0.95).toFixed(1),
    min: +sorted[0].toFixed(1),
    max: +sorted[sorted.length - 1].toFixed(1),
  }
}

/** Ordinary least squares linear slope y = a + b*x for x = 1..n. */
export function linearSlope(ys: readonly number[]): number {
  const n = ys.length
  if (n < 2) return 0
  const meanX = (n + 1) / 2
  const meanY = ys.reduce((s, y) => s + y, 0) / n
  let num = 0
  let den = 0
  for (let i = 0; i < n; i++) {
    const dx = i + 1 - meanX
    num += dx * (ys[i] - meanY)
    den += dx * dx
  }
  return den === 0 ? 0 : +(num / den).toFixed(4)
}

export type QuestionSlot = 'routes' | 'lean' | 'reason' | 'limit' | 'deadline' | 'other' | 'none'

/**
 * Classifies a natural-language question produced by the refactored agent
 * into the 04_评测基线与复跑.md slot taxonomy (routes/lean/reason/limit/deadline/other/none).
 */
export function classifyQuestionSlot(question: string | undefined | null): QuestionSlot {
  const q = (question ?? '').trim()
  if (!q) return 'none'
  if (/(?:比较哪些|哪几个选项|哪两个方案|候选方案有哪些|在选哪两个|备选方案)/.test(q)) return 'routes'
  if (/(?:目前倾向|更倾向|偏好哪|有没有倾向|初步倾向|心仪哪)/.test(q)) return 'lean'
  if (/(?:最看重|哪些考虑|最在意|核心考虑|为什么倾向|主要理由|看重什么)/.test(q)) return 'reason'
  if (/(?:现实条件|现实限制|哪些限制|约束条件|硬性条件|人手|预算限制|时间限制|条件限制)/.test(q)) return 'limit'
  if (/(?:最晚什么时候|截止时间|什么时候决定|多久内决定|deadline|时间节点)/.test(q)) return 'deadline'
  return 'other'
}

/**
 * Cumulative known slots per 04_评测基线与复跑.md §4.1 (rule 2):
 * tracks routes, lean (including explicit "没有倾向"), reason, limit, deadline across turns.
 */
export function cumulativeKnownSlots(turnsUpToCurrent: readonly string[]): Set<QuestionSlot> {
  const known = new Set<QuestionSlot>()
  const text = turnsUpToCurrent.join('\n')
  if (/还是|对比|比较.*与|两个方案/.test(text) && !/还没列出选项|需要把选项理出来|需要比较两个方案/.test(text.split('\n').at(-1) ?? '') && turnsUpToCurrent.some(t => /还是/.test(t))) {
    known.add('routes')
  }
  if (/倾向|没有倾向|还没想好|暂无倾向|无倾向/.test(text)) {
    known.add('lean')
  }
  if (/看重|因为|核心考虑|唯一理由|核心是|重视|想弄清/.test(text)) {
    known.add('reason')
  }
  if (/全部限制|只有周末|只有一个人|五天时间/.test(text)) {
    known.add('limit')
  }
  if (/最晚|截止|下周前|月底前/.test(text)) {
    known.add('deadline')
  }
  return known
}

export function offPeakCostFromTokens(miss: number, hit: number, output: number): number {
  const cost = costMicroCny(PRICE_VERSION, 'offPeak', miss, hit, output)
  assert.ok(cost !== null, 'failed to price offPeak tokens')
  return cost
}

export function exactCostYuanUnrounded(miss: number, hit: number, output: number): number {
  return (miss * 1 + hit * 0.02 + output * 4) / 1_000_000
}
