import { sql } from 'kysely'
import { createHash } from 'node:crypto'
import { mysqlRunStore, searchLedger } from '@prism/db'
import { digest, liveRevision, opObjectKey } from '@prism/agent-core/run-store'
import type { ChatCommit, ChatReply, ContextRow, ResolvedSource } from '@prism/agent-core'
import { checkAnswerClaims, type ClaimCheckSummary } from '../adapters/claim-check.ts'
import { currentEvidence, memoryBinding, memoryOrigins, type MemoryOrigin } from '../adapters/memory.ts'
import { readMaterial, type Provenance } from '../adapters/materials.ts'
import type { SearchView } from '../adapters/search.ts'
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
  const answers = new Map<string,ReturnType<typeof publicAnswer> & {askedKey?:string, search?:SearchView}>()
  const unavailable = new Set<string>(), external = new Set<string>()
  let searchRecords = new Map<string, {
    row: { grantVersion: number, state: string, reason: string | null, paidMicros: number, pendingMicros: number },
    sources: Provenance[],
    answer?: { runId: string, text: string, cited: { ref: string, sourceId: string }[], question?: string },
  }>()
  if (flags.retrieval) {
    try { searchRecords = await searchLedger(db).listByMatter(s.userId, s.matterId, s.topicRevision) }
    catch (err) {
      if ((err as { code?: string })?.code !== 'ER_NO_SUCH_TABLE') throw err
    }
  }
  async function resolve(e:ResolvedSource, searchCtx?: { sources: Provenance[], revoked: boolean }):Promise<ResolvedSource|undefined> {
    if (e.kind === 'memory') return flags.memory ? currentEvidence(memory,e) : undefined
    if (e.kind === 'temporary') {
      if (!flags.retrieval || !searchCtx || !e.originId) return
      const meta = searchCtx.sources.find(x => x.id === e.originId)
      if (!meta) return
      return searchCtx.revoked ? { ...e, quote: '' } : e
    }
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
    if (messages.get(requestId)?.version !== 1) continue
    const searchRec = searchRecords.get(requestId)
    // 带临时网页来源的回答在 run_step.result 中为摘要散列；从 search_answer + search_source 元数据重建（不含网页正文/摘要）。
    if (!result?.startsWith('{')) {
      if (!flags.retrieval || !searchRec?.answer || searchRec.answer.runId !== runId) continue
      external.add(runId)
      const searchRevoked = searchRec.row.state === 'revoked' || searchRec.row.grantVersion !== grant
      const displaySources = searchRevoked
        ? searchRec.sources.map(src => ({ ...src, url: '', expiresAt: 0, revoked: true as const }))
        : searchRec.sources
      const byId = new Map(displaySources.map(src => [src.id, src]))
      const citations = searchRec.answer.cited
        .map(({ ref, sourceId }) => {
          const meta = byId.get(sourceId)
          if (!meta) return undefined
          return {
            ref, kind: 'source' as const, messageId: sourceId, version: 1, start: 0, end: 0, quote: '',
            allowed: (!searchRevoked) as unknown as true, local: false, origin: meta,
          }
        })
        .filter((x): x is NonNullable<typeof x> => !!x)
      const searchView: SearchView = {
        requestId,
        state: searchRevoked ? 'revoked' : searchRec.row.state as SearchView['state'],
        ...(searchRevoked ? { reason: 'revoked' as const } : searchRec.row.reason ? { reason: searchRec.row.reason as SearchView['reason'] } : {}),
        queries: [...new Set(searchRec.sources.map(src => src.query))],
        sources: displaySources,
        paidMicros: searchRec.row.paidMicros,
        pendingMicros: searchRec.row.pendingMicros,
        gaps: searchRevoked
          ? ['联网授权已撤回，网页出处已失效。']
          : searchRec.row.state === 'empty'
            ? ['联网搜索没有找到可用来源，回答不含网页引用。']
            : [],
      }
      answers.set(requestId, {
        requestId, runId, source: 'model',
        reply: { name: 'answer', args: { text: searchRec.answer.text, cites: citations.map(c => c.ref) } },
        question: searchRec.answer.question,
        citations,
        search: searchView,
      })
      continue
    }
    const c = JSON.parse(result) as ChatCommit
    const nonTempExternal = (c.external ?? []).filter(e => e.kind !== 'temporary')
    if (c.bodyAttempt?.runId !== runId || nonTempExternal.length && grantVersion !== grant) continue
    if (c.external?.length) external.add(runId)
    const end = c.update.actions.at(-1)
    if (!end || end.kind !== 'answer' && end.kind !== 'request_permission') continue
    const searchRevoked = !!searchRec && (searchRec.row.state === 'revoked' || searchRec.row.grantVersion !== grant)
    const searchCtx = searchRec ? { sources: searchRec.sources, revoked: searchRevoked } : undefined
    const citations:ResolvedSource[] = []
    for (const e of [...c.resolvedSources,...c.external ?? []]) {
      const live = await resolve(e, searchCtx)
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
    const baseAnswer = publicAnswer(requestId,runId,{source:'model',reply,citations,question:c.question},{origins,claimCheck})
    if (searchRec) {
      const displaySources = searchRevoked
        ? searchRec.sources.map(src => ({ ...src, url: '', expiresAt: 0, revoked: true as const }))
        : searchRec.sources
      const byId = new Map(displaySources.map(src => [src.id, src]))
      baseAnswer.citations = baseAnswer.citations.map(cit => {
        const meta = byId.get(cit.messageId)
        if (!meta) return cit
        return searchRevoked
          ? { ...cit, allowed: false as unknown as true, quote: '', origin: meta }
          : { ...cit, origin: meta }
      })
      const searchView: SearchView = {
        requestId,
        state: searchRevoked ? 'revoked' : searchRec.row.state as SearchView['state'],
        ...(searchRevoked ? { reason: 'revoked' as const } : searchRec.row.reason ? { reason: searchRec.row.reason as SearchView['reason'] } : {}),
        queries: [...new Set(searchRec.sources.map(src => src.query))],
        sources: displaySources,
        paidMicros: searchRec.row.paidMicros,
        pendingMicros: searchRec.row.pendingMicros,
        gaps: searchRevoked
          ? ['联网授权已撤回，网页出处已失效。']
          : searchRec.row.state === 'empty'
            ? ['联网搜索没有找到可用来源，回答不含网页引用。']
            : [],
      }
      answers.set(requestId,{...baseAnswer,search:searchView,askedKey:c.askedKey})
    } else {
      answers.set(requestId,{...baseAnswer,askedKey:c.askedKey})
    }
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
