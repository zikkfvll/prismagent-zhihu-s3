import { useState } from 'react'
import type { FormEvent } from 'react'
import type { Config, Effect } from '../../../../packages/contracts/src/decision'
import type { Message } from '../types'
import { G } from '../../ui/glyphs'
import { bits, effects, withCheck } from './fields'
import type { Command } from './fields'

const id = () => crypto.randomUUID()
const blankRoute = () => ({ id: id(), label: '', accepted: false })
const blank = (): Config => ({ routes: [blankRoute(), blankRoute()], reasons: [], lean: null, assumption: '', conditions: [] })

function clean(input: Config) {
  const c = structuredClone(input)
  c.assumption = c.assumption.trim()
  c.routes.forEach(route => { route.label = route.label.trim() })
  c.reasons.forEach(reason => { reason.text = reason.text.trim() })
  c.conditions.forEach(condition => {
    condition.label = condition.label.trim()
    bits.forEach(i => { condition.options[i] = condition.options[i].trim() })
  })
  return c
}

function validation(c: Config) {
  if (c.routes.some(route => !route.label) || c.reasons.some(reason => !reason.text)) return '请填写路线和已添加的理由。'
  if (new Set(c.routes.map(route => route.label.normalize('NFKC'))).size !== c.routes.length) return '请给每条路线取不同的名字。'
  if (new Set(c.conditions.map(item => item.label.normalize('NFKC'))).size !== c.conditions.length) return '条件名重复了，请换个名字。'
  if (c.conditions.some(({ label, options }) => !label || options.some(item => !item) || options[0].normalize('NFKC') === options[1].normalize('NFKC'))) {
    return '每项条件都需要名称和两个不同的取值。'
  }
}

