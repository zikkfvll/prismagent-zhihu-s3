import type { CheckFinding, EvidenceSpan, ResolvedEvidence, TextSpan } from './types.ts'

export type Comparator = 'exact' | 'gt' | 'gte' | 'lt' | 'lte'

export interface UnitSpec {
  readonly family: string
  readonly canonical: string
  readonly factor: number
}

export interface Quantity {
  readonly value: number
  readonly normalized: number
  readonly unitRaw: string
  readonly unit: UnitSpec
  readonly comparator: Comparator
  readonly span: TextSpan
}

const DIGIT_MAP: Record<string, number> = {
  零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 俩: 2, 三: 3, 四: 4,
  五: 5, 六: 6, 七: 7, 八: 8, 九: 9,
}

const SMALL_MULT: Record<string, number> = { 十: 10, 百: 100, 千: 1000 }

export function parseZhNumber(raw: string): number | null {
  const s = raw.replace(/,/g, '').trim()
  if (!s) return null
  if (s === '半') return 0.5

  const arabicMatch = s.match(/^(\d+(?:\.\d+)?)(万|千|百)?$/)
  if (arabicMatch) {
    let n = Number(arabicMatch[1])
    if (!Number.isFinite(n)) return null
    if (arabicMatch[2] === '万') n *= 10000
    else if (arabicMatch[2] === '千') n *= 1000
    else if (arabicMatch[2] === '百') n *= 100
    return n
  }

  // 连写数字按十进制累计，例如年份；遇到十、百、千等倍率再分段。
  const dotIdx = s.indexOf('点')
  const intPart = dotIdx >= 0 ? s.slice(0, dotIdx) : s
  const fracPart = dotIdx >= 0 ? s.slice(dotIdx + 1) : ''

  let total = 0
  let section = 0
  let num = 0
  let sawAny = false
  for (const ch of intPart) {
    if (ch in DIGIT_MAP) {
      num = num * 10 + DIGIT_MAP[ch]!
      sawAny = true
    } else if (ch in SMALL_MULT) {
      const m = SMALL_MULT[ch]!
      section += (num === 0 && !sawAny ? 1 : num === 0 && ch === '十' ? 1 : num) * m
      num = 0
      sawAny = true
    } else if (ch === '万') {
      section = (section + num) * 10000
      total += section
      section = 0
      num = 0
      sawAny = true
    } else if (ch === '亿') {
      section = (section + num) * 100000000
      total += section
      section = 0
      num = 0
      sawAny = true
    } else {
      return null
    }
  }
  if (!sawAny && intPart.length > 0) return null
  const result = total + section + num
  if (!Number.isSafeInteger(result)) return null
  if (dotIdx < 0) return result
  if (!fracPart || ![...fracPart].every(ch => ch in DIGIT_MAP)) return null
  const digits = [...fracPart].map(ch => DIGIT_MAP[ch]).join('')
  return Number(`${result}.${digits}`)
}

