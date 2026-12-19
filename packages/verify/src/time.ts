import { parseZhNumber, startsFraction } from './numbers.ts'
import type { CheckFinding, EvidenceSpan, ResolvedEvidence, TextSpan } from './types.ts'

export type TimeBoundary = 'exact' | 'before' | 'after'

export interface DateToken {
  readonly year: number | null
  readonly relMonth: string | null
  readonly month: number | null
  readonly day: number | null
  readonly boundary: TimeBoundary
  readonly span: TextSpan
}

export interface WeekdayToken {
  readonly days: ReadonlySet<number>
  readonly isAllWeekWord: boolean
  readonly span: TextSpan
}

export interface ClockToken {
  readonly minutes: number
  readonly span: TextSpan
}

export interface DayPartToken {
  readonly part: 'morning' | 'noon' | 'afternoon' | 'evening' | 'daytime' | 'all_day'
  readonly span: TextSpan
}

export interface SeasonToken {
  readonly season: string
  readonly span: TextSpan
}

export interface RestrictorToken {
  readonly kind: 'only' | 'initial' | 'deadline' | 'start' | 'conditional'
  readonly span: TextSpan
}

const WEEKDAY_MAP: Record<string, number> = {
  一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 7, 天: 7,
}

const DATE_RE =
  /(?:(截至|截止(?:于|至|到)?|最迟|最晚|开放至|自|从))?(?:(?:(\d{4}|[一二三四五六七八九零〇]{4})年)?(?:(次月|本月|每月|当月|下月|上月)|(\d{1,2}|[零〇一二三四五六七八九十]{1,3})月)(?:(\d{1,2}|[零〇一二三四五六七八九十]{1,3})[日号])?)(?:(以前|之前|前|以后|之后|后|起|截止))?/g

function toNum(raw: string | undefined): number | null {
  if (!raw) return null
  if (/^\d+$/.test(raw)) return Number(raw)
  return parseZhNumber(raw)
}

export function extractDates(text: string, baseOffset = 0): DateToken[] {
  const out: DateToken[] = []
  for (const m of text.matchAll(DATE_RE)) {
    const start = m.index ?? 0
    const end = start + m[0].length
    const prefix = m[1]
    const yearRaw = m[2]
    const relMonth = m[3] ?? null
    const monthRaw = m[4]
    const dayRaw = m[5]
    const suffix = m[6]

    // Must have at least month+day, relMonth+day, or year+month; avoid duration "2个月".
    if (!relMonth && !monthRaw) continue
    if (monthRaw && !dayRaw && !yearRaw) {
      // Bare "N月" preceded by "个" or "前/首/每/满/足/第" is a duration/scope, not a calendar date.
      const prev = text[start - 1] ?? ''
      if (/[个前首每满第几多两半]/.test(prev)) continue
      if (monthRaw === '两' || monthRaw === '半') continue
    }
    if (relMonth && !dayRaw) continue

    const year = toNum(yearRaw)
    const month = toNum(monthRaw)
    const day = toNum(dayRaw)
    if (month !== null && (month < 1 || month > 12)) continue
    if (day !== null && (day < 1 || day > 31)) continue

    let boundary: TimeBoundary = 'exact'
    if (prefix && /^(?:截至|截止|最迟|最晚|开放至)/.test(prefix)) boundary = 'before'
    else if (prefix && /^(?:自|从)/.test(prefix)) boundary = 'after'
    if (suffix && /^(?:以前|之前|前|截止)/.test(suffix)) boundary = 'before'
    else if (suffix && /^(?:以后|之后|后|起)/.test(suffix)) boundary = 'after'

    out.push({
      year,
      relMonth,
      month,
      day,
      boundary,
      span: { start: start + baseOffset, end: end + baseOffset, text: m[0] },
    })
  }
  return out
}

const WEEK_RANGE_RE =
  /(?<![首前第本上下近满两半\d])(?:每周|每星期)?(?:周|星期|礼拜)([一二三四五六日天])\s*(?:至|到|-|~|—)\s*(?:周|星期|礼拜)?([一二三四五六日天])(?![天日])/g