export function Setup({ initial, messages, fresh, blocked, commit }: {
  initial: Config | null
  messages: Message[]
  fresh: boolean
  blocked: boolean
  commit: (command: Command) => void
}) {
  const [c, setConfig] = useState<Config>(() => initial ?? blank())
  const [text, setText] = useState('')
  const [error, setError] = useState('')
  const latest = messages[messages.length - 1]
  const basis = latest && c.basis?.messageId === latest.id && c.basis.version === latest.version ? latest : undefined
  const time = c.weekLimit !== undefined
  const routeName = (index: number) => c.routes[index].label || '路线 ' + (index + 1)
  function edit(fn: (next: Config) => void) {
    const next = structuredClone(c)
    fn(next)
    setConfig(next)
    setError('')
  }
  function removeReason(next: Config, reasonId: string) {
    next.reasons = next.reasons.filter(reason => reason.id !== reasonId)
    for (const item of next.conditions) item.reasonIds = item.reasonIds.filter(value => value !== reasonId)
  }
  function submit(event: FormEvent) {
    event.preventDefault()
    const config = clean(c)
    const issue = validation(config)
    if (issue) return setError(issue)
    if (!config.conditions.length) delete config.weekLimit
    if (fresh && !text.trim()) return setError('请先写下这次要比较的问题。')
    if (!basis) delete config.basis
    commit(fresh ? { kind: 'decision_init', text: text.trim(), config } : { kind: 'decision_configure', config })
  }
  return <form onSubmit={submit} className="p2-stack">
    {fresh ? <label>这次想比较什么？
      <textarea required maxLength={4000} rows={2} value={text} onChange={e => setText(e.target.value)} placeholder="写下你要做的决定" />
    </label> : <label>作为依据的原话
      <select value={basis?.id ?? ''} onChange={e => edit(next => {
        const message = messages.find(m => m.id === e.target.value)
        if (message) next.basis = { messageId: message.id, version: message.version }
        else delete next.basis
      })}>
        <option value="">只做试算，暂不选原话</option>
        {latest && <option value={latest.id}>最新原话 · 第 {latest.version} 版　{latest.text.slice(0, 40)}</option>}
      </select>
    </label>}
    {!fresh && basis && <q className="p2-quote">{basis.text}</q>}

    <div>
      <h3>比较哪些路线？</h3>
      <p>可录入两到三条。勾选后才纳入正式比较。要生成剖面，还需要为各路线写下理由。</p>
    </div>
    {c.routes.map(({ id: routeId, label, accepted }, i) => <fieldset key={routeId} className="p2-tile">
      <legend>路线 {i + 1}</legend>
      <div className="p2-row">
        <input required maxLength={100} aria-label={'路线 ' + (i + 1) + ' 名称'} placeholder="路线名称" value={label}
          onChange={e => edit(next => { next.routes[i].label = e.target.value })} />
        <label className="p2-check"><input type="checkbox" checked={accepted}
          onChange={e => edit(next => { next.routes[i].accepted = e.target.checked; if (!e.target.checked && next.lean === routeId) next.lean = null })} />认可这条路线</label>
        {c.routes.length > 2 && <button type="button" className="p2-plain" onClick={() => edit(next => {
          next.routes.splice(i, 1)
          if (next.lean === routeId) next.lean = null
          for (const reason of c.reasons) if (reason.routeId === routeId) removeReason(next, reason.id)
          for (const item of next.conditions) if (item.effects) item.effects = item.effects.filter(row => row.routeId !== routeId)
        })}>移除路线</button>}
      </div>
      {c.reasons.map((reason, j) => reason.routeId === routeId && <div className="p2-row" key={reason.id}>
        <input required maxLength={300} value={reason.text} placeholder="为什么考虑它？" aria-label={routeName(i) + '的理由'}
          onChange={e => edit(next => { next.reasons[j].text = e.target.value })} />
        <button type="button" className="p2-plain" onClick={() => edit(next => removeReason(next, reason.id))}>移除理由</button>
      </div>)}
      <button type="button" className="p2-plain" disabled={c.reasons.length >= 24} onClick={() => edit(next =>
        next.reasons.push({ id: id(), routeId, text: '' }))}><G name="plus" size={16} />添加理由</button>
    </fieldset>)}
    {c.routes.length < 3 && <button type="button" onClick={() => edit(next => next.routes.push(blankRoute()))}>添加第三条路线</button>}

    <div className="p2-pair">
      <label>目前的倾向
        <select value={c.lean ?? ''} onChange={e => edit(next => { next.lean = e.target.value || null })}>
          <option value="">暂未填写</option>
          <option value="none">没有倾向</option>
          <option value="unsure">还不确定</option>
          <option value="declined">不想讨论倾向</option>
          {c.routes.map((route, i) => <option disabled={!route.accepted} key={route.id} value={route.id}>{routeName(i)}</option>)}
        </select>
      </label>
      <label>前提或假设<input maxLength={300} placeholder="成立需要什么前提？" value={c.assumption}
        onChange={e => edit(next => { next.assumption = e.target.value })} /></label>
    </div>
    <div>
      <h3>哪些条件会改变判断？</h3>
      <p>最多八项，每项可比较两种情况。可在下方关联理由，分别填写对各路线的影响。</p>
      <label className="p2-check"><input type="checkbox" checked={time} onChange={e => edit(next => {
        if (e.target.checked) {
          next.weekLimit = NaN
          next.conditions.forEach(item => { item.weeks = [NaN, NaN] })
        } else {
          delete next.weekLimit
          next.conditions.forEach(item => { delete item.weeks })
        }
      })} />按周核对总时长</label>
      {time && <label>期限（周）<input type="number" min={0} max={520} required inputMode="numeric"
        value={Number.isNaN(c.weekLimit) ? '' : c.weekLimit}
        onChange={e => edit(next => { next.weekLimit = e.target.valueAsNumber })} /></label>}
    </div>
    {c.conditions.map((item, i) => <fieldset key={item.id} className="p2-tile">
      <legend>条件 {i + 1}</legend>
      <div className="p2-row">
        <input required maxLength={100} aria-label={'条件 ' + (i + 1) + ' 名称'} value={item.label} placeholder="条件名称"
          onChange={e => edit(next => { next.conditions[i].label = e.target.value })} />
        <button type="button" className="p2-plain" onClick={() => edit(next => {
          next.conditions.splice(i, 1)
          if (!next.conditions.length) delete next.weekLimit
        })}>移除条件</button>
      </div>
      <div className="p2-pair">
        {bits.map(bit => <div key={bit}>
          <label>取值 {bit + 1}<input required maxLength={100} value={item.options[bit]}
            onChange={e => edit(next => { next.conditions[i].options[bit] = e.target.value })} /></label>
          {time && <label>所需周数 {bit + 1}<input type="number" min={0} max={520} required inputMode="numeric"
            value={Number.isFinite(item.weeks?.[bit]) ? item.weeks?.[bit] : ''}
            onChange={e => edit(next => { next.conditions[i].weeks![bit] = e.target.valueAsNumber })} /></label>}
        </div>)}
      </div>
      {c.reasons.length > 0 && <div>
        <span>关联理由</span>
        {c.reasons.map(reason => <label className="p2-check" key={reason.id}>
          <input type="checkbox" checked={item.reasonIds.includes(reason.id)} onChange={e => edit(next => {
            next.conditions[i].reasonIds = withCheck(item.reasonIds, reason.id, e.target.checked)
          })} />{reason.text || '待填写的理由'}</label>)}
      </div>}
      <details><summary>对各条路线的影响</summary>
        {c.routes.map(({ id: routeId }, j) => <div key={routeId}>
          <strong>{routeName(j)}</strong>
          <div className="p2-pair">{bits.map(bit => <label key={bit}>{item.options[bit] || '取值 ' + (bit + 1)}
            <select aria-label={routeName(j) + '，' + (item.options[bit] || '取值 ' + (bit + 1)) + '的影响'}
              value={item.effects?.find(row => row.routeId === routeId)?.values[bit] ?? ''}
              onChange={e => edit(next => {
                const rows = next.conditions[i].effects ??= []
                let row = rows.find(option => option.routeId === routeId)
                if (!row) rows.push(row = { routeId, values: [null, null] })
                row.values[bit] = (e.target.value || null) as Effect
              })}>
              <option value="">尚不清楚</option>
              {Object.entries(effects).map(([key, value]) => <option key={key} value={key}>{value}</option>)}
            </select>
          </label>)}</div>
        </div>)}
      </details>
    </fieldset>)}
    {c.conditions.length < 8 && <button type="button" onClick={() => edit(next => {
      next.conditions.push({ id: id(), label: '', options: ['', ''], reasonIds: [], ...(time && { weeks: [NaN, NaN] }) })
    })}><G name="plus" size={16} />添加条件</button>}
    {initial && <p>修改配置会清除当前剖面和调研。重命名或更换取值的条件需重新核实。冻结情景仍保留原配置。</p>}
    {error && <p role="alert">{error}</p>}
    <div className="p2-footer">
      <button className="p2-main" disabled={blocked} type="submit">确认路线与条件</button>
    </div>
  </form>
}
