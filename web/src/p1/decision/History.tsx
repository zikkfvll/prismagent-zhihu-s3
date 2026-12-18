import { useState } from 'react'
import type { Category, Decision, Diff, Draft, History } from '../../../../packages/contracts/src/decision'
import { G } from '../../ui/glyphs'
import { Dialog } from './Dialog'
import type { Command, Controls } from './fields'
import { Outcome, Scenarios } from './Lab'

const categories = { fact: '事实变化', preference: '偏好变化', assumption: '假设变化', other: '其他' }

export function Judgment({ draft, blocked, commit }: {
  draft?: Draft; blocked: boolean; commit: (command: Command) => void
}) {
  const [stance, setStance] = useState(draft?.stance ?? '')
  const [reason, setReason] = useState(draft?.reason ?? '')
  const [next, setNext] = useState(draft?.next ?? '')
  return <form className="p2-stack" onSubmit={e => {
    e.preventDefault()
    commit({ kind: 'decision_draft', stance: stance.trim(), reason: reason.trim(), next: next.trim() })
  }}>
    <label>我的判断<textarea required maxLength={300} rows={3} value={stance} onChange={e => setStance(e.target.value)} /></label>
    <label>理由（选填）<textarea maxLength={1000} rows={2} value={reason} onChange={e => setReason(e.target.value)} /></label>
    <label>下一步（选填）<input maxLength={300} value={next} onChange={e => setNext(e.target.value)} /></label>
    <p>草稿会保留在本事项中。只有你选择存版时才会新增正式版本。</p>
    <button className="p2-main" disabled={blocked || !stance.trim()}>保留判断草稿</button>
  </form>
}

function Summary({ draft }: { draft: Draft }) {
  return <>
    <p className="p2-stance">{draft.stance}</p>
    {draft.reason && <p><strong>理由　</strong>{draft.reason}</p>}
    {draft.next && <p><strong>下一步　</strong>{draft.next}</p>}
  </>
}

const sourceName = (row: History) => '事项 ' + row.matterId.slice(-6) + ' · 话题 ' + row.topic + ' · 第 ' + row.number + ' 版'
const duplicate = (state: Decision, label: string) =>
  state.config?.conditions.some(item => item.label.normalize('NFKC').trim() === label.normalize('NFKC').trim())

