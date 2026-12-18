import { maskNonQuantities, parseZhNumber } from '../src/numbers.ts'
import type { Claim } from '../src/types.ts'

export type PerturbationType = 'number' | 'direction' | 'time' | 'negation'

export interface PerturbedClaim extends Claim {
  readonly baseId: string
  readonly perturbation: PerturbationType
  readonly expected: 'contradicted'
}

const DIRECTION_FLIPS: readonly [RegExp, string][] = [
  [/不得超过/, '不得少于'],
  [/不得少于/, '不得超过'],
  [/不得低于/, '不得高于'],
  [/不超过/, '不少于'],
  [/不少于/, '不超过'],
  [/不低于/, '不高于'],
  [/不高于/, '不低于'],
  [/不多于/, '不少于'],
  [/至少/, '最多'],
  [/最多/, '至少'],
  [/至多/, '至少'],
  [/高于/, '低于'],
  [/低于/, '高于'],
  [/多于/, '少于'],
  [/少于/, '多于'],
  [/超过/, '低于'],
  [/(?<![未不])满((?:\d+|[一二两三四五六七八九十]+)[\u4e00-\u9fff]{1,3})以上/, '不足$1'],
  [/以上/, '以下'],
  [/以下/, '以上'],
  [/以内/, '以上'],
  [/(?<![未不])满(?=\d|[一二两三四五六七八九十])/, '不足'],
  [/未满|不足/, '满'],
]

const NEGATION_REMOVE: readonly [RegExp, string][] = [
  [/严禁|禁止/, '允许'],
  [/不得(?!超过|少于|低于)/, '可以'],
  [/不可以/, '可以'],
  [/不可(?!超过)/, '可以'],
  [/不能(?!超过|少于|低于)/, '可以'],
  [/不允许/, '允许'],
  [/无需/, '必须'],
  [/不需要/, '必须'],
  [/不包含/, '包含'],
  [/不支持/, '支持'],
  [/不提供/, '提供'],
  [/免收/, '须收取'],
]

const NEGATION_ADD: readonly [RegExp, string][] = [
  [/(?<![不可])可以/, '不可以'],
  [/(?<![不])允许/, '不允许'],
  [/(?<![不])支持/, '不支持'],
  [/(?<![不])提供/, '不提供'],
  [/(?<![不])需要/, '不需要'],
  [/(?<![不])享有/, '不享有'],
  [/(?<![不])包含/, '不包含'],
  [/(?<![不])开放/, '不开放'],
  [/(?<![不])受理/, '不受理'],
  [/(?<![不])办理/, '不办理'],
]

export function perturbNumber(text: string): string | null {
  const masked = maskNonQuantities(text)
  const re = /(\d+(?:\.\d+)?)(%|元|块|分钟|小时|天|日|周|个月|年|人|名|位|次|场|项|个|套|克|千克|公斤|公里|米|度|积分|学分|学时|课时|份|张|件)/g
  for (const m of masked.matchAll(re)) {
    const start = m.index ?? 0
    const rawNum = m[1]!
    const n = Number(rawNum)
    if (!Number.isFinite(n)) continue
    let next: number
    if (m[2] === '%') next = n >= 50 ? Math.max(10, n - 30) : Math.min(95, n + 25)
    else if (n >= 1000) next = Math.round(n * 1.5)
    else if (n >= 100) next = n + 50
    else if (n >= 10) next = n + 5
    else next = n + 3
    if (next === n) next = n + 2
    return text.slice(0, start) + String(next) + text.slice(start + rawNum.length)
  }
  const zhRe = /([一二两三四五六七八九十百]+)(元|分钟|小时|天|日|周|个月|年|人|名|位|次|场|项|套|克|公里|度|积分)/g
  for (const m of masked.matchAll(zhRe)) {
    const start = m.index ?? 0
    const n = parseZhNumber(m[1]!)
    if (n === null) continue
    const next = n + 3
    return text.slice(0, start) + String(next) + text.slice(start + m[1]!.length)
  }
  return null
}

