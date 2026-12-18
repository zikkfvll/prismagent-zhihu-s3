import { locateQuote } from '@prism/tools/registry'
import { checkNumbers } from './numbers.ts'
import { checkNegation, checkPreference } from './negation.ts'
import { checkTimeAndScope } from './time.ts'
import type {
  CheckFinding,
  Claim,
  ClaimVerdict,
  EvidenceSnapshot,
  EvidenceSource,
  EvidenceSpan,
  ReasonCode,
  ResolvedEvidence,
  TextSpan,
  Verdict,
  VerifyOptions,
} from './types.ts'
import { buildEvidenceWindow, checkAnchoring, isSeverelyUnanchored } from './window.ts'

export type {
  CheckFinding,
  CheckSwitches,
  Cite,
  Claim,
  ClaimVerdict,
  EvidenceSnapshot,
  EvidenceSource,
  EvidenceSpan,
  ReasonCode,
  TextSpan,
  Verdict,
  VerifyOptions,
} from './types.ts'

function readSnapshot(snapshot: EvidenceSnapshot): Map<string, EvidenceSource> {
  if (snapshot instanceof Map) return new Map(snapshot)
  return new Map(Object.entries(snapshot))
}

function readCurrentVersions(
  entries: Map<string, EvidenceSource>,
  override?: VerifyOptions['currentVersions'],
): Map<string, number> {
  const latest = new Map<string, number>()
  for (const src of entries.values()) {
    const prev = latest.get(src.sourceId) ?? 0
    const candidate = Math.max(src.version, src.currentVersion ?? src.version)
    if (candidate > prev) latest.set(src.sourceId, candidate)
  }
  if (override) {
    const pairs = override instanceof Map ? [...override.entries()] : Object.entries(override)
    for (const [sourceId, ver] of pairs) latest.set(sourceId, ver)
  }
  return latest
}

function resolveCitations(
  claim: Claim,
  entries: Map<string, EvidenceSource>,
  latestVersions: Map<string, number>,
  checkVersion: boolean,
): { resolved: ResolvedEvidence[]; failures: CheckFinding[] } {
  const claimFull: TextSpan = { start: 0, end: claim.text.length, text: claim.text }
  if (!claim.cites.length) {
    return {
      resolved: [],
      failures: [{ code: 'no_citations', verdict: 'insufficient', claimSpan: claimFull }],
    }
  }

  const resolved: ResolvedEvidence[] = []
  const failures: CheckFinding[] = []

  for (const cite of claim.cites) {
    const src = entries.get(cite.ref)
    if (!src) {
      failures.push({ code: 'missing_source', verdict: 'insufficient', claimSpan: claimFull })
      continue
    }
    if (checkVersion) {
      if (!src.sourceId.trim() || !Number.isSafeInteger(src.version) || src.version < 1) {
        failures.push({ code: 'invalid_source_version', verdict: 'insufficient', claimSpan: claimFull })
        continue
      }
      if (cite.sourceId !== undefined && cite.sourceId !== src.sourceId) {
        failures.push({ code: 'source_mismatch', verdict: 'insufficient', claimSpan: claimFull })
        continue
      }
      const latest = latestVersions.get(src.sourceId) ?? src.version
      if ((cite.version !== undefined && cite.version !== src.version) || src.version !== latest) {
        const evSpan: EvidenceSpan = {
          ref: cite.ref,
          sourceId: src.sourceId,
          version: src.version,
          start: 0,
          end: src.text.length,
          text: src.text,
        }
        failures.push({ code: 'stale_version', verdict: 'insufficient', claimSpan: claimFull, evidenceSpan: evSpan })
        continue
      }
    }

    try {
      const located = locateQuote(src.text, cite.quote)
      resolved.push(
        buildEvidenceWindow(
          { ref: cite.ref, sourceId: src.sourceId, version: src.version },
          src.text,
          located.start,
          located.end,
        ),
      )
    } catch (err) {
      const msg = err instanceof Error ? err.message : ''
      const code: ReasonCode = msg === 'quote_ambiguous' ? 'quote_ambiguous' : 'quote_not_found'
      const evSpan: EvidenceSpan = {
        ref: cite.ref,
        sourceId: src.sourceId,
        version: src.version,
        start: 0,
        end: Math.min(src.text.length, 40),
        text: src.text.slice(0, Math.min(src.text.length, 40)),
      }
      failures.push({ code, verdict: 'insufficient', claimSpan: claimFull, evidenceSpan: evSpan })
    }
  }
  return { resolved, failures }
}

function finalize(
  claim: Claim,
  verdict: Verdict,
  findings: readonly CheckFinding[],
  defaultEvidence: EvidenceSpan | null,
): ClaimVerdict {
  if (verdict === 'supported') {
    return {
      id: claim.id,
      verdict: 'supported',
      reason: 'verified_supported',
      reasons: ['verified_supported'],
      claimSpan: { start: 0, end: claim.text.length, text: claim.text },
      evidenceSpan: defaultEvidence,
      findings: [],
    }
  }
  const primary = findings[0]!
  const reasons = [...new Set(findings.map(f => f.code))]
  return {
    id: claim.id,
    verdict,
    reason: primary.code,
    reasons,
    claimSpan: primary.claimSpan ?? { start: 0, end: claim.text.length, text: claim.text },
    evidenceSpan: primary.evidenceSpan ?? defaultEvidence,
    findings,
  }
}

