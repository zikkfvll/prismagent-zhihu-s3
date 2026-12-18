import { useState } from 'react'
import type { Board, Decision, Node, Source, Reason } from '../../../../packages/contracts/src/decision'
import type { Message } from '../types'
import { Column } from '../../features/strata'
import { G } from '../../ui/glyphs'
import { readOnlyBoard, type Controls } from './fields'

const layers = {
  claim: ['原始主张', 'flag'], evidence: ['证据', 'doc'], assumption: ['隐含假设', 'stack'],
  blind: ['盲点', 'eye'], variable: ['候选变量', 'flask'],
} as const
const decisions = { pass: '通过', return: '退回', uncertain: '存疑' }
const choices = { accept: '已认可', reject: '已驳回', supplement: '已补充' }
const links = { supports: '支持', opposes: '反对', uncertain: '无法判断' }
const providerNames: Record<string, string> = { alpha: 'alpha.example', beta: 'beta.example', personal: '我的材料' }
const sourceTypes = { original: '原文可核对', summary_only: '只有摘要', missing: '缺失', expired: '已过期' }
const gaps: Record<string, string> = {
  routes: '认可至少两条路线', lean: '说明倾向或明确没有倾向', claims: '核对路线和当前主张',
  evidence: '为每条路线补充具体理由', assumptions: '写下一项前提或假设',
  variables: '把条件关联到理由', current_message: '选择本题最新原话',
}

function SourceDetails({ source }: { source: Source }) {
  const { quote, start, end, version, status, provider, reason, relation } = source
  const exact = status === 'original' && quote && version != null && start != null && end != null
    && start >= 0 && end - start === quote.length
  return <div className="p2-source" data-source-id={source.id}>
    <strong>{providerNames[provider] ?? provider}</strong> · {status === 'original' && !exact ? '缺少原文定位' : sourceTypes[status]}
    {relation && exact && ' · ' + links[relation]}
    {exact && <details><summary>查看原文</summary>
      <blockquote className="p2-quote">{quote}</blockquote>
      <small>版本 {version} · 字符位置 [{start}, {end})</small>
    </details>}
    {reason && <p>{reason}</p>}
  </div>
}

type Evidence = {
  board: Board
  reasons: Reason[]
  assumption?: string
  message?: Message
  sources: Source[]
  waitingForReview: boolean
}

function Basis({ kind, identifier, evidence }: { kind: Node['basisKind']; identifier: string; evidence: Evidence }) {
  const { message, board, sources } = evidence
  // IDs can overlap between messages, reasons, premises and sources.
  if (kind === 'message' && message?.id === identifier) return <details>
    <summary>回到原话 · 第 {message.version} 版</summary>
    <blockquote className="p2-quote">{message.text}</blockquote>
  </details>
  if (kind === 'assumption' && identifier === 'assumption' && evidence.assumption) return <details>
    <summary>查看已确认的前提</summary><blockquote className="p2-quote">{evidence.assumption}</blockquote>
  </details>
  if (kind === 'reason') {
    const reason = evidence.reasons.find(row => row.id === identifier)
    if (reason) return <details>
      <summary>查看已确认的理由</summary>
      <blockquote className="p2-quote">{reason.text}</blockquote>
    </details>
  }
  if (kind === 'source') {
    const source = sources.find(row => row.id === identifier && row.runId === board.runId)
    if (source) return <SourceDetails source={source} />
  }
  if (kind === 'node') {
    for (const layer of board.layers) {
      const item = layer.nodes.find(row => row.id === identifier)
      if (item) return <details><summary>核对{layers[layer.kind][0]}</summary>
        <p className="p2-quote">{item.text}</p>
      </details>
    }
  }
  return <small>此依据目前不可查看。</small>
}

