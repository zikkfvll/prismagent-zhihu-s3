import { sql } from 'kysely'
import { createHash } from 'node:crypto'
import { mysqlRunStore } from '@prism/db'
import { digest, liveRevision, opObjectKey } from '@prism/agent-core/run-store'
import type { ChatCommit, ChatReply, ContextRow, ResolvedSource } from '@prism/agent-core'
import { checkAnswerClaims, type ClaimCheckSummary } from '../adapters/claim-check.ts'
import { currentEvidence, memoryBinding, memoryOrigins, type MemoryOrigin } from '../adapters/memory.ts'
import { readMaterial } from '../adapters/materials.ts'
import { grantVersion, read } from './store.ts'
import type { Context, Features } from './types.ts'

type Matter = Awaited<ReturnType<typeof read>>
export function publicAnswer(
  requestId:string,
  runId:string,
  r:ChatReply,
  extra?:{ origins?:ReadonlyMap<string,MemoryOrigin>, claimCheck?:boolean },
) {
  const citations = (r.citations ?? []).map(e => {
    const origin = e.kind === 'memory' ? extra?.origins?.get(e.id) : undefined
    return {
      ref:e.objectKey ?? e.id, kind:e.kind === 'temporary' ? 'source' : e.kind ?? 'message',
      messageId:e.originId ?? e.id,version:e.sourceVersion ?? e.version,start:e.start,end:e.end,quote:e.quote,
      allowed:true,local:e.kind === 'temporary' ? false : e.local ?? true,
      ...(origin && { sourceMatterId: origin.matterId, sourceTopic: origin.topic }),
    }
  })
  const claimCheck: ClaimCheckSummary | undefined = extra?.claimCheck && r.reply.name === 'answer'
    ? checkAnswerClaims(r.reply.args.text, r.citations ?? [])
    : undefined
  return {requestId,runId,source:r.source,reply:r.reply,question:r.question,citations,...(claimCheck && { claimCheck })}
}

