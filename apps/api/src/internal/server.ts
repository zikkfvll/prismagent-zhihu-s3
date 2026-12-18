import { createHash, timingSafeEqual } from 'node:crypto'
import { createServer, type RequestListener } from 'node:http'
import { sql } from 'kysely'
import type { Db } from '@prism/db'
import { migrateTrace } from '../../../../packages/db/migrations/trace_001.ts'
import { deliveryResponse, persist, timing } from './delivery.ts'
import { page, policy } from './page.ts'
import { filter, readTraces } from './query.ts'
import { day, evaluate, interval, transitions } from './slo.ts'

const digest = (s:string) => createHash('sha256').update(s).digest()
function authorized(header:string,expected:Buffer) {
  // 浏览器原生 Basic 登录，脚本可用 Bearer；不从查询串、Cookie 或业务会话读取。
  const basic = header.startsWith('Basic ') ? Buffer.from(header.slice(6),'base64').toString() : ''
  const token = basic.startsWith('admin:') ? basic.slice(6) : header.startsWith('Bearer ') ? header.slice(7) : ''
  return timingSafeEqual(digest(token),expected)
}

export function traceServer(db:Db,env:NodeJS.ProcessEnv,api:RequestListener) {
  const token = env.PRISM_TRACE_ADMIN_TOKEN?.trim()
  if (!token) return createServer(api)
  const expected = digest(token), changes = transitions()
  let ready:Promise<void>|undefined, timer:NodeJS.Timeout|undefined, checked:number|null = null
  const ensure = () => ready ??= migrateTrace(db).catch(error=>{ready=undefined;throw error})
  const pending = new Set<Promise<void>>()
  const ServerResponse = deliveryResponse(record=>{
    const write = ensure().then(()=>persist(db,record)).catch(()=>console.error('追踪写入失败'))
    pending.add(write)
    void write.finally(()=>pending.delete(write))
  })
  const server = createServer({ServerResponse},async(req,res)=>{
    const path = req.url?.split('?')[0]
    if (path !== '/internal/traces') {
      if (req.method==='POST' && /^\/api\/p1\/matters\/[\w-]{1,64}\/(commands|turns)$/.test(path ?? '')) {
        return timing.run({start:Date.now()},()=>api(req,res))
      }
      return api(req,res)
    }
    res.setHeader('Cache-Control','private, no-store')
    res.setHeader('Content-Security-Policy',policy)
    res.setHeader('Referrer-Policy','no-referrer')
    res.setHeader('X-Content-Type-Options','nosniff')
    if (req.method!=='GET') return res.writeHead(404).end()
    if (!authorized(req.headers.authorization ?? '',expected)) {
      return res.writeHead(401,{'WWW-Authenticate':'Basic realm="PrismAgent traces", charset="UTF-8"'}).end()
    }
    try {
      const params = new URL(req.url!,'http://localhost').searchParams
      if ([...params.keys()].some(k=>!['matter','failure','hours','offset'].includes(k)) ||
          !/^[\w-]{0,64}$/.test(params.get('matter') ?? '')) return res.writeHead(400).end()
      await ensure()
      await Promise.all([...pending])
      const now = Date.now(), rows = await readTraces(db,now-7*day)
      // 每次读取都重验删除屏障并重算对齐窗口，不复用旧的失败件或已删除事项的统计。
      const html = page(evaluate(rows,now),filter(rows,params,now),params,checked)
      res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'}).end(html)
    } catch { res.writeHead(503).end() }
  })
  async function check() {
    try {
      await ensure()
      const now = Date.now()
      await sql`delete from trace_delivery where finished_at<=${now-7*day}`.execute(db)
      const rows = await readTraces(db,now-day-2*interval)
      const result = evaluate(rows,now)
      const {opened,recovered} = changes(result)
      if (opened.length) console.warn('追踪告警',opened.join(','))
      if (recovered.length) console.info('追踪恢复',recovered.join(','))
      checked = result.current.end
    } catch { checked=null; console.error('追踪巡检失败') }
    if (server.listening) timer = setTimeout(check,interval-Date.now()%interval).unref()
  }
  server.once('listening',check)
  server.once('close',()=>clearTimeout(timer))
  return server
}
