import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import {
  costMicroCny, delegateReadOnly, limitsFor, modelCircuit, sameScope, taskGuard,
  type Expert, type RunProfile, type RunRecord, type Scope, type TaskVersionPin, type WriteGuard,
} from '@prism/agent-core'
import { digest } from '@prism/agent-core/run-store'
import type { DecisionCommand, DecisionReceipt, Job, Plan, Research, Source } from '@prism/contracts/decision'
import { mysqlRunStore, withDecision, type DecisionRecord, type DecisionRepository } from '@prism/db'
import {
  canExplain, changes, experiment, expertProtocol, gate, profileReady, profile, requireState, research, review, typedBoard, version,
  type Output, type Role,
} from '@prism/decision'
import { offlineModel } from './model.ts'
import { liveBilling, liveModel, liveModelId, liveQuote } from '../adapters/live-model.ts'
import { modelCredential } from '../model-access.ts'
import { queuedSlot } from './queue.ts'
import { materialsCurrent, temporarySources, withResearch } from './research.ts'
import { history } from '../routes/history.ts'
import { projectLedger } from '../routes/ledger.ts'
import { type TaskContext, type Options } from './types.ts'
import { features } from '../routes/types.ts'
import { read as readMatter } from '../routes/store.ts'

const clock = {now:Date.now,sleep:(ms:number,signal:AbortSignal)=>delay(ms,undefined,{signal})}
const fakePrice = {version:'local-1',period:'fake',miss:100,hit:2,output:400}
const fakeModelId = 'local-decision'
const fakeBilling = {provider:'fake',billingAccountRef:'local'}
const isLiveEnv = (env:NodeJS.ProcessEnv) => (env.MODEL_MODE ?? 'fake') === 'live'
const priceFor = (env:NodeJS.ProcessEnv) => isLiveEnv(env) ? liveQuote() : fakePrice
const modelIdFor = (env:NodeJS.ProcessEnv) => isLiveEnv(env) ? liveModelId : fakeModelId
const billingFor = (env:NodeJS.ProcessEnv, scope:Scope, funding:RunProfile['funding']) => isLiveEnv(env)
  ? (funding === 'personal' ? {provider:'deepseek',billingAccountRef:'personal-' + digest(scope.userId).slice(0,32)} : liveBilling)
  : fakeBilling
const labels:Record<Role,string> = {
  profile:'生成五层剖面',review:'独立反方审查',research:'核对已授权原文',
  experiment:'解释冻结试算',changes:'解释两版差异',
}
const lease=20_000
const target = ({scope,runId,version}:RunRecord)=>({scope,runId,expectedVersion:version})
const pinOf = (run:RunRecord):TaskVersionPin|undefined=>{
  const raw = run.notes.find(n=>n.callId==='task-pin')
  if (!raw) return
  try { return JSON.parse(raw.text) } catch { return }
}
export function ownsTask(run:RunRecord) {
  const pin=pinOf(run)
  return run.extension===true || pin?.extension===true || pin?.capabilityVersion===version
}
function pin(env:NodeJS.ProcessEnv,roles:Role[],tier:Plan['tier'],approvedCostLimit:number,pause=false,targetId?:string):TaskVersionPin {
  const p = priceFor(env)
  const base:Omit<TaskVersionPin,'protocolHash'> = {v:2,extension:true,archiveFormat:1,promptVersion:'task-2',capabilityVersion:version,tier,approvedCostLimit,
    toolsDigest:expertProtocol,toolsVersion:1,modelId:modelIdFor(env),effort:'high',pricingVersion:p.version,
    readTools:roles.includes('research')?['search','read_source']:[]} as const
  return {...base,protocolHash:digest([base,roles,roles.map(r=>labels[r]),pause,targetId])}
}
function rolesFor(purpose:Job['purpose'],withSearch:boolean):Role[] {
  if (purpose==='profile') return withSearch?['research','profile','review']:['profile','review']
  return [purpose]
}
export function manualEnabled(env:NodeJS.ProcessEnv) {
  return env.FEATURE_DECISIONS==='true'
}
export function enabled(env:NodeJS.ProcessEnv) {
  return manualEnabled(env) && (env.ZHIHU_MODE ?? 'fake')==='fake'
}
function requireFeature(env:NodeJS.ProcessEnv,read:boolean) {
  if (!enabled(env) || env.FEATURE_TASK_MODE!=='true' || read && env.FEATURE_RETRIEVAL_CHAT!=='true')
    throw Object.assign(new Error('disabled'),{statusCode:503})
}
export function jobView(run:RunRecord,job:NonNullable<DecisionRecord['job']>):Job {
  const {runId,version:runVersion,budget,step}=run
  const status = run.status==='failed' || run.status==='done' && job.missing.length ? 'partial':run.status
  const missing = new Set(job.missing)
  if (status==='partial' && !missing.size) missing.add('本次任务未完成，可核对已有结果后重新发起')
  if (status==='cancelled') missing.add('已停止后续调用，未完成部分须重新批准')
  if (budget.money.pending>0) missing.add('有调用费用待核')
  return {runId,runVersion,steps:step-1,status,purpose:job.purpose,budget:budget.money,missing:[...missing]}
}