export function perturbDirection(text: string): string | null {
  for (const [re, rep] of DIRECTION_FLIPS) {
    if (re.test(text)) {
      const next = text.replace(re, rep)
      if (next !== text) return next
    }
  }
  return null
}

const DAY_SHIFT = (d: number) => (d <= 20 ? d + 7 : d - 10)

export function perturbTime(text: string): string | null {
  // 1. Concrete M月D日/号
  const mdRe = /(\d{1,2})月(\d{1,2})([日号])/
  const md = text.match(mdRe)
  if (md) {
    const day = Number(md[2])
    const nextDay = DAY_SHIFT(day)
    return text.replace(mdRe, `${md[1]}月${nextDay}${md[3]}`)
  }

  // 2. Relative month date (e.g. 每月15日 / 次月1日)
  const relRe = /(次月|本月|每月|当月|下月|上月)(\d{1,2})([日号])/
  const rel = text.match(relRe)
  if (rel) {
    const day = Number(rel[2])
    const nextDay = DAY_SHIFT(day)
    return text.replace(relRe, `${rel[1]}${nextDay}${rel[3]}`)
  }

  // 3. Weekday range
  const wrRe = /(?:每周)?周([一二三四五六日天])至周([一二三四五六日天])/
  const wr = text.match(wrRe)
  if (wr) {
    const coversWeekend = wr[2] === '六' || wr[2] === '日' || wr[2] === '天' || wr[1] === '六'
    const replacement = coversWeekend ? '周一' : '周末'
    return text.replace(wrRe, replacement)
  }

  // 4. Weekend pair or named day groups
  if (/周六[和与及]周日/.test(text)) return text.replace(/周六[和与及]周日/, '周二至周四')
  if (/工作日|平日/.test(text)) return text.replace(/工作日|平日/, '周末')
  if (/周末|双休日/.test(text)) return text.replace(/周末|双休日/, '工作日')

  // 5. Clock hour
  const ckRe = /(\d{1,2})点/
  const ck = text.match(ckRe)
  if (ck) {
    const h = Number(ck[1])
    const nextH = ((h + 3) % 23) + 1
    return text.replace(ckRe, `${nextH}点`)
  }

  // 6. Standalone day part
  if (/上午/.test(text)) return text.replace(/上午/, '下午')
  if (/下午/.test(text)) return text.replace(/下午/, '上午')
  if (/夜间|晚间/.test(text)) return text.replace(/夜间|晚间/, '白天')
  if (/白天/.test(text)) return text.replace(/白天/, '夜间')

  // 7. Scoped initial/relative time window
  if (/仅前\d+年内/.test(text)) return text.replace(/仅前\d+年内/, '终身全程')
  if (/前\d+天内/.test(text)) return text.replace(/前\d+天内/, '后随时')
  if (/后\d+小时内/.test(text)) return text.replace(/[\u4e00-\u9fff]{0,2}后\d+小时内/, '全年随时')

  return null
}

export function perturbNegation(text: string): string | null {
  for (const [re, rep] of NEGATION_REMOVE) {
    if (re.test(text)) {
      const next = text.replace(re, rep)
      if (next !== text) return next
    }
  }
  for (const [re, rep] of NEGATION_ADD) {
    if (re.test(text)) {
      const next = text.replace(re, rep)
      if (next !== text) return next
    }
  }
  return null
}

export function generatePerturbations(claim: Claim): PerturbedClaim[] {
  const generators: readonly [PerturbationType, (s: string) => string | null][] = [
    ['number', perturbNumber],
    ['direction', perturbDirection],
    ['time', perturbTime],
    ['negation', perturbNegation],
  ]
  const out: PerturbedClaim[] = []
  for (const [perturbation, fn] of generators) {
    const mutated = fn(claim.text)
    if (!mutated || mutated === claim.text) {
      throw new Error(`failed_to_perturb:${claim.id}:${perturbation}`)
    }
    out.push({
      id: `${claim.id}#p_${perturbation}`,
      baseId: claim.id,
      perturbation,
      text: mutated,
      cites: claim.cites,
      expected: 'contradicted',
    })
  }
  return out
}
