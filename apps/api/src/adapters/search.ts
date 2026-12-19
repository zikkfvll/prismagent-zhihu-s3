import { randomUUID } from 'node:crypto'
import { taskGuard, type RunRecord, type Scope } from '@prism/agent-core'
import { digest, identifier } from '@prism/agent-core/run-store'
import { mysqlRunStore, queryDigest, searchLedger, type Db, type Session } from '@prism/db'
import {
  connectSearch, createOfflineSearch, deepseekProvider, type HostMeta, type Hit, type Provider,
  type Source as GrantSource,
} from '@prism/search-mcp'
import { grantVersion, internal, read } from '../routes/store.ts'
import type { Event } from '../routes/types.ts'
import type { Original, Provenance } from './materials.ts'

// 联网搜索接入对话。外发由用户批准的词触发；钱走运行存档的团队/个人日额和运行额度，
// 搜索账本（search_request / search_attempt）只记状态、幂等键和逐次外发，不存词原文和网页内容。
export type Platform = 'web' | 'zhihu'
export type SearchReason =
  | 'budget_exceeded' | 'busy' | 'rate_limited' | 'unavailable' | 'upstream_failed' | 'timeout' | 'cancelled'
  | 'revoked' | 'invalid_queries' | 'interrupted' | 'replayed'
export type SearchOutcome = 'done' | 'empty' | 'cancelled' | 'revoked' | 'failed'
export interface SearchView {
  requestId: string
  state: SearchOutcome
  reason?: SearchReason
  queries: string[]
  sources: Provenance[]
  paidMicros: number
  pendingMicros: number
  gaps: string[]
  sourceTtlMs?: number
}
export interface WebSearchOptions {
  // 测试注入。缺省时 live 模式用 DeepSeek 官方 Search，fake 模式没有真实来源。
  providers?(input: { funding: 'team' | 'personal' }): readonly Provider[] | undefined
  fetch?: typeof fetch
  now?: () => number
  ttlMs?: number
  maxQueries?: number
  perQuery?: number
  maxSources?: number
  hourly?: number
  deadlineMs?: number
}
export interface SearchConfig {
  ttlMs: number
  maxQueries: number
  perQuery: number
  maxSources: number
  hourly: number
  deadlineMs: number
}

const price = 5000 // 5 元/千次，按成功且非空计费；预留按最坏一次
const lease = 30_000
export const capabilityVersion = 'search-1'

function bounded(raw: string | undefined, fallback: number, min: number, max: number) {
  if (raw === undefined || raw === '') return fallback
  const n = Number(raw)
  if (!Number.isSafeInteger(n) || n < min || n > max) throw new Error('搜索配置超出范围')
  return n
}
export function searchEnabled(env: NodeJS.ProcessEnv) {
  return env.FEATURE_WEB_SEARCH === 'true' && env.FEATURE_RETRIEVAL_CHAT === 'true'
}
// 网页片段寿命沿用临时来源规则：默认 60 秒，上限 1 小时。
export function searchConfig(env: NodeJS.ProcessEnv, o: WebSearchOptions = {}): SearchConfig {
  return {
    ttlMs: o.ttlMs ?? bounded(env.SEARCH_SOURCE_TTL_MS, 60_000, 1_000, 3_600_000),
    maxQueries: o.maxQueries ?? bounded(env.SEARCH_MAX_QUERIES, 5, 1, 5),
    perQuery: o.perQuery ?? bounded(env.SEARCH_RESULTS_PER_QUERY, 5, 1, 10),
    maxSources: o.maxSources ?? bounded(env.SEARCH_MAX_SOURCES, 8, 1, 10),
    hourly: o.hourly ?? bounded(env.SEARCH_REQUESTS_PER_HOUR, 20, 1, 200),
    deadlineMs: o.deadlineMs ?? bounded(env.SEARCH_CALL_DEADLINE_MS, 15_000, 100, 30_000),
  }
}
export function deepseekProviders(key: string | undefined, fetch?: typeof globalThis.fetch): readonly Provider[] {
  return [deepseekProvider({ enabled: !!key, apiKey: key ?? '', fetch, rate: { second: 4, minute: 120, day: 5000 } })]
}

