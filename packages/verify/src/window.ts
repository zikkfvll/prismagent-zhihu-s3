import type { CheckFinding, EvidenceSpan, ResolvedEvidence, TextSpan } from './types.ts'

export interface SpanSegment {
  readonly start: number
  readonly end: number
  readonly text: string
}

export function splitByDelimiters(text: string, delimiter: RegExp): SpanSegment[] {
  const out: SpanSegment[] = []
  let cursor = 0
  const re = new RegExp(delimiter.source, delimiter.flags.includes('g') ? delimiter.flags : delimiter.flags + 'g')
  for (const m of text.matchAll(re)) {
    const end = (m.index ?? 0) + m[0].length
    const piece = trimSpan(text, cursor, end)
    if (piece) out.push(piece)
    cursor = end
  }
  const tail = trimSpan(text, cursor, text.length)
  if (tail) out.push(tail)
  return out
}

export function trimSpan(text: string, start: number, end: number): SpanSegment | null {
  while (start < end && /\s/.test(text[start]!)) start++
  while (end > start && /\s/.test(text[end - 1]!)) end--
  if (start >= end) return null
  return { start, end, text: text.slice(start, end) }
}

export function splitSentences(text: string): SpanSegment[] {
  return splitByDelimiters(text, /[。！？!?\n]+/)
}

export function splitClauses(text: string, baseOffset = 0): SpanSegment[] {
  return splitByDelimiters(text, /[，,；;：:。！？!?\n]+/).map(seg => ({
    start: seg.start + baseOffset,
    end: seg.end + baseOffset,
    text: seg.text,
  }))
}

function makeEvidenceSpan(
  meta: { ref: string; sourceId: string; version: number },
  text: string,
  start: number,
  end: number,
): EvidenceSpan {
  return { ...meta, start, end, text: text.slice(start, end) }
}

const LEAD_SUBORD_START_RE = /^(?:若|如果|仅当|只有|除非|当|凡|自|从|截至|截止|在|针对|面向)/
const LEAD_SUBORD_END_RE = /(?:时|前|以前|之前|后|以后|之后|内|以内|起|期间|者)$/
function isSubordinateLeadClause(text: string): boolean {
  const clean = text.replace(/[，,；;：:。！？!?\s]+$/g, '')
  return LEAD_SUBORD_START_RE.test(clean) || LEAD_SUBORD_END_RE.test(clean)
}
const TRAIL_RESTRICT_RE = /^(?:但|不过|唯|仅|只|限|除非|前提是|须满足|需满足)/

export function buildEvidenceWindow(
  meta: { ref: string; sourceId: string; version: number },
  fullText: string,
  qStart: number,
  qEnd: number,
): ResolvedEvidence {
  const sentences = splitSentences(fullText)
  let firstIdx = sentences.findIndex(s => s.end > qStart)
  let lastIdx = sentences.findIndex(s => s.end >= qEnd)
  if (firstIdx < 0) firstIdx = 0
  if (lastIdx < 0) lastIdx = sentences.length - 1
  if (lastIdx < firstIdx) lastIdx = firstIdx

  const sentStart = sentences[firstIdx]?.start ?? 0
  const sentEnd = sentences[lastIdx]?.end ?? fullText.length
  const winStart = sentences[Math.max(0, firstIdx - 1)]?.start ?? sentStart
  const winEnd = sentences[Math.min(sentences.length - 1, lastIdx + 1)]?.end ?? sentEnd

  const clauses = splitClauses(fullText.slice(sentStart, sentEnd), sentStart)
  let cFirst = clauses.findIndex(c => c.end > qStart)
  let cLast = clauses.findIndex(c => c.end >= qEnd)
  if (cFirst < 0) cFirst = 0
  if (cLast < 0) cLast = clauses.length - 1
  if (cLast < cFirst) cLast = cFirst

  const qClauseStart = clauses[cFirst]?.start ?? sentStart
  const qClauseEnd = clauses[cLast]?.end ?? sentEnd

  let scopeStart = qClauseStart
  let scopeEnd = qClauseEnd
  if (cFirst > 0 && isSubordinateLeadClause(clauses[cFirst - 1]!.text)) {
    scopeStart = clauses[cFirst - 1]!.start
  }
  if (cLast + 1 < clauses.length && TRAIL_RESTRICT_RE.test(clauses[cLast + 1]!.text)) {
    scopeEnd = clauses[cLast + 1]!.end
  }

  return {
    ...meta,
    fullText,
    quoteSpan: makeEvidenceSpan(meta, fullText, qStart, qEnd),
    sentenceSpan: makeEvidenceSpan(meta, fullText, sentStart, sentEnd),
    windowSpan: makeEvidenceSpan(meta, fullText, winStart, winEnd),
    quoteClause: makeEvidenceSpan(meta, fullText, qClauseStart, qClauseEnd),
    activeScopeSpan: makeEvidenceSpan(meta, fullText, scopeStart, scopeEnd),
  }
}

// Common Chinese grammatical / function characters stripped before lexical anchoring.
const STOP_CHARS = new Set(
  '的了是在有和与及或也就都而把被让给向从到对为以按由将已可会能要须需应请该本此其之等个并且但又更最很较仅只每全均亦仍即则若如当凡于前后内外上下多少高低大小以内之外以上以下可以允许支持提供需要必须应该能够不得不能不可无需禁止没有未非不'.split(''),
)

export function contentChars(text: string): string[] {
  const cleaned = text.replace(/[^\u4e00-\u9fff]/g, '')
  const out: string[] = []
  for (const ch of cleaned) {
    if (!STOP_CHARS.has(ch)) out.push(ch)
  }
  return out
}

