import { isIP } from 'node:net'
import { z } from 'zod'
import { deny, hash, type ErrorCode, type Hit, type Scope, type Search, type Source, type Status } from './contract.ts'
import type { deepseekProvider } from './deepseek.ts'
import { type Price, type Usage } from './ledger.ts'

export interface Fixture {
  sourceId: string
  url: string
  title: string
  snippet?: string
  summary?: boolean
  text?: string
  publishedAt?: number
  siteName?: string
  expiresAt?: number
  version?: number
  // 离线提供已经核准的模拟 robots 判定和目标解析。未明确允许，绝不读正文。
  robots?: 'allow' | 'disallow' | 503
  addresses?: string[]
}
export interface PersonalMaterial {
  userId: string
  matterId: string
  topicRevision: number
  purpose: string
  sourceId: string
  version: number
  title: string
  text: string
  expiresAt: number
}
export interface Outbound {
  user_id: string
  request_id: string
  deadline_ms: number
  signal: AbortSignal
  args: Search | { sourceId: string, version:number, start_index:number, max_length:number }
}
// local：用量由本地按价表推算，回执保持 estimated。rows：真实来源本次返回的线索。
export interface Sent { status:Status, error?:ErrorCode, usage?:Usage, local?:boolean, rows?:Fixture[] }
type Behaviour = 'ok' | 'empty' | 'failed' | 'unknown' | 'denied'
export interface FakeOptions {
  provider: string
  records: readonly Fixture[]
  price?: Price
  account?: string
  termsVersion?: string
  platform?: 'web' | 'zhihu'
  siteFilter?: 'hard' | 'soft' | 'none'
  cacheMs?: number
  rate?: { second:number, minute:number, day:number }
  respond?: (outbound:Outbound) => Behaviour | Promise<Behaviour>
  tokens?: Pick<Usage,'inputHit'|'inputMiss'|'output'>
}

export function fakeProvider(options: FakeOptions) {
  const {respond,...spec} = options
  const o = structuredClone(spec)
  const price: Price = o.price ?? { version:'v1',basis:'per_success',search:5000,read:5000,emptyBilled:false }
  const rate = o.rate ?? { second:10, minute:60, day:1000 }
  for (const limit of [rate.second,rate.minute,rate.day]) z.int().positive().parse(limit)
  return {
    id:o.provider, account:o.account ?? o.provider, terms:o.termsVersion ?? 'v1',
    platform:o.platform ?? 'web', filter:o.siteFilter ?? 'hard', price:structuredClone(price), rate,
    cacheMs:z.int().nonnegative().max(3_600_000).parse(o.cacheMs ?? 0),
    records:(_scope: Scope) => o.records,
    async send(outbound: Outbound, items: number) {
      const state = await (respond?.(outbound) ?? 'ok')
      if (state === 'unknown') return { status:'unknown' as const, error:'UPSTREAM_TIMEOUT' as const }
      const status = state === 'denied' || state === 'failed' ? 'failed' : state === 'empty' || !items ? 'empty' : 'ok'
      const error: ErrorCode | undefined = state === 'denied' ? 'TERMS_DENIED' : state === 'failed' ? 'UPSTREAM_FAILED'
        : status === 'empty' ? 'UPSTREAM_EMPTY' : undefined
      const billed = status === 'empty' ? price.emptyBilled : status === 'ok' || price.basis === 'per_request'
      const usage = { providerReceiptId:outbound.request_id, billed, inputHit:0, inputMiss:0, output:0, ...o.tokens }
      return { status, error, usage } as const
    },
  }
}

export function personalProvider(current: (scope: Readonly<Scope>) => readonly PersonalMaterial[]) {
  return {
    ...fakeProvider({ provider:'personal',records:[],price:{version:'v1',basis:'per_request',search:0,read:0,emptyBilled:false} }),
    platform:'personal' as const,
    records(scope: Scope): Fixture[] {
      return current(Object.freeze({...scope})).filter(r => r.userId === scope.userId && r.matterId === scope.matterId &&
        r.topicRevision === scope.topicRevision && r.purpose === scope.purpose).map(r => {
        if (Buffer.byteLength(r.text) > 2_097_152) deny('TOO_LARGE')
        // 无原文读取权时只提供已授权的目录字段。
        return { sourceId:r.sourceId,url:'',version:r.version,title:r.title,text:r.text,expiresAt:r.expiresAt }
      })
    },
  }
}
export type Provider = ReturnType<typeof fakeProvider> | ReturnType<typeof personalProvider> | ReturnType<typeof deepseekProvider>

export function withinSite(raw: string, site: string) {
  if (raw !== raw.trim() || /[\\\p{Cc}\p{Cf}]/u.test(raw)) return null
  let url: URL
  try { url = new URL(raw) } catch { return null }
  if (url.protocol !== 'https:' || url.username || url.password || url.port ||
    (site !== '*' && url.hostname !== site && !url.hostname.endsWith('.' + site)) || isIP(url.hostname) ||
    site === '*' && !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(url.hostname)) return null
  url.hash = ''
  for (const key of [...url.searchParams.keys()]) {
    if (/^(?:utm_.+|gclid|fbclid)$/i.test(key)) url.searchParams.delete(key)
  }
  url.searchParams.sort()
  return url.href
}

// 仅允许明确的公网 IPv4 模拟地址。私网、保留段、IPv6 与混合解析均拒绝。
function publicAddress(address: string) {
  if (isIP(address) !== 4) return false
  const [a,b,c] = address.split('.').map(Number)
  return !([0,10,127].includes(a) || a >= 224 || (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && (b === 0 || b === 168 || b === 88 && c === 99)) ||
    (a === 198 && (b === 18 || b === 19 || b === 51 && c === 100)) || (a === 203 && b === 0 && c === 113))
}

export function readable(row: Fixture, source: Source): ErrorCode | undefined {
  if (!source.original || !row.text) return 'SUMMARY_ONLY'
  if (source.platform !== 'personal') {
    if (!withinSite(row.url,source.site) || !row.addresses?.length || !row.addresses.every(publicAddress)) return 'INVALID_SOURCE'
    if (row.robots !== 'allow') return 'ROBOTS_DISALLOW'
  }
  if (Buffer.byteLength(row.text) > 5 * 1024 * 1024) return 'TOO_LARGE'
}

export function normalize(row: Fixture, source: Source, requestId: string, ref: string,
  now: number, expires: number): Hit | null {
  const personal = source.platform === 'personal'
  const canonical = personal ? row.sourceId : withinSite(row.url,source.site)
  if (!canonical || !row.sourceId.trim() || row.sourceId.length > 256 || row.url.length > 2048 ||
    !Number.isSafeInteger(row.version ?? 1) || (row.version ?? 1) < 1 || !Number.isSafeInteger(row.expiresAt ?? expires) ||
    (row.expiresAt ?? expires) <= now) return null
  return {
    ref,provider:source.provider,platform:source.platform,sourceId:row.sourceId,originalUrl:personal ? null : row.url,
    canonicalKey:hash([source.platform,canonical]),version:row.version ?? 1,title:row.title.slice(0,240),
    siteName:row.siteName?.trim().slice(0,80) || null,
    kind:row.snippet ? (row.summary ? 'summary' : 'snippet') : 'metadata',
    snippet:row.snippet?.slice(0,1024) ?? '',publishedAt:row.publishedAt ?? null,fetchedAt:now,
    license:source.termsVersion,expiresAt:Math.min(expires,row.expiresAt ?? expires),requestId,
  }
}
