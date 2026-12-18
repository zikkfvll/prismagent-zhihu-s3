import type { RunRecord } from '@prism/agent-core'
import type { Decision, DecisionCommand, DecisionReceipt, Source } from '@prism/contracts/decision'
import { withDecision, type DecisionRecord, type DecisionRepository } from '@prism/db'
import { blank, boardView, calculate, canExplain, gate, parseDecision, requireState, typedBoard } from '@prism/decision'
import { claimChecker } from '@prism/verify'
import { checkBoardClaims } from '../adapters/claim-check.ts'
import { readMaterial } from '../adapters/materials.ts'
import { claimNewMatter, metered } from '../model-access.ts'
import { manual } from './manual.ts'
import { materialsCurrent } from './research.ts'
import { enabled, jobView, manualEnabled, ownsTask, preflight, start, tasks, type Work } from './tasks.ts'
import type { CommandContext, Context, Options } from './types.ts'

function parse(ctx:CommandContext) {
  const c=parseDecision(ctx.command)
  if (ctx.scope.topicRevision!==c.topic) throw new Error('conflict')
  return c
}
async function previous(r:DecisionRepository,c:DecisionCommand,ctx:Context) {
  const old=await r.prior(c)
  if (old?.runId && old.status==='running') {
    const run=await r.runs.get(ctx.scope,old.runId)
    const job=r.state?.job
    old.status=job?.runId===old.runId ? jobView(run,job).status :
      run.status==='cancelled'?'cancelled':run.status==='failed'?'partial':'stale'
  }
  return old
}
async function snapshot(env:NodeJS.ProcessEnv,ctx:Context,r:DecisionRepository):Promise<Decision> {
  const s:DecisionRecord=r.state ?? blank()
  const {config,values,corrections,scenarios,draft,comparison,job}=s
  const readiness=gate(ctx.scope,config,r.latest)
  const staleResearch=readiness.stale || s.researchGrant!==undefined && s.researchGrant!==r.grantVersion
  async function evidence(x:Source):Promise<Source> {
    if (x.provider!=='personal' || x.status!=='original') return x
    if (x.version && x.start!==undefined && x.end!==undefined && env.FEATURE_RETRIEVAL_CHAT==='true') {
      const text=await r.read(tx=>readMaterial(tx,ctx.scope,x.id,x.version!))
      if (text && x.end<=text.length) return {...x,quote:text.slice(x.start,x.end)}
    }
    return {...x,status:'expired',reason:'未能重新确认原文或授权',relation:undefined}
  }
  const research=!staleResearch && s.research ? await Promise.all(s.research.map(evidence)):undefined
  const staleBoard=readiness.stale || s.boardGrant!==undefined && (s.boardGrant!==r.grantVersion ||
    !research?.some(x=>x.runId===s.board?.runId) ||
    research.some(x=>x.runId===s.board?.runId && x.provider==='personal' && x.status==='expired'))
  const rawBoard=!staleBoard && s.board?boardView(s.board):undefined
  const board=rawBoard && env.FEATURE_CLAIM_CHECK==='true' ? checkBoardClaims(rawBoard,{
    claimMessage:r.latest,
    assumption:config?.assumption,
    reasons:config?.reasons ?? [],
    research,
  }) : rawBoard
  const run=job && await r.runs.get(ctx.scope,job.runId)
  const task=run && job ? jobView(run,job):undefined
  if (run && task && ['running','paused'].includes(task.status) && (run.matterVersion!==r.version ||
    run.grantVersion!==r.grantVersion || (staleBoard || board?.readOnly) && s.board?.runId===run.runId))
    task.status='stale'
  return {
    enabled:manualEnabled(env),initialQuestionId:s.initialQuestionId,config,gate:readiness,values,corrections,draft,comparison,research,task,
    scenarios:scenarios.map(x=>canExplain(x)?x:{...x,readOnly:true,explanation:undefined}),
    board,result:config && !readiness.stale?calculate(config,values):[],
    versions:await r.versions(),...await r.directory(),
  }
}
function ongoing(r?:RunRecord) {
  return r && (r.status==='running' || r.status==='paused') ? r : undefined
}