const WEEK_SINGLE_RE =
  /(?<![首前第本上下近满两半\d])(?:每周|每星期)?(?:周|星期|礼拜)([一二三四五六日天])(?![天日])/g
const WEEK_GROUP_RE = /工作日|平日|周末|双休日|每天|每日|全周|天天/g

export function extractWeekdays(text: string, baseOffset = 0): WeekdayToken[] {
  const out: WeekdayToken[] = []
  const occupied: [number, number][] = []
  const overlaps = (s: number, e: number) => occupied.some(([a, b]) => s < b && e > a)

  for (const m of text.matchAll(WEEK_RANGE_RE)) {
    const start = m.index ?? 0
    const end = start + m[0].length
    const d1 = WEEKDAY_MAP[m[1]!]!
    const d2 = WEEKDAY_MAP[m[2]!]!
    const set = new Set<number>()
    let d = d1
    for (let i = 0; i < 7; i++) {
      set.add(d)
      if (d === d2) break
      d = (d % 7) + 1
    }
    occupied.push([start, end])
    out.push({ days: set, isAllWeekWord: false, span: { start: start + baseOffset, end: end + baseOffset, text: m[0] } })
  }

  for (const m of text.matchAll(WEEK_SINGLE_RE)) {
    const start = m.index ?? 0
    const end = start + m[0].length
    if (overlaps(start, end)) continue
    const d = WEEKDAY_MAP[m[1]!]!
    occupied.push([start, end])
    out.push({ days: new Set([d]), isAllWeekWord: false, span: { start: start + baseOffset, end: end + baseOffset, text: m[0] } })
  }

  for (const m of text.matchAll(WEEK_GROUP_RE)) {
    const start = m.index ?? 0
    const end = start + m[0].length
    if (overlaps(start, end)) continue
    const w = m[0]
    let days: Set<number>
    let isAllWeekWord = false
    if (w === '工作日' || w === '平日') days = new Set([1, 2, 3, 4, 5])
    else if (w === '周末' || w === '双休日') days = new Set([6, 7])
    else {
      days = new Set([1, 2, 3, 4, 5, 6, 7])
      isAllWeekWord = true
    }
    occupied.push([start, end])
    out.push({ days, isAllWeekWord, span: { start: start + baseOffset, end: end + baseOffset, text: w } })
  }
  return out
}

const CLOCK_RE =
  /(清晨|早上|早晨|上午|早|中午|午间|下午|午后|傍晚|晚上|晚间|夜间|夜里|晚|次日)?(\d{1,2}|[零〇一二三四五六七八九十]{1,3})[点时](半|整|(\d{1,2}|[零〇一二三四五六七八九十]{1,3})分(?!钟))?|(\d{1,2}):(\d{2})/g

export function extractClocks(text: string, baseOffset = 0): ClockToken[] {
  const out: ClockToken[] = []
  for (const m of text.matchAll(CLOCK_RE)) {
    const start = m.index ?? 0
    const end = start + m[0].length
    if (startsFraction(text, end)) continue
    if (m[5] !== undefined && m[6] !== undefined) {
      const h = Number(m[5])
      const min = Number(m[6])
      if (h >= 0 && h <= 24 && min >= 0 && min < 60) {
        out.push({ minutes: h * 60 + min, span: { start: start + baseOffset, end: end + baseOffset, text: m[0] } })
      }
      continue
    }
    const prefix = m[1] ?? ''
    const hRaw = m[2]!
    // Avoid duration words like "小时" / "学时" / "课时"
    const prevCh = text[start - 1] ?? ''
    if (m[0].includes('时') && !m[3] && /[小学课暂及临同按定]/.test(prevCh)) continue
    let h = toNum(hRaw)
    if (h === null || h < 0 || h > 24) continue
    let min = 0
    if (m[3] === '半') min = 30
    else if (m[4]) {
      const parsedMin = toNum(m[4])
      if (parsedMin === null || parsedMin < 0 || parsedMin >= 60) continue
      min = parsedMin
    }
    if (/^(?:下午|午后|傍晚|晚上|晚间|夜间|夜里|晚)$/.test(prefix) && h >= 1 && h <= 11) {
      h += 12
    }
    out.push({ minutes: h * 60 + min, span: { start: start + baseOffset, end: end + baseOffset, text: m[0] } })
  }
  return out
}