export async function history(ctx:Context, matter:Matter, flags:Features, claimCheck = false) {
  const {db,scope:s,session} = ctx
  const {rows} = await sql<{runId:string,requestId:string,result:string,grantVersion:number}>`
    select r.run_id runId,q.request_id requestId,p.result,r.grant_version grantVersion
    from agent_run r join run_step p on p.run_id=r.run_id and p.step_no=r.step_no-1
    join run_request q on q.run_id=r.run_id and q.owner_id=r.owner_id
    where r.owner_id=${s.userId} and r.matter_id=${s.matterId} and r.topic=${s.topicRevision}
      and r.team_id='team' and r.mode='chat' and r.status='done' and left(q.request_id,8)<>'__prism_'
      and p.winner is not null order by r.expected_matter_version`.execute(db)
  const memory = memoryBinding(db,session,s,matter.messages.at(-1)?.id ?? 'none')
  const grant = await grantVersion(db,s)
  const messages = new Map(matter.messages.map(m => [m.id,m]))
  const answers = new Map<string,ReturnType<typeof publicAnswer> & {askedKey?:string}>()
  const unavailable = new Set<string>(), external = new Set<string>()
  async function resolve(e:ResolvedSource):Promise<ResolvedSource|undefined> {
    if (e.kind === 'memory') return flags.memory ? currentEvidence(memory,e) : undefined
    if (e.kind === 'source' && flags.retrieval && e.originId) {
      const text = await readMaterial(db,s,e.originId,e.version)
      if (text && createHash('sha256').update(text).digest('hex') === e.hash) return {...e,quote:text.slice(e.start,e.end)}
      return
    }
    if (!e.kind && e.objectKey) {
      const {rows} = await sql<{revision:number,id?:string,version:number,start:number,end:number,quote:string}>`
        select v.revision,x.message_id id,x.source_version version,x.start_offset as start,x.end_offset as end,x.quote
        from ledger_revision v left join op_source x using(run_id,step_no,op_no)
        where v.owner_id=${s.userId} and v.matter_id=${s.matterId} and v.topic=${s.topicRevision}
          and v.object_key=${e.objectKey} order by v.revision desc`.execute(db)
      const live = liveRevision(e.objectKey,rows.map(({revision,id,...src})=>({
        revision,source:id ? {id,...src} : undefined,
      })),messages)
      if (!live || digest(live) !== digest(e)) return
    }
    const m = messages.get(e.id)
    if (!e.kind && m && m.version === e.version && m.text.slice(e.start,e.end) === e.quote) return e
  }
  for (const {runId,requestId,result,grantVersion} of rows) {
    if (!result?.startsWith('{') || messages.get(requestId)?.version !== 1) continue
    const c = JSON.parse(result) as ChatCommit
    if (c.bodyAttempt?.runId !== runId || c.external?.length && grantVersion !== grant) continue
    if (c.external?.length) external.add(runId)
    const end = c.update.actions.at(-1)
    if (!end || end.kind !== 'answer' && end.kind !== 'request_permission') continue
    const citations:ResolvedSource[] = []
    for (const e of [...c.resolvedSources,...c.external ?? []]) {
      const live = await resolve(e)
      if (!live) { unavailable.add(runId); break }
      if (citations.length < c.resolvedSources.length) citations.push(live)
    }
    if (unavailable.has(runId)) continue
    const reply = {name:end.kind,args:end.payload} as ChatReply['reply']
    if (reply.name === 'request_permission' && (
      !flags.taskMode && reply.args.purpose === 'start_task' ||
      !flags.retrieval && reply.args.purpose === 'search' ||
      !flags.memory && reply.args.purpose === 'use_memory'
    )) continue
    if (!flags.taskMode && reply.name === 'answer' && reply.args.next) {
      reply.args.next = reply.args.next.filter(n => n.command !== 'start_task')
    }
    const origins = flags.memory && citations.some(x => x.kind === 'memory')
      ? await memoryOrigins(memory, citations)
      : undefined
    answers.set(requestId,{...publicAnswer(requestId,runId,{source:'model',reply,citations,question:c.question},{origins,claimCheck}),askedKey:c.askedKey})
  }
  const dialogue:ContextRow[] = []
  for (const message of matter.messages) {
    dialogue.push({...message,scope:s,kind:'message',role:'user'})
    const answer = answers.get(message.id)
    // 跨轮只重放纯对话。获准的材料与记忆每轮重新读取，避免派生答案绕过本轮忽略或撤权。
    if (answer?.reply.name === 'answer' && !external.has(answer.runId)) dialogue.push({scope:s,id:'reply:'+answer.runId,version:1,kind:'message',
      role:'assistant',text:answer.reply.args.text,askedKey:answer.askedKey})
  }
  return {answers:[...answers.values()].map(({askedKey:_,...answer}) => answer), dialogue}
}

export async function boundaries({db,session,scope}:Context,matter:Matter) {
  const entries = await mysqlRunStore(db,session).chatHistory(scope)
  const rows = new Map<string,{targetObjectKey:string,targetRevision:number,action:string,quote:string}>()
  const revisions = new Map<string,number>()
  for (const {ops} of entries) for (const op of ops) {
    if (op.effects[0].mode !== 'direct' || !['record_correction','record_refusal','reopen_refusal','revoke_ledger'].includes(op.op)) continue
    const key = opObjectKey('',101,0,op), revision = (revisions.get(key) ?? 0)+1
    revisions.set(key,revision)
    const src = op.source
    if (!src || !matter.messages.some(m => m.id === src.id && m.version === src.version)) { rows.delete(key); continue }
    rows.set(key,{targetObjectKey:key,targetRevision:revision,action:op.op === 'reopen_refusal' ? 'relock' : 'withdraw',quote:src.quote})
  }
  return [...rows.values()]
}
