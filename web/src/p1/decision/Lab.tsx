import { useState } from 'react'
import type { Bit, Condition, Config, Decision, Result, Scenario, Value } from '../../../../packages/contracts/src/decision'
import { G } from '../../ui/glyphs'
import { Dialog } from './Dialog'
import { bits, effects, readOnlyBoard } from './fields'
import type { Controls } from './fields'

export function Outcome({ config, result }: { config: Config; result: Result[] }) {
  return <div className="p2-results">
    {result.map(route => <section key={route.routeId} className="p2-route" data-route-id={route.routeId}>
      <h4>{config.routes.find(r => r.id === route.routeId)?.label}</h4>
      {route.weeks && <p className={'p2-weeks ' + route.weeks.state}>
        {route.weeks.total === null ? '待补全时长' : '合计 ' + route.weeks.total + ' 周'}
        {' · 期限 ' + route.weeks.limit + ' 周'}
        {route.weeks.state === 'over' ? '，已超期' : route.weeks.state === 'fits' ? '，在期限内' : ''}
      </p>}
      {route.lines.length === 0 && <p>还没有可比较的条件。</p>}
      {route.lines.map(line => {
        const item = config.conditions.find(row => row.id === line.conditionId)
        if (!item) return null
        return <div className="p2-line" key={item.id}>
          <span>{item.label}
            <small>{line.value === null ? '待填写' : item.options[line.value]}
              {line.value !== null && item.weeks && ' · ' + item.weeks[line.value] + ' 周'}
              {line.basis === 'fact' ? ' · 已核实' : line.basis === 'trial' ? ' · 试算' : ''}</small>
          </span>
          <strong className={line.effect ?? 'unknown'}>{line.effect ? effects[line.effect] : '尚不清楚'}</strong>
        </div>
      })}
    </section>)}
  </div>
}

function Variable({ item, value, controls, selectedInProfile }: {
  item: Condition; value?: Value; controls: Controls; selectedInProfile: boolean
}) {
  const [correction, setCorrection] = useState<{ bit?: Bit; version: number }>()
  const { send, blocked } = controls
  const locked = value?.verified != null
  const selected = value?.verified ?? value?.value
  return <section className="p2-variable" aria-label={item.label} data-condition-id={item.id}>
    <div className="p2-row">
      <h4 tabIndex={-1} data-p2-jump={'condition-' + item.id}>{item.label}</h4>
      <small>{value?.referenceId && '历史引用 · '}{selectedInProfile && '剖面选入 · '}
        {locked ? '已核实并锁定' : selected == null ? '未设值' : '试算中'}</small>
    </div>
    <div className="p2-segment">
      {bits.map(bit => <button key={bit} aria-pressed={selected === bit} disabled={blocked || locked}
        onClick={() => { if (selected !== bit) void send({ kind: 'decision_value', conditionId: item.id, value: bit }) }}>
        {item.options[bit]}{item.weeks && ' · ' + item.weeks[bit] + ' 周'}
      </button>)}
    </div>
    <div className="p2-actions">
      {!locked && <button className="p2-plain" disabled={blocked || selected == null}
        onClick={() => send({ kind: 'decision_value', conditionId: item.id, value: null })}>清空</button>}
      <button className="p2-plain" disabled={blocked}
        onClick={() => setCorrection({ version: controls.version })}>{locked ? '更正事实' : '核实事实'}</button>
      {value?.correctionId && <button className="p2-plain" disabled={blocked}
        onClick={() => send({ kind: 'decision_undo', correctionId: value.correctionId! })}>撤销事实更正</button>}
    </div>
    {correction && <Dialog title="核实这项事实" close={() => setCorrection(undefined)}>
      <h3>{item.label}</h3>
      <p>当前{locked ? '事实' : '试算'}为「{selected == null ? '未设置' : item.options[selected]}」。请选择已核实的情况，确认后将锁定，可随时撤销。</p>
      {bits.map(bit => <label className="p2-check" key={bit}>
        <input type="radio" name="fact" checked={correction.bit === bit} onChange={() => setCorrection({ ...correction, bit })} />
        {item.options[bit]}</label>)}
      {controls.version !== correction.version && <p role="alert">条件已更新，请关闭后重新核对。</p>}
      <button className="p2-main" disabled={blocked || correction.bit === undefined || controls.version !== correction.version} onClick={async () => {
        if (correction.bit === undefined) return
        await send({ kind: 'decision_correct', conditionId: item.id, value: correction.bit })
        setCorrection(undefined)
      }}>确认并锁定</button>
    </Dialog>}
  </section>
}

