import { randomUUID } from 'node:crypto'
import { dailyBudget, taskGuard, type RunRecord, type RunStore, type Scope, type WriteGuard } from '@prism/agent-core'
import { digest } from '@prism/agent-core/run-store'
import type { Research, Source } from '@prism/contracts/decision'
import type { DecisionRepository } from '@prism/db'
import { requireState, type Reading } from '@prism/decision'
import { fakeEncoder, withTemporaryIndex } from '@prism/retrieval'
import {
  connectSearch, createOfflineSearch, fakeProvider, personalProvider, type HostMeta, type PersonalMaterial,
  type Source as GrantSource,
} from '@prism/search-mcp'
import { readMaterial } from '../adapters/materials.ts'
import { runSearch, searchConfig, searchEnabled, type WebSearchOptions } from '../adapters/search.ts'
import { modelCredential } from '../model-access.ts'
import type { TaskContext, Options } from './types.ts'

const original = {start_index:0,max_length:1000}
const ttl=60_000
// 只发最短剩余时长，不要求浏览器与服务端校时。缺期限或到期的外站片段立即丢弃。
export function temporarySources(sources:Source[],expiry:ReadonlyMap<string,number>,now=Date.now()) {
  let remaining=Infinity
  const safe=sources.map((x):Source=>{
    if (x.provider==='personal' || x.status!=='original') return x
    const ms=(expiry.get(x.id) ?? 0)-now
    if (!Number.isSafeInteger(ms) || ms<=0 || ms>ttl)
      return {id:x.id,provider:x.provider,version:x.version,runId:x.runId,status:'expired',reason:'网页授权已过期'}
    remaining=Math.min(remaining,ms)
    return x
  })
  return {sources:safe,...(Number.isFinite(remaining) && {sourceTtlMs:remaining})}
}

// 自然到期或正文损坏不一定推进 grantVersion。仅重验本次批准或本张剖面实际依赖的原文。
export async function materialsCurrent(repo:DecisionRepository,scope:Scope,source:string|Research) {
  const linked=typeof source==='string'
    ? repo.state?.research?.filter(s=>s.runId===source && s.provider==='personal' && s.status==='original')
    : source.materials
  for (const {id,version} of linked ?? []) {
    if (!version || !await repo.read(tx=>readMaterial(tx,scope,id,version))) return false
  }
  return true
}

const sites = {'alpha.example':'alpha','beta.example':'beta'} as const
function example(provider:'alpha'|'beta') {
  const text = provider==='alpha'?'申请时间以受理单位公布为准。':'申请时间可能随批次变化，提交前请再次核实。'
  return {records:[{sourceId:provider,title:'离线示例',text,url:'https://'+provider+'.example/guide',
    addresses:['1.1.1.1'],robots:'allow' as const}]}
}

interface Input {
  run:RunRecord, runs:RunStore, ctx:TaskContext, signal:AbortSignal, providers:Options['providers']
  env?:NodeJS.ProcessEnv, webSearch?:WebSearchOptions
  current(beforeDispatch?:WriteGuard):Promise<void>
  approval:Research, keep:number
}

