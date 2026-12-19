export { setCompetitionReact } from '../ui/competitionReact'
export { LabScenarioWorkspace, LabVariableMetadata } from '../ui/labScenario'
export { ExplanationDetails, LabResultExplanation, ChangeComparison } from '../ui/explanations'
import { ModelSettings } from '../v2/ModelSettings'
export { ModelSettings }
export { ConditionLedger, LedgerCompareTable, LedgerNotebookReasons, LedgerReasonEdit, RouteLedger, Thinking, TopicBasisBanner, TopicChangeChoices, duplicateScenarioNotice, withThinking } from '../ui/ledger'
import type { ConditionSuggestions } from './conditionView'
export { defaultLabConditionIds, presentLabConditions, routeConditionSuggestions, routeLabVariables } from './conditionView'
export { V2LabPlans,V2LabVariables,V2LabFillValues,V2LabMakePin } from '@prism/shared/domain/lab'
// Adapter for the frozen competition artwork. Directory entries never stand in for an SSE snapshot.
import { createRemoteClient } from './remote'
import { createP1AdapterClient } from './p1Adapter.ts'
import { getBetaFlags, isP1Backend, subscribeBetaFlags } from './p1Flags.ts'
import { isFullMatter, type AnyPrismClient, type ClientView, type Command } from './client'
import type { Matter, Workspace, ScenarioGuide, LabCandidate, Pin } from '@prism/shared/domain/types'
import { canGenerateBoard as canGenerateBoardRule, weeks } from '@prism/shared/domain/rules'
import { uid } from '@prism/shared/domain/id'

export { uid }
export { recordedLeaning, savedJudgmentTitle } from '@prism/shared/domain/rules'
export { blindReviewKey, blindVerificationLimit, labVerificationNotes, readBlindVerification, writeBlindVerification } from '@prism/shared/domain/lab'
export { isPending, layerOf, pendingSlotOf } from '../features/board-layers'
export { observeWorkspace } from './workspace'
export { boardLimitText, filterQuestionOptions, missingCoreSlots, progress } from '@prism/shared/domain/rules'
import { hasCurrentBoard as hasCurrentBoardRule } from '@prism/shared/domain/rules'
/** 内测后端的剖面放在决策包 board 里；有 board 就算已生成，回到剖面不再重新生成。 */
export function hasCurrentBoard(matter: Parameters<typeof hasCurrentBoardRule>[0] & { p1Decision?: { board?: unknown } }) {
  if (isP1Backend()) return !!matter.p1Decision?.board
  return hasCurrentBoardRule(matter)
}
/** 剖面页能否打开：内测后端的剖面页自带「生成前的准备」，开关开着就能进；旧后端仍要已有剖面。 */
export function canOpenBoard(matter: Parameters<typeof hasCurrentBoard>[0]) {
  if (isP1Backend()) return getBetaFlags().board || hasCurrentBoard(matter)
  return hasCurrentBoardRule(matter)
}
/** 内测后端还没有真实剖面专家：开关关着时不出现「生成认知剖面」入口，其余判定照旧。 */
export function canGenerateBoard(matter: Parameters<typeof canGenerateBoardRule>[0]) {
  if (isP1Backend() && !getBetaFlags().board) return false
  return canGenerateBoardRule(matter)
}
export { EVIDENCE_FOLD, evidenceLimitation, evidenceRelation } from './evidence'
export { EvidenceComparison, savedEvidenceComparison } from '../ui/evidenceComparison'
export { BoardWaitLayer, lockedLayers, LOCK_HINT } from '../ui/boardWait'

type ArtworkH = (type: string, props: Record<string, unknown> | null, ...children: unknown[]) => unknown

/**
 * 历史回答气泡里的「修改回答」入口（回到前面的题目重新作答）。
 * 状态与提交都在定稿对话组件里，这里只渲染按钮：激活时变成取消。
 */
export function ReviseAnswer({ H, message, active, onStart, onCancel }: {
  H: ArtworkH
  message: { id: string; kind: string; via?: string; text: string }
  active?: boolean
  onStart: () => void
  onCancel: () => void
}) {
  if (message.via || (message.kind !== 'answer' && message.kind !== 'skip')) return null
  return H('button', {
    type: 'button',
    className: 'text-link prism-revise-entry',
    style: { display: 'block', marginTop: '5px', fontSize: '12.5px' },
    'aria-pressed': active ? true : undefined,
    onClick: active ? onCancel : onStart,
  }, active ? '取消修改' : '修改回答')
}