function References({ state, controls }: { state: Decision; controls: Controls }) {
  const { history, references } = state
  const [versionId, setVersion] = useState('')
  const [conditionId, setCondition] = useState('')
  const source = history.find(row => row.versionId === versionId)
  const selected = source?.conditions.find(item => item.id === conditionId)
  const full = (state.config?.conditions.length ?? 0) >= 8
  const timed = state.config?.weekLimit !== undefined
  const granted = references.some(row => row.versionId === versionId && row.conditionId === conditionId)
  return <section className="p2-card" aria-label="跨事项引用">
    <h3 tabIndex={-1} data-p2-jump="references"><G name="link" />引用历史条件</h3>
    {!history.length && !references.length && <p>其他事项存版后，可在这里选择其中一项条件。</p>}
    {history.length > 0 && <>
      <div className="p2-pair">
        <label>来源版本
          <select value={source?.versionId ?? ''} onChange={e => { setVersion(e.target.value); setCondition('') }}>
            <option value="">选择本人历史版本</option>
            {history.map(row => <option key={row.versionId} value={row.versionId}>{sourceName(row)}　{row.conditions.map(item => item.label).join('、')}</option>)}
          </select>
        </label>
        <label>允许引用的条件
          <select disabled={!source} value={selected?.id ?? ''} onChange={e => setCondition(e.target.value)}>
            <option value="">只选一项</option>
            {source?.conditions.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
          </select>
        </label>
      </div>
      {source && selected && !granted && <div className="p2-note">
        <p>允许当前事项在试算中读取「{selected.label}」的定义和当时取值。授权后仍需手动带入，不会记为长期偏好。</p>
        {timed && <p>本事项按周试算。授权后会核对历史条件是否也有周数。</p>}
        {(full || duplicate(state, selected.label)) && <p>条件已满或已存在同名条件，请先编辑当前配置。</p>}
        <button disabled={controls.blocked || full || duplicate(state, selected.label) || state.gate.stale} onClick={() => controls.send({
          kind: 'decision_history_grant', sourceMatterId: source.matterId, sourceTopic: source.topic, versionId, conditionId,
        })}>授权这一项</button>
      </div>}
    </>}
    {references.map(row => {
      const owner = history.find(item => item.versionId === row.versionId)
      const label = owner?.conditions.find(item => item.id === row.conditionId)?.label
      const missingWeeks = !row.used && timed && row.hasWeeks === false
      return <div key={row.id} className="p2-reference" data-reference-id={row.id}>
        <strong>{label ?? '历史条件'}</strong>
        <p>{owner && sourceName(owner)} · {row.used ? '已带入' : '已授权，尚未带入'}</p>
        {missingWeeks && <p className="p2-note">这项条件没有周数。可在实验室编辑配置，取消按周核对后再带入，或在这里撤销引用。</p>}
        <div className="p2-actions">
          {!row.used && <button disabled={controls.blocked || full || !label || missingWeeks || duplicate(state, label) || state.gate.stale} onClick={() =>
            controls.send({ kind: 'decision_history_use', referenceId: row.id })}>带入实验室</button>}
          <button disabled={controls.readonly} onClick={() => controls.send({ kind: 'decision_history_revoke', referenceId: row.id })}>撤销引用</button>
        </div>
        <small>撤销后停用该条件，相关情景仅供回看。</small>
      </div>
    })}
  </section>
}

function Difference({ diff, comparisonId, controls }: { diff: Diff; comparisonId: string; controls: Controls }) {
  const [choice, choose] = useState<Category | ''>(diff.choice ?? '')
  return <section className="p2-tile" data-diff-id={diff.id}>
    <h4>{diff.field}</h4>
    <div className="p2-pair">
      <p><small>之前</small>{diff.before || '未填写'}</p>
      <p><small>之后</small>{diff.after || '未填写'}</p>
    </div>
    {diff.suggestion && <p className="p2-quote">解释建议 · {categories[diff.suggestion]}　{diff.reason}</p>}
    <div className="p2-row">
      <label>我的分类
        <select value={choice} onChange={e => choose(e.target.value as Category | '')}>
          <option value="">尚未选择</option>
          {Object.entries(categories).map(([key, name]) => <option value={key} key={key}>{name}</option>)}
        </select>
      </label>
      <button disabled={controls.blocked || !choice || choice === diff.choice} onClick={() => {
        if (choice) void controls.send({ kind: 'decision_classify', comparisonId, diffId: diff.id, choice })
      }}>确认分类</button>
    </div>
  </section>
}

function Compare({ state, controls }: { state: Decision; controls: Controls }) {
  const versions = state.versions.filter(row => !row.readOnly)
  const [left, setLeft] = useState('')
  const [right, setRight] = useState('')
  const current = !!state.draft && !state.gate.stale
  if (!versions.length || (versions.length === 1 && !current)) return null
  const visible = (id: string) => id === 'current' ? current : versions.some(row => row.id === id)
  const comparison = state.comparison && visible(state.comparison.leftId) && visible(state.comparison.rightId) ?
    state.comparison : undefined
  const from = versions.find(v => v.id === left) ?? versions[0]
  const to = (current && (right === 'current' || versions.length === 1)) ? 'current' :
    (versions.find(v => v.id === right) ?? versions[versions.length - 1]).id
  const options = versions.map(row => <option value={row.id} key={row.id}>第 {row.number} 版　{row.draft.stance}</option>)
  const source = (id: string) => id === 'current' ? '当前草稿' : '第 ' + versions.find(v => v.id === id)?.number + ' 版'
  return <section className="p2-card" aria-label="对照判断版本">
    <h3>版本对照</h3>
    <p>先用程序找出差异。对照当前草稿不会新增版本。如需解释，再单独授权。</p>
    <div className="p2-pair">
      <label>之前<select value={from.id} onChange={e => setLeft(e.target.value)}>{options}</select></label>
      <label>之后<select value={to} onChange={e => setRight(e.target.value)}>
        {options}
        {current && <option value="current">当前草稿　{state.draft!.stance}</option>}
      </select></label>
    </div>
    <button disabled={controls.blocked || from.id === to}
      onClick={() => controls.send({ kind: 'decision_compare', leftId: from.id, rightId: to })}>
      {to === 'current' ? '与当前草稿对照' : '比较两版'}</button>
    {comparison && <div className="p2-stack" key={comparison.id} data-comparison-id={comparison.id}>
      <h4 tabIndex={-1} data-p2-jump="compare">{source(comparison.leftId)} → {source(comparison.rightId)}</h4>
      {comparison.diffs.length === 0 ? <p>两版没有差异。</p> : <>
        <div className="p2-actions">
          <button disabled={!controls.canRun} onClick={() => controls.plan({
            purpose: 'changes', comparisonId: comparison.id,
          })}>解释版本变化</button>
          {comparison.authorized && comparison.runId && <button disabled={controls.readonly} onClick={() => controls.send({
            kind: 'decision_revoke', runId: comparison.runId!,
          })}>撤回解释授权</button>}
        </div>
        {comparison.diffs.map(diff => <Difference key={diff.id + (diff.choice ?? '')} diff={diff}
          comparisonId={comparison.id} controls={{ ...controls, blocked: controls.blocked || state.gate.stale }} />)}
      </>}
    </div>}
  </section>
}

export function Timeline({ state, controls, write }: {
  state: Decision; controls: Controls; write: () => void
}) {
  const { draft, versions } = state
  const canSave = !state.gate.stale && state.result.length >= 2
  const [removeId, setRemove] = useState<string>()
  const remove = versions.find(row => row.id === removeId)
  return <>
    <section className="p2-card" aria-label="判断草稿">
      <div className="p2-row">
        <h3 tabIndex={-1} data-p2-jump="judgment">我的判断{draft?.declined && ' · 已拒存'}</h3>
        <button disabled={controls.blocked || state.gate.stale} onClick={write}>{draft ? '修改草稿' : '撰写草稿'}</button>
      </div>
      {draft ? <>
        <Summary draft={draft} />
        {!canSave && <p>存版前，请先核对原话并认可至少两条路线。</p>}
        <div className="p2-actions">
          {!draft.declined && <button disabled={controls.blocked}
            onClick={() => controls.send({ kind: 'decision_decline' })}>不存版，保留草稿</button>}
          <button className="p2-main" disabled={controls.blocked || !canSave} onClick={() =>
            controls.send({ kind: 'decision_save' })}>保存为新版本</button>
        </div>
      </> : <p>可以先写下自己的判断，稍后再决定是否存版。</p>}
    </section>
    <section className="p2-card" aria-label="版本记录">
      <h3><G name="book" />认知历程</h3>
      {!versions.length && <p>还没有正式版本。每次主动存版都会保留当时的判断和条件。</p>}
      <div className="p2-river">
        {versions.map(row => <details key={row.id} data-version-id={row.id}>
          <summary>第 {row.number} 版　{row.draft.stance}</summary>
          <Summary draft={row.draft} />
          <Outcome {...row} />
          <p>试算规则　{row.ruleVersion}{row.readOnly && ' · 仅回看'}</p>
          <button disabled={controls.blocked} className="p2-danger" onClick={() => setRemove(row.id)}>删除这一版</button>
        </details>)}
      </div>
    </section>
    <Compare state={state} controls={controls} />
    <References state={state} controls={controls} />
    <Scenarios list={state.scenarios.filter(item => item.archived)} controls={controls} />
    {remove && <Dialog title={'删除第 ' + remove.number + ' 版？'} close={() => setRemove(undefined)}>
      <p>此操作不可撤销。该版本的授权和引用会失效，其他事项中依赖这一版的情景和判断也会清除。</p>
      <div className="p2-actions">
        <button onClick={() => setRemove(undefined)}>返回</button>
        <button className="p2-danger" disabled={controls.blocked} onClick={async () => {
          await controls.send({ kind: 'decision_delete_version', versionId: remove.id })
          setRemove(undefined)
        }}>确认删除版本</button>
      </div>
    </Dialog>}
  </>
}