const DAYPART_RE = /清晨|早上|早晨|上午|早高峰|中午|午间|下午|午后|傍晚|晚上|晚间|夜间|夜里|晚高峰|白天|全天|24小时/g

export function extractDayParts(text: string, baseOffset = 0): DayPartToken[] {
  const out: DayPartToken[] = []
  for (const m of text.matchAll(DAYPART_RE)) {
    const start = m.index ?? 0
    const end = start + m[0].length
    // If directly modifying a clock hour (e.g., "下午13点"), skip as standalone daypart.
    if (/^(?:\d{1,2}|[零〇一二三四五六七八九十]{1,3})[点时:]/.test(text.slice(end))) continue
    const w = m[0]
    let part: DayPartToken['part']
    if (/^(?:清晨|早上|早晨|上午|早高峰)$/.test(w)) part = 'morning'
    else if (/^(?:中午|午间)$/.test(w)) part = 'noon'
    else if (/^(?:下午|午后)$/.test(w)) part = 'afternoon'
    else if (/^(?:傍晚|晚上|晚间|夜间|夜里|晚高峰)$/.test(w)) part = 'evening'
    else if (w === '白天') part = 'daytime'
    else part = 'all_day'
    out.push({ part, span: { start: start + baseOffset, end: end + baseOffset, text: w } })
  }
  return out
}

const SEASON_RE = /春季|夏季|秋季|冬季|寒假|暑期|淡季|旺季|法定节假日|节假日/g

export function extractSeasons(text: string, baseOffset = 0): SeasonToken[] {
  const out: SeasonToken[] = []
  for (const m of text.matchAll(SEASON_RE)) {
    const start = m.index ?? 0
    out.push({ season: m[0], span: { start: start + baseOffset, end: start + m[0].length + baseOffset, text: m[0] } })
  }
  return out
}

const RESTRICTOR_SPECS: readonly [RegExp, RestrictorToken['kind']][] = [
  [/仅限|仅对|仅在|仅于|仅当|仅|只限|只在|只对|只允许|只能|只有|限于/g, 'only'],
  [/首周|首月|首年|首单|首次|首期|试运行|试营|试用期|第[一1][周月年次期]|前(?:\d+|[一二两三四五六七八九十百]+)[天日周月年次期名个位]/g, 'initial'],
  [/截至|截止(?:于|至|到)?|最迟|最晚|(?:[日月号点时])(?:以前|之前|前)|(?:\d+|[一二两三四五六七八九十百]+)(?:个)?(?:分钟|小时|天|日|周|月|年)(?:以内|之内|内)/g, 'deadline'],
  [/(?:自|从)[^，,。；;]{1,14}起/g, 'start'],
  [/仅当|只有在|除非|若|如果|前提是|须满足|需满足/g, 'conditional'],
]

export function extractRestrictors(text: string, baseOffset = 0): RestrictorToken[] {
  const out: RestrictorToken[] = []
  for (const [re, kind] of RESTRICTOR_SPECS) {
    for (const m of text.matchAll(re)) {
      const start = m.index ?? 0
      out.push({ kind, span: { start: start + baseOffset, end: start + m[0].length + baseOffset, text: m[0] } })
    }
  }
  return out
}

const BROADEN_RE =
  /全程|全年|全天|全部|所有|任何|任意|一律|始终|一直|长期|永久|随时|不限|每次|每单|无论|全都|终身|每天|每日|每周[一二三四五六日天]/g

function dayPartCompatible(c: DayPartToken['part'], e: DayPartToken['part']): boolean {
  if (c === e) return true
  if (e === 'daytime' && (c === 'morning' || c === 'noon' || c === 'afternoon')) return true
  if (c === 'daytime' && (e === 'morning' || e === 'noon' || e === 'afternoon')) return true
  return false
}

function datesMatch(c: DateToken, e: DateToken): boolean {
  if (c.relMonth !== e.relMonth) return false
  if (c.month !== null && e.month !== null && c.month !== e.month) return false
  if (c.day !== null && e.day !== null && c.day !== e.day) return false
  if (c.year !== null && e.year !== null && c.year !== e.year) return false
  if ((c.day === null) !== (e.day === null)) return false
  return true
}