export function labGuide(guide: ScenarioGuide, candidates: LabCandidate[] = [], topic = ''): ScenarioGuide {
  const routes = candidates.filter(row => row.kind === 'route').map(({id,text}) => ({id,text}))
  const conditions = candidates.flatMap(row => row.kind === 'condition'
    ? [{id:row.id, label:row.text, values:[row.valueA,row.valueB] as [string,string], verified:null}] : [])
  // Only the two exact example topics carry the sample's time assumptions.
  const routeIds = new Map(guide.routes.map(r => [r.id, topic === guide.prompt && routes.find(row=>row.text===r.text)?.id]))
  const conditionIds = new Map(guide.conditions.map(c => [c.id, conditions.find(row =>
    row.label===c.label && row.values.every((value,i)=>value===c.values[i]))?.id]))
  const reasons = guide.reasons.flatMap(row => {
    const route = routeIds.get(row.route)
    return route && row.check === 'weeks' ? [{...row,route}] : []
  })
  const results = guide.results.flatMap(row => {
    const route = routeIds.get(row.route), condition = conditionIds.get(row.condition)
    return route && condition ? [{...row,route,condition}] : []
  })
  const feasible = guide.feasible.kind === 'cover' ? guide.feasible : {...guide.feasible,
    extra:guide.feasible.extra.flatMap(row => {
      const route = routeIds.get(row.route), condition = conditionIds.get(row.condition)
      return route && condition ? [{...row,route,condition}] : []
    })}
  return {...guide,routes,conditions,reasons,results,feasible}
}

export function exampleWeeks(matter: Matter, guide: ScenarioGuide, route: string, values: Record<string, number|null>) {
  if (matter.topic !== guide.prompt || !guide.reasons.some(r=>r.route===route && r.check==='weeks')) return []
  const metrics = Object.fromEntries(guide.metrics.map(m=>[m.id,values['metric/'+m.id] ?? null]))
  const result = weeks(matter,guide,route,values,metrics)
  return [{...result, id:'weeks/'+route, headline:result.text, source:'node', basis:'按输入计算', context:''}]
}

export function commandRevision(command: Command, matter?: Matter, state?: Workspace) {
  switch (command.type) {
    case 'geoAnnotate': return matter?.geoV2?.annotations[command.key]?.reviewRevision ?? 0
    case 'editClaim': case 'reframeTopic': return matter?.topicRevision
    case 'correct': return matter?.facts[command.condition]?.revision ?? matter?.conditions.find(c=>c.id===command.condition)?.revision
    case 'undo': {
      const correction = matter?.corrections.find(row => row.id === command.id)
      return correction && (matter?.facts[correction.condition]?.revision ?? matter?.conditions.find(row=>row.id===correction.condition)?.revision)
    }
    case 'configure': case 'setup': case 'labRoutes': return matter?.seq
    case 'route': return command.op==='add' ? 0 : 'targets' in command ? matter?.topicRevision : matter?.routeLedger?.find(route=>route.id===command.id)?.revision
    case 'condition': return (matter as (Matter & ConditionSuggestions) | undefined)
      ?.conditionSuggestions?.find(c=>c.id===command.id)?.revision ?? matter?.conditions.find(c=>c.id===command.id)?.revision ??
      matter?.clues.find(c=>c.condition===command.id)?.conditionRevision
    case 'conditionEffect': return matter?.conditions.find(c=>c.id===command.conditionId)?.revision
    case 'assist': return command.mode==='effects' ? ((matter as (Matter & ConditionSuggestions) | undefined)
      ?.conditionSuggestions?.find(c=>c.id===command.conditionId)?.revision ?? matter?.conditions.find(c=>c.id===command.conditionId)?.revision)
      : command.mode==='ask' && 'routeId' in command ? matter?.seq : undefined
    case 'reason': return matter?.reasons.find(row => row.id === command.id)?.revision
    case 'linkReason': return matter?.reasons.find(row => row.id === command.reasonId)?.revision ??
      matter?.setup?.unassociatedReasons?.find(row => row.id === command.reasonId)?.revision
    case 'clue': return matter?.clues.find(row => row.id === command.id)?.revision
    case 'profile':
    case 'profileSave': return state?.profiles.find(row => row.id === command.id)?.revision
    case 'profileReflect': return state?.reflections.find(row => row.id === command.id)?.revision
  }
}

