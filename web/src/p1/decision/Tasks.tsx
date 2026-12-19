import { useState } from 'react'
import type { Decision, Job, Plan, Research } from '../../../../packages/contracts/src/decision'
import type { Progress } from '../ports'
import type { Snapshot } from '../types'
import { purposes, withCheck } from './fields'
import type { Command, RequestPlan, Send } from './fields'

const tiers = { quick: ['快速', 0.3], standard: ['标准', 1], deep: ['深入', 3] } as const
const status = { running: '进行中', paused: '等待审查', done: '已完成', partial: '部分完成', cancelled: '已取消', stale: '已失效' }
const stages = ['生成五层剖面', '独立反方审查', '核对已授权原文', '解释冻结试算', '解释两版差异']
const money = (micros: number) => '¥' + (micros / 1_000_000).toFixed(6)

export function Approval({ request, snapshot, state, blocked, submit, cancel }: {
  request: RequestPlan; snapshot: Snapshot; state: Decision; blocked: boolean; submit: (input: Plan) => void; cancel: () => void
}) {
  const [tier, chooseTier] = useState<Plan['tier']>('quick')
  const [funding, chooseFunding] = useState<Plan['funding']>('team')
  const [budget, setBudget] = useState<number>(tiers.quick[1])
  const [pause, setPause] = useState(false)
  const [research, setResearch] = useState(request.purpose === 'research')
  const [query, setQuery] = useState('')
  const [sites, setSites] = useState<Research['sites']>([])
  const [materials, setMaterials] = useState<string[]>([])
  const [grant, approve] = useState<string>()
  const { purpose } = request
  // 回执只收编号与版本，摘要等展示字段不外发。
  const sources = snapshot.materials.filter(item => materials.includes(item.id)).map(({ id, version }) => ({ id, version }))
  const needsGrant = research || purpose === 'changes'
  const compare = state.comparison
  const current = compare?.rightId === 'current'
  // A material can be replaced or revoked without advancing the text revision.
  const scope = research ? JSON.stringify([query.trim(), sites, sources.map(row => [row.id, row.version]), snapshot.consentVersion])
    : request.purpose === 'changes' && request.comparisonId === compare?.id ? request.comparisonId : undefined
  const approved = !!scope && grant === scope
  const label = (id: string) => id === 'current' ? '当前草稿' :
    '第 ' + state.versions.find(row => row.id === id)?.number + ' 版'
  const valid = (!needsGrant || approved) && (!research || (snapshot.features.retrieval && query.trim() && (sites.length || sources.length)))
  return <form className="p2-stack" onSubmit={e => {
    e.preventDefault()
    if (!valid || blocked) return
    const settings = { tier, funding, approvedCostLimit: Math.round(budget * 1_000_000) }
    const search: Research = { query: query.trim(), sites, materials: sources, approved: true }
    if (request.purpose === 'experiment') submit({ ...settings, ...request })
    if (request.purpose === 'changes') submit({ ...settings, ...request, authorize: true })
    if (request.purpose === 'research') submit({ ...settings, purpose: 'research', research: search })
    if (request.purpose === 'profile') submit({ ...settings, purpose: 'profile', pauseBeforeReview: pause, ...(research && { research: search }) })
  }}>
    {purpose === 'profile' && <>
      <p>从已确认的路线、理由、前提和原话整理五层剖面，再由反方独立检查依据和反例。涉及盲点的变量须审查通过才可带入。</p>
      <label className="p2-check"><input type="checkbox" checked={pause}
        onChange={e => setPause(e.target.checked)} />审查前暂停，先让我看剖面</label>
      {snapshot.features.retrieval && <label className="p2-check"><input type="checkbox" checked={research}
        onChange={e => { setResearch(e.target.checked); approve(undefined) }} />同时调研指定来源</label>}
    </>}
    {request.purpose === 'experiment' && <p>只解释情景 {state.scenarios.findIndex(row => row.id === request.scenarioId) + 1} 的冻结输入、计算规则与结果。不会更改事实或试算值。</p>}
    {purpose === 'changes' && compare && <p>本次只读取{label(compare.leftId)}、{label(compare.rightId)}和程序差异，逐项建议变化原因。最终分类由你选择。</p>}
    {research && <fieldset className="p2-tile" onChange={() => approve(undefined)}>
      <legend>调研范围</legend>
      <label>检索词<input value={query} required maxLength={80} placeholder="输入用于核对当前主张的短词"
        onChange={e => setQuery(e.target.value)} /></label>
      <p>本次在本机模拟检索。每站只收到上方检索词，仅核对获准原文的前 1,000 个字符。请勿填入私人信息。</p>
      {(['alpha.example', 'beta.example'] as const).map(site => <label key={site} className="p2-check">
        <input type="checkbox" checked={sites.includes(site)}
          onChange={e => setSites(withCheck(sites, site, e.target.checked))} />{site}</label>)}
      {snapshot.features.retrieval && snapshot.materials.map((material, i) => <label className="p2-check" key={material.id}>
        <input type="checkbox" checked={materials.includes(material.id)}
          disabled={!materials.includes(material.id) && materials.length >= 4} onChange={e =>
          setMaterials(withCheck(materials, material.id, e.target.checked))} />
        本地材料 {i + 1} · 第 {material.version} 版 · {material.id.slice(-6)}</label>)}
      {!sites.length && !sources.length && <small>请选择至少一个站点或一份材料。</small>}
    </fieldset>}
    <div className="p2-pair">
      <label>任务档位
        <select value={tier} onChange={e => {
          const next = e.target.value as Plan['tier']
          chooseTier(next); setBudget(tiers[next][1])
          if (next === 'deep') chooseFunding('personal')
        }}>
          {Object.entries(tiers).map(([key, [label, max]]) => <option key={key} value={key}>{label} · 上限 ¥{max}</option>)}
        </select>
      </label>
      <label>模拟资金
        <select value={funding} disabled={tier === 'deep'} onChange={e => chooseFunding(e.target.value as Plan['funding'])}>
          <option value="team">团队</option><option value="personal">个人</option>
        </select>
      </label>
    </div>
    <label>本次模拟费用上限（元）
      <input type="number" required min="0.000001" step="0.000001" max={tiers[tier][1]} inputMode="decimal"
        value={Number.isNaN(budget) ? '' : budget} onChange={e => setBudget(e.target.valueAsNumber)} />
    </label>
    <small>本机离线模拟，不会实际扣费。可填至小数点后六位，所有步骤共用一次预算。</small>
    {needsGrant && grant && !approved && <p role="alert">授权范围已有变化，请重新核对。</p>}
    {needsGrant && <label className="p2-check">
      <input type="checkbox" required checked={approved} onChange={e => approve(e.target.checked ? scope : undefined)} />
      {research ? '仅允许本次使用以上检索词和选中的来源' : current ? '仅允许本次解释所选版本和当前草稿' : '仅允许本次解释这两个版本'}
    </label>}
    <div className="p2-footer">
      <button type="button" className="p2-plain" onClick={cancel}>
        {purpose === 'changes' || purpose === 'experiment' ? '暂不解释' : '取消'}</button>
      <button type="submit" className="p2-main" disabled={blocked || !valid}>确认并开始</button>
    </div>
  </form>
}

