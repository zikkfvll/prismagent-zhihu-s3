import {
  deny, grantSchema, hash, metaSchema, randomId, scopeSchema, type Grant, type Scope, type HostMeta,
  type SearchResult, type ReadResult, type Source,
} from './contract.ts'
import { balance } from './ledger.ts'
import type { Fixture } from './providers.ts'

interface Snapshot { source: Source, sourceId:string, stamp:string, expiresAt:number, row?:Fixture }
interface Replay {
  digest:string
  active?:Promise<SearchResult | ReadResult>
  cacheKey?:string
  firstRef?:string
  reused?:boolean
}
export interface Session {
  scope:Scope
  queries:Set<string>
  sources:Source[]
  expiresAt:number
  calls:number
  funds:ReturnType<typeof balance>
  abort:AbortController
  refs:Map<string,Snapshot>
  cache:Map<string,{ result:SearchResult, expiresAt:number, cost:number, timer:NodeJS.Timeout }>
  requests:Map<string,Replay>
}
export interface Context {
  session:Session
  signal:AbortSignal
  meta:HostMeta
  deadline:number
  verify():void
}

export function authority(now: () => number, current: (scope: Readonly<Scope>) => boolean) {
  const issued = new Map<string,Session>()
  const usedVersions = new Set<string>()

  function remove(key: string, session: Session) {
    issued.delete(key)
    session.refs.clear()
    for (const c of session.cache.values()) clearTimeout(c.timer)
    session.cache.clear()
    session.requests.clear()
    session.abort.abort()
  }
  function revoke(scope: Scope) {
    const id = hash(scopeSchema.parse(scope))
    usedVersions.add(id)
    for (const [key,s] of issued) if (hash(s.scope) === id) remove(key,s)
  }
  function issue(input: Grant) {
    const grant = grantSchema.parse(input)
    const {scope,sources,expiresAtMs:max} = grant
    const ttl = max - now(), id = hash(scope)
    if (ttl <= 0 || ttl > 900_000) deny('GRANT_EXPIRED')
    if (usedVersions.has(id) || current(Object.freeze(scope)) !== true) deny('NO_GRANT')
    const unique = new Set(sources.map(s => hash([s.provider,s.site])))
    if (unique.size !== sources.length || sources.some(s => (s.platform === 'personal') !== (s.site === 'personal') ||
      s.site === '*' && s.platform !== 'web')) deny('NO_GRANT')
    const token = randomId(32), key = hash(token)
    const session: Session = {
      scope,queries:new Set(grant.queries.map(hash)),sources,expiresAt:max,calls:grant.maxCalls,
      funds:balance(grant.maxCostMicros),abort:new AbortController(),refs:new Map(),cache:new Map(),requests:new Map(),
    }
    usedVersions.add(id)
    issued.set(key,session)
    const timer = setTimeout(() => remove(key,session),ttl).unref()
    session.abort.signal.addEventListener('abort',() => clearTimeout(timer),{ once:true })
    return token
  }
  function context(scope: Scope, raw: HostMeta, signal = new AbortController().signal): Context {
    const meta = metaSchema.safeParse(raw).data
    if (!meta) deny('NO_GRANT')
    const key = hash(meta.token), session = issued.get(key)
    if (!session || hash(session.scope) !== hash(scope)) deny('NO_GRANT')
    const s = session
    const verify = () => {
      if (now() >= s.expiresAt) { remove(key,s); deny('GRANT_EXPIRED') }
      if (s.abort.signal.aborted || current(s.scope) !== true) { remove(key,s); deny('NO_GRANT') }
      if (signal.aborted) deny('CANCELLED')
      if (now() >= meta.deadline_ms) deny('DEADLINE')
    }
    verify()
    for (const [ref,r] of s.refs) if (r.expiresAt <= now()) s.refs.delete(ref)
    for (const [key,c] of s.cache) if (c.expiresAt <= now()) { clearTimeout(c.timer); s.cache.delete(key) }
    return { session,meta,signal,deadline:Math.min(s.expiresAt,meta.deadline_ms),verify }
  }
  return { issue,revoke,context }
}