export function verifyClaim(
  claim: Claim,
  snapshot: EvidenceSnapshot,
  options: VerifyOptions = {},
): ClaimVerdict {
  const entries = readSnapshot(snapshot)
  const latestVersions = readCurrentVersions(entries, options.currentVersions)
  const baseline = options.baseline === true
  const checks = {
    number: options.checks?.number ?? !baseline,
    time: options.checks?.time ?? !baseline,
    negation: options.checks?.negation ?? !baseline,
    preference: options.checks?.preference ?? !baseline,
    anchor: options.checks?.anchor ?? !baseline,
  }

  // Check 5: Personal preference is non-factual, not a factual error.
  if (checks.preference) {
    const pref = checkPreference(claim.text)
    if (pref) {
      return finalize(claim, 'non_factual', [pref], null)
    }
  }

  // Check 1: Source, current version, and exact unique quote via @prism/tools/registry locateQuote.
  const { resolved, failures } = resolveCitations(claim, entries, latestVersions, !baseline)
  if (failures.length || !resolved.length) {
    return finalize(claim, 'insufficient', failures, resolved[0]?.quoteSpan ?? null)
  }

  if (baseline) {
    return finalize(claim, 'supported', [], resolved[0]!.quoteSpan)
  }

  if (checks.anchor) {
    const severe = isSeverelyUnanchored(claim.text, resolved)
    if (severe) return finalize(claim, 'insufficient', [severe], resolved[0]!.quoteSpan)
  }

  const findings: CheckFinding[] = []
  if (checks.number) findings.push(...checkNumbers(claim.text, resolved))
  if (checks.time) findings.push(...checkTimeAndScope(claim.text, resolved))
  if (checks.negation) findings.push(...checkNegation(claim.text, resolved))

  const contradictions = findings.filter(f => f.verdict === 'contradicted')
  if (contradictions.length) {
    return finalize(claim, 'contradicted', [...contradictions, ...findings.filter(f => f.verdict !== 'contradicted')], resolved[0]!.quoteSpan)
  }

  if (findings.length) {
    return finalize(claim, 'insufficient', findings, resolved[0]!.quoteSpan)
  }

  if (checks.anchor) {
    const anchorFail = checkAnchoring(claim.text, resolved)
    if (anchorFail) {
      return finalize(claim, 'insufficient', [anchorFail], resolved[0]!.quoteSpan)
    }
  }

  return finalize(claim, 'supported', [], resolved[0]!.quoteSpan)
}

export function verifyClaims(
  claims: readonly Claim[],
  snapshot: EvidenceSnapshot,
  options: VerifyOptions = {},
): ClaimVerdict[] {
  return claims.map(claim => verifyClaim(claim, snapshot, options))
}

// P1.8 §4 的只读端口。上游负责权限复验、G5 和切段，只交付本段获准的原文片段。
export type ClaimChecker = (input: {
  segment: { text: string; cites: readonly string[] }
  evidences: readonly (EvidenceSource & { ref: string; quote?: string })[]
  signal: AbortSignal
}) => Promise<{
  verdict: Exclude<Verdict, 'non_factual'> | 'preference'
  flaggedSpans?: readonly { start: number; end: number }[]
}>

export const claimChecker: ClaimChecker = async ({ segment, evidences, signal }) => {
  signal.throwIfAborted()
  if (!segment.text.trim() || new Set(segment.cites).size !== segment.cites.length) {
    return { verdict: 'insufficient' }
  }
  const snapshot = new Map<string, EvidenceSource & { quote?: string }>()
  for (const evidence of evidences) {
    const { ref, text, sourceId, version, currentVersion, quote } = evidence
    if (snapshot.has(ref) || !ref.trim() || !text.trim() || !sourceId.trim() ||
        !Number.isSafeInteger(version) || version < 1 ||
        (currentVersion !== undefined && currentVersion !== version) ||
        (quote !== undefined && !quote.trim())) return { verdict: 'insufficient' }
    snapshot.set(evidence.ref, evidence)
  }
  const cites = []
  for (const ref of segment.cites) {
    const source = snapshot.get(ref)
    if (!source) return { verdict: 'insufficient' }
    cites.push({ ref, quote: source.quote ?? source.text })
  }
  const result = verifyClaim({ id: 'segment', text: segment.text, cites }, snapshot)
  if (result.verdict === 'non_factual') return { verdict: 'preference' }
  if (result.verdict === 'supported') return { verdict: result.verdict }
  // 不回送证据原文或定位片段，只标出交付正文内的 UTF-16 区间。
  const flaggedSpans = result.findings.flatMap(({ claimSpan }) =>
    claimSpan ? [{ start: claimSpan.start, end: claimSpan.end }] : [])
  return { verdict: result.verdict, flaggedSpans }
}
