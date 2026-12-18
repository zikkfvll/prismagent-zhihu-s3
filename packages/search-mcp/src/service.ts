import { createHmac, randomBytes } from 'node:crypto'
import { gates } from './admission.ts'
import { authority, type Context } from './authority.ts'
import {
  deny, hash, randomId, readSchema, scopeSchema, searchSchema, SearchError,
  type Capability, type Estimate, type Grant, type HostMeta, type Read, type ReadResult, type Scope,
  type Search, type SearchResult, type Source, type Status,
} from './contract.ts'
import { createLedger, dayOf, worst, type Limits, type Usage } from './ledger.ts'
import { normalize, readable, type Provider, type Outbound, type Sent } from './providers.ts'

interface Options {
  providers: readonly Provider[]
  limits: Limits
  current(scope:Readonly<Scope>):boolean
  now?: () => number
  // 只通知宿主复查已登记的请求。晚到的正文或其他业务结果不能交给订阅者。
  lateSettlement?(requestId:string):void | Promise<void>
}

export function createOfflineSearch(options: Options) {
  const { now = Date.now } = options
  const auth = authority(now,options.current)
  const ledger = createLedger({...options.limits}), admit = gates(), secret = randomBytes(32)
  const providers = new Map<string,Provider>()
  for (const provider of options.providers) {
    const {records,send,...config} = provider
    const p = {...structuredClone(config),records,send} as Provider
    if (!p.account || providers.has(p.id) || [...providers.values()].some(x =>
      x.account === p.account && hash(x.rate) !== hash(p.rate))) throw new Error('invalid_provider')
    worst(p.price,'search')
    worst(p.price,'read')
    providers.set(p.id,p)
  }

  function resolve(s: Source) {
    const p = providers.get(s.provider)
    if (!p || p.platform !== s.platform || p.terms !== s.termsVersion || p.price.version !== s.priceVersion) deny('TERMS_DENIED')
    if (p.filter === 'none') deny('UNSUPPORTED_FILTER')
    return p
  }
  function authorized(c: Context, args: Search) {
    if (!c.session.queries.has(hash(args.query))) deny('NO_GRANT')
    const sources = c.session.sources.filter(s => s.site === args.site)
    if (!sources.length) deny('SITE_NOT_PERMITTED')
    return sources
  }
  function estimate(c: Context, args: Search): Estimate {
    const sources = authorized(c,args).map((s):Capability => {
      const p = resolve(s)
      const price = worst(p.price,'search')
      let unavailable
      try {
        if (!c.session.calls) deny('BUDGET_EXCEEDED')
        ledger.capacity(c.session.scope,dayOf(now()),c.session.funds,c.meta.max_cost_micros,p.account,price)
      } catch (e) {
        if (!(e instanceof SearchError)) throw e
        unavailable = e.code
      }
      return {
        provider:p.id,platform:p.platform,fields:p.platform === 'personal' ? ['title'] : ['title','snippet','originalUrl'],
        original:!!s.original,retention_ms:Math.min(p.cacheMs,c.session.expiresAt-now()),display:'owner_only',
        terms_version:p.terms,price_version:p.price.version,billing_basis:p.price.basis,site_filter:p.filter,
        pagination:'none',coverage:'unverified',empty_result_billed:p.price.emptyBilled,worst_micros:price,
        read_micros:worst(p.price,'read'),...(unavailable ? {unavailable} : {}),
      }
    })
    const total = sources.reduce((sum,s) => sum+s.worst_micros,0)
    if (!Number.isSafeInteger(total)) deny('BUDGET_EXCEEDED')
    return { sources,worst_micros:total }
  }

  // 预留后才生成允许出站的字段。超时、撤权和取消不释放占用，迟到回执只记账。
  async function dispatch(c: Context, p: Provider, args: Outbound['args'], cap: number, items: number) {
    c.verify()
    const {session,signal,deadline} = c, {scope} = session
    if (!session.calls) deny('BUDGET_EXCEEDED')
    const gate = admit(p,now(),() => ledger.reserve(scope,now(),session.funds,cap,p.id,p.account,c.meta.request_id,
      'query' in args ? 'search' : 'read',p.price))
    session.calls--
    const {requestId} = gate
    const abort = new AbortController()
    const onAbort = () => abort.abort()
    const timer = setTimeout(onAbort,Math.max(0,deadline-now()))
    const sources = [signal,session.abort.signal]
    for (const source of sources) source.addEventListener('abort',onAbort,{once:true})
    const stopped = new Promise<null>(resolve => abort.signal.addEventListener('abort',() => resolve(null),{once:true}))
    const settle = (usage?: Usage, local?: boolean) => ledger.settle(scope,p.id,requestId,usage,local)
    let outcome:Status = 'unknown', outage = false
    try {
      const outbound: Outbound = {
        user_id:createHmac('sha256',secret).update(JSON.stringify([p.account,scope.userId])).digest('hex'),
        request_id:requestId,deadline_ms:deadline,signal:abort.signal,args:structuredClone(args),
      }
      const task: Promise<Sent> = p.send(outbound,items).catch(() => ({status:'unknown',error:'UPSTREAM_TIMEOUT'}))
      const result = await Promise.race([stopped,task])
      if (!result) {
        settle()
        void task.then(r => {
          if (r.usage) {
            settle(r.usage,r.local)
            return options.lateSettlement?.(c.meta.request_id)
          }
        }).catch(() => { /* 冲突票已冻结，宿主无法入账时仍按待核处理 */ })
        outage = !signal.aborted && !session.abort.signal.aborted
        c.verify()
        deny('DEADLINE')
      }
      const bill = settle(result.usage,result.local)
      outcome = result.status
      outage = result.error === 'UPSTREAM_TIMEOUT' || result.error === 'UPSTREAM_FAILED'
      c.verify()
      return { requestId,provider:p.id,status:outcome,error:result.error,cost:bill.amount ?? bill.held,rows:result.rows }
    } catch (error) {
      settle()
      throw error
    } finally {
      clearTimeout(timer)
      for (const source of sources) source.removeEventListener('abort',onAbort)
      gate.done(outcome,now(),outage)
    }
  }

  function currentRow(c: Context, ref: string) {
    const snapshot = c.session.refs.get(ref)
    if (!snapshot || snapshot.expiresAt <= now()) deny('INVALID_SOURCE')
    const {source,sourceId,stamp} = snapshot, p = resolve(source)
    const rows = 'live' in p ? [snapshot.row!] : p.records(c.session.scope).filter(r => r.sourceId === sourceId)
    if (!rows.length || rows.some(row => hash(row) !== stamp)) deny('INVALID_SOURCE')
    return { row:rows[0],p,source }
  }
  function cache(c: Context, key: string, replay = false) {
    const entry = c.session.cache.get(key)
    if (!entry || entry.expiresAt <= now()) return
    for (const hit of entry.result.hits) currentRow(c,hit.ref)
    return replay ? entry.result : {
      ...entry.result,attempts:[],cached_micros:entry.cost,settled_micros:0,pending_micros:0,
    }
  }
  async function search(c: Context, args: Search): Promise<SearchResult> {
    const {session,meta} = c, sources = authorized(c,args)
    const key = hash([session.scope,sources,args])
    const existing = cache(c,key)
    if (existing) return existing
    const result: SearchResult = {
      status:'failed',hits:[],attempts:[],skipped:[],excluded:{out_of_scope:0,duplicate:0},
      settled_micros:0,pending_micros:0,cached_micros:0,
    }
    let cap = meta.max_cost_micros
    for (const source of sources) {
      const p = resolve(source)
      c.verify()
      const live = 'live' in p
      const stored = live ? [] : p.records(session.scope).filter(row => {
        if ((row.expiresAt ?? Infinity) <= now() || source.sourceIds && !source.sourceIds.includes(row.sourceId)) return false
        const range = source.original
        const text = p.platform !== 'personal' ? row.text : range &&
          row.text?.slice(range.start_index,range.start_index + range.max_length)
        return [row.title,row.snippet,text].some(v => v?.includes(args.query))
      }).slice(0,args.count)
      let attempt
      try { attempt = await dispatch(c,p,args,cap,stored.length) }
      catch (e) {
        if (!(e instanceof SearchError) || !['BUDGET_EXCEEDED','RATE_LIMITED','CIRCUIT_OPEN'].includes(e.code)) throw e
        if (source === sources.at(-1) && !result.attempts.length) throw e
        result.skipped.push({provider:p.id,error:e.code,retry_after:e.retry_after})
        result.error = e.code
        continue
      }
      const {cost,rows,...trace} = attempt
      const matches = live ? (rows ?? []).slice(0,args.count) : stored
      result.attempts.push(trace)
      cap -= cost
      if (trace.status === 'unknown') result.pending_micros += cost
      else result.settled_micros += cost
      result.status = trace.status
      result.error = trace.error
      if (trace.error === 'TERMS_DENIED' || trace.error === 'PROVIDER_STOPPED') break
      if (trace.status !== 'ok') continue
      const ids = new Set<string>(), keys = new Set<string>()
      for (const row of matches) {
        const ref = 's_' + randomId(12)
        const hit = normalize(row,source,trace.requestId,ref,now(),session.expiresAt)
        if (!hit) { result.excluded.out_of_scope++; continue }
        if (ids.has(hit.sourceId) || keys.has(hit.canonicalKey)) { result.excluded.duplicate++; continue }
        ids.add(hit.sourceId)
        keys.add(hit.canonicalKey)
        session.refs.set(ref,{ source,sourceId:hit.sourceId,stamp:hash(row),expiresAt:hit.expiresAt,...(live && {row}) })
        result.hits.push(hit)
      }
      if (!result.hits.length) { result.status = 'empty'; result.error = 'UPSTREAM_EMPTY'; continue }
      if (p.cacheMs && !result.skipped.length && result.attempts.length === 1) {
        const expiresAt = Math.min(now()+p.cacheMs,...result.hits.map(h => h.expiresAt))
        const old = session.cache.get(key)
        if (old) clearTimeout(old.timer)
        const timer = setTimeout(() => session.cache.delete(key),Math.max(0,expiresAt-now())).unref()
        session.cache.set(key,{result,expiresAt,cost,timer})
      }
      break
    }
    if (!result.hits.length && result.attempts.some(a => a.status === 'unknown')) result.status = 'unknown'
    return result
  }

  async function read(c: Context, args: Read): Promise<ReadResult> {
    const {ref,start_index:start,max_length:length} = args
    const {row,p,source} = currentRow(c,ref)
    const reason = readable(row,source)
    if (reason) return { kind:'summary_only',ref,error:reason }
    const approved = source.original!, text = row.text!, version = row.version ?? 1
    if (start < approved.start_index || start+length > approved.start_index+approved.max_length) deny('NO_GRANT')
    if (start >= text.length || /[\uD800-\uDFFF]/u.test(text.slice(start,start+length))) deny('INVALID_INPUT')
    const attempt = await dispatch(c,p,{ sourceId:row.sourceId,version,...argsForRead(args) },c.meta.max_cost_micros,1)
    if (attempt.status !== 'ok') deny(attempt.error ?? 'UPSTREAM_FAILED')
    currentRow(c,ref)
    return {
      kind:'original',ref,text:text.slice(start,start+length),version,start_index:start,
      total_length:text.length,truncated:start > 0 || start+length < text.length,requestId:attempt.requestId,
    }
  }

  function session(input: Scope) {
    const scope = scopeSchema.parse(input)
    async function execute<T extends SearchResult | ReadResult>(meta: HostMeta, args: Search | Read,
      run: (c:Context) => Promise<T>, signal?: AbortSignal): Promise<T> {
      const c = auth.context(scope,meta,signal), {requests} = c.session
      const digest = hash([args,c.meta.max_cost_micros,c.meta.deadline_ms])
      const previous = requests.get(c.meta.request_id)
      let result: SearchResult | ReadResult | undefined
      if (previous) {
        if (previous.digest !== digest) deny('REQUEST_CONFLICT')
        if (previous.active) result = await previous.active
        else if (previous.cacheKey && previous.firstRef &&
          c.session.cache.get(previous.cacheKey)?.result.hits[0]?.ref === previous.firstRef) {
          result = cache(c,previous.cacheKey,!previous.reused)
        }
      } else {
        if (requests.size >= 256) deny('RATE_LIMITED',c.session.expiresAt-now())
        // 先认领，再异步派发，同一请求的并发重放共用这一次。
        const key = 'query' in args ? hash([scope,authorized(c,args),args]) : undefined
        const active = Promise.resolve().then(() => { c.verify(); return run(c) })
        requests.set(c.meta.request_id,{digest,active})
        try { result = await active } finally {
          if (!c.session.abort.signal.aborted) {
            const search = result && 'hits' in result ? result : undefined
            requests.set(c.meta.request_id,{
              digest,cacheKey:key,firstRef:search?.hits[0]?.ref,reused:search?.attempts.length === 0,
            })
          }
        }
      }
      c.verify()
      if (!result) deny('REPLAY_EXPIRED')
      if ('hits' in result) for (const h of result.hits) currentRow(c,h.ref)
      else currentRow(c,result.ref)
      c.verify()
      return structuredClone(result) as T
    }
    return {
      verify(meta: HostMeta, refs: string[] = []) {
        const c = auth.context(scope,meta)
        for (const ref of refs) currentRow(c,ref)
        c.verify()
      },
      estimate(meta: HostMeta, args: Search, signal?:AbortSignal) {
        return estimate(auth.context(scope,meta,signal),searchSchema.parse(args))
      },
      search(meta: HostMeta, raw: Search, signal?:AbortSignal) {
        const args = searchSchema.parse(raw)
        return execute(meta,args,c => search(c,args),signal)
      },
      readSource(meta: HostMeta, raw: Read, signal?:AbortSignal) {
        const args = readSchema.parse(raw)
        return execute(meta,args,c => read(c,args),signal)
      },
    }
  }
  return {
    session,issue:(g:Grant) => auth.issue(g),revoke:auth.revoke,
    attempts:(scope:Scope,requestId:string) => ledger.attempts(scopeSchema.parse(scope),requestId),
    receipt:(scope:Scope,provider:string,id:string) => ledger.receipt(scopeSchema.parse(scope),provider,id),
    reconcile:(scope:Scope,provider:string,id:string,proof:Usage) => ledger.reconcile(scopeSchema.parse(scope),provider,id,proof),
    totals:(scope:Scope,at = now()) => ledger.totals(scopeSchema.parse(scope),at),
  }
}

function argsForRead({start_index,max_length}:Read) { return { start_index,max_length } }
export type SearchService = ReturnType<typeof createOfflineSearch>
export type SearchSession = ReturnType<SearchService['session']>