export function TaskStatus({ task, ticket, event, send, blocked, readonly }: {
  task?: Job; ticket?: string; event?: Progress; send: Send; blocked: boolean; readonly: boolean
}) {
  if (!task && !ticket) return null
  const waiting = !!ticket || task?.status === 'running'
  const running = task?.status === 'paused' || waiting
  const latest = !ticket || task?.status === 'running' || task?.runId === event?.runId
  const title = task && latest ? purposes[task.purpose] : '决策任务'
  const stage = typeof event?.stage === 'string' && stages.includes(event.stage) ? event.stage : '正在核对'
  const cancel: Command | undefined = ticket ? { kind: 'decision_cancel', targetRequestId: ticket }
    : task && { kind: 'decision_cancel', runId: task.runId }
  return <section className="p2-task" aria-label="决策任务" data-running={waiting}
    data-run-id={latest ? task?.runId : undefined} data-run-status={latest ? task?.status : undefined}>
    <div className="p2-row">
      <strong role="status">{title} · {waiting ? stage : task && status[task.status]}</strong>
      <div className="p2-actions">
        {task?.status === 'paused' && !waiting && <button className="p2-main" disabled={blocked}
          onClick={() => send({ kind: 'decision_resume', runId: task.runId, runVersion: task.runVersion, approved: true })}>
          继续反方审查</button>}
        {running && cancel && <button onClick={() => send(cancel)}>取消任务</button>}
        {task && latest && task.status === 'running' && task.purpose !== 'experiment' &&
          <button disabled={readonly} onClick={() => send({ kind: 'decision_revoke', runId: task.runId })}>撤回本次授权</button>}
      </div>
    </div>
    {running && <small>已发出的模拟调用仍计入预算。修改配置、条件或判断会停止当前任务。</small>}
    {task && latest && <>
      {task.missing.length > 0 && <p>未完成　{task.missing.join('、')}</p>}
      {task.status === 'partial' && !waiting && <small>可先核对已有结果，手动调整或写下判断。再次发起任务时需重新确认预算。</small>}
      <details><summary>已完成 {task.steps} 步 · 查看模拟账单</summary>
        <p>已结算 {money(task.budget.settled)}　预留 {money(task.budget.reserved)}　待核 {money(task.budget.pending)}　上限 {money(task.budget.limit)}</p>
      </details>
    </>}
  </section>
}
