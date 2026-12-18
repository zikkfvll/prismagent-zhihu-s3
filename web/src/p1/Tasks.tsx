import { useState } from 'react'
import type { Controls } from './App'
import { PermissionNote } from './Chat'
import type { Permission, Task, Tier } from './types'

const tiers = { quick: ['快速', 300000], standard: ['标准', 1000000], deep: ['深入', 3000000] } as const
const labels = { running: '执行中', paused: '等待你的回复', done: '已完成', partial: '部分完成', cancelled: '已取消',
  stale: '依据已变化', migration_required: '需迁移后继续' }
const money = (units: number) => '¥' + Number((units / 1_000_000).toFixed(6))

type Props = Controls & { request?: Extract<Permission, { purpose: 'start_task' }> }
function Plan({ controls, migrate }: { controls: Props; migrate?: Task }) {
  const { request, pending, run } = controls
  const [tier, choose] = useState<Tier>(migrate?.tier ?? request?.task.tier ?? 'quick')
  const [funding, pay] = useState(migrate?.funding ?? 'team')
  const [input, edit] = useState((migrate?.plan ?? request?.task.plan ?? []).join('\n'))
  const plan = input.split('\n').map(line => line.trim()).filter(Boolean)
  const approvedCostLimit = tiers[tier][1]
  return <form className="p1-box" onSubmit={event => {
    event.preventDefault()
    if (!plan.length || pending.length) return
    run(migrate ? 'task_migrate' : 'task_start', { tier, funding: tier === 'deep' ? 'personal' : funding, plan, approvedCostLimit,
      ...(migrate && { runId: migrate.runId, runVersion: migrate.runVersion }) }, () => edit(''))
  }}>
    {request && !migrate && <p>{request.task.goal}</p>}
    {migrate && <p>旧任务不会自动续跑。确认迁移会取消旧任务，按新计划重新分配额度。</p>}
    <label>执行计划（每行一步）<textarea rows={3} required value={input} onChange={e => edit(e.target.value)} /></label>
    <div className="p1-line">
      <label>任务档位<select value={tier} onChange={e => choose(e.target.value as Tier)}>
        {Object.entries(tiers).map(([key, [name]]) => <option key={key} value={key}>{name}</option>)}</select></label>
      <label>模拟额度来源<select value={tier === 'deep' ? 'personal' : funding} disabled={tier === 'deep'}
        onChange={e => pay(e.target.value as Task['funding'])}>
        <option value="team">团队</option><option value="personal">个人</option></select></label>
    </div>
    <small>仅执行本事项的已授权步骤。额度上限 {money(approvedCostLimit)}，本机模拟不产生实际费用。深入档限个人额度。</small>
    <button className="p1-primary" disabled={!plan.length || !!pending.length}>{migrate ? '确认计划与额度，迁移任务' : '确认计划与额度，开始任务'}</button>
  </form>
}
function Resume({ controls, task }: { controls: Controls; task: Task }) {
  const [text, set] = useState('')
  const [selected, choose] = useState<string[]>([])
  const { runId, runVersion, pause } = task
  if (!pause) return null
  const permission = pause.action === 'request_permission'
  return <div>
    {permission ? <>
      <PermissionNote value={pause.payload} />
      {pause.payload.purpose !== 'search' && <button onClick={() => controls.grant(pause.payload)}>查看授权范围</button>}
      <small>继续仅允许本次暂停时列出的请求。其他权限仍需单独授予。</small>
    </> : <>
      <label>{pause.payload.question}<input value={text} onChange={e => { choose([]); set(e.target.value) }} /></label>
      <small>{pause.payload.why}</small>
      {pause.payload.options.map(option => <button key={option.text} aria-pressed={selected.includes(option.text)} onClick={() => {
        const keep = pause.payload.options.filter(o => !o.exclusive && selected.includes(o.text)).map(o => o.text)
        const next = selected.includes(option.text) ? selected.filter(v => v !== option.text)
          : pause.payload.multi && !option.exclusive ? [...keep, option.text] : [option.text]
        choose(next)
        set(next.join('、'))
      }}>{option.text}</button>)}
    </>}
    <button disabled={!!controls.pending.length || !permission && !text.trim()} onClick={() => controls.run('task_resume',
      { runId, runVersion, ...(permission ? { approved: true } : { text: text.trim() }) })}>确认继续</button>
  </div>
}

export function Tasks(p: Props) {
  const { snapshot: { tasks, features }, pending, progress, run, mode } = p
  const writable = mode === 'normal' && features.taskMode
  const sending = pending.find(c => ['task_start', 'task_resume', 'task_migrate'].includes(c.kind))
  const event = sending && progress[sending.requestId]
  return <div className="p1-panel"><h1>任务</h1>
    {sending && <div className="p1-line"><p role="status">{event?.type === 'task_progress' ? `正在执行第 ${event.step} 步` : '正在提交计划…'}</p>
      <button onClick={() => run('task_cancel', { targetRequestId: sending.requestId })}>取消执行</button></div>}
    {tasks.map(t => <section className="p1-box" key={t.runId}>
      <h2>{tiers[t.tier][0]} · {labels[t.status]}</h2>
      {t.status === 'stale' && <p>事项、授权或可用版本已变化，旧任务内容不可读取。</p>}
      {!!t.plan.length && <ol>{t.plan.map((item, i) => <li key={i}>{item}</li>)}</ol>}
      {t.progress?.map(step => <small key={step.step}>第 {step.step} 步
        {step.actions.includes('read_source') ? ' · 已读取材料' : ''}
        {step.changeReason ? ' · ' + step.changeReason : ''}</small>)}
      {!!t.diffFields?.length && <p>已变化的设置 · {t.diffFields.join('、')}</p>}
      <small>模拟计费，不实际扣款。上限 {money(t.budget.limit)} · 预留 {money(t.budget.reserved)} · 待核 {money(t.budget.pending)} · 已结算 {money(t.budget.settled)}</small>
      {t.report && <>
        <p>{t.report.summary}</p>
        {t.report.findings.map((finding, i) => <p key={i}>{finding.text}
          <small>{finding.confidence === 'verified' ? '已核对' : '仍需核对'}</small></p>)}
        {!!t.report.open_questions.length && <p>尚待确认 · {t.report.open_questions.join('、')}</p>}
      </>}
      {t.status === 'paused' && writable && <Resume key={t.runVersion} task={t} controls={p} />}
      {['running', 'paused', 'migration_required'].includes(t.status) &&
        <button onClick={() => run('task_cancel', { runId: t.runId })}>取消任务</button>}
      {t.status === 'migration_required' && writable && <Plan controls={p} migrate={t} />}
    </section>)}
    {writable && !tasks.some(t => ['running', 'paused', 'migration_required'].includes(t.status)) && <Plan controls={p} />}
  </div>
}