// The receipt can arrive before SSE paints the saved premise list. Keep its editor open
// until the next confirmation can read the committed revision and its matching text.
export async function waitForReview(getCurrent: () => Matter | undefined, id: string, revision: number) {
  const deadline = Date.now() + 8000
  while (true) {
    const matter = getCurrent()
    if (matter?.id !== id || (matter.geoV2?.annotations['decision-review']?.reviewRevision ?? 0) >= revision) return
    if (Date.now() >= deadline) throw Error('复核已保存。刷新页面可查看最新内容。')
    await new Promise(resolve => setTimeout(resolve, 25))
  }
}

export async function waitForMatterSeq(getCurrent: () => Matter | undefined, id:string, seq:number) {
  const deadline = Date.now() + 8000
  while (true) {
    const matter = getCurrent()
    if (matter?.id !== id || matter.seq >= seq) return
    if (Date.now() >= deadline) throw Error('实验取值已保存，请刷新查看。')
    await new Promise(resolve=>setTimeout(resolve,25))
  }
}

export { BetaDecision } from '../ui/betaDecision'
export { BetaAccessGate } from '../ui/betaAccess'
export { BetaComposerTools, BetaDockStatus, BetaMemoryPanel } from '../ui/betaFeatures'
export { BetaProfile } from '../ui/betaProfile'
export { BetaProgress, BetaMemoryHint } from '../ui/betaProgress'
import { MemoryWhereNote } from '../ui/betaProgress'
export { getBetaFlags, isP1Backend, subscribeBetaFlags }

export function createCompetitionClient() {
  // 内测构建（__PRISM_BACKEND__='p1'）走 /api/p1 适配层；默认构建仍是旧接口，开关一拨即回。
  const remote = isP1Backend() ? createP1AdapterClient() : createRemoteClient()
  const pending = new Map<string, Promise<unknown>>()
  return {...remote, execute(command: Command, matterId: string | null, revision?: number) {
    // A slow autosave must never arrive after the configuration it preceded.
    if (!matterId || !['setup','configure','route','labAdd','labEdit','labRemove','labValue','labReset','labSaveScenario','labArchive','save'].includes(command.type))
      return remote.execute(command,matterId,revision)
    const write = (pending.get(matterId) ?? Promise.resolve()).catch(()=>{}).then(() => remote.execute(command,matterId,revision))
    pending.set(matterId,write)
    const release = () => { if(pending.get(matterId)===write) pending.delete(matterId) }
    void write.then(release,release)
    return write
  }}
}

type ExperimentRecord = Pin & { matter: string; topic: string; time: number }
type ExperimentClient = Pick<AnyPrismClient, 'watch'>
type ExperimentMatter = Pick<Matter, 'id' | 'pins' | 'topic' | 'updated'>
type ArchiveHooks = Pick<typeof import('react'), 'useEffect' | 'useState'>

export function useExperimentRecords(React: ArchiveHooks, api: ExperimentClient, state: ClientView['state'], enabled = true) {
  const [attempt, setAttempt] = React.useState(0)
  const [result, setResult] = React.useState<{ key: string; matters: ExperimentMatter[]; failed: boolean }>()
  // Offline rows already contain pins. Online directory entries need the authenticated matter stream.
  const ids = state.matters.filter(row => !isFullMatter(row)).map(({ id, updated }) => [id, updated])
  const key = JSON.stringify(ids)
  React.useEffect(() => {
    if (!enabled || key === '[]') return
    const ctl = new AbortController()
    const ids = (JSON.parse(key) as [string, number][]).map(([id]) => id)
    async function readMatter(id: string) {
      const lookup = new AbortController()
      const abort = () => lookup.abort()
      ctl.signal.addEventListener('abort', abort, { once: true })
      const timer = setTimeout(abort, 12_000)
      try {
        for await (const event of api.watch(id, undefined, lookup.signal)) {
          if (event.type === 'snapshot') return event.matter
          if (event.type === 'gone') return undefined
        }
        throw Error('Matter snapshot unavailable')
      } finally {
        clearTimeout(timer)
        ctl.signal.removeEventListener('abort', abort)
      }
    }
    async function load() {
      const matters: ExperimentMatter[] = []
      let failed = false
      for (let offset = 0; offset < ids.length && !ctl.signal.aborted; offset += 4) {
        const batch = await Promise.allSettled(ids.slice(offset, offset + 4).map(readMatter))
        for (const item of batch) {
          if (item.status === 'rejected') failed = true
          else if (item.value) matters.push(item.value)
        }
      }
      if (!ctl.signal.aborted) setResult({ key, matters, failed })
    }
    void load()
    return () => ctl.abort()
  }, [api, key, attempt, enabled])

  const loaded = result?.key === key ? result : undefined
  const records = new Map<string, ExperimentRecord>()
  function add(record: ExperimentRecord) {
    const id = record.matter + '/' + record.id
    if (!records.has(id)) records.set(id, record)
  }
  for (const archive of (state.experiments ?? []) as ExperimentRecord[]) add(archive)
  const localMatters = state.matters.filter(isFullMatter)
  for (const matter of [...localMatters, ...(loaded?.matters ?? [])]) {
    for (const pin of matter.pins) add({ ...pin, matter: matter.id, topic: pin.topic || matter.topic, time: pin.time ?? matter.updated })
  }
  for (const version of state.versions) {
    for (const pin of version.pins) add({ ...pin, matter: version.matter, topic: pin.topic || version.topic, time: pin.time ?? version.time })
  }
  return {
    records: [...records.values()].sort((a, b) => b.time - a.time),
    loading: enabled && !loaded && ids.length > 0,
    failed: loaded?.failed ?? false,
    retry: () => { setResult(undefined); setAttempt(value => value + 1) },
  }
}

