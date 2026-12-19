import { randomUUID } from 'node:crypto'
import type { Scope } from '@prism/agent-core'
import type { DecisionCommand, DecisionReceipt } from '@prism/contracts/decision'
import type { DecisionRepository, DecisionRecord } from '@prism/db'
import { adjust, annotate, compare, configure, currentDraft, freeze, gate, requireState, undo } from '@prism/decision'

export type Manual = Exclude<DecisionCommand,{kind:'decision_run'|'decision_resume'|'decision_cancel'}>

function revoke(s:DecisionRecord,id:string) {
  let found = s.job?.runId===id
  if (s.research?.some(x=>x.runId===id)) {
    delete s.research
    delete s.researchGrant
    found=true
  }
  if (s.board?.runId===id) {
    delete s.board
    delete s.boardGrant
    found=true
  }
  if (s.comparison?.runId===id) {
    for (const d of s.comparison.diffs) {
      delete d.suggestion
      delete d.reason
    }
    delete s.comparison.runId
    s.comparison.authorized=false
    found=true
  }
  for (const f of s.scenarios) if (f.runId===id) {
    delete f.runId
    delete f.explanation
    found=true
  }
  requireState(found)
}

// 仅接受经本人命令协议解析、版本和所有权复查后的操作。没有模型入口。
export async function manual(repo:DecisionRepository,s:DecisionRecord,c:Manual,scope:Scope,out:DecisionReceipt) {
  const config = s.config
  const status = gate(scope,config,repo.latest)
  const create = () => out.id = randomUUID()
  if (c.kind==='decision_init') {
    await repo.open(c.requestId,c.text)
    s.initialQuestionId=c.requestId
    configure(s,{...c.config,basis:{messageId:c.requestId,version:1}})
    return
  }
  if (!repo.version) throw new Error('not_found')
  if (c.kind==='decision_configure') {
    requireState(!gate(scope,c.config,repo.latest).stale)
    if (!configure(s,c.config)) {
      delete s.boardGrant
      delete s.researchGrant
    }
    return
  }
  if (!config) throw new Error('conflict')
  if (status.stale && !['decision_history_revoke','decision_delete_version','decision_revoke',
    'decision_compare','decision_archive','decision_decline','decision_undo'].includes(c.kind)) throw new Error('conflict')
  switch (c.kind) {
    case 'decision_value': adjust(s,c.conditionId,c.value); break
    case 'decision_correct': adjust(s,c.conditionId,c.value,create()); break
    case 'decision_undo': undo(s,c.correctionId); break
    case 'decision_reset':
      for (const variable of config.variables ?? []) variable.value=variable.initial
      for (const v of s.values) if (v.verified===null) v.value=null
      break
    case 'decision_freeze': {
      s.scenarios.push({...freeze(s,create()),archived:c.archived ?? false,createdAt:Date.now(),name:c.name})
      break
    }
    case 'decision_archive':
      requireState(s.scenarios.find(x=>x.id===c.scenarioId)).archived=c.archived
      break
    case 'decision_draft':
      s.draft={stance:c.stance,reason:c.reason,next:c.next,declined:false}
      break
    case 'decision_decline':
      requireState(s.draft).declined=true
      break
    case 'decision_save': {
      const draft=requireState(s.draft)
      draft.declined=false
      out.number=s.nextNumber++
      await repo.append({...freeze(s,create()),draft,number:out.number})
      break
    }
    case 'decision_delete_version':
      await repo.remove(c.versionId)
      if (s.comparison && [s.comparison.leftId,s.comparison.rightId].includes(c.versionId)) delete s.comparison
      break
    case 'decision_compare': {
      const versions = await repo.versions()
      const chosen = (id:string)=>requireState(versions.find(x=>x.id===id))
      if (c.rightId==='current') requireState(!status.stale)
      s.comparison=compare(chosen(c.leftId),c.rightId==='current'?currentDraft(s):chosen(c.rightId),create())
      break
    }
    case 'decision_classify': {
      const result = requireState(s.comparison)
      requireState(c.comparisonId===result.id)
      requireState(result.diffs.find(d=>d.id===c.diffId)).choice=c.choice
      break
    }
    case 'decision_history_grant':
      await repo.grant({id:create(),used:false,sourceMatterId:c.sourceMatterId,sourceTopic:c.sourceTopic,
        versionId:c.versionId,conditionId:c.conditionId})
      break
    case 'decision_history_use': {
      const {condition,value}=await repo.use(c.referenceId)
      requireState(![...config.routes,...config.conditions,...config.reasons].some(x=>x.id===c.referenceId))
      const normalized=(label:string)=>label.normalize('NFKC').trim()
      requireState(config.conditions.length<8 && !config.conditions.some(x=>normalized(x.label)===normalized(condition.label)))
      requireState(config.weekLimit===undefined || condition.weeks)
      config.conditions.push({id:c.referenceId,label:condition.label,options:condition.options,reasonIds:[],
        ...(config.weekLimit!==undefined && {weeks:condition.weeks})})
      s.values.push({conditionId:c.referenceId,referenceId:c.referenceId,verified:null,value:value.verified ?? value.value})
      delete s.board
      delete s.boardGrant
      break
    }
    case 'decision_history_revoke': await repo.revoke(c.referenceId,s); break
    case 'decision_node':
      requireState(status.ready && (s.boardGrant===undefined || s.boardGrant===repo.grantVersion))
      annotate(s,c)
      break
    case 'decision_revoke': revoke(s,c.runId); break
  }
}
