import type { CheckFinding, EvidenceSpan, ResolvedEvidence, TextSpan } from './types.ts'
import { lexicalScore, splitClauses, type SpanSegment } from './window.ts'

// Mask comparators, concessives, non-negating idioms, and double negations before scanning polarity.
const NON_NEG_MASK_RE = new RegExp(
  [
    '(?:不得超过|不可超过|不能超过|不得少于|不得低于|不能少于|不能低于|不超过|不少于|不低于|不多于|不高于|不小于|不大于|不足|不满|未满|不到|未达)',
    '(?:并非不|并非没|并非无|并非未|不是不|不是没|不能不|不得不|不可不|无不|无一不|没有不|不会不)',
    '(?:要不要|能不能|可不可以|会不会|需不需要|用不用)',
    '(?:不仅|不只|不但|不止|不过|不限|不错|不同|不等|不定|不便|不难|不至于|不太|不用担心|不必担心|不妨|无条件|无论|无限|无缝|无上限|无门槛)',
  ].join('|'),
  'g',
)

const NEG_TRIGGER_RE =
  /禁止|严禁|不得|不可以|不可|不能|不允许|不准|不予|不再|不提供|不支持|不接受|不受理|不包含|不含|不计入|不算|不享受|不适用|不开放|不退还|不退|不收取|不收费|不另收|不参与|不办理|不在|无法|无权|无需|不需要|不必|不用|免收|免交|免缴|免除|没有|没能|未能|尚未|并未|并非|绝非|而非|不是|封闭|暂停|取消|停办|停止|拒绝|作废|失效|废止|否决|不[能可会要准许得予再退含收办行用受给在属]/g

const FREE_RE = /免费|免收|免交|免缴|免除/
const PAID_RE = /另付费|另计费|单独计费|按[^，。；]{0,6}价[^，。；]{0,4}(?:结算|计费|收费)|须付费|需付费|另付|另收|收取[^，。；]{0,6}费/

export interface PolarityInfo {
  readonly negative: boolean
  readonly triggerSpan: TextSpan | null
  readonly free: boolean
  readonly paid: boolean
}

export function analyzePolarity(text: string, baseOffset = 0): PolarityInfo {
  const masked = text.replace(NON_NEG_MASK_RE, m => ' '.repeat(m.length))
  const matches = [...masked.matchAll(NEG_TRIGGER_RE)]
  const first = matches[0]
  const triggerSpan: TextSpan | null = first
    ? { start: (first.index ?? 0) + baseOffset, end: (first.index ?? 0) + first[0].length + baseOffset, text: first[0] }
    : null
  const free = FREE_RE.test(masked)
  const paid = !free && PAID_RE.test(masked)
  return { negative: matches.length > 0, triggerSpan, free, paid }
}

function toEvSpan(ev: ResolvedEvidence, span: TextSpan): EvidenceSpan {
  return { ref: ev.ref, sourceId: ev.sourceId, version: ev.version, ...span }
}

export function checkNegation(
  claimText: string,
  evidences: readonly ResolvedEvidence[],
): CheckFinding[] {
  const claimClauses = splitClauses(claimText)
  if (!claimClauses.length) return []

  const evClauses: { seg: SpanSegment; ev: ResolvedEvidence; bonus: number }[] = []
  for (const ev of evidences) {
    const clauses = splitClauses(ev.windowSpan.text, ev.windowSpan.start)
    for (const seg of clauses) {
      const inQuote = seg.start < ev.quoteSpan.end && seg.end > ev.quoteSpan.start
      const inSentence = seg.start < ev.sentenceSpan.end && seg.end > ev.sentenceSpan.start
      evClauses.push({ seg, ev, bonus: inQuote ? 0.08 : inSentence ? 0.04 : 0 })
    }
  }
  if (!evClauses.length) return []

  const findings: CheckFinding[] = []
  for (const cc of claimClauses) {
    let best: { item: (typeof evClauses)[number]; score: number; raw: number } | null = null
    for (const item of evClauses) {
      const raw = lexicalScore(cc.text, item.seg.text)
      const score = raw + item.bonus
      if (!best || score > best.score) best = { item, score, raw }
    }
    if (!best || best.raw < 0.25) continue

    const cPol = analyzePolarity(cc.text, cc.start)
    const ePol = analyzePolarity(best.item.seg.text, best.item.seg.start)

    // 正反问既不是否定，也不能为已作决定的陈述背书。
    if (/(?:要不要|能不能|可不可以|会不会|需不需要|用不用)/.test(best.item.seg.text) &&
      !/(?:是否|要不要|能不能|可不可以|会不会|需不需要|用不用|纠结|考虑|权衡|犹豫)/.test(cc.text)) {
      findings.push({code:'unanchored_claim',verdict:'insufficient',
        claimSpan:{start:cc.start,end:cc.end,text:cc.text},evidenceSpan:toEvSpan(best.item.ev,best.item.seg)})
      continue
    }
    const polarityFlip = cPol.negative !== ePol.negative
    const feeFlip = (cPol.free && ePol.paid) || (cPol.paid && ePol.free)

    if (polarityFlip || feeFlip) {
      findings.push({
        code: 'polarity_mismatch',
        verdict: best.raw >= 0.35 || feeFlip ? 'contradicted' : 'insufficient',
        claimSpan: cPol.triggerSpan ?? { start: cc.start, end: cc.end, text: cc.text },
        evidenceSpan: toEvSpan(best.item.ev, ePol.triggerSpan ?? best.item.seg),
      })
    }
  }
  return findings
}

const FIRST_PERSON_RE = /(?:我(?:个人|自己)?|本人|对我(?:来说|而言)|在我看来|就我(?:而言|来说))/
const PREFERENCE_PRED_RE =
  /(?:(?:更|最|比较|挺|很|非常|不太|不怎么|不)?(?:喜欢|偏爱|偏向|倾向于?|中意|钟意|偏好|欣赏|在意|介意|看重|重视|注重|追求|在乎|向往|认同|愿意|宁愿|宁可|优先考虑|受不了|接受不了|抗拒|排斥|反感|讨厌|厌恶|无所谓)|更(?:重要|合适|舒服|划算|安心|省心)|(?:我的|个人)(?:偏好|首选|优先项|习惯|底线)是)/

export function checkPreference(claimText: string): CheckFinding | null {
  const fp = claimText.match(FIRST_PERSON_RE)
  if (!fp) return null
  const pred = claimText.match(PREFERENCE_PRED_RE)
  if (!pred) return null
  const start = Math.min(fp.index ?? 0, pred.index ?? 0)
  const end = Math.max((fp.index ?? 0) + fp[0].length, (pred.index ?? 0) + pred[0].length)
  return {
    code: 'personal_preference',
    verdict: 'non_factual',
    claimSpan: { start, end, text: claimText.slice(start, end) },
  }
}