type Start = Extract<DecisionCommand,{kind:'decision_run'|'decision_resume'}>
export interface Work {
  run:RunRecord, roles:Role[], approval?:Research, pause?:boolean
}
// 在当前事务内投影本人对话，不能用配置的结构分代替理解度。
const understood = (ctx:TaskContext, repo:DecisionRepository, env:NodeJS.ProcessEnv) => repo.read(async db => {
  const local = {db, session:ctx.session, scope:ctx.scope}
  const matter = await readMatter(local)
  const {dialogue} = await history(local, matter, features(env), env.FEATURE_CLAIM_CHECK === 'true')
  return {progress:(await projectLedger(local, matter, dialogue)).progress, said:matter.messages.slice(-12).map(m=>m.text.slice(0,300))}
})
async function canGenerateProfile(ctx:TaskContext, repo:DecisionRepository, env:NodeJS.ProcessEnv) {
  const config = repo.state?.config ?? null
  if (!config?.basis) return false
  const status = gate(ctx.scope, config, repo.latest)
  if (status.stale) return false
  const {progress} = await understood(ctx,repo,env)
  return profileReady(config, status, progress.ready)
}

export async function preflight(env:NodeJS.ProcessEnv,ctx:TaskContext,repo:DecisionRepository,c:Extract<Start,{kind:'decision_run'}>) {
  const s=requireState(repo.state)
  requireState(repo.version===c.expectedVersion)
  const approval='research' in c ? c.research:undefined
  requireFeature(env,!!approval)
  if (c.purpose==='profile') requireState(await canGenerateProfile(ctx,repo,env))
  else requireState(!gate(ctx.scope,requireState(s.config),repo.latest).stale)
  if (c.purpose==='experiment') requireState(s.scenarios.some(x=>x.id===c.scenarioId && canExplain(x)))
  if (c.purpose==='changes') requireState(s.comparison?.id===c.comparisonId && s.comparison.diffs.length)
  return approval
}

function compatible(env:NodeJS.ProcessEnv,run:RunRecord,job:NonNullable<DecisionRecord['job']>,roles:Role[]) {
  const profile=run.budget.profile
  if (profile.mode!=='task' || run.runId!==job.runId || run.step<1 || run.step>roles.length) return false
  const expected=pin(env,roles,profile.tier,run.budget.money.limit,job.pause,job.targetId)
  if (digest(pinOf(run) ?? null)!==digest(expected) || digest(run.plan)!==digest(roles.map(r=>labels[r]))) return false
  try {
    for (let step=1;step<run.step;step++) {
      const prior=run.notes.filter(n=>n.callId==='task-step-'+step)
      if (prior.length!==1) return false
      const note=JSON.parse(prior[0].text)
      if (note.v!==1 || note.step!==step || note.protocol!==expected.protocolHash ||
        !Array.isArray(note.actions) || note.actions.length!==1 || note.actions[0]!==roles[step-1]) return false
    }
  } catch { return false }
  return true
}

