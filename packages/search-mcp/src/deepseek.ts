import { z } from 'zod'
import { hash, type ErrorCode, type Scope, type Status } from './contract.ts'
import type { Price } from './ledger.ts'
import type { Fixture, Outbound, Sent } from './providers.ts'

// 接口与计费以 https://api-docs.deepseek.com/zh-cn/guides/search 为准（核对日 2026-12-18）。
export const deepseekSearchUrl = 'https://api.deepseek.com/v1/tools/search'
const maxBody = 2 * 1024 * 1024
// 2026-12-19 实测：真实响应每条含 title、url、summary（长摘要，约 500–1500 字）、site_name、date、authority 等，
// 限站查询另带空的 snippet 与 content。没有 snippet 时用 summary。
const row = z.object({
  url:z.string().max(2048), title:z.string(), snippet:z.string().nullish(), summary:z.string().nullish(),
  date:z.string().nullish(), site_name:z.string().nullish(),
})
const body = z.object({ results:z.array(z.unknown()) })

export interface DeepseekOptions {
  // 两项都由宿主显式给出才会出网，缺一项时 send 不发请求、不计费。
  enabled?: boolean
  apiKey?: string
  fetch?: typeof fetch
  provider?: string
  account?: string
  termsVersion?: string
  rate?: { second:number, minute:number, day:number }
}

export function deepseekProvider(options: DeepseekOptions = {}) {
  const { enabled = false, apiKey = '', fetch: request = globalThis.fetch } = options
  const rate = options.rate ?? { second:1, minute:60, day:500 }
  for (const limit of [rate.second,rate.minute,rate.day]) z.int().positive().parse(limit)
  // 文档：只有 HTTP 200 且 results 非空才计费，5 元/千次。响应不含用量，回执按本地账记 estimated。
  const price: Price = { version:'deepseek-2026-12',basis:'per_success',search:5000,read:5000,emptyBilled:false }
  // 鉴权或余额错误后本进程不再出网，须宿主换新实例。
  let stopped = !enabled || !/^[\x21-\x7e]{1,512}$/.test(apiKey)
  const local = (out: Outbound, status: Status, error: ErrorCode | undefined, billed: boolean, rows?: Fixture[]): Sent => ({
    status,error,rows,local:true,
    usage:{ providerReceiptId:'local:'+out.request_id,billed,inputHit:0,inputMiss:0,output:0 },
  })
  return {
    id:options.provider ?? 'deepseek', account:options.account ?? 'deepseek', terms:options.termsVersion ?? 'deepseek-2026-12',
    platform:'web' as const, filter:'hard' as const, price, rate, cacheMs:0, live:true as const,
    records:(_scope: Scope): readonly Fixture[] => [],
    async send(out: Outbound, _items: number): Promise<Sent> {
      const args = out.args
      if (stopped) return local(out,'failed','PROVIDER_STOPPED',false)
      // 只发已批准的词、站点和条数。词里自带 site: 会改写站点范围，直接拒绝。'*' 不加站点限定。
      if (!('query' in args) || /site:/i.test(args.query)) return local(out,'failed','INVALID_INPUT',false)
      const text = args.site === '*' ? args.query : `${args.query} site:${args.site}`
      let res: Response
      try {
        res = await request(deepseekSearchUrl,{
          method:'POST', redirect:'error', signal:out.signal,
          headers:{ authorization:'Bearer ' + apiKey,'content-type':'application/json' },
          body:JSON.stringify({ query:text,count:args.count,need_content:false }),
        })
      } catch { return { status:'unknown',error:'UPSTREAM_TIMEOUT' } }
      if (res.status !== 200) {
        void res.body?.cancel().catch(() => undefined)
        if ([401,402,403].includes(res.status)) {
          stopped = true
          return local(out,'failed','PROVIDER_STOPPED',false)
        }
        const temporary = res.status === 408 || res.status === 429 || res.status >= 500
        return local(out,'failed',temporary ? 'UPSTREAM_FAILED' : 'INVALID_INPUT',false)
      }
      let results: unknown[]
      try {
        const text = await res.text()
        if (text.length > maxBody) throw new Error('too_large')
        results = body.parse(JSON.parse(text)).results
      } catch { return { status:'unknown',error:'UPSTREAM_TIMEOUT' } } // 200 但读不全：可能已计费，留待核
      const rows = results.flatMap((raw):Fixture[] => {
        const r = row.safeParse(raw).data
        if (!r) return []
        const published = r.date ? Date.parse(r.date) : NaN
        // 标题和片段只是线索。不请求正文，没有 text 时 read_source 只回 SUMMARY_ONLY。
        // 链接去掉搜索引擎追加的 #1 之类片段，展示和去重都用干净链接。
        const link = r.url.replace(/#.*$/,'')
        return [{ sourceId:'ds_' + hash(link).slice(0,32),url:link,title:r.title,
          snippet:(r.snippet?.trim() || r.summary?.trim()) || undefined,
          ...(r.site_name?.trim() && {siteName:r.site_name.trim()}),
          ...(Number.isSafeInteger(published) && {publishedAt:published}) }]
      })
      return results.length ? local(out,'ok',undefined,true,rows) : local(out,'empty','UPSTREAM_EMPTY',false,[])
    },
  }
}
