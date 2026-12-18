// DeepSeek Search 三站覆盖小测。只跑一遍：node probe/deepseek-coverage.ts
// key 只从 ~/.config/prismagent/deepseek.env 读，不打印、不落盘。
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createOfflineSearch, deepseekProvider, SearchError, type Grant } from '../src/index.ts'

const MAX_REQUESTS = 36, MAX_MICROS = 180_000, PER_HIT = 5000 // 硬上限，写死
const dir = import.meta.dirname, questionsPath = join(dir,'deepseek-coverage.questions.json')
const outPath = join(dir,'deepseek-coverage.result.json')
const raw = readFileSync(questionsPath), plan = JSON.parse(raw.toString())
if (existsSync(outPath)) throw new Error('已有结果，只允许跑一遍')
if (plan.caps.maxRequests !== MAX_REQUESTS || plan.caps.maxMicros !== MAX_MICROS ||
  plan.questions.length * plan.sites.length !== MAX_REQUESTS) throw new Error('题目与上限不符')
const apiKey = /^DEEPSEEK_API_KEY=(.+)$/m.exec(readFileSync(join(homedir(),'.config/prismagent/deepseek.env'),'utf8'))?.[1]?.trim()
if (!apiKey) throw new Error('缺 DEEPSEEK_API_KEY')

interface Row { id:string, site:string, http:number | null, nonEmpty:boolean, hits:number, onSite:number,
  onSiteRatio:number | null, billedMicros:number, error?:string, latencyMs:number, top:{domain:string,templateTitle:boolean}[] }
// 第三方标题不入库，只记是否为页面模板文字。
const template = /^(读屏标签已关闭|相关视频|全部评论)/
const rows: Row[] = []
let sent = 0, billed = 0, last: Omit<Row,'id'|'site'|'error'|'latencyMs'> | undefined
const seen = () => last
const host = (u: string) => { try { return new URL(u).hostname } catch { return '' } }

// 观测出站：只记状态、条数和域名，不记片段。超上限时直接拒绝出网。
const tap = (async (url: string, init: RequestInit) => {
  if (sent >= MAX_REQUESTS || billed + PER_HIT > MAX_MICROS) throw new Error('cap')
  sent++
  const res = await fetch(url,init)
  last = { http:res.status,nonEmpty:false,hits:0,onSite:0,onSiteRatio:null,billedMicros:0,top:[] }
  if (res.status === 200) {
    const site = JSON.parse(String(init.body)).query.split('site:').at(-1)
    let results: {url?:string,title?:string}[]
    try { results = JSON.parse(await res.clone().text()).results ?? [] } catch {
      billed += PER_HIT // 读不全时按已计费从严记
      last = { ...last,billedMicros:PER_HIT }
      return res
    }
    const on = results.filter(r => { const h = host(r.url ?? ''); return h === site || h.endsWith('.' + site) }).length
    last = { ...last,nonEmpty:results.length > 0,hits:results.length,onSite:on,
      onSiteRatio:results.length ? on / results.length : null,billedMicros:results.length ? PER_HIT : 0,
      top:results.map(r => ({ domain:host(r.url ?? ''),templateTitle:template.test(String(r.title ?? '')) })) }
    billed += last.billedMicros
  }
  return res
}) as typeof fetch

const scope = { teamId:'probe',userId:'probe',matterId:'k2',topicRevision:1,purpose:'coverage',runId:randomUUID(),grantVersion:1 }
const start = Date.now()
const service = createOfflineSearch({
  providers:[deepseekProvider({ enabled:true,apiKey,fetch:tap })],
  limits:{ team:MAX_MICROS,user:MAX_MICROS,run:MAX_MICROS },current:() => true,
})
const grant: Grant = {
  scope,expiresAtMs:start + 14 * 60_000,maxCalls:MAX_REQUESTS,maxCostMicros:MAX_MICROS,
  queries:plan.questions.map((q: {text:string}) => q.text),
  sources:plan.sites.map((site: string) => ({ provider:'deepseek',site,platform:'web' as const,
    termsVersion:'deepseek-2026-12',priceVersion:'deepseek-2026-12' })),
}
const token = service.issue(grant), client = service.session(scope)
const sleep = (ms: number) => new Promise(r => setTimeout(r,ms))

let stop: string | undefined
outer: for (const q of plan.questions) for (const site of plan.sites as string[]) {
  if (sent >= MAX_REQUESTS || billed + PER_HIT > MAX_MICROS) { stop = 'cap'; break outer }
  for (;;) {
    await sleep(1100)
    last = undefined
    const began = Date.now(), before = sent
    try {
      const meta = { token,request_id:randomUUID(),max_cost_micros:PER_HIT,deadline_ms:Date.now() + 20_000 }
      const r = await client.search(meta,{ query:q.text,site,count:plan.count })
      rows.push({ id:q.id,site,...(seen() ?? { http:null,nonEmpty:false,hits:0,onSite:0,onSiteRatio:null,billedMicros:0,top:[] }),
        ...(r.error && { error:r.error }),latencyMs:Date.now() - began })
      if (r.error === 'PROVIDER_STOPPED') { stop = `HTTP ${seen()?.http ?? '?'}`; break outer }
    } catch (e) {
      const code = e instanceof SearchError ? e.code : 'ERROR'
      // 本地闸门拒绝时没有出网，等闸门放行再发这一条，不算重试。
      if (sent === before && (code === 'RATE_LIMITED' || code === 'CIRCUIT_OPEN')) {
        await sleep((e as SearchError).retry_after ?? 1000)
        continue
      }
      rows.push({ id:q.id,site,http:seen()?.http ?? null,nonEmpty:false,hits:0,onSite:0,onSiteRatio:null,
        billedMicros:0,error:code,latencyMs:Date.now() - began,top:[] })
      if (sent === before) { stop = code; break outer }
    }
    break
  }
}

const bySite = (plan.sites as string[]).map(site => {
  const s = rows.filter(r => r.site === site), n = plan.questions.length
  const hits = s.reduce((a,r) => a + r.hits,0), on = s.reduce((a,r) => a + r.onSite,0)
  return { site,sent:s.length,nonEmpty:s.filter(r => r.nonEmpty).length,nonEmptyRate:s.filter(r => r.nonEmpty).length / n,
    avgHits:hits / n,onSiteRatio:hits ? on / hits : null,billedMicros:s.reduce((a,r) => a + r.billedMicros,0) }
})
const result = {
  ranAt:new Date(start).toISOString(),questionsSha256:createHash('sha256').update(raw).digest('hex'),
  requests:sent,stoppedBy:stop ?? null,costBasis:'local（响应不含用量，按 200 且非空 × 5000 微元推算）',
  billedMicros:billed,serviceLedger:service.totals(scope).run,bySite,rows,
}
service.revoke(scope)
writeFileSync(outPath,JSON.stringify(result,null,2) + '\n')
console.table(bySite)
console.log({ requests:sent,billedMicros:billed,stoppedBy:stop ?? null })
