import { createHash } from 'node:crypto'
import { isolation, type Db } from '@prism/db'
import { sql } from 'kysely'
import { day, type Failure, type Sample } from './slo.ts'

const hash = (s:string) => createHash('sha256').update(s).digest('hex')
const codes = new Set(`done invalid missing stale failed cancelled expired reconcile body_ready side_valid guard_pass
  guard_reject rewrite_ready committed charge_only timeout time team user run price frozen actions calls circuit
  missing_receipt guard_failed invalid_citation invalid_quote unknown_reference stale_reference source_unavailable
  stale_authority permission action_denied purpose_denied invalid_output invalid_tool unavailable_tool invalid_args_json
  invalid_strict_args missing_end invalid_action invalid_batch_size invalid_slot no_evidence input length rate_limit
  network auth balance bad_request transient unknown stream_interrupted content_filter conflicting_usage
  conflicting_provider_request_id invalid_usage conflict replay not_found orphaned_chat`.split(/\s+/))
const safeCode = (code:string|null) => code ? codes.has(code) ? code : 'other' : null
interface Source {kind:string,id:string,version:number}
interface Row {
  owner:string,matter:string,topic:number,run:string,mode:Sample['mode'],status:string,active:number,
  reason:string|null,cap:number|null,finished:number|null,firstMs:number|null,totalMs:number|null,
  kind:string|null,display:string|null,chars:number|null,question:string|null,askedKey:string|null,sources:Source[]|null,
  inputs:number|null,hits:number|null,outputs:number|null,price:string|null,
  step:number|null,attempt:number,start:number,closed:number|null,decision:string|null,state:string,
  amount:number,receipt:string|null,paid:number|null,conflict:number,winner:number|null,attempts:number,direct:number,
}
interface Span {
  step:number,attempt:number,start:number,closed:number|null,code:string|null,selected:boolean,
  state:string,receipt:string|null,paid:number|null,reserved:number,
  inputs:number|null,hits:number|null,outputs:number|null,price:string|null,
}
export interface Trace extends Sample {
  matter:string,owner:string,topic:number,reason:string|null,firstMs:number|null,kind:string|null,
  display:string|null,chars:number|null,question:string|null,askedKey:string|null,sources:Source[],spans:Span[],
}