// 用户在授权卡上看到的就是这些词。只收短而干净的词，不让词自带站点算子。
export function cleanQueries(raw: unknown, max: number) {
  if (!Array.isArray(raw)) return undefined
  const out: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string') return undefined
    const q = item.normalize('NFC').trim().replace(/\s+/g, ' ')
    if (q.length < 2 || q.length > 100 || /[\p{Cc}\p{Cf}\uD800-\uDFFF]/u.test(q) || /(?:^|\s)(?:site|inurl|intitle|filetype):/i.test(q)) return undefined
    if (!out.includes(q)) out.push(q)
  }
  return out.length && out.length <= max ? out : undefined
}
// 授权卡阶段的搜索词校验：模型常臆造过去年份（如今年是 2026 却搜「2024 年政策」）。
// 词里出现早于今年的年份，且本人最近的原话里没提过这个年份时，判为不可用，不外发也不出授权卡。
export function staleYear(queries: readonly string[], nowMs: number, userTexts: readonly string[]) {
  const year = new Date(nowMs + 8 * 3_600_000).getUTCFullYear()
  const said = new Set(userTexts.flatMap(t => [...t.matchAll(/(?<!\d)(19\d{2}|20\d{2})(?!\d)/g)].map(m => m[1])))
  for (const q of queries) {
    for (const m of q.matchAll(/(?<!\d)(19\d{2}|20\d{2})(?!\d)/g)) {
      if (Number(m[1]) < year && !said.has(m[1])) return m[1]
    }
  }
  return undefined
}
const hostOf = (url: string) => new URL(url).hostname
// 展示用链接：去掉片段和跟踪参数，其余原样。
function cleanUrl(raw: string) {
  const u = new URL(raw)
  u.hash = ''
  for (const key of [...u.searchParams.keys()]) if (/^(?:utm_.+|gclid|fbclid)$/i.test(key)) u.searchParams.delete(key)
  return u.href
}
const wellFormed = (s: string) => s.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '\uFFFD')

// 搜索摘要很长（实测可达数千字）。模型每读一条都会占用同一轮的输入额度，所以每条只留标题加开头一段。
export const SOURCE_TEXT_LIMIT = 700
export function toOriginal(hit: Hit, query: string, ttlMs: number, now: number): Original | undefined {
  let site: string, link: string
  try { site = hostOf(hit.originalUrl ?? ''); link = cleanUrl(hit.originalUrl!) } catch { return undefined }
  const body = Array.from(wellFormed([hit.title, hit.snippet].filter(Boolean).join('\n')).trim()).slice(0, SOURCE_TEXT_LIMIT).join('')
  if (!body || !hit.originalUrl) return undefined
  const id = 'ws_' + hit.canonicalKey.slice(0, 40)
  return {
    kind: site === 'zhihu.com' || site.endsWith('.zhihu.com') ? 'zhihu' : 'web', id, version: 1, text: body,
    meta: {
      id, title: wellFormed(hit.title), url: link, site, siteName: hit.siteName, provider: hit.provider,
      platform: site === 'zhihu.com' || site.endsWith('.zhihu.com') ? 'zhihu' : 'web',
      publishedAt: hit.publishedAt, fetchedAt: hit.fetchedAt ?? now, expiresAt: now + ttlMs, query,
    },
  }
}

export interface RunInput {
  db: Db
  session: Session
  scope: Scope
  requestId: string
  permissionRunId: string
  queries: string[]
  platforms: readonly Platform[]
  funding: 'team' | 'personal'
  apiKey?: string
  signal: AbortSignal
  publish(event: Event): void
  // 与普通命令相同的隔离和暂停检查。抛错即停止后续外发。
  check?(): Promise<void>
  // 复用已有任务运行作为计费载体（如决策调研）；缺省时自动创建并收尾短任务载体。
  carrier?: RunRecord
}
export interface RunResult { originals: Original[], view: SearchView }