export function Scenarios({ list, controls }: { list: Scenario[]; controls: Controls }) {
  if (!list.length) return null
  return <section className="p2-card" aria-label="冻结情景">
    <h3>冻结情景</h3>
    <p>每份情景保留当时的条件与规则。归档独立于判断版本。</p>
    {list.map((scenario, i) => <details data-scenario-id={scenario.id} key={scenario.id}>
      <summary data-p2-jump={'scenario-' + scenario.id}>情景 {i + 1}{scenario.archived && ' · 已归档'}{scenario.readOnly && ' · 仅回看'}</summary>
      <p>优先使用已核实的事实，其余按当时的试算值计算。缺少取值或影响时保留未知。</p>
      <small>规则版本　{scenario.ruleVersion}</small>
      <Outcome {...scenario} />
      {scenario.readOnly ? <p>依据或授权有变，保留当时的结果，已停止重算和解释。</p> :
        scenario.explanation?.map((line, j) => <p key={j} className="p2-quote">
          <strong>{scenario.config.routes.find(r => r.id === line.routeId)?.label}
            {' · '}{scenario.config.conditions.find(c => c.id === line.conditionId)?.label}</strong>
          {line.text}
        </p>)}
      <div className="p2-actions">
        {!scenario.readOnly && <button disabled={!controls.canRun}
          onClick={() => controls.plan({ purpose: 'experiment', scenarioId: scenario.id })}>解释试算</button>}
        {scenario.runId && !!scenario.explanation?.length && <button disabled={controls.readonly}
          onClick={() => controls.send({ kind: 'decision_revoke', runId: scenario.runId! })}>撤回本次解释</button>}
        {!scenario.readOnly && <button disabled={controls.blocked} onClick={() => controls.send({
          kind: 'decision_archive', scenarioId: scenario.id, archived: !scenario.archived,
        })}>{scenario.archived ? '移出归档' : '独立归档'}</button>}
      </div>
    </details>)}
  </section>
}

export function Lab({ state, controls, setup, history }: {
  state: Decision; controls: Controls; setup: () => void; history: () => void
}) {
  const { config, result, values, scenarios } = state
  if (!config) return null
  const ready = config.routes.filter(r => r.accepted).length >= 2 && !state.gate.stale
  const selected = new Set(state.board && !readOnlyBoard(state.board)
    ? state.board.layers.flatMap(layer => layer.nodes.filter(node => node.selected).map(node => node.conditionId)) : [])
  return <>
    <div className="p2-lab">
      <section className="p2-card" aria-label="试算条件">
        <div className="p2-row">
          <h3 tabIndex={-1} data-p2-jump="conditions"><G name="sliders" />调整条件</h3>
          <button disabled={controls.blocked} onClick={setup}><G name="pen" size={16} />编辑配置</button>
        </div>
        {!ready && <p className="p2-note">{state.gate.stale ? '原话有变，请先重新确认依据。' : '请在配置中认可至少两条路线。'}</p>}
        {config.conditions.length === 0 && <p>可在配置中手动增加条件，也可以从历史版本引入。</p>}
        {config.conditions.map(item => <Variable key={item.id} item={item} selectedInProfile={selected.has(item.id)}
          value={values.find(value => value.conditionId === item.id)} controls={{ ...controls, blocked: controls.blocked || !ready }} />)}
        <div className="p2-actions">
          <button disabled={controls.blocked || !ready || !values.some(v => v.value != null && v.verified == null)}
            onClick={() => controls.send({ kind: 'decision_reset' })}>重置试算</button>
          <button className="p2-plain" onClick={history}><G name="link" size={16} />引用历史条件</button>
        </div>
      </section>
      <section className="p2-card" aria-label="程序试算" aria-live="polite">
        <h3><G name="fork" />各路线结果</h3>
        <p>程序按已确认的影响试算。调值不改事实，也不调用模型。</p>
        {ready && config.weekLimit !== undefined && <small>每项条件取当前选项的周数，全部填妥后求和，再与期限比较。</small>}
        {ready && <Outcome config={config} result={result} />}
        {ready && result.some(row => row.lines.some(line => line.effect === null)) &&
          <p className="p2-note">仍有未知项。可补齐取值与影响，或回到原始依据核实。</p>}
        <button className="p2-main" disabled={controls.blocked || !ready || !result.length || !config.conditions.length}
          onClick={() => controls.send({ kind: 'decision_freeze' })}><G name="pin" size={18} />冻结本次试算</button>
        <p>冻结后可在下方单独请求解释。</p>
      </section>
    </div>
    <Scenarios list={scenarios} controls={controls} />
  </>
}