function toEvSpan(ev: ResolvedEvidence, span: TextSpan): EvidenceSpan {
  return { ref: ev.ref, sourceId: ev.sourceId, version: ev.version, ...span }
}

export function checkTimeAndScope(
  claimText: string,
  evidences: readonly ResolvedEvidence[],
): CheckFinding[] {
  const findings: CheckFinding[] = []
  const primaryEv = evidences[0]!

  // Prefer temporal tokens from the quote's own sentence; fall back to adjacent window only if absent in sentence.
  const collect = <T>(fn: (s: string, base: number) => T[]): { t: T; ev: ResolvedEvidence }[] => {
    const inSent: { t: T; ev: ResolvedEvidence }[] = []
    for (const ev of evidences) {
      for (const t of fn(ev.sentenceSpan.text, ev.sentenceSpan.start)) inSent.push({ t, ev })
    }
    if (inSent.length) return inSent
    const inWin: { t: T; ev: ResolvedEvidence }[] = []
    for (const ev of evidences) {
      for (const t of fn(ev.windowSpan.text, ev.windowSpan.start)) inWin.push({ t, ev })
    }
    return inWin
  }

  const evDates = collect(extractDates)
  const evWeeks = collect(extractWeekdays)
  const evClocks = collect(extractClocks)
  const evParts = collect(extractDayParts)
  const evSeasons = collect(extractSeasons)
  const evRestrictors: { t: RestrictorToken; ev: ResolvedEvidence }[] = []
  const evScopeText = evidences.map(e => e.activeScopeSpan.text).join('\n')
  for (const ev of evidences) {
    for (const t of extractRestrictors(ev.activeScopeSpan.text, ev.activeScopeSpan.start)) evRestrictors.push({ t, ev })
  }

  // 1. Dates
  for (const cd of extractDates(claimText)) {
    if (!evDates.length) {
      findings.push({ code: 'time_mismatch', verdict: 'insufficient', claimSpan: cd.span, evidenceSpan: primaryEv.quoteSpan })
      continue
    }
    const matched = evDates.filter(item => datesMatch(cd, item.t))
    if (!matched.length) {
      findings.push({
        code: 'time_mismatch',
        verdict: 'contradicted',
        claimSpan: cd.span,
        evidenceSpan: toEvSpan(evDates[0]!.ev, evDates[0]!.t.span),
      })
      continue
    }
    const boundaryOk = matched.some(
      item => cd.boundary === 'exact' || item.t.boundary === 'exact' || cd.boundary === item.t.boundary,
    )
    if (!boundaryOk) {
      findings.push({
        code: 'time_mismatch',
        verdict: 'contradicted',
        claimSpan: cd.span,
        evidenceSpan: toEvSpan(matched[0]!.ev, matched[0]!.t.span),
      })
    }
  }

  // 2. Weekdays & day groups
  const claimWeeks = extractWeekdays(claimText)
  if (claimWeeks.length) {
    const evNonAll = evWeeks.filter(w => !w.t.isAllWeekWord)
    const evDayUnion = new Set<number>()
    for (const w of evWeeks) for (const d of w.t.days) evDayUnion.add(d)

    for (const cw of claimWeeks) {
      if (cw.isAllWeekWord && evWeeks.some(w => w.t.isAllWeekWord)) continue
      if (!evWeeks.length) {
        const hasInit = evRestrictors.find(r => r.t.kind === 'initial' || r.t.kind === 'only')
        findings.push({
          code: 'time_mismatch',
          verdict: hasInit ? 'contradicted' : 'insufficient',
          claimSpan: cw.span,
          evidenceSpan: hasInit ? toEvSpan(hasInit.ev, hasInit.t.span) : primaryEv.quoteSpan,
        })
        continue
      }
      // If evidence restricts weekdays (non-all-week) and claim asserts days outside that union -> contradicted.
      const refUnion = evNonAll.length
        ? new Set(evNonAll.flatMap(w => [...w.t.days]))
        : evDayUnion
      const extraDays = [...cw.days].filter(d => !refUnion.has(d))
      if (extraDays.length) {
        const refItem = evNonAll[0] ?? evWeeks[0]!
        findings.push({
          code: 'time_mismatch',
          verdict: 'contradicted',
          claimSpan: cw.span,
          evidenceSpan: toEvSpan(refItem.ev, refItem.t.span),
        })
      }
    }
  }

  // 3. Clock times
  for (const cc of extractClocks(claimText)) {
    if (!evClocks.length) {
      findings.push({ code: 'time_mismatch', verdict: 'insufficient', claimSpan: cc.span, evidenceSpan: primaryEv.quoteSpan })
      continue
    }
    const ok = evClocks.some(item => item.t.minutes === cc.minutes)
    if (!ok) {
      findings.push({
        code: 'time_mismatch',
        verdict: 'contradicted',
        claimSpan: cc.span,
        evidenceSpan: toEvSpan(evClocks[0]!.ev, evClocks[0]!.t.span),
      })
    }
  }

  // 4. Standalone day parts
  for (const cp of extractDayParts(claimText)) {
    if (!evParts.length) continue
    const ok = evParts.some(item => dayPartCompatible(cp.part, item.t.part))
    if (!ok) {
      findings.push({
        code: 'time_mismatch',
        verdict: 'contradicted',
        claimSpan: cp.span,
        evidenceSpan: toEvSpan(evParts[0]!.ev, evParts[0]!.t.span),
      })
    }
  }

  // 5. Seasons / named periods
  for (const cs of extractSeasons(claimText)) {
    if (!evSeasons.length) continue
    const ok = evSeasons.some(item => item.t.season === cs.season)
    if (!ok) {
      findings.push({
        code: 'time_mismatch',
        verdict: 'contradicted',
        claimSpan: cs.span,
        evidenceSpan: toEvSpan(evSeasons[0]!.ev, evSeasons[0]!.t.span),
      })
    }
  }

  // 6. Scope restrictors vs universal broadening or dropped restrictor
  const claimRestrictors = extractRestrictors(claimText)
  const claimBroadens: TextSpan[] = []
  for (const m of claimText.matchAll(BROADEN_RE)) {
    const word = m[0]
    if (evScopeText.includes(word)) continue
    const start = m.index ?? 0
    claimBroadens.push({ start, end: start + word.length, text: word })
  }

  if (claimBroadens.length) {
    const scopeGuard = evRestrictors[0]
    const seasonGuard = evSeasons[0]
    if (scopeGuard) {
      findings.push({
        code: 'scope_weakened',
        verdict: 'contradicted',
        claimSpan: claimBroadens[0]!,
        evidenceSpan: toEvSpan(scopeGuard.ev, scopeGuard.t.span),
      })
    } else if (seasonGuard && /^(?:全年|任意|任何|全程|长期|永久|随时)$/.test(claimBroadens[0]!.text)) {
      findings.push({
        code: 'scope_weakened',
        verdict: 'contradicted',
        claimSpan: claimBroadens[0]!,
        evidenceSpan: toEvSpan(seasonGuard.ev, seasonGuard.t.span),
      })
    }
  }

  // Dropped initial/deadline/start/conditional restrictor from active scope
  for (const kind of ['initial', 'deadline', 'start', 'conditional'] as const) {
    const evR = evRestrictors.find(r => r.t.kind === kind)
    if (!evR) continue
    const kept = claimRestrictors.some(r => r.kind === kind)
    if (!kept) {
      // Allow deadline paraphrase via date token with before boundary, or start via after boundary.
      if (kind === 'deadline' && extractDates(claimText).some(d => d.boundary === 'before')) continue
      if (kind === 'start' && extractDates(claimText).some(d => d.boundary === 'after')) continue
      // 只是省略限定词、没有主动放宽（全部/任何/随时等）时，说法不完整但不构成冲突，拿不准判 insufficient。
      findings.push({
        code: 'scope_weakened',
        verdict: claimBroadens.length ? 'contradicted' : 'insufficient',
        claimSpan: { start: 0, end: claimText.length, text: claimText },
        evidenceSpan: toEvSpan(evR.ev, evR.t.span),
      })
    }
  }

  return findings
}