export function charBigrams(chars: readonly string[]): Set<string> {
  const out = new Set<string>()
  for (let i = 0; i + 1 < chars.length; i++) out.add(chars[i]! + chars[i + 1]!)
  return out
}

export function lexicalScore(a: string, b: string): number {
  const ca = contentChars(a)
  const cb = new Set(contentChars(b))
  if (!ca.length) return 0
  let hit = 0
  for (const ch of ca) if (cb.has(ch)) hit++
  const ba = charBigrams(ca)
  const bb = charBigrams(contentChars(b))
  let bHit = 0
  for (const bg of ba) if (bb.has(bg)) bHit++
  const charRate = hit / ca.length
  const biRate = ba.size ? bHit / ba.size : charRate
  return 0.6 * charRate + 0.4 * biRate
}

function findUngroundedRun(text: string, winChars: ReadonlySet<string>, minRun: number): TextSpan | null {
  let runLen = 0
  let runStart = -1
  let runEnd = -1
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!
    if (!/[\u4e00-\u9fff]/.test(ch)) {
      if (/[，,；;。！？!?\n]/.test(ch)) {
        runLen = 0
        runStart = -1
      }
      continue
    }
    if (STOP_CHARS.has(ch)) continue
    if (!winChars.has(ch)) {
      if (runLen === 0) runStart = i
      runLen++
      runEnd = i + 1
      if (runLen >= minRun) {
        return { start: runStart, end: runEnd, text: text.slice(runStart, runEnd) }
      }
    } else {
      runLen = 0
      runStart = -1
    }
  }
  return null
}

export function isSeverelyUnanchored(
  claimText: string,
  evidences: readonly ResolvedEvidence[],
): CheckFinding | null {
  const combinedWindow = evidences.map(e => e.windowSpan.text).join('\n')
  const winChars = new Set(contentChars(combinedWindow))
  const winBigrams = charBigrams(contentChars(combinedWindow))
  const allClaimChars = contentChars(claimText)
  if (!allClaimChars.length) return null

  let hit = 0
  for (const ch of allClaimChars) if (winChars.has(ch)) hit++
  const charRate = hit / allClaimChars.length
  const cb = charBigrams(allClaimChars)
  let bHit = 0
  for (const bg of cb) if (winBigrams.has(bg)) bHit++
  const biRate = cb.size ? bHit / cb.size : charRate

  if (charRate < 0.48 || (allClaimChars.length >= 8 && biRate < 0.25)) {
    return {
      code: 'unanchored_claim',
      verdict: 'insufficient',
      claimSpan: { start: 0, end: claimText.length, text: claimText },
      evidenceSpan: evidences[0]?.quoteSpan,
    }
  }
  return null
}

export function checkAnchoring(
  claimText: string,
  evidences: readonly ResolvedEvidence[],
): CheckFinding | null {
  const severe = isSeverelyUnanchored(claimText, evidences)
  if (severe) return severe

  const combinedWindow = evidences.map(e => e.windowSpan.text).join('\n')
  const combinedQuote = evidences.map(e => e.sentenceSpan.text).join('\n')
  const winChars = new Set(contentChars(combinedWindow))
  const winBigrams = charBigrams(contentChars(combinedWindow))

  const allClaimChars = contentChars(claimText)
  if (!allClaimChars.length) return null

  const cb = charBigrams(allClaimChars)
  let totalBiHit = 0
  for (const bg of cb) if (winBigrams.has(bg)) totalBiHit++
  const totalBiRate = cb.size ? totalBiHit / cb.size : 1
  if (allClaimChars.length >= 8 && totalBiRate < 0.35) {
    const runSpan = findUngroundedRun(claimText, winChars, 4)
    return {
      code: 'unanchored_claim',
      verdict: 'insufficient',
      claimSpan: runSpan ?? { start: 0, end: claimText.length, text: claimText },
      evidenceSpan: evidences[0]?.quoteSpan,
    }
  }

  // Ensure meaningful connection to the cited sentence itself (not just a random quote).
  const quoteChars = new Set(contentChars(combinedQuote))
  let quoteHit = 0
  for (const ch of allClaimChars) if (quoteChars.has(ch)) quoteHit++
  if (quoteHit / allClaimChars.length < 0.35) {
    const claimSpan: TextSpan = { start: 0, end: claimText.length, text: claimText }
    return {
      code: 'unanchored_claim',
      verdict: 'insufficient',
      claimSpan,
      evidenceSpan: evidences[0]?.quoteSpan,
    }
  }

  const runSpan = findUngroundedRun(claimText, winChars, 6)
  if (runSpan) {
    return {
      code: 'unanchored_claim',
      verdict: 'insufficient',
      claimSpan: runSpan,
      evidenceSpan: evidences[0]?.quoteSpan,
    }
  }

  // Clause-level check: catches claims combining one grounded clause with an unbacked extra assertion.
  const clauses = splitClauses(claimText)
  for (const clause of clauses) {
    const cChars = contentChars(clause.text)
    if (cChars.length < 5) continue
    let cHit = 0
    for (const ch of cChars) if (winChars.has(ch)) cHit++
    const cRate = cHit / cChars.length
    const cBi = charBigrams(cChars)
    let biHit = 0
    for (const bg of cBi) if (winBigrams.has(bg)) biHit++
    const biRate = cBi.size ? biHit / cBi.size : cRate
    if (cRate < 0.45 || (cChars.length >= 7 && biRate < 0.2 && cRate < 0.65)) {
      return {
        code: 'unanchored_claim',
        verdict: 'insufficient',
        claimSpan: { start: clause.start, end: clause.end, text: clause.text },
        evidenceSpan: evidences[0]?.quoteSpan,
      }
    }
  }

  return null
}