function Candidate({ item, variable, evidence, controls }: {
  item: Node; variable: boolean; evidence: Evidence; controls: Controls
}) {
  const [change, setChange] = useState<'reject' | 'supplement' | 'select'>()
  const [text, setText] = useState(item.supplement ?? '')
  const { blocked, send } = controls
  const { review, choice } = item
  const disabled = blocked || evidence.waitingForReview
  const choiceLocked = disabled || !!choice || item.selected
  const update = async (action: 'seen' | 'accept' | 'reject' | 'supplement' | 'select') => {
    if (await send({ kind: 'decision_node', boardId: evidence.board.id, nodeId: item.id, action,
      ...(action === 'supplement' && { text: text.trim() }),
    })) setChange(undefined)
  }
  return <article className="p2-candidate" data-node-id={item.id}>
    <div className="p2-row">
      <h4>{item.text}</h4>
      {item.seen ? <small>已阅</small> :
        <button className="p2-plain" disabled={blocked} onClick={() => update('seen')}>标为已阅</button>}
    </div>
    {item.basisKind ? item.basis.map(key => <Basis key={key} kind={item.basisKind} identifier={key} evidence={evidence} />)
      : <small>旧依据无法确认归属。</small>}
    {review && <details className="p2-review" open>
      <summary>反方审查 · {decisions[review.verdict]}</summary>
      <p><strong>支持　</strong>{review.support}</p>
      <p><strong>反例　</strong>{review.counter}</p>
      <p><strong>适用范围　</strong>{review.scope}</p>
      <p><strong>理由　</strong>{review.reason}</p>
    </details>}
    {choice && <p>我的标记 · {choices[choice]}</p>}
    {item.supplement && <p className="p2-quote">{item.supplement}</p>}
    <div className="p2-actions">
      <button disabled={choiceLocked} onClick={() => update('accept')}>认可</button>
      <button disabled={choiceLocked} onClick={() => setChange('supplement')}>补充</button>
      <button disabled={choiceLocked} onClick={() => setChange('reject')}>驳回</button>
      {variable && <button disabled={disabled || !item.selectable || item.selected}
        onClick={() => setChange('select')}>{item.selected && !readOnlyBoard(evidence.board) ? '已带入' : '带入实验室'}</button>}
    </div>
    {variable && !item.selectable && !item.selected && <small>依据或审查尚未通过，暂不能带入。</small>}
    {change && <div className="p2-note">
      {change === 'supplement' ? <label>补充内容<textarea maxLength={300} value={text} onChange={e => setText(e.target.value)} /></label>
        : <p>{change === 'reject' ? '驳回会影响依赖这项判断的变量。' : '将这项变量带入当前实验，取值仍需你核实。'}</p>}
      <div className="p2-actions">
        <button onClick={() => setChange(undefined)}>取消</button>
        <button className="p2-main" disabled={disabled || item.selected || (change === 'select' ? !item.selectable : !!choice)
          || (change === 'supplement' && !text.trim())}
          onClick={() => update(change)}>{change === 'reject' ? '确认驳回' : change === 'supplement' ? '保存补充' : '确认带入'}</button>
      </div>
    </div>}
  </article>
}

function Layers({ evidence, controls }: { evidence: Evidence; controls: Controls }) {
  const { board } = evidence
  const [index, choose] = useState(0)
  const current = board.layers[index]
  if (!current) return <p>尚无可查看的地层。</p>
  return <div className="p2-profile">
    <div className="p2-map">
      <Column current={index} shown={board.layers.length} />
      <nav aria-label="剖面五层">
        {board.layers.map(({ kind, nodes }, i) => <button key={kind} aria-pressed={index === i}
          aria-label={layers[kind][0]} onClick={() => choose(i)}>
          <G name={layers[kind][1]} size={18} /><span>{layers[kind][0]}</span>
          <small>{nodes.filter(row => row.seen).length}/{nodes.length} 已阅</small>
        </button>)}
      </nav>
    </div>
    <section className="p2-card" key={current.kind} aria-label={layers[current.kind][0]}>
      <h3>{layers[current.kind][0]}</h3>
      {current.nodes.length === 0 && <p>本层暂无可核实内容。</p>}
      {current.nodes.map(item => <Candidate key={item.id} item={item} controls={controls}
        evidence={evidence} variable={current.kind === 'variable'} />)}
    </section>
  </div>
}