function view(requestId: string, queries: string[], state: SearchOutcome, extra: Partial<SearchView> = {}): SearchView {
  return { requestId, state, queries, sources: [], paidMicros: 0, pendingMicros: 0, gaps: [], ...extra }
}
const gapText: Record<string, string> = {
  budget_exceeded: '今日联网搜索额度已用完，本次没有联网核对。',
  busy: '当前有任务占用本事项，本次没有联网搜索。',
  rate_limited: '联网搜索请求过于频繁，请稍后再试。',
  unavailable: '联网搜索暂不可用，本次没有联网核对。',
  upstream_failed: '搜索服务暂时出错，本次没有拿到网页来源。',
  timeout: '搜索超时，费用待核，本次没有拿到网页来源。',
  invalid_queries: '搜索词不符合要求，本次没有联网核对。',
  interrupted: '上次搜索被中断，费用待核，没有重新发送。',
  replayed: '这次搜索已经处理过，不会重复发送。',
}
const denial: Record<string, SearchReason> = {
  team: 'budget_exceeded', user: 'budget_exceeded', run: 'budget_exceeded', calls: 'budget_exceeded',
  actions: 'budget_exceeded', input: 'unavailable', conflict: 'unavailable', frozen: 'unavailable', time: 'timeout',
  permission: 'unavailable',
}

