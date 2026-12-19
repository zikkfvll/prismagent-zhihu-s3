import { timing, trimClause } from './calendar.ts'
import type { Fact, Field, Mark, Moment, Source, Span, Term, Window } from './types.ts'
export { day, instant } from './calendar.ts'

export function check(condition: unknown, reason = 'invalid'): asserts condition {
  if (!condition) throw new Error(reason)
}
export const validText = (value: unknown, limit = 512): value is string =>
  typeof value === 'string' && value.trim().length > 0 && value.length <= limit && !value.includes('\0')

function uniqueSpan(source: Source, quote: string): Span | null {
  if (source.role !== 'user' || !validText(quote, 2048)) return null
  const start = source.text.indexOf(quote)
  if (start < 0 || source.text.indexOf(quote, start + 1) !== -1) return null
  return { start, end: start + quote.length, quote }
}

function basic(clause: string): Field | null {
  const text = clause.replace(/^(?:我|本人)(?:的)?\s*/, '')
  const limit = /^(?:只有|只限|仅限)(.+?)(?:才能|能|可以|可)(.+)$/.exec(text)
  // 只接受能明确分离槽位和值的句式。其他表达由本人用 label 指定。
  const pref = /^(.{0,64}?)(不能选|不接受|不喜欢|不选|更喜欢|喜欢|偏好|接受|首选|只选|选择|选用|选|设为|是|[：:])(.+)$/.exec(text)
  const pair = limit ? [limit[2], limit[1]] : pref && [pref[1], pref[3]]
  if (!pair) return null
  const slot = pair[0].trim() || '偏好'
  const value = trimClause(pair[1])
  if (!validText(slot) || !validText(value) || /[，,。；;]/.test(slot + value)) return null
  const unit = /^(?:星期|周|礼拜)[一二三四五六日天末]$/.test(value) ? '星期' : ''
  const negative = !limit && pref?.[2].startsWith('不')
  return { subject: '本人', slot, value, unit, polarity: negative ? 'negative' : 'positive' }
}

function explicit(label: NonNullable<Mark['label']>, quote: string): Field | null {
  const { subject, slot, value, polarity, unit = '' } = label
  if (![subject, slot, value].every(v => validText(v)) || typeof unit !== 'string' || unit.length > 64 ||
    !quote.includes(value) || (polarity !== 'positive' && polarity !== 'negative')) return null
  return { subject, slot, value, polarity, unit }
}

// “也行”只扩展本人选定的一条肯定陈述。生效期与基句取交集，不延长原有许可。
function expand(base: Fact, value: string, window: Window) {
  if (base.polarity !== 'positive' || !overlaps(base, window)) return null
  const values = new Set(base.value.split('、').map(s => s.trim()))
  const count = values.size
  for (const v of value.split('、')) {
    if (!validText(v)) return null
    values.add(v.trim())
  }
  const union = [...values].join('、')
  if (count === values.size || !validText(union)) return null
  const to = Math.min(end(base), end(window))
  const validity = Number.isFinite(to) ? 'bounded' :
    base.validity === 'open' && window.validity === 'open' ? 'open' : 'uncertain'
  return {
    subject: base.subject, slot: base.slot, unit: base.unit, polarity: base.polarity, value: union,
    validFrom: Math.max(base.validFrom!, window.validFrom!), validTo: Number.isFinite(to) ? to : null, validity,
  } satisfies Field & Window
}

function freeText(clause: string, quote: string): Field | null {
  const candidate = trimClause(clause)
  const raw = candidate && quote.includes(candidate) ? candidate : quote.trim()
  const value = raw.length <= 512 ? raw : Array.from(raw).slice(0, 512).join('')
  if (!validText(value) || !quote.includes(value)) return null
  return { subject: '本人', slot: '原话', value, unit: '', polarity: 'positive' }
}

type Parsed = Field & Window & { exactSpan: Span, additive: boolean }
export function extract(source: Source, mark: Mark, term?: Term, base?: Fact): Parsed | null {
  const exactSpan = uniqueSpan(source, mark.quote)
  if (!exactSpan) return null
  const parsed = timing(mark.quote, source.spokenAt, term, mark.label?.dates)
  if (!parsed) return null
  const { clause, window } = parsed
  const label = mark.label && explicit(mark.label, clause)
  if (mark.label && !label) return null
  const extra = /^(.+?)\s*也(?:行|可以|可接受|能接受|可)$/.exec(clause)
  if (extra) {
    if (!base || (label && (label.subject !== base.subject || label.slot !== base.slot ||
        label.polarity !== 'positive' || (mark.label?.unit !== undefined && label.unit !== base.unit)))) return null
    const value = label?.value ?? trimClause(extra[1])
    if (!extra[1].includes(value) || /[，,。；;]/.test(value)) return null
    const result = expand(base, value, window)
    return result && { ...result, exactSpan, additive: true }
  }
  const field = label ?? basic(clause) ?? freeText(clause, mark.quote)
  if (!field || !mark.quote.includes(field.value)) return null
  return { ...field, ...window, exactSpan, additive: false }
}

export const sameSlot = (a: Field, b: Field) =>
  a.subject === b.subject && a.slot === b.slot && a.unit === b.unit
export const sameValue = (a: Field, b: Field) => a.value === b.value && a.polarity === b.polarity
export const end = (w: Window) => w.validTo ?? Infinity
export const overlaps = (a: Window, b: Window) => a.validFrom !== null && b.validFrom !== null &&
  a.validFrom < end(b) && b.validFrom < end(a)
// 旧库中没有可靠起点的记录留给本人复核，不能把 null 当作 Unix 纪元。
export const view = (f: Fact) => ({ ...f, endUncertain: f.validTo === null && f.validity === 'uncertain' })
export const known = (f: Fact, at: number) => f.recordedAt <= at &&
  (f.supersededAt === null || at < f.supersededAt)
export const applies = (f: Fact, { validAt, knownAt = Infinity }: Moment) =>
  f.validFrom !== null && f.validFrom <= validAt && validAt < end(f) && known(f, knownAt)

// 保留差集。旧行只关闭系统时间，不能改写旧有效期，否则更正前的复盘会丢掉后半段。
export function remainder(old: Window, next: Window): Window[] {
  const parts: Window[] = []
  if (old.validFrom! < next.validFrom!) parts.push({
    validFrom: old.validFrom, validTo: next.validFrom, validity: 'bounded',
  })
  if (end(next) < end(old)) parts.push({
    validFrom: next.validTo, validTo: old.validTo, validity: old.validity,
  })
  return parts
}
