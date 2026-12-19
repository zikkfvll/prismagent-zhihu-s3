import { randomUUID } from 'node:crypto'
import { sql } from 'kysely'
import { costMicroCny, limitsFor, sameScope, sweepTasks, taskVersionPin, type RunProfile, type RunRecord, type Scope } from '@prism/agent-core'
import { identifier } from '@prism/agent-core/run-store'
import { DataError, mysqlRunStore, searchLedger, type Db, type Session } from '@prism/db'
import { denied } from '@prism/memory'
import { eraseExternal, invalidateMemory, memoryBinding, memoryCommand, recallMemory, type MemoryCommand, type Selection } from '../adapters/memory.ts'
import { listMaterials, readMaterial, revokedMaterials, materialCommand, type MaterialCommand, type Original } from '../adapters/materials.ts'
import { decodeMaterialInput } from '../adapters/material-file.ts'
import { liveQuote } from '../adapters/live-model.ts'
import type { SearchView } from '../adapters/search.ts'
import { maxActiveChats } from '../config.ts'
import { claimNewMatter, isPersonalMatter, modelCredential, metered } from '../model-access.ts'
import { boundaries, history } from './history.ts'
import { projectLedger } from './ledger.ts'
import { basicLimits } from './limits.ts'
import { runtime, inputFor, quote, taskView } from './runtime.ts'
import { acknowledge, advanceGrant, authorize, grantVersion, internal, key, read, receipt, requestDigest, runFor, target, text, userId, writeMessage } from './store.ts'
import { fail, features, type ApiOptions, type Command, type CommandContext, type Context, type Event } from './types.ts'

const cancels = ['chat_cancel','task_cancel']
const tasks = ['task_start','task_resume','task_migrate']
const materials = ['material_add','material_revoke','material_delete']
const memories = ['memory_grant','memory_save','memory_correct','memory_delete']
const transaction = (db:Db) => db.transaction().setIsolationLevel('read committed')
function taskConfig(c:Command, live = false) {
  const profile = {mode:'task',tier:c.tier,funding:c.funding} as Extract<RunProfile,{mode:'task'}>
  const limit = c.approvedCostLimit as number
  const currentQuote = live ? liveQuote() : quote
  if (!Number.isSafeInteger(limit) || limit > limitsFor(profile).costMicroCny ||
    limit < costMicroCny(currentQuote,{inputHitTokens:0,inputMissTokens:8000,outputTokens:4000}) ||
    !Array.isArray(c.plan) || !c.plan.length || c.plan.length > 50) fail(400,'invalid')
  return {profile,limit,plan:c.plan.map(step => text(step,300))}
}
function validate(c:Command, flags:ReturnType<typeof features>, live = false) {
  const {kind} = c
  if (cancels.includes(kind) || kind.startsWith('decision_')) return
  if (tasks.includes(kind)) {
    if (!flags.taskMode) fail(503,'disabled')
    if (!c.expectedVersion) fail(400,'invalid')
    if (kind !== 'task_resume') taskConfig(c,live)
  } else if (memories.includes(kind)) {
    if (!flags.memory && kind !== 'memory_delete') fail(503,'disabled')
    if (!c.expectedVersion) fail(400,'invalid')
  } else if (materials.includes(kind)) {
    if (!flags.retrieval && kind === 'material_add') fail(503,'disabled')
    if (kind === 'material_add') decodeMaterialInput({ text: c.text, filename: c.filename, contentBase64: c.contentBase64 })
    else identifier(c.id as string)
  } else if (kind === 'chat') {
    text(c.text)
    if (c.ignoreMemory !== undefined && typeof c.ignoreMemory !== 'boolean') fail(400,'invalid')
    if (c.memoryIds !== undefined) {
      if (!flags.memory) fail(503,'disabled')
      if (c.ignoreMemory || !Array.isArray(c.memoryIds) || !c.memoryIds.length || c.memoryIds.length > 3 ||
        !c.memoryIds.every(id => typeof id === 'string')) fail(400,'invalid')
    }
    if (c.searchApproval !== undefined && !flags.retrieval) fail(503,'disabled')
  } else if (!['edit','revoke_ledger','search_revoke'].includes(kind)) fail(400,'invalid')
}

