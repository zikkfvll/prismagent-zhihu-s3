import { setTimeout as delay } from 'node:timers/promises'
import {
  memoryRead, modelCircuit, recoverTask, restoreTask, runChat, runTask, type ChatEvent, type ContextRow,
  type LoopPorts, type RunRecord, type TaskInput, type TaskOutcome, type TaskPorts,
} from '@prism/agent-core'
import { digest } from '@prism/agent-core/run-store'
import { DataError, mysqlRunStore, searchLedger } from '@prism/db'
import { chatWiring } from '../adapters/chat-wiring.ts'
import { deliveryClaimChecker, rawClaimChecker } from '../adapters/claim-check.ts'
import { modelCredential } from '../model-access.ts'
import { liveBilling, liveModel, liveModelId, liveQuote, liveTokenCount } from '../adapters/live-model.ts'
import { localModel } from '../adapters/local-model.ts'
import { listMaterials, readMaterial, withMaterials, type Materials, type Original } from '../adapters/materials.ts'
import { memoryBinding, memoryOrigins, purpose } from '../adapters/memory.ts'
import { projectLedger } from './ledger.ts'
import { history, publicAnswer } from './history.ts'
import { cleanQueries, searchConfig, searchEnabled, staleYear, withProvenance } from '../adapters/search.ts'
import { grantVersion, read } from './store.ts'
import { features, type ApiOptions, type Context, type Event, type Features, type Reserve } from './types.ts'
import { randomUUID } from 'node:crypto'

export const quote = {version:'local-1',period:'fake',miss:100,hit:2,output:400}
export const taskCapability = '任务已有初始计划，不要原样重复调用 plan；只有确需调整计划时才调用 plan，且必须填写 change_reason，且不得把未完成步骤标为 done。若需读取材料请先单独调用 read_source/locate_quote（不可与 report/ask_user/request_permission 同批调用）；若缺少关键信息调用 ask_user（fills 必须取自待补清单 ref）；若已可交付结论请直接调用 report，每条 finding 的 cites 只能引用已提供的短代号。'
export const inputFor = (currentId:string, live = false, personalUserId?:string):TaskInput => ({
  purpose,currentId,
  capability:taskCapability,
  billing:live
    ? (personalUserId ? {provider:'deepseek',billingAccountRef:'personal-' + digest(personalUserId).slice(0,32)} : liveBilling)
    : {provider:'fake',billingAccountRef:'local'},
  modelId:live ? liveModelId : 'local-fake',
  countTokens:live ? liveTokenCount : s => Math.ceil(Buffer.byteLength(s)/3),
})
const clock = {now:Date.now,sleep:(ms:number,signal:AbortSignal) => delay(ms,undefined,{signal})}

export function taskView(run:RunRecord,result?:TaskOutcome) {
  const {profile,money} = run.budget
  if (profile.mode !== 'task') throw new DataError('not_found')
  // 终态提交到发布之间可能已换题或撤权。存储脱敏后的空计划优先于先前生成的正文。
  if (!run.plan.length || result?.status === 'paused' && run.status !== 'paused')
    result = {status:'stale',steps:0,plan:[]}
  const pause = result?.pause
  return {runId:run.runId,runVersion:run.version,tier:profile.tier,funding:profile.funding,budget:money,
    plan:run.plan,steps:run.step-1,status:run.status === 'failed' ? 'partial' : run.status,...result,
    notice:result?.status === 'stale' ? '事项、授权或可用版本已变化，旧任务内容不可读取。' : undefined,
    pause:pause && {action:pause.action,payload:pause.payload}}
}
export interface Execution extends Context {
  run:RunRecord,signal:AbortSignal,publish:(event:Event) => void,requestId:string
}

async function taskReader(ctx:Context,dialogue:ContextRow[],flags:Features) {
  const {db,scope} = ctx
  const local = flags.retrieval ? (await listMaterials(db,scope)).slice(0,3) : []
  const data = [...dialogue]
  for (const item of local) {
    const original = await readMaterial(db,scope,item.id,item.version)
    if (!original) throw new DataError('conflict')
    data.push({scope,id:'source:'+digest(item),version:item.version,kind:'source',purpose,allowed:true,
      text:Array.from(original).slice(0,250).join('')})
  }
  const base = memoryRead(data)
  return {local:!!local.length,dependencies:() => local.map(item=>({
    kind:'source' as const,id:'source:'+digest(item),version:item.version,originId:item.id,start:0,end:0,quote:'',
  })),read:{scoped(s) {
    const reader = base.scoped(s)
    return {...reader,async snapshot(filter) {
      for (const x of local) if (!await readMaterial(db,s,x.id,x.version)) throw new Error('stale_reference')
      return reader.snapshot(filter)
    }}
  }} satisfies LoopPorts['read']}
}