export function decisionOptions(env:NodeJS.ProcessEnv,options:Options={}) {
  const worker=tasks(env,options)
  const access=<T>(ctx:Context,f:(r:DecisionRepository)=>Promise<T>)=>withDecision(ctx.db,ctx.session,ctx.scope,options,f)
  async function command(ctx:CommandContext) {
    const c=parse(ctx)
    let work:Work|undefined, stop:string|undefined
    const out=await access(ctx,async r=>{
      const old=await previous(r,c,ctx)
      if (old) return old
      const cancel=c.kind==='decision_cancel'
      if (!cancel) {
        const needsModel = c.kind==='decision_run' || c.kind==='decision_resume'
        if (!(needsModel ? enabled(env) : manualEnabled(env))) throw Object.assign(new Error('disabled'),{statusCode:503})
        await r.writable()
        requireState(r.version===c.expectedVersion)
        if (c.kind === 'decision_init' && metered(env)) {
          const { userId, matterId } = ctx.scope
          await r.read(async tx => {
            // 上传材料时可能已经创建并计过一次 v0 事项。
            const existing = await tx.selectFrom('matter').select('version').where('owner_id','=',userId)
              .where('matter_id','=',matterId).forUpdate().executeTakeFirst()
            if (!existing) await claimNewMatter(tx,userId,env,matterId)
          })
        }
      }
      const s:DecisionRecord=r.state ?? blank()
      const active=ongoing(s.job && await r.runs.get(ctx.scope,s.job.runId))
      const out:DecisionReceipt={requestId:c.requestId,kind:c.kind,version:r.version}
      async function cancelRun(run:RunRecord) {
        stop=run.runId
        await r.runs.cancel({runId:stop,scope:ctx.scope,expectedVersion:run.version})
        await r.resolve(requireState(s.job).requestId,'cancelled')
      }
      if (c.kind==='decision_run' || c.kind==='decision_resume') {
        if (c.kind==='decision_run' && active &&
            (active.matterVersion!==r.version || active.grantVersion!==r.grantVersion ||
            s.board?.runId===active.runId && !typedBoard(s.board) ||
            !await materialsCurrent(r,ctx.scope,active.runId))) await cancelRun(active)
        work=await start(env,ctx.scope,r,s,c)
        out.runId=work.run.runId
        out.status='running'
        await r.save(s)
      } else if (c.kind==='decision_cancel') {
        if (!active || ('runId' in c ? active.runId!==c.runId : s.job?.requestId!==c.targetRequestId)) throw new Error('conflict')
        await cancelRun(active)
        out.runId=active.runId
        out.status='cancelled'
      } else {
        if (c.kind==='decision_node' && s.boardGrant!==undefined) {
          requireState(s.board && env.FEATURE_RETRIEVAL_CHAT==='true' && await materialsCurrent(r,ctx.scope,s.board.runId))
        }
        await manual(r,s,c,ctx.scope,out)
        // 当前草稿对照只保留到一次相关输入变化。版本对版本的独立比较仍可回看。
        if (s.comparison?.rightId==='current' && ['decision_configure','decision_draft','decision_decline',
          'decision_save','decision_value','decision_correct','decision_undo','decision_reset','decision_history_use',
          'decision_history_revoke','decision_revoke'].includes(c.kind)) delete s.comparison
        const seen=c.kind==='decision_node' && c.action==='seen'
        if (!seen) {
          if (active) await cancelRun(active)
          out.version++
        }
        await r.save(s,!seen)
      }
      await r.record(c,out)
      return out
    })
    if (stop) worker.stop(stop)
    return work ? worker.execute(ctx,work,out):out
  }

  return {
    command,ownsTask,recoverTask:worker.recover,abort:worker.abort,
    replay:(ctx:CommandContext)=>access(ctx,async r=>{
      const c=parse(ctx), old=await previous(r,c,ctx)
      if (!old && c.kind==='decision_run') preflight(env,ctx.scope,r,c)
      return old
    }),
    snapshot:(ctx:Context)=>access(ctx,async r=>({decision:await snapshot(env,ctx,r)})),
    claimChecker:env.FEATURE_CLAIM_CHECK==='true'?claimChecker:undefined,
  }
}