// K 的临时会话只存在于一次核查内。持久层只知道请求回执、金额、范围和证据位置。
export async function withResearch<T>(input:Input, execute:(read:Reading[],verify:()=>void)=>Promise<T>) {
  const {ctx,run,runs,approval,providers,signal,current,keep,env,webSearch} = input
  const {runId} = run, {query} = approval
  const useLiveSearch = !providers && !!env && searchEnabled(env) && ((env.MODEL_MODE ?? 'fake') === 'live' || !!webSearch?.providers)
  if (useLiveSearch) {
    await current()
    const readings: Reading[] = []
    const expiresAtMs = Date.now() + ttl
    const localReadings: Reading[] = []
    for (const {id,version} of approval.materials) {
      const text = await readMaterial(ctx.db, ctx.scope, id, version)
      if (!text) throw new Error('permission')
      localReadings.push({ source: { id, runId, provider: 'personal', status: 'original', version }, original: text })
    }
    const maxWeb = Math.max(0, 6 - localReadings.length)
    if (maxWeb > 0 && approval.sites.length > 0) {
      const personal = run.budget.profile.funding === 'personal'
      const apiKey = personal ? await modelCredential(ctx.db, run.scope.userId, env!) : env!.DEEPSEEK_API_KEY?.trim() || undefined
      const cfg = searchConfig(env!, { ...webSearch, maxSources: Math.min(maxWeb, webSearch?.maxSources ?? 6) })
      const { originals, view } = await runSearch(cfg, webSearch ?? {}, env!, {
        db: ctx.db, session: ctx.session, scope: run.scope, requestId: 'dec_' + runId.slice(0, 56),
        permissionRunId: runId, queries: [query], platforms: ['web', 'zhihu'],
        funding: run.budget.profile.funding, apiKey, signal, publish: ctx.publish, check: () => current(), carrier: run,
      })
      if (originals.length) {
        for (const o of originals.slice(0, maxWeb)) {
          const source: Source = { id: o.id, runId, provider: o.meta?.provider ?? 'deepseek', status: 'original', version: o.version }
          readings.push({ source, original: o.text, offset: 0, window: o.text, expiresAt: Math.min(o.meta?.expiresAt ?? expiresAtMs, expiresAtMs) })
        }
      } else {
        readings.push({ source: { runId, provider: 'deepseek', id: digest([runId, 'web']), status: 'missing', reason: view.gaps[0] ?? '未找到匹配原文' } })
      }
    }
    readings.push(...localReadings)
    await current()
    const verify = () => { signal.throwIfAborted() }
    verify()
    return await execute(readings, verify)
  }
  const scope = {...run.scope,runId,teamId:'team',purpose:'decision',grantVersion:run.grantVersion+1}
  const expiresAtMs = Date.now()+ttl
  const local:PersonalMaterial[] = []
  await current()
  for (const {id,version} of approval.materials) {
    const text=await readMaterial(ctx.db,ctx.scope,id,version)
    if (!text) throw new Error('permission')
    local.push({...run.scope,purpose:scope.purpose,sourceId:id,version,title:'',text,expiresAt:expiresAtMs})
  }
  const sources:GrantSource[] = approval.sites.map(site=>({
    provider:sites[site],site,platform:'web',termsVersion:'v1',priceVersion:'v1',original,
  }))
  if (local.length) sources.push({provider:'personal',platform:'personal',site:'personal',termsVersion:'v1',
    priceVersion:'v1',original,sourceIds:local.map(m=>m.sourceId)})
  const daily=dailyBudget(Date.now(),run.budget.profile.funding)
  const limits={team:daily.team.limit,user:daily.user.limit,run:run.budget.money.limit}
  const late = new Map<string,()=>Promise<void>>()
  const service = createOfflineSearch({
    providers:[...approval.sites.map(site=>{
      const provider = sites[site]
      const options=providers?.[provider]
      return fakeProvider({provider,records:options?.records ?? example(provider).records,respond:options?.respond})
    }),personalProvider(()=>local)],
    limits,current:s=>!signal.aborted && digest(s)===digest(scope),lateSettlement:id=>late.get(id)?.(),
  })
  const token = service.issue({scope,expiresAtMs,queries:[query],sources,maxCostMicros:limits.run,
    maxCalls:approval.sites.length*2+(local.length ? local.length+1:0)})
  const client = await connectSearch(service,scope)
  const meta = (max_cost_micros:number):HostMeta=>({
    token,request_id:randomUUID(),deadline_ms:Date.now()+5000,max_cost_micros,
  })
  let next=200
  async function paid<R>(provider:string,name:'search'|'read_source',fee:number,send:(m:HostMeta)=>Promise<R>) {
    const key = {runId,step:++next,attempt:1 as const}
    const m = meta(fee), account={provider:'mcp-'+provider,billingAccountRef:'offline'}
    const bill = async () => {
      const [b] = service.attempts(scope,m.request_id)
      const charged = b && b.state === 'settled' && !b.frozen && b.provider===provider ? b.amount : !b ? 0:null
      const receipt = charged === null ? null : {...account,toolCostMicros:charged,providerRequestId:b?.requestId ?? m.request_id,
        usage:{inputMissTokens:0,inputHitTokens:0,outputTokens:0}}
      await runs.finishAttempt({...key,kind:'charge_only',reason:'reconcile',receipt})
    }
    const release = await ctx.reserve({...key,scope:run.scope,profile:run.budget.profile,signal,tool:true})
    try {
      const call={...account,inputLimit:0,maxTokens:0,inputTokens:0,
        quote:{version:'v1',period:'offline',miss:0,hit:0,output:0},tool:{name,maxCostMicros:fee}}
      const admitted = await runs.beginAttempt({...key,guard:taskGuard(run),call,minimum:fee+keep})
      if (admitted.kind!=='started') throw new Error('budget')
      late.set(m.request_id,bill)
      try {
        await current(admitted.guard)
        signal.throwIfAborted()
        return await send(m)
      } finally { await bill() }
    } finally { release() }
  }
  const refs:string[] = []
  const verify=()=>{signal.throwIfAborted();client.verify(meta(0),refs)}
  async function read(source:GrantSource):Promise<Reading[]> {
    const {provider,site} = source
    const missing = (reason:string):Reading[]=>[{source:{runId,provider,id:digest([runId,site]),status:'missing',reason}}]
    try {
      await current()
      const args = {query,site,count:provider==='personal'?local.length:1}
      const estimate = await client.estimate(meta(limits.run),args,signal)
      const cap = requireState(estimate.sources.find(x=>x.provider===provider && !x.unavailable && x.site_filter==='hard'))
      const found = await paid(provider,'search',cap.worst_micros,m=>client.search(m,args,signal))
      if (!found.hits.length) return missing(found.status==='unknown'?'请求超时，费用待核':found.status==='empty'?'未找到匹配原文':'检索未完成')
      const readings:Reading[] = []
      for (const h of found.hits) {
        const id=provider==='personal'?h.sourceId:digest([runId,h.canonicalKey])
        const source:Source={id,runId,provider,status:'original',version:h.version}
        const result = await paid(provider,'read_source',cap.read_micros,m=>client.readSource(m,{ref:h.ref,...original},signal))
        if (result.kind==='summary_only') {
          readings.push({source:{...source,status:'summary_only',reason:'仅有目录或摘要，不能作证据'}})
          continue
        }
        requireState(result.version===h.version && result.ref===h.ref && result.text.includes(query))
        refs.push(h.ref)
        if (provider==='personal') {
          readings.push({source,original:result.text})
          continue
        }
        const binding = {owner:scope.userId,matter:scope.matterId,topic:scope.topicRevision,purpose:scope.purpose,grant:scope.grantVersion}
        const excerpt = await withTemporaryIndex(binding,fakeEncoder(),()=>signal.aborted?null:binding,async index=>{
          await index.put({id,version:result.version,kind:'web',text:result.text,recordedAt:Date.now(),validFrom:0,validTo:h.expiresAt})
          const ranked = await index.search(binding,query,{mode:'keyword',limit:1})
          const hit = requireState(ranked.hits.find(x=>x.id===id && x.text.includes(query)))
          await index.quote(binding,hit,hit.text)
          return {source,original:hit.text,offset:hit.start,window:result.text,expiresAt:h.expiresAt}
        })
        readings.push(excerpt)
      }
      return readings
    } catch (error) {
      signal.throwIfAborted()
      return missing(error instanceof Error && error.message==='budget'?'额度不足，保留核查费用':'原文不可用或检索未完成')
    }
  }
  try {
    // 各站各自发起一次搜索和辖内阅读。单站失败不切站、不替另一边重试。
    const pair = await Promise.allSettled(sources.filter(s=>s.platform==='web').map(read))
    const readings = pair.flatMap(v=>v.status==='fulfilled'?v.value:[])
    signal.throwIfAborted()
    const personal = sources.find(s=>s.platform==='personal')
    if (personal) readings.push(...await read(personal))
    await current()
    verify()
    return await execute(readings,verify)
  } finally {
    service.revoke(scope)
    local.length=0
    await client.close()
  }
}