export function runtime(env:NodeJS.ProcessEnv,options:ApiOptions,reserve:Reserve) {
  const circuit = modelCircuit(clock)
  const isLive = () => (env.MODEL_MODE ?? 'fake') === 'live'
  const base = {clock,circuit,trace:{emit(){}},pricing:{quote:()=>isLive() ? liveQuote() : quote},blockedVersions:options.blockedVersions}

  async function inspect(ctx:Context,runId:string):Promise<ReturnType<typeof taskView>> {
    if (!ctx.db.isTransaction) return ctx.db.transaction().setIsolationLevel('read committed')
      .execute(tx=>inspect({...ctx,db:tx},runId))
    const {db,scope,session} = ctx, runs = mysqlRunStore(db,session)
    const run = await runs.get(scope,runId)
    if (run.budget.profile.mode !== 'task' || options.ownsTask?.(run)) throw new DataError('not_found')
    const matter = await read(ctx), version = await grantVersion(db,scope)
    const ports:TaskPorts = {
      ...base,runs,read:memoryRead([]),
      model:{async *generate() {throw Error('read_only')},discardReasoning(){}},
      authority:()=>({scope,grantVersion:version,matterVersion:matter.version,role:'main',canStartTask:false,canAffordSearch:false,
        purposes:[],denied:[],reopened:[],continueRequested:false,remainingActions:0,allowedTools:[],tools:[]}),
    }
    const result = await restoreTask(scope,runId,ports,inputFor(
      matter.messages.at(-1)?.id ?? '',
      isLive(),
      run.budget.profile.funding === 'personal' ? scope.userId : undefined,
    ))
    if (!features(env).retrieval && result.progress?.some(p=>p.actions.includes('read_source')))
      return taskView(run,{status:'stale',steps:0,plan:[]})
    if (result.status !== 'stale') return taskView(run,result)
    const current = await runs.get(scope,runId)
    return current.status === 'running' && current.plan.length ? taskView(current) : taskView(current,result)
  }

  // 队列拒绝和热关闭都不能遗留可被定时扫描再次启动的任务。只停止当前租约，
  // 不碰已经交给其他执行者或已成功落库的运行。
  async function closeOwned(ctx:Context,runId:string,owner?:string) {
    const runs = mysqlRunStore(ctx.db,ctx.session)
    const r = await runs.get(ctx.scope,runId), lease = r.lease
    if (!lease || lease.owner !== owner || r.status !== 'running') return
    const key = {scope:r.scope,runId,expectedVersion:r.version}
    try {
      await runs.finish({...key,owner,generation:lease.generation,matterVersion:r.matterVersion,grantVersion:r.grantVersion},
        'failed',{callId:'partial',text:'interrupted'})
    } catch (err) {
      if (!(err instanceof Error && ['permission','conflict','expired'].includes(err.message))) throw err
      try { await runs.cancel(key) }
      catch (e) { if (!(e instanceof Error && e.message === 'conflict')) throw e }
    }
  }

  async function execute(ctx:Execution, start:'chat'|'task'|'recover',settings:{
    ignoreMemory?:boolean,selected?:{memoryIds:string[],expectedConsentVersion:number}, originals?:Original[],
  }={}) {
    const {db,session,scope,run,signal,requestId} = ctx, {runId,budget:{profile}} = run
    const owner = start === 'recover' ? randomUUID() : run.lease?.owner
    const flags = features(env), matter = await read(ctx)
    const current = matter.messages.at(-1)
    if (!current || matter.version !== run.matterVersion || matter.topic !== scope.topicRevision) throw new DataError('conflict')
    const {dialogue} = await history(ctx,matter,flags)
    const liveMode = isLive()
    // 旁路 set_lean 只能绑定本题仍有效的路线 ID。待确认路线不作为事实引文。
    // 同一份账本投影给出理解维度：选问瞄准低分维度，已有答案的规则问题不再重问。
    let understanding: Awaited<ReturnType<typeof projectLedger>> | undefined
    if (liveMode && start === 'chat' && profile.mode === 'chat') {
      understanding = await projectLedger(ctx,matter,dialogue)
      if (matter.messages.length > 1) for (const r of understanding.ledger.routes) dialogue.push({scope,id:r.id,version:1,kind:'route',text:r.label,pending:r.status==='pending'})
    }
    const input = inputFor(current.id,liveMode,profile.funding === 'personal' ? scope.userId : undefined)
    if (understanding) {
      input.review = {...input.review,understanding:{dimensions:understanding.progress.dimensions,initialValue:understanding.initialValue},
        suppressed:[...(input.review?.suppressed ?? []),...understanding.known]}
    }
    if (profile.mode === 'chat') {
      const today = new Date(clock.now() + 8 * 3_600_000).toISOString().slice(0, 10)
      if (settings.originals?.some(o => o.meta)) {
        // 这一轮带着用户批准后联网搜到的来源：告诉模型它们在材料里，先查再答，只用 s 代号引用，不凭记忆写外部事实。
        input.capability = `当前日期为 ${today}。本轮已按用户批准联网搜索，结果放在材料里（s 代号）。回答涉及房价、薪资、政策等外部事实时，先用 search_materials 查材料（一到两次就够，每次换一个角度），随后立刻调用 answer，只用 s 代号引用；材料里没有的，如实说没查到，不要凭记忆补。搜索摘要只是线索，不是网页原话。`
      } else if (flags.webSearch) {
        input.capability = `当前日期为 ${today}（服务端时间）。若需提出联网搜索词（request_permission purpose=search），默认不写年份；确需年份时只用 ${today.slice(0,4)} 或用户原话里出现过的年份，不要凭记忆写更早的年份。每条搜索词 2-100 字，最多 5 条，不得包含 site:/inurl:/intitle:/filetype: 等高级算子。`
      } else {
        delete input.capability
      }
    }
    const publish = (event:Event) => {
      if (!signal.aborted || event.type === 'reset') ctx.publish({...event,runId,requestId})
    }
    const live = new Map<string,Awaited<ReturnType<Reserve>>>()
    const version = await grantVersion(db,scope)
    let matterVersion = matter.version
    let denied:unknown

    async function go(materials?:Materials) {
      const task = profile.mode === 'task' ? await taskReader(ctx,dialogue,flags) : undefined
      const memory = flags.memory && !settings.ignoreMemory && !task
      const data = task ? {runs:mysqlRunStore(db,session,{dependencies:task.dependencies}),read:task.read} : await chatWiring({
        db,session,scope,rows:dialogue,currentId:current!.id,memory,materials,selected:settings.selected,
        turn:settings.selected ? matter.messages.at(-2)?.id : current!.id,
      })
      const {runs} = data
      const allowed = [...(task?.local || materials?.count ? ['read_source','locate_quote'] : []),
        ...(materials?.count ? ['search_materials'] : [])]
      const disabled = () => {
        const now = features(env)
        return !!(task && !now.taskMode || memory && !now.memory || (materials?.count || task?.local) && !now.retrieval)
      }
      const make = (lane:'body'|'guard'|'side'|'rewrite'|'task') => liveMode
        ? liveModel({scope,profile,runId,lane,signal},options,disabled,
          profile.funding === 'personal' ? () => modelCredential(db,scope.userId,env) : undefined)
        : localModel({scope,profile,runId,lane,signal},options,current!.text,run.step,flags.retrieval,disabled,
          'excerpt' in data ? data.excerpt : undefined)
      const model = make(task ? 'task' : 'body')
      const ports:TaskPorts = {
        ...base,model,modelFor:lane => lane === 'body' ? model : make(lane),read:data.read,
        onDispatch({step,attempt}) {
          const permit=live.get(step+':'+attempt)
          if (!permit) throw new Error('missing_reservation')
          try { return permit.dispatch?.() }
          catch (error) { denied=error; throw error }
        },
        authority() {
          const now = features(env)
          const stale = signal.reason === 'security_abort' || memory && !now.memory || (!!materials?.count || task?.local) && !now.retrieval
          return {scope,matterVersion,grantVersion:stale ? -1 : version,role:'main',canStartTask:true,canAffordSearch:false,
            // 这一轮是“已批准联网搜索”的回答轮（originals 有值，哪怕没搜到）：不再提供任何许可申请，
            // 模型只能直接回答。否则它会拿着现成来源再要一次授权，或在被拒后用尽重试而交不出回答。
            purposes:settings.originals !== undefined ? [] : [...(now.taskMode && !task ? ['start_task' as const] : []),
              ...(now.retrieval ? ['search' as const] : []),...(memory ? ['use_memory' as const] : [])],
            denied:[],reopened:[],continueRequested:false,remainingActions:400,allowedTools:allowed,
            tools:allowed.map(name => ({name,kind:'read' as const}))}
        },
        runs:{
          ...runs,
          async beginAttempt(a) {
            if (disabled()) return {kind:'denied',reason:'permission'}
            const key = a.step+':'+a.attempt
            let release
            try {
              release = await reserve({scope,profile,runId,signal,step:a.step,attempt:a.attempt,tool:!!a.call.tool})
              await options.safety?.check?.(db,scope)
              if (signal.aborted || disabled()) { release(); return {kind:'denied',reason:'permission'} }
              const result = await runs.beginAttempt(a)
              if (result.kind === 'started') live.set(key,release)
              else release()
              return result
            } catch (e) { release?.(); denied=e; throw e }
          },
          async finishAttempt(a) {
            try {
              const result = await runs.finishAttempt(a)
              if (result.run) matterVersion = result.run.matterVersion
              if (task && result.advanced && a.kind === 'commit') publish({type:'task_progress',step:a.step,
                actions:a.update.actions.map(action => action.kind === 'tool' ? action.name : action.kind)})
              return result
            } finally {
              const key = a.step+':'+a.attempt
              live.get(key)?.()
              live.delete(key)
            }
          },
          async finish(...args) {
            const result = await runs.finish(...args)
            matterVersion = result.matterVersion
            return result
          },
        },
      }
      if (task) {
        const t:TaskInput = {...input,signal,publish(e) { if (e.type === 'plan') publish({type:'task_plan',plan:e.goals}) }}
        const result = start === 'recover' ? await recoverTask({scope,runId,expectedVersion:run.version},owner!,ports,t)
          : await runTask(run,ports,t)
        if (denied) throw denied
        if (result.status === 'stale') await closeOwned(ctx,runId,owner)
        const view = result.status === 'stale' && disabled() ? await inspect(ctx,runId) : taskView(await runs.get(scope,runId),result)
        publish({type:'task_'+view.status,task:view})
        return view
      }
      const event = (e:ChatEvent) => {
        if (e.type !== 'reply') publish(e)
      }
      const claimCheckEnabled = env.FEATURE_CLAIM_CHECK === 'true'
      const checker = options.claimChecker
        ? (options.claimChecker === rawClaimChecker ? deliveryClaimChecker() : options.claimChecker)
        : claimCheckEnabled ? deliveryClaimChecker() : undefined
      // 到达门槛后只提示一次可以生成剖面，之前的回答已经说过就不再重复。
      const announced = dialogue.some(r => r.kind === 'message' && r.role === 'assistant' && r.text.includes('可以生成认知剖面'))
      const result = await runChat(run,ports,{...input,signal,riskStreaming:liveMode,materialCount:materials?.count,taskMode:flags.taskMode,
        profileReady: understanding?.progress.ready,
        previewProgress: understanding && (entry => {
          const {progress, known, ledger} = understanding!.preview(runId, entry)
          const answered = [...known]
          if (ledger.routes.length >= 2) answered.push('routes', 'dim:problem')
          for (const d of progress.dimensions) if (d.level >= 2) {
            answered.push('dim:' + d.key)
            if (d.key === 'lean') answered.push('lean')
          }
          return {ready:progress.ready, answered, announce:progress.ready && !announced}
        }),
        validSearchQueries:queries => !!cleanQueries(queries,searchConfig(env,options.webSearch).maxQueries) &&
          !staleYear(queries,clock.now(),matter.messages.slice(-6).map(m => m.text)),
        webSearch:searchEnabled(env) && settings.originals === undefined, searchResults:settings.originals !== undefined,
        claimChecker:checker,publish:event,countTokens:liveMode ? liveTokenCount : s => Buffer.byteLength(s)})
      if (denied) throw denied
      if (!('reply' in result)) return {requestId,runId,source:result.source}
      const origins = memory && result.citations?.some(c => c.kind === 'memory')
        ? await memoryOrigins(memoryBinding(db,session,scope,settings.selected ? matter.messages.at(-2)?.id ?? current!.id : current!.id), result.citations, settings.selected)
        : undefined
      const answer = withProvenance(publicAnswer(requestId,runId,result,{origins,claimCheck:claimCheckEnabled}),settings.originals)
      if (settings.originals?.some(o => o.meta) && answer.reply.name === 'answer') {
        const cited = answer.citations
          .filter(c => 'origin' in c && c.origin)
          .map(c => ({ ref: c.ref, sourceId: c.messageId }))
        await searchLedger(db).saveAnswer(scope.userId, requestId, {
          runId, text: answer.reply.args.text, cited, question: answer.question,
        }).catch(err => {
          if ((err as { code?: string })?.code !== 'ER_NO_SUCH_TABLE' && (err as { code?: string })?.code !== 'ER_NO_REFERENCED_ROW_2') throw err
        })
      }
      publish({type:'reply',...answer})
      return answer
    }
    try {
      return flags.retrieval && start === 'chat' ?
        await withMaterials(db,scope,signal,settings.originals ?? [],go) : await go()
    } catch (err) {
      if (start === 'recover') await closeOwned(ctx,runId,owner)
      throw err
    } finally { for (const release of live.values()) release() }
  }
  return {inspect,execute,closeOwned}
}