export function commands(db:Db,env:NodeJS.ProcessEnv,options:ApiOptions,emit:(ctx:Context,e:Event)=>void) {
  const basic = basicLimits(maxActiveChats(env)), {safety} = options
  const reserve = safety?.reserve ?? basic.reserve
  const engine = runtime(env,options,reserve)
  const active = new Map<string,{ctx:Context,controller:AbortController}>()
  // 批准后、运行建立前正在联网搜索的请求。可按请求号取消，撤权时随 active 一并中止。
  const searching = new Map<string,AbortController>()
  const inflight = new Map<string,{hash:string,promise:Promise<unknown>,controller:AbortController}>()
  let recovering:Promise<void>|undefined, closing = false
  function refresh(scope:Scope,session:Session) {
    emit({db,scope,session},{type:'refresh',reason:'security_abort'})
  }
  function abort(scope:Scope,session?:Session) {
    options.abort?.(scope)
    if (session) refresh(scope,session)
    for (const {ctx,controller} of active.values()) if (sameScope(ctx.scope,scope)) controller.abort('security_abort')
  }
  function flush(ctx:Context,turn:string) {
    return memoryBinding(db,ctx.session,ctx.scope,turn,invalidateMemory(db,ctx.session,s=>abort(s,ctx.session))).flush()
  }
  async function snapshot(ctx:Context) {
    const {session,scope} = ctx, flags = features(env)
    const apply = async (tx:Db) => {
      await userId(tx,session,true)
      const local = {...ctx,db:tx}
      const matter = await read(local)
      if (scope.topicRevision !== matter.topic) throw new DataError('conflict')
      const {answers,dialogue} = await history(local,matter,flags,env.FEATURE_CLAIM_CHECK === 'true')
      const {ledger,progress} = await projectLedger(local,matter,dialogue)
      const memory = memoryBinding(tx,session,scope,matter.messages.at(-1)?.id ?? 'none')
      const {rights,consentVersion} = flags.memory ? await memory.context() : {rights:denied,consentVersion:0}
      const memories = []
      for (const f of flags.memory ? await memory.manage() : []) if (await memory.current(f)) {
        const {owner:_,domain:__,purpose:___,...safe} = f
        memories.push(safe)
      }
      const ids = new Set(memories.map(f=>f.id))
      for (const f of memories) f.conflicts = f.conflicts.filter(id=>ids.has(id))
      const {rows} = await sql<{id:string}>`select run_id as id from agent_run where ${target(scope)}
        and team_id='team' and mode='task' order by active_since desc,run_id`.execute(tx)
      const tasks = []
      for (const {id} of rows) {
        try { tasks.push(await engine.inspect(local,id)) }
        catch (err) { if (!(err instanceof DataError && err.code === 'not_found')) throw err }
      }
      return {matterId:matter.matterId,topic:matter.topic,version:matter.version,messages:matter.messages,answers,
        ledger,progress,
        extensions:await options.snapshot?.(local),boundaries:await boundaries(local,matter),features:flags,memories,rights,consentVersion,
        materials:flags.retrieval ? await listMaterials(tx,scope) : [],tasks,
        revokedMaterials:flags.retrieval ? await revokedMaterials(tx,scope) : [],
        activeTask:tasks.find(t=>['running','paused','migration_required'].includes(t.status)) ?? null}
    }
    return ctx.db.isTransaction ? apply(ctx.db) : transaction(ctx.db).execute(apply)
  }

  async function cancel(ctx:CommandContext) {
    const {scope,session,command:c} = ctx
    const waiting = c.kind === 'chat_cancel' && typeof c.targetRequestId === 'string'
      ? searching.get(scope.userId+'/'+c.targetRequestId) : undefined
    if (waiting) {
      waiting.abort('cancelled')
      return {requestId:c.requestId,source:'cancelled',target:c.targetRequestId}
    }
    const runId = await runFor(ctx)
    const run = await transaction(db).execute(async tx => {
      await authorize(tx,ctx,false,true)
      const runs = mysqlRunStore(tx,session)
      const current = await runs.get(scope,runId)
      if (options.ownsTask?.(current) || current.budget.profile.mode !== (c.kind === 'chat_cancel' ? 'chat' : 'task')) throw new DataError('not_found')
      const ended = await runs.cancel({scope,runId,expectedVersion:current.version})
      await acknowledge(tx,ctx,runId)
      return ended
    })
    active.get(runId)?.controller.abort('cancelled')
    if (c.kind === 'chat_cancel') return {runId,requestId:c.requestId,source:'cancelled'}
    const task = taskView(run)
    ctx.publish({type:'task_cancelled',task,runId,requestId:c.requestId})
    return task
  }
  async function manual(ctx:CommandContext) {
    const {command:c,scope,session} = ctx
    if (materials.includes(c.kind)) {
      const opening = c.kind === 'material_add' && c.expectedVersion === 0
      await transaction(db).execute(tx=>authorize(tx,ctx,opening))
      const result = await materialCommand(db,scope,c as unknown as MaterialCommand,async tx => {
        const prior = await authorize(tx,ctx,opening)
        if (!prior) {
          if (metered(env)) await claimNewMatter(tx,scope.userId,env,scope.matterId)
          await tx.insertInto('matter').values({...key(scope),version:0}).execute()
        }
        if (c.kind !== 'material_add' || !await grantVersion(tx,scope)) await advanceGrant({...ctx,db:tx})
        if (c.kind !== 'material_add') await eraseExternal(tx,scope,'source')
        await acknowledge(tx,ctx)
      })
      if (c.kind !== 'material_add') abort(scope,session)
      return result
    }
    const result = await transaction(db).execute(async tx => {
      await authorize(tx,ctx)
      const local = {...ctx,db:tx}
      if (memories.includes(c.kind)) {
        const turn = (await read(local)).messages.at(-1)?.id ?? 'none'
        const change = await memoryCommand(memoryBinding(tx,session,scope,turn),c as unknown as MemoryCommand)
        await acknowledge(tx,ctx)
        return {change,turn}
      }
      if (c.kind === 'edit') {
        await writeMessage(tx,ctx)
        await advanceGrant(local)
        // 未标 cites 的转述也可能依赖旧文。原文所在轮及之后已生成的答复一并失效。
        await sql`update agent_run r join run_step p on r.run_id=p.run_id
          join matter_message m using(owner_id,matter_id,topic)
          set p.result=sha2(p.result,256) where r.owner_id=${scope.userId} and r.matter_id=${scope.matterId}
            and r.topic=${scope.topicRevision} and r.team_id='team' and r.mode='chat' and r.status='done'
            and r.expected_matter_version>=m.position and m.message_id=${c.messageId} and m.version=${c.sourceVersion}
            and p.step_no=r.step_no-1 and p.logical_key not in ('chat-side','revoke-1') and p.winner is not null`.execute(tx)
      } else if (c.kind === 'search_revoke') {
        // 撤回联网搜索授权：推进授权版本，带网页来源的回答随之失效；在途请求作废并停止派发。
        await advanceGrant(local)
        await searchLedger(tx).revokeRunning(scope.userId,scope.matterId,scope.topicRevision)
      } else {
        if (c.action !== 'withdraw' && c.action !== 'relock') fail(400,'invalid')
        await mysqlRunStore(tx,session).revokeLedger({scope,requestId:internal('revoke',c.requestId),expectedMatterVersion:c.expectedVersion,
          targetObjectKey:identifier(c.targetObjectKey as string),targetRevision:c.targetRevision as number,action:c.action})
      }
      return {change:await acknowledge(tx,ctx)}
    })
    if (result.turn) await flush(ctx,result.turn)
    else {
      abort(scope,session)
      if (c.kind === 'edit') {
        const peers = await db.selectFrom('matter').select(['matter_id','topic']).where('owner_id','=',scope.userId)
          .where('matter_id','!=',scope.matterId).execute()
        for (const p of peers) refresh({...scope,matterId:p.matter_id,topicRevision:p.topic},session)
      }
    }
    return result.change
  }
  async function launch(ctx:CommandContext,controller:AbortController) {
    const {scope,session,command:c,signal} = ctx
    const chat = c.kind === 'chat'
    const oldId = c.kind === 'task_resume' || c.kind === 'task_migrate' ? identifier(c.runId as string) : undefined
    const previous = oldId && await engine.inspect(ctx,oldId)
    if (previous) {
      if (previous.runVersion !== c.runVersion) throw new DataError('conflict')
      if (c.kind === 'task_resume' && previous.status === 'migration_required') {
        ctx.publish({type:'task_migration_required',runId:oldId,requestId:c.requestId,task:previous})
        throw Object.assign(new Error('migration_required'),{statusCode:409,task:previous})
      }
      if (previous.status !== (c.kind === 'task_resume' ? 'paused' : 'migration_required')) throw new DataError('conflict')
    }
    const selected:Selection|undefined = c.memoryIds === undefined ? undefined :
      {memoryIds:c.memoryIds as string[],expectedConsentVersion:c.expectedConsentVersion as number}
    let permission:unknown
    // 批准联网搜索：先核对批准确实对应上一轮的搜索请求，再外发。搜索发生在建运行之前，
    // 不占对话自己的 20 秒；取消和撤权都能中止它，中止后不建运行、不写用户消息。
    let fetched:{originals:Original[],search?:SearchView}|undefined
    if (chat && c.searchApproval !== undefined && options.originals) {
      const approved = await transaction(db).execute(async tx => {
        await userId(tx,session,true)
        const local = {...ctx,db:tx}, matter = await read(local)
        if (matter.topic !== scope.topicRevision || matter.version !== c.expectedVersion) throw new DataError('conflict')
        const prior = (await history(local,matter,features(env))).answers.at(-1)
        if (!prior || prior.requestId !== matter.messages.at(-1)?.id || prior.runId !== c.searchApproval ||
          prior.reply.name !== 'request_permission' || prior.reply.args.purpose !== 'search') fail(403,'permission')
        return prior.reply.args
      })
      const waiting = scope.userId+'/'+c.requestId, token = 'search:'+c.requestId
      searching.set(waiting,controller)
      active.set(token,{ctx,controller})
      try {
        const out = await options.originals({db,scope,session,permission:approved,signal,requestId:c.requestId,
          permissionRunId:c.searchApproval as string,publish:ctx.publish,check:()=>safety?.check?.(db,scope) ?? Promise.resolve()})
        fetched = Array.isArray(out) ? {originals:out} : out
      } finally { searching.delete(waiting); active.delete(token) }
      if (signal.aborted) {
        const stale = signal.reason === 'security_abort' || fetched?.search?.state === 'revoked'
        return {requestId:c.requestId,source:stale ? 'stale' : 'cancelled',...fetched?.search && {search:fetched.search}}
      }
    }
    const run = await transaction(db).execute(async tx => {
      const existing = await authorize(tx,ctx,chat)
      const requiresPersonal = metered(env) && (existing
        ? await isPersonalMatter(tx,scope.userId,scope.matterId)
        : await claimNewMatter(tx,scope.userId,env,scope.matterId))
      if (requiresPersonal && !await modelCredential(tx,scope.userId,env))
        throw Object.assign(new Error('personal_api_required'),{statusCode:422})
      const runs = mysqlRunStore(tx,session), local = {...ctx,db:tx}
      let ready:RunRecord
      if (oldId && c.kind === 'task_resume') {
        const key = {scope,runId:oldId,expectedVersion:c.runVersion as number}
        const before = await runs.get(scope,oldId)
        if (!before.pause || before.version !== key.expectedVersion || options.ownsTask?.(before)) throw new DataError('conflict')
        const asks = before.pause.action === 'ask_user'
        if (asks) await writeMessage(tx,ctx)
        else if (c.approved !== true) fail(403,'permission')
        ready = await runs.resume(key,internal('resume',c.requestId),randomUUID(),15_000,asks ? c.requestId : undefined)
      } else {
        if (oldId) await runs.cancel({scope,runId:oldId,expectedVersion:c.runVersion as number})
        let matterVersion = c.expectedVersion
        if (chat) {
          if (selected || c.searchApproval !== undefined) {
            const matter = await read(local), turn = matter.messages.at(-1)?.id
            if (!turn) throw new DataError('conflict')
            if (selected) await recallMemory(memoryBinding(tx,session,scope,turn),scope,c.text as string,selected)
            if (c.searchApproval !== undefined) {
              const prior = (await history(local,matter,features(env))).answers.at(-1)
              if (!options.originals || !prior || prior.requestId !== turn || prior.runId !== c.searchApproval ||
                prior.reply.name !== 'request_permission' || prior.reply.args.purpose !== 'search') fail(403,'permission')
              permission = prior.reply.args
            }
          }
          matterVersion = (await writeMessage(tx,ctx)).version
          if (!await grantVersion(tx,scope)) await advanceGrant(local)
        }
        const liveMode = (env.MODEL_MODE ?? 'fake') === 'live'
        const task = chat ? undefined : taskConfig(c,liveMode)
        const profile:RunProfile = task ? (requiresPersonal ? {...task.profile,funding:'personal'} : task.profile)
          : {mode:'chat',funding:requiresPersonal ? 'personal' : 'team'}
        const currentQuote = liveMode ? liveQuote() : quote
        const created = await runs.create({scope,matterVersion,origin:{kind:'user',requestId:internal('create',c.requestId)},
          profile,plan:task?.plan ?? [],
          taskPin:task && taskVersionPin(inputFor('',liveMode,profile.funding === 'personal' ? scope.userId : undefined),task.profile,currentQuote.version,task.limit)})
        ready = await runs.claim({scope,runId:created.runId,expectedVersion:created.version},randomUUID(),chat ? 21_000 : 15_000)
      }
      await acknowledge(tx,ctx,ready.runId)
      return ready
    })
    active.set(run.runId,{ctx,controller})
    try {
      const originals = permission ? fetched?.originals : undefined
      const answer = await engine.execute({...ctx,run,requestId:c.requestId},chat?'chat':'task',{selected,ignoreMemory:c.ignoreMemory === true,originals})
      return fetched?.search && answer && typeof answer === 'object' ? {...answer,search:fetched.search} : answer
    } catch (err) {
      await engine.closeOwned(ctx,run.runId,run.lease?.owner)
      throw err
    } finally { active.delete(run.runId) }
  }

  async function prior(ctx:CommandContext) {
    const {command:c}=ctx
    if (c.kind.startsWith('decision_')) return options.replay?.(ctx)
    const old=await receipt(ctx)
    if (!old) return
    if (c.kind === 'material_add') {
      const item = (await listMaterials(db, ctx.scope)).find(m => m.id === c.requestId)
      return item?.filename ? item : {id:c.requestId,version:item?.version ?? 1}
    }
    if (materials.includes(c.kind)) return {id:c.id}
    if (c.kind === 'chat_cancel') return {requestId:c.requestId,runId:old.runId,source:'cancelled'}
    if (old.runId && c.kind.startsWith('task_')) return engine.inspect(ctx,old.runId)
    const runId = old.runId
    if (runId && c.kind === 'chat') {
      return transaction(db).execute(async tx=>{
        await userId(tx,ctx.session,true)
        const local = {...ctx,db:tx}, matter = await read(local)
        if (matter.topic !== ctx.scope.topicRevision) throw new DataError('conflict')
        const {answers} = await history(local,matter,features(env),env.FEATURE_CLAIM_CHECK === 'true')
        const answer = answers.find(a=>a.runId === runId)
        if (answer) return answer
        // 本轮已结束却没有可交付的回复（中断、超时或进程重启）。原话已保存，需用新请求号重新发送。
        const {status} = await mysqlRunStore(tx,ctx.session).get(ctx.scope,runId)
        return {requestId:c.requestId,runId,source:status === 'failed' ? 'interrupted' : 'stale'}
      })
    }
    return {requestId:c.requestId,version:old.version,replayed:true}
  }
  async function dispatch(ctx:CommandContext,controller:AbortController) {
    const old=await prior(ctx)
    if (old!==undefined) return old
    const {command:c}=ctx
    const liveMode = (env.MODEL_MODE ?? 'fake') === 'live'
    validate(c,features(env),liveMode)
    const release = await (safety?.beforeCommand ?? basic.beforeCommand)(ctx)
    try {
      validate(c,features(env),liveMode)
      if (c.kind.startsWith('decision_')) return options.command ? await options.command(ctx) : fail(404,'not_found')
      if (cancels.includes(c.kind)) return await cancel(ctx)
      if (c.kind === 'chat' || tasks.includes(c.kind)) return await launch(ctx,controller)
      return await manual(ctx)
    } finally { release?.() }
  }
  function submit(ctx:Context,request:CommandContext['request'],command:Command) {
    const controller = new AbortController()
    const input:CommandContext = {...ctx,request,command,reserve,signal:controller.signal,publish:e=>emit(ctx,e)}
    const key = ctx.scope.userId+'/'+command.requestId, hash = ctx.scope.topicRevision+'/'+requestDigest(input)
    const pending = inflight.get(key)
    if (pending) {
      if (pending.hash !== hash) fail(409,'conflict')
      // 临时网站内容只随第一次响应交付。同号并发重试也只能回读持久回执。
      // 跨进程取消可能已把回执定稿，此时不必等本进程原执行者收尾。
      if (command.kind==='decision_run') return (async()=>{
        const old = await prior(input) as {status?:string}|undefined
        if (old && old.status !== 'running') return old
        await pending.promise
        return await prior(input) ?? fail(409,'conflict')
      })()
      if (command.kind==='chat' && command.searchApproval!==undefined)
        return pending.promise.then(async()=>await prior(input) ?? fail(409,'conflict'))
      return pending.promise
    }
    const promise = dispatch(input,controller).finally(()=>{inflight.delete(key)})
    inflight.set(key,{hash,promise,controller})
    return promise
  }
  const controlled = (e:unknown) => e instanceof Error &&
    ['conflict','permission','not_found','unauthenticated','rate_limited','read_only'].includes(e.message)
  async function sweep(background=false,boot=false) {
    await safety?.sweep?.(db)
    const flags = features(env)
    const ready:{ctx:Context,runId:string,expectedVersion:number}[] = []
    const memory = flags.memory ? sql`or exists(select 1 from memory_outbox o where o.owner_id=m.owner_id)` : sql``
    const {rows} = await sql<{tokenHash:string,userId:string,matterId:string,topicRevision:number}>`
      select s.token_hash tokenHash,m.owner_id userId,m.matter_id matterId,m.topic topicRevision
      from matter m join guest_session s using(owner_id) where exists(select 1 from agent_run r
        where r.owner_id=m.owner_id and r.matter_id=m.matter_id and r.team_id='team'
        and (r.status in ('running','paused') or exists(select 1 from run_attempt a where a.run_id=r.run_id and a.settlement='started')))
      ${memory}`.execute(db)
    for (const {tokenHash,...scope} of rows) {
      const session = {tokenHash}, ctx = {db,session,scope}
      try {
        await safety?.check?.(db,scope)
        if (flags.memory) await flush(ctx,'sweep')
        const runs = mysqlRunStore(db,session)
        // 一个数据库只由一个 API 进程服务。启动时本进程尚无执行者，仍在运行的对话都随上一进程中断。
        // 对话不续跑：立即收回租约并按缺票对账，已派发的一笔记为待核，不重发、不重复扣费。
        if (boot) for (const {runId,version} of (await sql<{runId:string,version:number}>`select run_id runId,version
          from agent_run where owner_id=${scope.userId} and matter_id=${scope.matterId} and topic=${scope.topicRevision}
          and team_id='team' and mode='chat' and status='running'`.execute(db)).rows) {
          try { await runs.expire({scope,runId,expectedVersion:version},'orphaned_chat') }
          catch (e) { if (!controlled(e) && !(e instanceof Error && e.message === 'expired')) throw e }
        }
        for (const {target,state} of await sweepTasks(runs,scope)) {
          if (state !== 'ready' || !features(env).taskMode && !options.recoverTask || active.has(target.runId)) continue
          ready.push({ctx,runId:target.runId,expectedVersion:target.expectedVersion})
        }
      } catch (e) { if (!controlled(e)) throw e }
    }
    await options.sweep?.(db)
    if (recovering || !ready.length) return recovering
    // 启动先收回失效租约、补结账，再让可继续任务在后台顺序领取。等待模型时可读、可取消。
    recovering = (async ()=>{
      for (const {ctx,runId,expectedVersion} of ready) {
        const {scope,session} = ctx
        if (closing || active.has(runId)) continue
        try {
          await safety?.check?.(db,scope)
          const run = await mysqlRunStore(db,session).get(scope,runId)
          if (run.status !== 'running' || run.version!==expectedVersion || run.origin.kind !== 'user') continue
          const extension = options.ownsTask?.(run)
          if (extension ? !options.recoverTask : !features(env).taskMode) continue
          const origin = run.origin.requestId
          const {rows} = await sql<{id:string}>`select request_id id from run_request where owner_id=${scope.userId}
            and run_id=${runId} and left(request_id,8)<>'__prism_'`.execute(db)
          const requestId = rows.find(r=>internal('create',r.id)===origin)?.id ?? rows[0]?.id ?? runId
          if (closing || active.has(runId)) continue
          const controller = new AbortController()
          active.set(runId,{ctx,controller})
          try {
            const worker = {...ctx,signal:controller.signal,publish:(e:Event)=>emit(ctx,e)}
            if (extension) await options.recoverTask!({...worker,reserve},run)
            else await engine.execute({...worker,run,requestId},'recover')
          } finally { active.delete(runId) }
        } catch (e) { if (!controlled(e)) throw e }
      }
    })().finally(()=>{recovering=undefined})
    if (background) void recovering.catch(()=>console.error('任务恢复中断，下次扫描重试'))
    else await recovering
  }
  async function material(ctx:Context, materialId:string, requestedVersion?:number) {
    if (!features(env).retrieval) fail(404,'not_found')
    identifier(materialId)
    return transaction(ctx.db).execute(async tx => {
      await userId(tx,ctx.session,true)
      const list = await listMaterials(tx,ctx.scope)
      const entry = list.find(m => m.id === materialId && (requestedVersion === undefined || m.version === requestedVersion))
      if (!entry) fail(404,'not_found')
      const content = await readMaterial(tx,ctx.scope,entry.id,entry.version)
      if (content === null) fail(404,'not_found')
      return {id:entry.id,version:entry.version,text:content}
    })
  }
  return {snapshot,inspect:engine.inspect,material,submit,sweep,abort,newSession:safety?.allow ? undefined : basic.newSession,
    status: () => ({ inflight: inflight.size, activeRuns: active.size, ...basic.status() }),
    async close() {
    closing = true
    options.abort?.()
    for (const {controller} of inflight.values()) controller.abort('cancelled')
    for (const {controller} of active.values()) controller.abort('cancelled')
    await recovering?.catch(()=>{})
  }}
}