export async function start(env:NodeJS.ProcessEnv,ctx:TaskContext,repo:DecisionRepository,s:DecisionRecord,c:Start):Promise<Work> {
  const {scope}=ctx
  if (c.kind==='decision_resume') {
    const job=requireState(s.job)
    const run=await repo.runs.get(scope,c.runId)
    const roles=rolesFor(job.purpose,run.plan.length===3)
    requireFeature(env,roles.includes('research'))
    if (!job.pause || job.purpose!=='profile' || s.board?.runId!==c.runId || !typedBoard(s.board) || !await canGenerateProfile(ctx,repo,env) ||
      run.status!=='paused' || run.step!==roles.length || run.version!==c.runVersion ||
      run.pause?.runVersion!==run.version || run.pause.protocolHash!==pinOf(run)?.protocolHash ||
      !compatible(env,run,job,roles) || !await materialsCurrent(repo,scope,c.runId)) throw new Error('conflict')
    job.requestId=c.requestId
    return {run:await repo.runs.resume(target(run),c.requestId,randomUUID(),lease),roles}
  }
  const approval=await preflight(env,ctx,repo,c)
  if (approval && !await materialsCurrent(repo,scope,approval)) throw new Error('permission')
  const roles = rolesFor(c.purpose,!!approval)
  const profile={mode:'task',tier:c.tier,funding:c.funding} as RunProfile
  const targetId=c.purpose==='changes'?c.comparisonId:c.purpose==='experiment'?c.scenarioId:undefined
  const pause=c.purpose==='profile' && !!c.pauseBeforeReview
  const created=await repo.runs.create({scope,profile,matterVersion:repo.version,grantVersion:repo.grantVersion,
    origin:{kind:'user',requestId:c.requestId},plan:roles.map(r=>labels[r]),taskPin:pin(env,roles,c.tier,c.approvedCostLimit,pause,targetId)})
  const run = await repo.runs.claim(target(created),randomUUID(),lease)
  s.job={runId:run.runId,purpose:c.purpose,requestId:c.requestId,targetId,pause,missing:[]}
  if (c.purpose==='changes') {
    const comp=requireState(s.comparison)
    comp.authorized=true
    comp.runId=run.runId
    for (const d of comp.diffs) {delete d.suggestion;delete d.reason}
  }
  return {run,roles,approval,pause}
}

async function accepted(repo:DecisionRepository,run:RunRecord,approval?:Research) {
  await repo.writable()
  const s = requireState(repo.state)
  const current = await repo.runs.get(run.scope,run.runId)
  if (s.job?.runId!==run.runId || current.status!=='running' || run.version!==current.version ||
      run.matterVersion!==repo.version || run.grantVersion!==repo.grantVersion || !ownsTask(current) ||
      !await materialsCurrent(repo,run.scope,approval ?? run.runId))
    throw new Error('stale_authority')
  return s
}
function apply(s:DecisionRecord,run:RunRecord,value:Output) {
  const job = requireState(s.job)
  switch (value.kind) {
    case 'research':
      // 新调研只替换用过上一组材料的剖面。纯本人问答的剖面与本次授权无关。
      if (s.boardGrant!==undefined && s.board?.runId!==run.runId) {
        delete s.board
        delete s.boardGrant
      }
      s.researchGrant=run.grantVersion
      s.research=value.sources.map(({quote,...src})=>{
        if (src.status!=='original') job.missing.push(src.reason ?? '缺少原文')
        if (src.status==='original' && src.provider!=='personal') return {...src,relation:undefined,status:'expired',reason:'临时网页原文已过期'}
        return src
      })
      break
    case 'profile':
    case 'review':
      if (value.kind==='review') {
        // 已阅只更新显示状态。反方在途时发生的已阅标记按同一剖面与节点合回。
        const prior=requireState(s.board)
        requireState(prior.id===value.board.id)
        const seen=new Set(prior.layers.flatMap(l=>l.nodes).filter(n=>n.seen).map(n=>n.id))
        for (const n of value.board.layers.flatMap(l=>l.nodes)) if (seen.has(n.id)) n.seen=true
        job.missing.push(...value.board.missing)
      } else {
        if (s.research?.some(x=>x.runId===run.runId && (x.status==='original' || x.status==='expired'))) s.boardGrant=run.grantVersion
        else delete s.boardGrant
      }
      s.board=value.board
      break
    case 'experiment': {
      const scenario=requireState(s.scenarios.find(f=>f.id===job.targetId && !f.readOnly))
      scenario.runId=run.runId
      scenario.explanation=value.items
      break
    }
    case 'changes': {
      const comp=requireState(s.comparison)
      requireState(comp.authorized && comp.runId===run.runId && comp.id===job.targetId)
      for (const d of value.items) Object.assign(requireState(comp.diffs.find(x=>x.id===d.id)),d)
      break
    }
  }
}
function describe(code:string) {
  if (['team','user','run','calls','actions'].includes(code)) return '可用额度不足'
  if (['timeout','time','unknown','missing_receipt'].includes(code)) return '调用超时或费用未确认'
  if (code==='input') return '输入过长，请缩短后重试'
  if (code==='invalid_result') return '返回结果未通过依据或格式检查'
  if (code==='rate_limited') return '当前请求过多，请稍后重试'
  return '本次调用未完成'
}