const UNIT_TABLE: Record<string, UnitSpec> = {
  // Currency
  元: { family: 'currency', canonical: 'yuan', factor: 1 },
  块: { family: 'currency', canonical: 'yuan', factor: 1 },
  人民币: { family: 'currency', canonical: 'yuan', factor: 1 },
  千元: { family: 'currency', canonical: 'yuan', factor: 1000 },
  万元: { family: 'currency', canonical: 'yuan', factor: 10000 },
  角: { family: 'currency', canonical: 'yuan', factor: 0.1 },
  毛: { family: 'currency', canonical: 'yuan', factor: 0.1 },
  // Short duration (seconds base)
  秒钟: { family: 'duration_short', canonical: 'sec', factor: 1 },
  秒: { family: 'duration_short', canonical: 'sec', factor: 1 },
  分钟: { family: 'duration_short', canonical: 'sec', factor: 60 },
  小时: { family: 'duration_short', canonical: 'sec', factor: 3600 },
  钟头: { family: 'duration_short', canonical: 'sec', factor: 3600 },
  // Day / week duration (days base)
  天: { family: 'duration_day', canonical: 'day', factor: 1 },
  日: { family: 'duration_day', canonical: 'day', factor: 1 },
  晚: { family: 'duration_day', canonical: 'day', factor: 1 },
  夜: { family: 'duration_day', canonical: 'day', factor: 1 },
  工作日: { family: 'duration_day', canonical: 'day', factor: 1 },
  周: { family: 'duration_day', canonical: 'day', factor: 7 },
  星期: { family: 'duration_day', canonical: 'day', factor: 7 },
  // Month / year duration (months base)
  个月: { family: 'duration_month', canonical: 'month', factor: 1 },
  季度: { family: 'duration_month', canonical: 'month', factor: 3 },
  年: { family: 'duration_month', canonical: 'month', factor: 12 },
  // Length (meters base)
  毫米: { family: 'length', canonical: 'm', factor: 0.001 },
  mm: { family: 'length', canonical: 'm', factor: 0.001 },
  厘米: { family: 'length', canonical: 'm', factor: 0.01 },
  cm: { family: 'length', canonical: 'm', factor: 0.01 },
  米: { family: 'length', canonical: 'm', factor: 1 },
  千米: { family: 'length', canonical: 'm', factor: 1000 },
  公里: { family: 'length', canonical: 'm', factor: 1000 },
  km: { family: 'length', canonical: 'm', factor: 1000 },
  // Weight (grams base)
  毫克: { family: 'weight', canonical: 'g', factor: 0.001 },
  克: { family: 'weight', canonical: 'g', factor: 1 },
  g: { family: 'weight', canonical: 'g', factor: 1 },
  斤: { family: 'weight', canonical: 'g', factor: 500 },
  千克: { family: 'weight', canonical: 'g', factor: 1000 },
  公斤: { family: 'weight', canonical: 'g', factor: 1000 },
  kg: { family: 'weight', canonical: 'g', factor: 1000 },
  吨: { family: 'weight', canonical: 'g', factor: 1000000 },
  // Storage (MB base)
  MB: { family: 'storage', canonical: 'mb', factor: 1 },
  GB: { family: 'storage', canonical: 'mb', factor: 1024 },
  TB: { family: 'storage', canonical: 'mb', factor: 1048576 },
  // Energy & ratios
  度: { family: 'energy', canonical: 'kwh', factor: 1 },
  千瓦时: { family: 'energy', canonical: 'kwh', factor: 1 },
  '%': { family: 'percent', canonical: 'pct', factor: 1 },
  折: { family: 'discount', canonical: 'fold', factor: 1 },
  // General Chinese classifiers & counts
  人: { family: 'count_person', canonical: 'person', factor: 1 },
  名: { family: 'count_person', canonical: 'person', factor: 1 },
  位: { family: 'count_person', canonical: 'person', factor: 1 },
  次: { family: 'count_times', canonical: 'times', factor: 1 },
  回: { family: 'count_times', canonical: 'times', factor: 1 },
  遍: { family: 'count_times', canonical: 'times', factor: 1 },
  场: { family: 'count_event', canonical: 'event', factor: 1 },
  趟: { family: 'count_event', canonical: 'event', factor: 1 },
  班: { family: 'count_event', canonical: 'event', factor: 1 },
  项: { family: 'count_item', canonical: 'item', factor: 1 },
  条: { family: 'count_item', canonical: 'item', factor: 1 },
  个: { family: 'count_generic', canonical: 'generic', factor: 1 },
  份: { family: 'count_copy', canonical: 'copy', factor: 1 },
  张: { family: 'count_copy', canonical: 'copy', factor: 1 },
  件: { family: 'count_piece', canonical: 'piece', factor: 1 },
  套: { family: 'count_set', canonical: 'set', factor: 1 },
  枚: { family: 'count_piece', canonical: 'piece', factor: 1 },
  支: { family: 'count_piece', canonical: 'piece', factor: 1 },
  本: { family: 'count_book', canonical: 'book', factor: 1 },
  门: { family: 'count_course', canonical: 'course', factor: 1 },
  间: { family: 'count_room', canonical: 'room', factor: 1 },
  辆: { family: 'count_vehicle', canonical: 'vehicle', factor: 1 },
  台: { family: 'count_device', canonical: 'device', factor: 1 },
  页: { family: 'count_page', canonical: 'page', factor: 1 },
  学时: { family: 'count_study_hour', canonical: 'study_hour', factor: 1 },
  课时: { family: 'count_study_hour', canonical: 'study_hour', factor: 1 },
  学分: { family: 'count_credit', canonical: 'credit', factor: 1 },
  积分: { family: 'count_points', canonical: 'points', factor: 1 },
}