// The archive supplies its own React renderer. Use its hooks in this panel too.
export function onlineDataPanel({React,H,api,notify}: any) {
  const [confirm,setConfirm] = React.useState(false)
  const [busy,setBusy] = React.useState(false)
  async function act(remove: boolean) {
    if (busy) return
    setBusy(true)
    try {
      if (remove) {
        await api.clearOnlineWorkspace()
        location.reload()
      } else {
        const data = await api.exportWorkspace()
        const url = URL.createObjectURL(new Blob([JSON.stringify(data,null,2)],{type:'application/json'}))
        const link = document.createElement('a')
        link.href=url
        link.download='prismagent-export.json'
        link.click()
        setTimeout(()=>URL.revokeObjectURL(url),2000)
        notify('已导出在线数据')
      }
    } catch (err) { notify(err instanceof Error ? err.message : '操作失败，请重试。') }
    finally { setBusy(false) }
  }
  const flags = getBetaFlags()
  const settings = isP1Backend() && flags.isolated && !flags.readonly && api.modelSettings &&
    H(ModelSettings, { react: React, demo: false, service: api.modelSettings, isolated: true,
      resumeDraft: location.hash === '#/profile/api' ? () => { location.hash = '#/' } : undefined })
  const panel = H('section',{className:'v2-profile-data'},H('h2',null,'数据管理'),
    H('p',null,'档案和决策按当前匿名访客保存。'),
    H('div',{style:{display:'flex',flexWrap:'wrap',gap:'10px',marginTop:'12px'}},
      H('button',{className:'v2-secondary',style:{minHeight:'42px',padding:'8px 18px'},disabled:busy,onClick:()=>act(false)},'导出数据'),
      H('button',{className:'v2-secondary',style:{minHeight:'42px',padding:'8px 18px'},disabled:busy,onClick:()=>setConfirm(true)},'删除在线数据')),
    confirm && H('div',{role:'alert',style:{marginTop:'12px',display:'grid',gap:'10px'}},
      H('p',{style:{margin:0}},isP1Backend() ? '删除当前访客的所有事项？此操作无法撤销。个人 API 请单独移除。' : '删除当前访客的所有决策、档案和个人 API 密钥？此操作无法撤销。'),
      H('div',{style:{display:'flex',flexWrap:'wrap',gap:'10px'}},
        H('button',{className:'v2-secondary',style:{minHeight:'40px',padding:'8px 16px'},disabled:busy,onClick:()=>setConfirm(false)},'取消'),
        H('button',{className:'danger',style:{minHeight:'40px',padding:'8px 16px'},disabled:busy,onClick:()=>act(true)},'确认删除'))))
  // 个人中心不放记忆设置：说明长期记忆在对话页右上角的进度面板里，不必在这里填基本信息。
  const where = isP1Backend() && H(MemoryWhereNote, { H })
  return H(React.Fragment, null, where, settings, panel)
}
export { RecallAnswer, RecallMissing, RecallText, RecallValue } from '../ui/recall'
export { canRevise, recordRevision } from './recall'