export async function runSearch(cfg: SearchConfig, o: WebSearchOptions, env: NodeJS.ProcessEnv, input: RunInput): Promise<RunResult> {
  const { db, session, scope, requestId, queries, signal, publish } = input
  const now = o.now ?? Date.now
  const ledger = searchLedger(db)
  const emit = (type: string, extra: Record<string, unknown> = {}) => publish({ type, requestId, ...extra })
  const grant = await grantVersion(db, scope)
  const { created, row } = await ledger.open({
    ownerId: scope.userId, requestId, matterId: scope.matterId, topic: scope.topicRevision,
    permissionRunId: input.permissionRunId, grantVersion: grant, funding: input.funding, queries, platforms: input.platforms,
  })
  // 相同请求号只回读，不重新外发。上次在途的请求由重启认领转为待核。
  if (!created) {
    const state = row.state === 'running' ? 'failed' : row.state
    const reason: SearchReason = row.state === 'running' ? 'interrupted' : 'replayed'
    return { originals: [], view: view(requestId, queries, state, { reason, paidMicros: row.paidMicros, pendingMicros: row.pendingMicros, gaps: [gapText[reason]] }) }
  }
  const finish = async (state: Exclude<SearchOutcome, 'done' | 'empty'> | 'done' | 'empty', reason: SearchReason | undefined,
    sources: Provenance[], paid: number, pending: number) => {
    await ledger.close(scope.userId, requestId, state, { reason, paidMicros: paid, pendingMicros: pending, sourceCount: sources.length })
    const gaps = reason && gapText[reason] ? [gapText[reason]] : []
    return view(requestId, queries, state, { reason, sources, paidMicros: paid, pendingMicros: pending, gaps })
  }
  const fail = async (reason: SearchReason, state: SearchOutcome = 'failed') => {
    const v = await finish(state, reason, [], 0, 0)
    emit(state === 'failed' ? 'search_failed' : 'search_' + state, { reason, gaps: v.gaps })
    return { originals: [], view: v }
  }

  const recent = await ledger.recent(scope.userId, now() - 3_600_000)
  if (recent > cfg.hourly) return fail('rate_limited')
  const found = o.providers ? o.providers({ funding: input.funding }) : deepseekProviders(input.apiKey, o.fetch)
  if (!found?.length || (!o.providers && !input.apiKey)) return fail('unavailable')
  const providers = found

  // 一次批准一个运行承载：先在运行存档里建一个收尾即结束的小任务，所有外发都按它记账。
  const runs = mysqlRunStore(db, session)
  const passes = queries.flatMap(query => [
    { query, site: '*', platform: 'web' as Platform },
    ...input.platforms.includes('zhihu') ? [{ query, site: 'zhihu.com', platform: 'zhihu' as Platform }] : [],
  ])
  const worst = passes.length * price
  let carrier: RunRecord
  const ownedCarrier = !input.carrier
  if (input.carrier) {
    carrier = input.carrier
  } else {
    try {
      const matter = await read({ db, session, scope })
      const base = { v: 2 as const, extension: true as const, archiveFormat: 1 as const, promptVersion: 'task-2' as const, capabilityVersion,
        tier: 'quick' as const, approvedCostLimit: Math.max(worst, price), toolsDigest: digest(['search']), toolsVersion: 1, modelId: 'search',
        effort: 'high' as const, pricingVersion: 'deepseek-2026-12', readTools: ['search'] as const }
      const created = await runs.create({
        scope, matterVersion: matter.version, grantVersion: grant, origin: { kind: 'user', requestId: internal('search', requestId) },
        profile: { mode: 'task', tier: 'quick', funding: input.funding }, plan: ['联网检索'],
        taskPin: { ...base, protocolHash: digest([base, capabilityVersion]) },
      })
      carrier = await runs.claim({ scope, runId: created.runId, expectedVersion: created.version }, randomUUID(), lease)
    } catch (e) {
      if (e instanceof Error && ['conflict', 'permission', 'not_found'].includes(e.message) || (e as { code?: string }).code === 'conflict') return fail('busy')
      throw e
    }
  }
  await ledger.carrier(scope.userId, requestId, carrier.runId, worst)
  emit('search_started', { queries, count: passes.length, worstMicros: worst, platforms: input.platforms })

  const service = createOfflineSearch({
    providers: [...providers], current: s => !signal.aborted && s.runId === carrier.runId,
    limits: { team: 1_000_000_000, user: 1_000_000_000, run: Math.max(worst, price) },
    now, lateSettlement: id => late.get(id)?.(),
  })
  const searchScope = {
    ...scope, teamId: 'team', purpose: 'search', runId: carrier.runId, grantVersion: grant + 1,
  }
  const expiresAtMs = now() + 120_000
  const token = service.issue({
    scope: searchScope, expiresAtMs, queries, maxCalls: passes.length, maxCostMicros: Math.max(worst, price),
    sources: [...new Set(passes.map(p => p.site))].map((site): GrantSource => ({
      provider: providers[0].id, site, platform: 'web', termsVersion: providers[0].terms, priceVersion: providers[0].price.version,
    })),
  })
  const client = await connectSearch(service, searchScope)
  const late = new Map<string, () => Promise<void>>()
  const account = { provider: 'mcp-' + providers[0].id, billingAccountRef: input.funding === 'personal' ? 'personal-' + digest(scope.userId).slice(0, 32) : 'beta-team' }
  const hits: { hit: Hit, query: string, zhihu: boolean }[][] = passes.map(() => [])
  let paid = 0, pending = 0, firstReason: SearchReason | undefined, done = 0, attemptSeq = 0

  async function pass(index: number) {
    const p = passes[index], seq = ++attemptSeq
    const key = { runId: carrier.runId, step: 200 + seq, attempt: 1 as const }
    const m: HostMeta = { token, request_id: randomUUID(), deadline_ms: Math.min(now() + cfg.deadlineMs, expiresAtMs), max_cost_micros: price }
    const queryHash = queryDigest(p.query)
    const record = (state: 'reserved' | 'settled' | 'pending' | 'empty' | 'failed' | 'skipped', held: number, got: number, count: number, error?: string) =>
      ledger.attempt(scope.userId, requestId, {
        seq, provider: providers[0].id, platform: p.platform, queryDigest: queryHash, stepNo: key.step, state, heldMicros: held,
        paidMicros: got, resultCount: count, error,
      })
    const bill = async () => {
      const [b] = service.attempts(searchScope, m.request_id)
      const charged = b && b.state === 'settled' && !b.frozen && b.provider === providers[0].id ? b.amount : !b ? 0 : null
      const receipt = charged === null ? null : { ...account, toolCostMicros: charged, providerRequestId: b?.requestId ?? m.request_id,
        usage: { inputMissTokens: 0, inputHitTokens: 0, outputTokens: 0 } }
      await runs.finishAttempt({ ...key, kind: 'charge_only', reason: 'reconcile', receipt })
      return charged
    }
    const call = { ...account, inputLimit: 0, maxTokens: 0, inputTokens: 0, quote: { version: 'v1', period: 'search', miss: 0, hit: 0, output: 0 },
      tool: { name: 'search' as const, maxCostMicros: price } }
    let admitted
    try {
      signal.throwIfAborted()
      await input.check?.()
      admitted = await runs.beginAttempt({ ...key, guard: taskGuard(carrier), call, minimum: price })
    } catch (e) {
      if (signal.aborted) throw e
      firstReason ??= 'unavailable'
      await record('skipped', 0, 0, 0, 'denied')
      return
    }
    if (admitted.kind === 'denied') {
      firstReason ??= denial[admitted.reason] ?? 'unavailable'
      await record('skipped', 0, 0, 0, admitted.reason)
      return
    }
    if (admitted.kind === 'replay') { pending += price; await record('pending', price, 0, 0, 'replay'); return }
    await record('reserved', price, 0, 0)
    late.set(m.request_id, async () => { await bill().catch(() => undefined) })
    let status = 'unknown', error: string | undefined, found = 0
    try {
      await runs.renew(admitted.guard, lease)
      if ((await grantVersion(db, scope)) !== grant) throw Object.assign(new Error('revoked'), { revoked: true })
      signal.throwIfAborted()
      const result = await client.search(m, { query: p.query, site: p.site, count: cfg.perQuery }, signal)
      status = result.status
      error = result.error
      found = result.hits.length
      hits[index] = result.hits.map(hit => ({ hit, query: p.query, zhihu: p.platform === 'zhihu' }))
    } catch (e) {
      error = (e as { code?: string }).code ?? (e as Error).message
      if (signal.aborted) status = 'cancelled'
    }
    let charged: number | null = null
    try { charged = await bill() } catch { charged = null }
    if (charged === null) { pending += price; firstReason ??= 'timeout'; await record('pending', price, 0, found, error); }
    else {
      paid += charged
      const state = status === 'ok' ? 'settled' : status === 'empty' ? 'empty' : 'failed'
      if (status === 'failed') firstReason ??= error === 'UPSTREAM_FAILED' || error === 'CIRCUIT_OPEN' ? 'upstream_failed' : 'unavailable'
      await record(state, 0, charged, found, error)
    }
    done++
    emit('search_progress', { done, total: passes.length })
    if (signal.aborted) throw signal.reason ?? new Error('aborted')
  }

  let aborted: unknown
  try {
    // 两路并行；超出的由搜索包自己挡住（同时在途不超过 2）。
    const queue = passes.map((_, i) => i)
    await Promise.all([0, 1].map(async () => {
      for (let i = queue.shift(); i !== undefined && !signal.aborted; i = queue.shift()) {
        try { await pass(i) } catch (e) { if (signal.aborted) { aborted = e; return }; throw e }
      }
    }))
  } finally {
    service.revoke(searchScope)
    await client.close()
    if (ownedCarrier) {
      try {
        if (carrier) {
          const run = await runs.get(scope, carrier.runId)
          if (run.status === 'running') {
            try { await runs.finish(taskGuard(run), signal.aborted ? 'failed' : 'done', { callId: 'search', text: signal.aborted ? 'aborted' : 'done' }) }
            catch { await runs.cancel({ scope, runId: carrier.runId, expectedVersion: run.version }).catch(() => undefined) }
          }
        }
      } catch { /* 收尾失败不影响已记的账，扫描会回收 */ }
    }
  }
  if (signal.aborted || aborted) {
    const revoked = signal.reason === 'security_abort' || (await grantVersion(db, scope).catch(() => grant)) !== grant
    const state: SearchOutcome = revoked ? 'revoked' : 'cancelled'
    const v = await finish(state, revoked ? 'revoked' : 'cancelled', [], paid, pending)
    emit('search_' + state, { paidMicros: paid, pendingMicros: pending })
    return { originals: [], view: v }
  }
  // 撤权发生在外发期间时，结果作废，不进入回答。
  if ((await grantVersion(db, scope)) !== grant) {
    const v = await finish('revoked', 'revoked', [], paid, pending)
    emit('search_revoked', { paidMicros: paid, pendingMicros: pending })
    return { originals: [], view: v }
  }

  // 知乎优先但不独占：按名次轮流取，每一名里知乎限站的排在不限站之前，这样名额有限时网页来源也有位置。
  // 同一页只留一条；片段只是线索，不当原话。
  const lanes = hits.filter(lane => lane.length).sort((a, b) => Number(b[0].zhihu) - Number(a[0].zhihu))
  const ordered: typeof hits[number] = []
  for (let rank = 0, more = true; more; rank++) {
    more = false
    for (const lane of lanes) if (lane[rank]) { ordered.push(lane[rank]); more = true }
  }
  const seen = new Set<string>(), originals: Original[] = []
  const at = now()
  for (const { hit, query } of ordered) {
    if (seen.has(hit.canonicalKey) || originals.length >= cfg.maxSources) continue
    const original = toOriginal(hit, query, cfg.ttlMs, at)
    if (!original) continue
    seen.add(hit.canonicalKey)
    originals.push(original)
  }
  const sources = originals.map(o => o.meta!)
  const state: SearchOutcome = sources.length ? 'done' : 'empty'
  const reason = sources.length ? undefined : firstReason
  if (sources.length) await ledger.saveSources(scope.userId, requestId, sources)
  const v = await finish(state, reason, sources, paid, pending)
  if (!sources.length && !v.gaps.length) v.gaps.push('联网搜索没有找到可用来源，回答不含网页引用。')
  if (sources.length && firstReason && pending) v.gaps.push(gapText[firstReason] ?? '')
  emit('search_done', {
    state, sources, gaps: v.gaps, paidMicros: paid, pendingMicros: pending, sourceTtlMs: cfg.ttlMs,
  })
  return { originals, view: { ...v, ...(sources.length && { sourceTtlMs: cfg.ttlMs }) } }
}

// 回答里的引用按来源号补上标题、链接、站点和抓取时间。只对本次批准搜到的来源生效。
export function withProvenance<T extends { citations?: { messageId?: string }[] }>(answer: T, originals: readonly Original[] | undefined): T {
  if (!originals?.some(o => o.meta) || !answer.citations?.length) return answer
  const by = new Map(originals.flatMap(o => o.meta ? [[o.id, o.meta] as const] : []))
  return { ...answer, citations: answer.citations.map(c => {
    const meta = c.messageId ? by.get(c.messageId) : undefined
    return meta ? { ...c, origin: meta } : c
  }) }
}

// 重启或租约过期后认领还停在 running 的请求：外发过的转待核，不重发。
export async function sweepSearch(db: Db, now = Date.now()) {
  return searchLedger(db).interrupt(now - 5 * 60_000, now)
}
export const searchOwner = (run: { notes: readonly { callId: string, text: string }[] }) => {
  try {
    const pin = run.notes.find(n => n.callId === 'task-pin')
    return !!pin && JSON.parse(pin.text).capabilityVersion === capabilityVersion
  } catch { return false }
}
export { identifier }