const UNIT_KEYS = Object.keys(UNIT_TABLE).sort((a, b) => b.length - a.length)
const UNIT_ALT = UNIT_KEYS.map(u => u.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')

// Mask out calendar dates, clock times, weekdays, and ordinals so they are handled by Check 3.
const NON_QUANTITY_MASK_RE = new RegExp(
  [
    '(?:\\d{4}|[一二三四五六七八九零〇]{4})年(?:\\d{1,2}|[零〇一二三四五六七八九十]{1,3})月(?:(?:\\d{1,2}|[零〇一二三四五六七八九十]{1,3})[日号])?',
    '(?:\\d{1,2}|[零〇一二三四五六七八九十]{1,3})月(?:\\d{1,2}|[零〇一二三四五六七八九十]{1,3})[日号]',
    '(?:次月|本月|每月|当月|下月|上月)(?:\\d{1,2}|[零〇一二三四五六七八九十]{1,3})[日号]',
    '(?:\\d{1,2}|[零〇一二三四五六七八九十]{1,3})[点时](?:半|整|(?:\\d{1,2}|[零〇一二三四五六七八九十]{1,3})分(?!钟))?',
    '\\b\\d{1,2}:\\d{2}\\b',
    '(?<![首前第本上下近满两半\\d])(?:周|星期|礼拜)[一二三四五六日天末](?![天日])',
    '第(?:\\d+|[一二两三四五六七八九十百]+)(?:个)?(?:年|月|周|天|日|次|期|季度|名)',
  ].join('|'),
  'g',
)

const NUM_TOKEN = '(?:\\d+(?:,\\d{3})*(?:\\.\\d+)?[万千百]?|[零〇一二两三四五六七八九十百千万亿]+(?:点[零〇一二三四五六七八九]+)?|半)'
const QUANTITY_RE = new RegExp(`百分之[ \\t]*(${NUM_TOKEN})|(${NUM_TOKEN})[ \\t]*(?:个)?(${UNIT_ALT})`, 'g')

const PREFIX_COMPS: readonly [RegExp, Comparator][] = [
  [/(?:不得少于|不得低于|不能少于|不能低于|不少于|不低于|不小于)[\u4e00-\u9fff]{0,3}$/, 'gte'],
  [/(?:不得超过|不可超过|不能超过|不超过|不多于|不高于|不大于)[\u4e00-\u9fff]{0,3}$/, 'lte'],
  [/(?:未满|不满|不足|不到|未达|(?<![不未])少于|(?<![不未])小于|(?<![不未])低于|<)[\u4e00-\u9fff]{0,2}$/, 'lt'],
  [/(?:最多|至多|限[招住购用领报]|上限为?|最高|封顶|<=|≤)[\u4e00-\u9fff]{0,3}$/, 'lte'],
  [/(?:至少|起码|最低|(?<![未不])满|达到|>=|≥)[\u4e00-\u9fff]{0,3}$/, 'gte'],
  [/(?:(?<![不未])多于|(?<![不未])大于|(?<![不未])高于|(?<![不未])超过|超出|突破|>)[\u4e00-\u9fff]{0,2}$/, 'gt'],
]

const SUFFIX_COMPS: readonly [RegExp, Comparator][] = [
  [/^(?:及以上|以上|起步|起)/, 'gte'],
  [/^(?:及以下|以下|以内|之内|封顶|内)/, 'lte'],
]

// 时刻表达先完整匹配「点…分」。若只匹配到「点」且紧接数字，保留小数。
export function startsFraction(text: string, end: number): boolean {
  return text[end - 1] === '点' && /[零〇一二三四五六七八九]/.test(text[end] ?? '')
}

export function maskNonQuantities(text: string): string {
  return text.replace(NON_QUANTITY_MASK_RE, (m, offset) =>
    startsFraction(text, offset + m.length) ? m : ' '.repeat(m.length))
}

export function extractQuantities(text: string, baseOffset = 0): Quantity[] {
  const masked = maskNonQuantities(text)
  const out: Quantity[] = []
  for (const m of masked.matchAll(QUANTITY_RE)) {
    const start = m.index ?? 0
    const end = start + m[0].length
    const isPctPrefix = m[1] !== undefined
    const numRaw = isPctPrefix ? m[1]! : m[2]!
    const unitRaw = isPctPrefix ? '%' : m[3]!
    const hasGe = !isPctPrefix && text.slice(start + numRaw.length, end).startsWith('个')
    const lookupUnit = hasGe && unitRaw === '月' ? '个月' : unitRaw

    // Avoid treating single "一" in idioms or bare "首周" as a standalone quantity when preceded by 仅/首.
    if (numRaw === '一' && unitRaw === '个' && /^[般定旦致律直同起]/.test(text.slice(end))) continue
    // If preceded by "百分之", force percent unit.
    let unit = UNIT_TABLE[lookupUnit]
    if (isPctPrefix) unit = UNIT_TABLE['%']
    if (!unit) continue

    let value = parseZhNumber(numRaw)
    if (value === null) continue
    // Chinese discount notation like "八五折" -> 8.5 instead of 85.
    if (unit.family === 'discount' && /^[零〇一二两三四五六七八九]{2}$/.test(numRaw)) {
      value = value / 10
    }

    // Look left/right in original text (same clause) for comparator.
    const leftSlice = text.slice(Math.max(0, start - 10), start)
    const clauseLeft = leftSlice.split(/[，,；;。！？!?\n]/).pop() ?? ''
    const rightSlice = text.slice(end, Math.min(text.length, end + 6))
    const clauseRight = rightSlice.split(/[，,；;。！？!?\n]/)[0] ?? ''

    let comparator: Comparator = 'exact'
    let spanStart = start
    let spanEnd = end

    for (const [re, comp] of PREFIX_COMPS) {
      const pm = clauseLeft.match(re)
      if (pm) {
        comparator = comp
        spanStart = start - pm[0].length
        break
      }
    }
    for (const [re, comp] of SUFFIX_COMPS) {
      const sm = clauseRight.match(re)
      if (sm) {
        if (comparator === 'exact') comparator = comp
        spanEnd = end + sm[0].length
        break
      }
    }

    out.push({
      value,
      normalized: value * unit.factor,
      unitRaw: lookupUnit,
      unit,
      comparator,
      span: { start: spanStart + baseOffset, end: spanEnd + baseOffset, text: text.slice(spanStart, spanEnd) },
    })
  }
  return out
}

function orientation(c: Comparator): 'up' | 'down' | 'exact' {
  if (c === 'gt' || c === 'gte') return 'up'
  if (c === 'lt' || c === 'lte') return 'down'
  return 'exact'
}

export function comparatorsConflict(claimComp: Comparator, evComp: Comparator): boolean {
  const co = orientation(claimComp)
  const eo = orientation(evComp)
  if (co !== 'exact' && eo !== 'exact' && co !== eo) return true
  if (eo === 'exact' && (claimComp === 'gt' || claimComp === 'lt')) return true
  if (co === 'exact' && (evComp === 'gt' || evComp === 'lt')) return true
  return false
}

function approxEqual(a: number, b: number): boolean {
  return Math.abs(a - b) <= Math.max(1e-6, Math.abs(b) * 1e-6)
}

function toEvidenceSpan(ev: ResolvedEvidence, span: TextSpan): EvidenceSpan {
  return { ref: ev.ref, sourceId: ev.sourceId, version: ev.version, ...span }
}

const DERIVED_ARITH_RE = /相差|差值|差额|高出|低了|多出|少了|合计|总计|总共|一共|共[计为有]?|相加|相减|差了|比[^，,。；;]{1,12}(?:多|少|高|低)/

function matchesDerivedPair(target: number, items: readonly { q: Quantity }[]): boolean {
  for (let i = 0; i < items.length; i++) {
    for (let j = i + 1; j < items.length; j++) {
      const a = items[i]!.q.normalized
      const b = items[j]!.q.normalized
      if (approxEqual(target, Math.abs(a - b)) || approxEqual(target, a + b)) return true
    }
  }
  return false
}

export function checkNumbers(
  claimText: string,
  evidences: readonly ResolvedEvidence[],
): CheckFinding[] {
  const claimQs = extractQuantities(claimText)
  if (!claimQs.length) return []

  const evItems: { q: Quantity; ev: ResolvedEvidence }[] = []
  for (const ev of evidences) {
    for (const q of extractQuantities(ev.windowSpan.text, ev.windowSpan.start)) {
      evItems.push({ q, ev })
    }
  }

  const findings: CheckFinding[] = []
  for (const cq of claimQs) {
    const sameFamily = evItems.filter(item => item.q.unit.family === cq.unit.family)
    if (sameFamily.length) {
      const valueMatches = sameFamily.filter(item => approxEqual(cq.normalized, item.q.normalized))
      if (valueMatches.length) {
        const compOk = valueMatches.some(item => !comparatorsConflict(cq.comparator, item.q.comparator))
        if (!compOk) {
          findings.push({
            code: 'comparator_mismatch',
            verdict: 'contradicted',
            claimSpan: cq.span,
            evidenceSpan: toEvidenceSpan(valueMatches[0]!.ev, valueMatches[0]!.q.span),
          })
        }
        continue
      }
      // Same unit family exists in evidence, but value differs -> check if same raw value with different unit factor (unit mismatch) vs pure number mismatch.
      const sameRawDiffUnit = sameFamily.find(
        item => approxEqual(cq.value, item.q.value) && cq.unitRaw !== item.q.unitRaw && cq.unit.factor !== item.q.unit.factor,
      )
      if (sameRawDiffUnit) {
        findings.push({
          code: 'unit_mismatch',
          verdict: 'contradicted',
          claimSpan: cq.span,
          evidenceSpan: toEvidenceSpan(sameRawDiffUnit.ev, sameRawDiffUnit.q.span),
        })
      } else if (sameFamily.length >= 2 && matchesDerivedPair(cq.normalized, sameFamily)) {
        // 两数差值或合计：有明确算术/对比语境时视为合理推导，拿不准时标 insufficient 而非 contradicted。
        if (!DERIVED_ARITH_RE.test(claimText)) {
          findings.push({
            code: 'number_mismatch',
            verdict: 'insufficient',
            claimSpan: cq.span,
            evidenceSpan: toEvidenceSpan(sameFamily[0]!.ev, sameFamily[0]!.q.span),
          })
        }
      } else {
        findings.push({
          code: 'number_mismatch',
          verdict: 'contradicted',
          claimSpan: cq.span,
          evidenceSpan: toEvidenceSpan(sameFamily[0]!.ev, sameFamily[0]!.q.span),
        })
      }
      continue
    }

    // No matching unit family: check whether same numeric value appears with a different unit (e.g., 2周 vs 2个月).
    const crossUnitSameVal = evItems.find(item => approxEqual(cq.value, item.q.value) && item.q.unit.family !== cq.unit.family)
    if (crossUnitSameVal) {
      findings.push({
        code: 'unit_mismatch',
        verdict: 'contradicted',
        claimSpan: cq.span,
        evidenceSpan: toEvidenceSpan(crossUnitSameVal.ev, crossUnitSameVal.q.span),
      })
      continue
    }

    // Quantity introduced in claim has no backing in evidence window -> insufficient.
    findings.push({
      code: 'number_mismatch',
      verdict: 'insufficient',
      claimSpan: cq.span,
      evidenceSpan: evidences[0]?.quoteSpan,
    })
  }
  return findings
}