export function tasks(env:NodeJS.ProcessEnv,options:Options) {
  const active=new Map<string,{scope:Scope,controller:AbortController}>()
  const circuit=modelCircuit(clock)
  function abort(scope?:Scope) {
    for (const r of active.values()) if (!scope || sameScope(scope,r.scope)) r.controller.abort()
  }
  const stop=(id:string)=>active.get(id)?.controller.abort()
  async function execute(ctx:TaskContext,work:Work,out:DecisionReceipt) {
    const {scope,db,session}=ctx, {approval,roles}=work, {requestId}=out
    const controller=new AbortController(), signal=AbortSignal.any([ctx.signal,controller.signal])
    let run=work.run, sources:Source[]|undefined, blocked:unknown
    const expiry=new Map<string,number>()
    const {runId}=run
    const runs=mysqlRunStore(db,session)
    let dispatched=run.budget.calls>0
    function denied(error:unknown):never {
      const status=(error as {statusCode?:number})?.statusCode
      if (status===429 || status===503) blocked=error
      throw error
    }
    const reserve:TaskContext['reserve']=async input=>{
      const guard=taskGuard(run)
      try {
        return await queuedSlot(input,ctx.reserve,{
          clock,lease,until:requireState(run.lease).untilMs,remaining:limitsFor(run.budget.profile).deadlineMs-run.activeMs,
          renew(ttl){check();return runs.renew(guard,ttl)},
        })
      } catch (error) {denied(error)}
    }
    function check() {
      signal.throwIfAborted()
      requireFeature(env,roles.includes('research'))
    }
    async function current(beforeDispatch?:WriteGuard) {
      check()
      await withDecision(db,session,scope,options,async repo=>{
        const state=await accepted(repo,run,approval)
        if (beforeDispatch && state.job?.purpose==='profile') requireState(await canGenerateProfile(ctx,repo,env))
        // 在核对材料后再凭预留回执续租。数据库复核当前代次、持有者和活动总时限，
        // 已过期不能续租，任务总时限与材料授权期限也不会延长。
        if (beforeDispatch) await repo.runs.renew(beforeDispatch,lease)
      })
      check()
    }
    async function delegate(expert:Expert<Output>,verify?:()=>void) {
      const role=roles[run.step-1]
      requireState(role===expert.role)
      check()
      const release=await reserve({scope,runId,profile:run.budget.profile,signal,step:run.step,attempt:1})
      const liveMode = isLiveEnv(env)
      const expertClient = options.expertModel?.(role) ?? (liveMode
        ? liveModel(
            {scope,profile:run.budget.profile,runId,lane:'task',signal},
            {beforeModel:options.beforeExpert ? async () => options.beforeExpert!(role,signal) : undefined},
            () => !enabled(env) || env.FEATURE_TASK_MODE!=='true',
            run.budget.profile.funding === 'personal' ? () => modelCredential(db,scope.userId,env) : undefined,
          )
        : offlineModel(role,options))
      try {
        const result=await delegateReadOnly({
          run,expert,model:expertClient,signal,billing:billingFor(env,scope,run.budget.profile.funding),modelId:modelIdFor(env),pauseBeforeNext:role==='profile' && work.pause,
          ports:{runs,pricing:{quote:()=>priceFor(env)},clock,circuit,trace:{emit(){}},onDispatch(){
            try {
              const confirm=release.dispatch?.()
              dispatched=true
              return confirm
            } catch (error) {denied(error)}
          }},
          async current(beforeDispatch){await current(beforeDispatch);verify?.()},
          commit:(proof,value)=>withDecision(db,session,scope,options,async repo=>{
            const s=await accepted(repo,run,approval)
            check()
            verify?.()
            const done=await repo.runs.finishAttempt(proof)
            if (done.advanced && done.run) {
              apply(s,run,value)
              await repo.save(s)
              if (done.run.status!=='running') await repo.resolve(requestId,jobView(done.run,requireState(s.job)).status)
            }
            return done
          }),
        })
        if (!result.ok) throw new Error(result.code)
        run=result.run
        if (result.value.kind==='research') sources=result.value.sources
      } finally { release() }
    }
    let failure=''
    active.get(runId)?.controller.abort()
    active.set(runId,{controller,scope})
    try {
      while (run.status==='running') {
        const role=roles[run.step-1]
        const {s,claim,said}=await withDecision(db,session,scope,options,async repo=>({s:await accepted(repo,run,approval),claim:repo.latest?.text,
          said:role==='profile' ? (await understood(ctx,repo,env)).said : []}))
        check()
        ctx.publish({type:'decision_progress',runId,requestId,step:run.step,stage:labels[role]})
        switch (role) {
          case 'research': {
            const approved=requireState(approval)
            const worst = costMicroCny(priceFor(env),{inputMissTokens:8000,inputHitTokens:0,outputTokens:2000})
            await withResearch({ctx:{...ctx,reserve},signal,run,runs,current,providers:options.providers,env,webSearch:options.webSearch,approval:approved,keep:worst*roles.length},
              (read,verify)=>{
                if (blocked && !read.some(x=>x.original)) throw blocked
                for (const x of read) if (x.expiresAt) expiry.set(x.source.id,x.expiresAt)
                return delegate(research(approved.query,read),verify)
              })
            break
          }
          case 'profile': await delegate(profile(requireState(s.config),runId,requireState(claim),temporarySources(sources ?? [],expiry).sources,said)); break
          case 'review': await delegate(review(requireState(s.config),requireState(s.board))); break
          case 'experiment': await delegate(experiment(requireState(s.scenarios.find(x=>x.id===s.job?.targetId)))); break
          case 'changes': await delegate(changes(requireState(s.comparison).diffs)); break
          default: throw new Error('invalid_step')
        }
      }
    } catch (e) { failure=e instanceof Error?e.message:'failed' }
    finally { if (active.get(runId)?.controller===controller) active.delete(runId) }
    const {receipt,empty}=await withDecision(db,session,scope,options,async repo=>{
      const current=await repo.runs.get(scope,runId)
      const stale={receipt:{...out,status:'stale' as const},empty:false}
      if (current.version!==run.version && (current.status==='done' || current.status==='paused')) return stale
      if (current.status==='running' && (current.version!==run.version ||
        current.lease?.owner!==run.lease?.owner || current.lease?.generation!==run.lease?.generation)) return stale
      const s=repo.state
      const attached=s?.job?.runId===runId && current.matterVersion===repo.version && current.grantVersion===repo.grantVersion
      let final=current
      if (current.status==='running' && current.version===run.version) {
        if (!attached || signal.aborted) final=await repo.runs.cancel(target(current))
        else {
          try { final=await repo.runs.finish(taskGuard(run),'failed',{callId:'partial',text:describe(failure)}) }
          catch (error) {
            // 失去租约后只交费用，运行状态留给新持有者或回收程序。
            if ((error as {code?:string}).code==='permission') return stale
            throw error
          }
          s.job!.missing.push(...current.plan.slice(current.step-1).map(label=>label+'未完成'),describe(failure))
          await repo.save(s)
        }
      }
      const status=final.status==='cancelled'?'cancelled':attached?jobView(final,s.job!).status:'stale'
      const receipt:DecisionReceipt={...out,status}
      if (current.status==='running') await repo.resolve(requestId,status)
      const first=attached && s.job!.requestId===requestId && current.version===run.version && final.status!=='cancelled'
      if (first && !signal.aborted && sources && enabled(env) && env.FEATURE_RETRIEVAL_CHAT==='true' &&
          await materialsCurrent(repo,scope,approval ?? runId)) Object.assign(receipt,temporarySources(sources,expiry))
      return {receipt,empty:!dispatched && !final.budget.actions}
    })
    if (receipt.status!=='stale') ctx.publish({type:'decision_result',runId,requestId,status:receipt.status})
    if (empty && blocked) throw blocked
    return receipt
  }
  // 仅接手仍获准且能证明尚未派发的下一步。审批词和网页原文不留档，不能猜测后重发。
  async function recover(ctx:TaskContext,before:RunRecord) {
    const {db,session,scope}=ctx, {runId}=before
    const picked=await withDecision(db,session,scope,options,async repo=>{
      const runs=await repo.read(async tx=>mysqlRunStore(tx,session))
      // 扫描后可能刚续租。与认领共用本人和事项锁，不能拿旧扫描结果关闭新租约。
      const due=(await runs.recoverable(scope)).find(t=>t.runId===runId && t.expectedVersion===before.version)
      if (!due) return
      const run=await repo.runs.get(scope,runId)
      if (run.status!=='running' || run.version!==due.expectedVersion || !ownsTask(run)) return
      const pending=(await runs.unsettled(scope)).filter(a=>a.runId===runId)
      const s=repo.state, job=s?.job
      const roles=job?rolesFor(job.purpose,run.plan.length===3):[]
      const role=roles[run.step-1]
      let writable=true
      try { await repo.writable() }
      catch (error) {
        if (!(error instanceof Error && ['read_only','permission'].includes(error.message))) throw error
        writable=false
      }
      const profileAllowed = (role==='profile' || role==='review') && await canGenerateProfile(ctx,repo,env)
      const permitted=writable && job && compatible(env,run,job,roles) && enabled(env) && env.FEATURE_TASK_MODE==='true' &&
        (!roles.includes('research') || env.FEATURE_RETRIEVAL_CHAT==='true') &&
        run.matterVersion===repo.version && run.grantVersion===repo.grantVersion &&
        !run.budget.frozen && !pending.length && !run.latest && !run.budget.money.pending && !run.budget.money.reserved &&
        (role==='profile' && roles.length===2 && profileAllowed ||
         role==='review' && s.board?.runId===runId && typedBoard(s.board) && profileAllowed &&
          await materialsCurrent(repo,scope,runId) ||
         role==='experiment' && s.scenarios.some(x=>x.id===job.targetId && canExplain(x)) ||
         role==='changes' && s.comparison?.runId===runId && s.comparison.authorized && s.comparison.id===job.targetId)
      if (!permitted || run.origin.kind!=='user') {
        await runs.expire(due,'blocked_version')
        if (job?.runId===runId) await repo.resolve(job.requestId,'partial')
        for (const {state,step,attempt} of pending) if (state==='started') {
          await runs.finishAttempt({kind:'charge_only',reason:'reconcile',receipt:null,runId,step,attempt})
        }
        return
      }
      const claimed=await repo.runs.claim(due,randomUUID(),lease)
      const out:DecisionReceipt={requestId:job.requestId,version:repo.version,runId,
        kind:job.requestId===run.origin.requestId?'decision_run':'decision_resume'}
      return {out,work:{run:claimed,roles,pause:job.pause}}
    })
    if (picked) await execute(ctx,picked.work,picked.out)
  }
  return {execute,stop,abort,recover}
}
