import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash } from 'node:crypto'
import { ServerResponse } from 'node:http'
import { sql } from 'kysely'
import type { Db } from '@prism/db'
import type { publicAnswer } from '../routes/history.ts'

const hash = (value:string) => createHash('sha256').update(value).digest('hex')
type Answer = ReturnType<typeof publicAnswer>
type Timing = {start:number, first?:number}
export const timing = new AsyncLocalStorage<Timing>()

// 只在 API 输出边界量可见首字。SSE 由提交命令的异步上下文发出；没有订阅者时，
// 用户最早只能看到 HTTP 终答。模型内部首片、未通过审核的草稿均不算可见。
export function deliveryResponse(save:(record:ReturnType<typeof summarize>)=>void) {
  return class extends ServerResponse {
    override write(...args:unknown[]) {
      const ok = Reflect.apply(super.write,this,args)
      const t = timing.getStore(), chunk = args[0]
      if (t && !t.first && typeof chunk === 'string' && chunk.startsWith('id: ')
        && /\ndata: \{"type":"(?:answer_delta|reply)"/.test(chunk)) t.first = Date.now()
      return ok
    }
    override end(...args:unknown[]):this {
      const result = Reflect.apply(super.end,this,args)
      const t = timing.getStore()
      if (t && !this.destroyed && this.statusCode === 200 && typeof args[0] === 'string' && this.req.method === 'POST') {
        try {
          const answer:Answer = JSON.parse(args[0])
          if (answer.reply && (answer.source === 'model' || answer.source === 'program')) save(summarize(answer,t,Date.now()))
        } catch { /* 观测失败不影响已发出的响应，也不记录响应或异常正文。 */ }
      }
      return result
    }
  }
}

function summarize(answer:Answer,t:Timing,now:number) {
  const {reply,runId,question,citations} = answer
  const text = reply.name === 'answer' ? reply.args.text : reply.args.reason
  const sources = citations.map(c => ({kind:c.kind === 'memory' ? 'memory' : c.kind === 'source' ? 'source' : 'message',
    id:hash(c.messageId),version:c.version}))
  return {runId,start:t.start,now,first:Math.max(0,(t.first ?? now)-t.start),total:Math.max(0,now-t.start),
    kind:answer.source === 'program' ? 'program' : reply.name === 'answer' ? 'answer' : 'permission',
    display:hash(text),chars:Array.from(text).length,question:question ? hash(question) : null,sources}
}

export async function persist(db:Db,r:ReturnType<typeof summarize>) {
  // 删除与写入竞争时由 FK 和 insert-select 封口。重放不覆盖最初的交付，也不补写历史答复。
  await sql`insert into trace_delivery
    (run_id,finished_at,first_ms,total_ms,kind,display_hash,display_chars,question_hash,sources)
    select run_id,${r.now},${r.first},${r.total},${r.kind},${r.display},${r.chars},${r.question},${JSON.stringify(r.sources)}
    from agent_run where run_id=${r.runId} and mode='chat'
      and not exists (select 1 from run_attempt where run_id=${r.runId} and started_at < ${r.start-1000})
    on duplicate key update finished_at=finished_at`.execute(db)
}