// 账表是一对一按尝试关联。不要联接多行的预算事件、各层预留或恢复请求来汇总费用。
export async function readTraces(db:Db,since:number) {
  const gate = isolation(db)
  const {rows} = await sql<Row>`select r.owner_id owner,r.matter_id matter,r.topic,r.run_id run,r.mode,r.status,
    r.active_used_ms active,b.cap,
    case when json_extract(r.notes,'$[last].callId')='delivery' then
      json_unquote(json_extract(r.notes,'$[last].text')) end reason,
    d.finished_at finished,d.first_ms firstMs,d.total_ms totalMs,d.kind,d.display_hash display,
    d.display_chars chars,d.question_hash question,d.sources,
    case when s.winner=a.attempt_no and json_valid(s.result) then
      sha2(json_unquote(json_extract(s.result,'$.askedKey')),256) end askedKey,
    t.input_miss inputs,t.input_hit hits,t.output_tokens outputs,
    sha2(json_unquote(json_extract(a.model_call,'$.quote.version')),256) price,
    a.step_no step,a.attempt_no attempt,a.started_at start,a.closed_at closed,a.amount,a.settlement state,
    substring_index(a.decision,'/',1) decision,s.winner,s.attempts,s.logical_key like 'chat-direct-%' direct,
    t.paid,c.run_id is not null conflict,
    case when t.run_id is not null then sha2(json_array(t.run_id,t.step_no,t.attempt_no),256) end receipt
    from agent_run r left join trace_delivery d using(run_id)
    left join budget_bucket b on b.layer='run' and b.subject_key=r.run_id and b.payer=r.funding and b.period='all'
    left join run_attempt a on a.run_id=r.run_id
    left join run_step s on s.run_id=a.run_id and s.step_no=a.step_no
    left join attempt_receipt t on t.run_id=a.run_id and t.step_no=a.step_no and t.attempt_no=a.attempt_no
    left join attempt_conflict c on c.run_id=a.run_id and c.step_no=a.step_no and c.attempt_no=a.attempt_no
    where r.team_id='team' and json_extract(r.origin,'$.kind')='user'
      and (d.finished_at>${since} or d.run_id is null and exists (select 1 from run_attempt x
        where x.run_id=r.run_id and coalesce(x.closed_at,x.started_at)>${since}))
    order by r.run_id,a.step_no,a.attempt_no`.execute(db)
  const runs = new Map<string,Trace>()
  for (const r of rows) {
    if (gate?.sealed(r.owner,r.matter)) continue
    let turn = runs.get(r.run)
    if (!turn) {
      turn = {trace:hash(r.run),owner:hash(r.owner),matter:hash(r.matter),topic:r.topic,
        at:r.finished ?? 0,mode:r.mode,status:r.status,reason:safeCode(r.reason),kind:r.kind,
        firstMs:r.firstMs,totalMs:r.totalMs ?? r.active,display:r.display,chars:r.chars,question:r.question,
        askedKey:null,sources:r.sources ?? [],spans:[],paid:0,failures:[]}
      runs.set(r.run,turn)
    }
    const mark = (f:Failure) => { if (!turn.failures.includes(f)) turn.failures.push(f) }
    if (r.askedKey) turn.askedKey = r.askedKey
    if (!r.finished) turn.at = Math.max(turn.at,r.closed ?? r.start)
    const reason = turn.reason ?? ''
    if (r.status === 'cancelled') mark('cancelled')
    if (r.status === 'failed') mark('failed')
    if (r.kind === 'program') mark('fallback')
    if (turn.totalMs > 10_000 || reason === 'timeout') mark('slow')
    if (['permission','action_denied','purpose_denied','stale_authority'].includes(reason)) mark('permission')
    if (['invalid_citation','invalid_quote','unknown_reference','stale_reference'].includes(reason)) mark('citation')
    if (['team','user','run'].includes(reason)) mark('overrun')
    if (r.step === null) continue
    const code = safeCode(r.decision)
    turn.spans.push({step:r.step,attempt:r.attempt,start:r.start,closed:r.closed,code,selected:r.winner === r.attempt,
      state:r.state,receipt:r.receipt,paid:r.paid,reserved:r.amount,inputs:r.inputs,hits:r.hits,outputs:r.outputs,price:r.price})
    turn.paid += r.paid ?? 0
    if (r.conflict || reason === 'conflicting_provider_request_id') mark('duplicate')
    if (r.state !== 'settled' || !r.receipt) mark('pending')
    if ((r.paid ?? 0)>r.amount || r.cap !== null && turn.paid>r.cap) mark('overrun')
    if (code === 'stale') mark('permission')
    // 业务校验失败的补答会改走 chat-direct；原车道重试（网络、限流等）不算业务拒绝。
    const bodyRejected = r.step <= 5 && code === 'invalid' && (r.attempts === 2 ? r.direct :
      !['timeout','network','rate_limit','transient','length','content_filter','stream_interrupted'].includes(reason))
    if (r.attempt === 1 && (code === 'guard_reject' || bodyRejected)) mark('rejected')
  }
  return [...runs.values()].sort((a,b)=>b.at-a.at)
}

export function filter(rows:Trace[],params:URLSearchParams,now:number) {
  const matter = params.get('matter')?.trim() ?? '', failure = params.get('failure') ?? ''
  const hours = Number(params.get('hours') ?? 24)
  const since = now - ([1,6,24,72,168].includes(hours) ? hours*3_600_000 : day)
  const digest = hash(matter)
  return rows.filter(r => r.at > since && (!matter || r.matter === matter || r.matter === digest) &&
    (!failure || (failure === 'any' ? r.failures.length : r.failures.some(f => f === failure))))
}
