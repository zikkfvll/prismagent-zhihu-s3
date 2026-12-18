export interface Cite {
  readonly ref: string
  readonly quote: string
  readonly sourceId?: string
  readonly version?: number
}

export interface Claim {
  readonly id: string
  readonly text: string
  readonly cites: readonly Cite[]
}

export interface EvidenceSource {
  readonly sourceId: string
  readonly version: number
  readonly text: string
  readonly currentVersion?: number
}

export type EvidenceSnapshot =
  | Readonly<Record<string, EvidenceSource>>
  | ReadonlyMap<string, EvidenceSource>

export type Verdict = 'supported' | 'contradicted' | 'insufficient' | 'non_factual'

export type ReasonCode =
  | 'verified_supported'
  | 'personal_preference'
  | 'no_citations'
  | 'missing_source'
  | 'invalid_source_version'
  | 'source_mismatch'
  | 'stale_version'
  | 'quote_not_found'
  | 'quote_ambiguous'
  | 'number_mismatch'
  | 'unit_mismatch'
  | 'comparator_mismatch'
  | 'time_mismatch'
  | 'scope_weakened'
  | 'polarity_mismatch'
  | 'unanchored_claim'

export interface TextSpan {
  readonly start: number
  readonly end: number
  readonly text: string
}

export interface EvidenceSpan extends TextSpan {
  readonly ref: string
  readonly sourceId: string
  readonly version: number
}

export interface CheckFinding {
  readonly code: ReasonCode
  readonly verdict: Exclude<Verdict, 'supported'>
  readonly claimSpan?: TextSpan
  readonly evidenceSpan?: EvidenceSpan
}

export interface ClaimVerdict {
  readonly id: string
  readonly verdict: Verdict
  readonly reason: ReasonCode
  readonly reasons: readonly ReasonCode[]
  readonly claimSpan: TextSpan | null
  readonly evidenceSpan: EvidenceSpan | null
  readonly findings: readonly CheckFinding[]
}

export interface CheckSwitches {
  readonly number?: boolean
  readonly time?: boolean
  readonly negation?: boolean
  readonly preference?: boolean
  readonly anchor?: boolean
}

export interface VerifyOptions {
  readonly checks?: CheckSwitches
  readonly baseline?: boolean
  readonly currentVersions?: Readonly<Record<string, number>> | ReadonlyMap<string, number>
}

export interface ResolvedEvidence {
  readonly ref: string
  readonly sourceId: string
  readonly version: number
  readonly fullText: string
  readonly quoteSpan: EvidenceSpan
  readonly sentenceSpan: EvidenceSpan
  readonly windowSpan: EvidenceSpan
  readonly quoteClause: EvidenceSpan
  readonly activeScopeSpan: EvidenceSpan
}