export function Profile({ state, messages, controls, sources, setup, chat, materials, waitingForReview }: {
  state: Decision; messages: Message[]; controls: Controls; sources: Source[]
  waitingForReview: boolean
  setup: () => void; chat: () => void; materials?: () => void
}) {
  const { gate, config, board } = state
  const { plan, blocked, canRun } = controls
  const basis = config?.basis
  const readOnly = !!board && readOnlyBoard(board)
  const message = messages.find(row => row.id === basis?.messageId && row.version === basis.version)
  const declined = config?.lean === 'declined'
  const reasons = [...new Set([...gate.blockers, ...gate.missing])].filter(code =>
    !declined || (code !== 'lean' && code !== 'claims')).map(code => {
    if (code.startsWith('reason:')) return '为「' + (config?.routes.find(r => r.id === code.slice(7))?.label ?? '路线') + '」补充理由'
    return gaps[code] ?? code
  })
  return <>
    <section className="p2-card">
      <div className="p2-row">
        <h3 tabIndex={-1} data-p2-jump="readiness">认知完成度　{gate.progress}%</h3>
        <progress aria-label="认知完成度" max={100} value={gate.progress} />
      </div>
      {gate.stale && <p role="alert">原话已修改。请重新选择依据，确认哪些路线和条件仍然有效。</p>}
      {!gate.ready && !gate.stale && !declined && <small>生成剖面需要有效原话、至少两条认可路线和 60% 以上的完成度。</small>}
      {declined && <p>已保留你的拒答。可先做手动试算或写下判断，剖面暂不生成。</p>}
      {!gate.stale && !gate.ready && reasons.length > 0 && <p>下一步请{reasons[0]}。</p>}
      {!gate.stale && !gate.ready && reasons.length > 1 && <details>
        <summary>其他待核对项（{reasons.length - 1}）</summary>
        <ul>{reasons.slice(1).map((reason, i) => <li key={i}>{reason}</li>)}</ul>
      </details>}
      <div className="p2-actions">
        <button className="p2-main" disabled={!canRun || !gate.ready || gate.stale}
          onClick={() => plan({ purpose: 'profile' })}>生成认知剖面</button>
        {materials && <button disabled={!canRun || gate.stale} onClick={() => plan({ purpose: 'research' })}>核对材料</button>}
        <button disabled={blocked} onClick={setup}>梳理路线与条件</button>
        {materials && <button className="p2-plain" onClick={materials}>管理材料</button>}
        <button className="p2-plain" onClick={chat}>继续对话</button>
      </div>
    </section>
    {sources.length > 0 && <section className="p2-card" aria-label="调研依据">
      <h3>调研依据</h3>
      {sources.map(row => <SourceDetails key={row.id} source={row} />)}
      <p>网页原文限时展示，离开本页或切到后台会收起。摘要仅作线索。</p>
      <button disabled={controls.readonly} onClick={() => controls.send({ kind: 'decision_revoke', runId: sources[0].runId })}>
        撤销本次调研授权</button>
    </section>}
    {board && !gate.stale && <>
      {board.missing.length > 0 && <p className="p2-note">仍需核对　{board.missing.join('、')}</p>}
      {readOnly && !board.readOnly && <p className="p2-note">旧剖面缺少依据类型，仅可回看。重新生成后可选用变量。</p>}
      {!readOnly && waitingForReview && <small>现在可核对依据、标为已阅。任务结束后再认可、补充、驳回或选择变量。</small>}
      <Layers key={board.id} evidence={{ board, message, sources, waitingForReview,
        reasons: config?.reasons ?? [], assumption: config?.assumption }}
        controls={{ ...controls, blocked: controls.blocked || readOnly }} />
    </>}
  </>
}
