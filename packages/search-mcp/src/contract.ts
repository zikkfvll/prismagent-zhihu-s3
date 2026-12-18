import { createHash, randomBytes } from 'node:crypto'
import { isIP } from 'node:net'
import { z } from 'zod'

const id = z.string().min(1).max(128).refine(s => s === s.trim())
const amount = z.int().nonnegative()
const positive = z.int().positive()
const provider = z.string().regex(/^[a-z][a-z0-9_-]{0,39}$/)
const query = z.string().min(1).max(200).refine(s => s === s.trim() && !/[\p{Cc}\p{Cf}]/u.test(s))
// '*' 表示不限站的公开网页，只给 web 来源用；限站（如 zhihu.com）只是软偏好，需要时另发一次限站检索。
const site = z.string().max(253).refine(s => s === 'personal' || s === '*' ||
  !isIP(s) && /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(s) &&
  !/(?:^|\.)(?:localhost|local|internal|lan|home|arpa)$/.test(s))

export const scopeSchema = z.strictObject({
  teamId:id, userId:id, matterId:id, topicRevision:positive, purpose:id, runId:id, grantVersion:positive,
})
export const grantSchema = z.strictObject({
  scope:scopeSchema, expiresAtMs:positive, maxCalls:positive.max(100), maxCostMicros:amount,
  queries:z.array(query).min(1).max(32),
  // 同一站点的后续来源是本人明确批准的备选，不能向未列出的服务商切换。
  sources:z.array(z.strictObject({
    provider, site, platform:z.enum(['web','zhihu','personal']), termsVersion:id, priceVersion:id,
    sourceIds:z.array(id).min(1).max(100).optional(),
    original:z.strictObject({ start_index:amount.max(5_242_880), max_length:positive.max(2_097_152) }).optional(),
  })).min(1).max(16),
})
export const metaSchema = z.strictObject({
  token:z.string().regex(/^[a-f0-9]{64}$/), request_id:z.string().regex(/^[A-Za-z0-9_-]{6,64}$/),
  max_cost_micros:amount, deadline_ms:positive,
})
export const searchSchema = z.strictObject({ query, site, count:positive.max(20) })
export const readSchema = z.strictObject({
  ref:z.string().regex(/^s_[a-f0-9]{24}$/), start_index:amount, max_length:positive.max(5000),
})
export const commands = { estimate:searchSchema, search:searchSchema, read_source:readSchema }

export type Scope = z.infer<typeof scopeSchema>
export type Grant = z.infer<typeof grantSchema>
export type Source = Grant['sources'][number]
export type HostMeta = z.infer<typeof metaSchema>
export type Search = z.infer<typeof searchSchema>
export type Read = z.infer<typeof readSchema>
export type Status = 'ok' | 'empty' | 'failed' | 'unknown'

export const actions = {
  NO_GRANT:'ask_user', GRANT_EXPIRED:'ask_user', BUDGET_EXCEEDED:'ask_user', FROZEN:'reconcile',
  REQUEST_CONFLICT:'new_parameters', REPLAY_EXPIRED:'new_parameters', RATE_LIMITED:'wait',
  UPSTREAM_TIMEOUT:'reconcile', UPSTREAM_FAILED:'wait', UPSTREAM_EMPTY:'new_parameters',
  SITE_NOT_PERMITTED:'ask_user', ROBOTS_DISALLOW:'stop', UNSUPPORTED_FILTER:'new_parameters',
  SUMMARY_ONLY:'stop', INVALID_SOURCE:'stop', CANCELLED:'stop', DEADLINE:'stop', INVALID_INPUT:'new_parameters',
  CIRCUIT_OPEN:'wait', TERMS_DENIED:'stop', TOO_LARGE:'stop', PROVIDER_STOPPED:'ask_user',
} as const
export type ErrorCode = keyof typeof actions
export class SearchError extends Error {
  readonly code: ErrorCode
  readonly retry_after?: number
  constructor(code: ErrorCode, retryAfter?: number) {
    super(code)
    this.code = code
    this.retry_after = retryAfter
  }
}
export function deny(code: ErrorCode, retryAfter?: number): never { throw new SearchError(code, retryAfter) }
export function hash(value: unknown) { return createHash('sha256').update(JSON.stringify(value)).digest('hex') }
export const randomId = (bytes = 16) => randomBytes(bytes).toString('hex')

export interface Capability {
  provider: string
  platform: Source['platform']
  fields: string[]
  original: boolean
  retention_ms: number
  display: 'owner_only'
  terms_version: string
  price_version: string
  billing_basis: 'per_success' | 'per_request' | 'per_token_plus_call'
  site_filter: 'hard' | 'soft' | 'none'
  pagination: 'none' | 'chunk' | { offset: number }
  coverage: 'unverified'
  empty_result_billed: boolean
  worst_micros: number
  read_micros: number
  unavailable?: ErrorCode
}
export interface Estimate { sources: Capability[], worst_micros: number }
export interface Hit {
  ref: string
  provider: string
  platform: Source['platform']
  sourceId: string
  originalUrl: string | null
  canonicalKey: string
  version: number
  title: string
  siteName: string | null
  kind: 'snippet' | 'summary' | 'metadata'
  snippet: string
  publishedAt: number | null
  fetchedAt: number
  license: string
  expiresAt: number
  requestId: string
}
export interface Attempt {
  provider: string
  requestId: string
  status: Status
  error?: ErrorCode
}
export interface SearchResult {
  status: Status
  hits: Hit[]
  attempts: Attempt[]
  excluded: { out_of_scope: number, duplicate: number }
  settled_micros: number
  pending_micros: number
  cached_micros: number
  skipped: {provider:string,error:ErrorCode,retry_after?:number}[]
  error?: ErrorCode
}
export type ReadResult =
  | { kind:'summary_only', ref:string, error:ErrorCode }
  | { kind:'original', ref:string, text:string, version:number, start_index:number, total_length:number,
      truncated:boolean, requestId:string }
