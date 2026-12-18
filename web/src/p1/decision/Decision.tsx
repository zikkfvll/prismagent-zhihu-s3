import { useLayoutEffect, useRef, useState } from 'react'
import type { Decision as State, DecisionReceipt } from '../../../../packages/contracts/src/decision'
import type { DecisionProps } from '../ports'
import { ApiError } from '../client'
import { G } from '../../ui/glyphs'
import { Dialog } from './Dialog'
import { Judgment, Timeline } from './History'
import { Lab } from './Lab'
import { Profile } from './Profile'
import { Setup } from './Setup'
import { Approval, TaskStatus } from './Tasks'
import { purposes } from './fields'
import { useEvidence } from './useEvidence'
import type { Command, Controls, RequestPlan } from './fields'

const sections = {
  lab: ['岔路实验室', 'fork'], profile: ['地质勘探', 'stack'], history: ['时间机器', 'book'],
} as const
type Panel = keyof typeof sections
type Sheet = { version: number } & ({ kind: 'setup' | 'judge' } | { kind: 'approve'; request: RequestPlan })
type Pending = { input: Command; requestId: string }
const long = (kind: string) => kind === 'decision_run' || kind === 'decision_resume'
const stop = (kind: string) => ['decision_cancel', 'decision_revoke', 'decision_history_revoke'].includes(kind)

function feedback(receipt: DecisionReceipt) {
  switch (receipt.kind) {
    case 'decision_init': case 'decision_configure': return '已确认路线与条件。'
    case 'decision_freeze': return '已冻结本次试算，可在情景中请求解释。'
    case 'decision_save': return '已存入第 ' + receipt.number + ' 版。'
    case 'decision_draft': return '已保留草稿，尚未新建版本。'
    case 'decision_decline': return '没有新增版本，随时可以重开草稿。'
    case 'decision_correct': return '已锁定核实值。'
    case 'decision_undo': return '已撤销这次更正。'
    case 'decision_history_revoke': return '已撤销引用，相关情景仅供回看。'
    case 'decision_history_use': return '已带入实验室。历史取值仅用于试算。'
    case 'decision_compare': return '已列出程序差异。尚未发起解释。'
    case 'decision_revoke': return '已撤回授权。'
    case 'decision_cancel': return '已请求停止任务。'
    default: return ''
  }
}

export function Decision(props: DecisionProps) {
  return <Workspace key={props.snapshot.matterId + '/' + props.snapshot.topic} {...props} />
}

function Workspace({ snapshot, mode, pending, progress, command, refresh, openChat, openMaterial }: DecisionProps) {
  const state = snapshot.extensions?.decision as State | undefined
  const [panel, choose] = useState<Panel>(state?.board ? 'profile' : 'lab')
  const [sheet, setSheet] = useState<Sheet>()
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [retry, setRetry] = useState<Pending>()
  const container = useRef<HTMLDivElement>(null)
  const jump = useRef('')
  const locks = useRef(new Set<string>())
  const fresh = snapshot.version === 0
  const readonly = mode === 'readonly' || (!fresh && !state?.enabled)
  const ticket = pending.find(row => long(row.kind))?.requestId
  const running = !!ticket || state?.task?.status === 'running' || state?.task?.status === 'paused'
  const blocked = readonly || !!retry || pending.some(row => row.kind.startsWith('decision_') && !long(row.kind))
  const outdated = sheet && sheet.version !== snapshot.version
  const controls: Controls = {
    send, blocked, readonly, version: snapshot.version,
    canRun: !blocked && !running && !snapshot.activeTask && !state?.gate.stale && snapshot.features.taskMode,
    plan: request => show({ kind: 'approve', request, version: snapshot.version }),
  }
  const evidence = useEvidence(state, snapshot.version, panel === 'profile' && !readonly && snapshot.features.retrieval)
  useLayoutEffect(() => {
    if (!jump.current || sheet) return
    const target = [...container.current!.querySelectorAll<HTMLElement>('[data-p2-jump]')]
      .find(element => element.dataset.p2Jump === jump.current)
    if (!target) return
    jump.current = ''
    if (target.parentElement instanceof HTMLDetailsElement) target.parentElement.open = true
    target.focus({ preventScroll: true })
    target.scrollIntoView({ block: 'nearest' })
  })
  function show(next?: Sheet) {
    setSheet(next)
    if (!retry) setError('')
  }
  const setup = () => show({ kind: 'setup', version: snapshot.version })
  const write = () => show({ kind: 'judge', version: snapshot.version })

  async function send(input: Command, requestId: string = crypto.randomUUID()) {
    const { kind, ...fields } = input
    const group = long(kind) ? 'run' : stop(kind) ? 'stop' : 'edit'
    if (locks.current.has(group) || (readonly && kind !== 'decision_cancel')) return
    locks.current.add(group)
    setError('')
    setNotice('')
    if (stop(kind)) evidence.clear()
    const display = long(kind) ? evidence.begin(requestId) : undefined
    try {
      const value = await command<DecisionReceipt>(kind, fields, { requestId })
      display?.(value)
      if (kind === 'decision_init' || kind === 'decision_configure') {
        jump.current = { lab: 'conditions', profile: 'readiness', history: 'judgment' }[panel]
      }
      if (kind === 'decision_draft') { jump.current = 'judgment'; choose('history') }
      if (input.kind === 'decision_history_use') { jump.current = 'condition-' + input.referenceId; choose('lab') }
      if (input.kind === 'decision_node' && input.action === 'select') {
        const node = state?.board?.layers.flatMap(row => row.nodes).find(row => row.id === input.nodeId)
        if (node?.conditionId) { jump.current = 'condition-' + node.conditionId; choose('lab') }
      }
      if (kind === 'decision_freeze' && value.id) jump.current = 'scenario-' + value.id
      if (kind === 'decision_compare') jump.current = 'compare'
      setNotice(feedback(value))
      return value
    } catch (failure) {
      if (failure instanceof ApiError && !failure.status) {
        setRetry({ input, requestId })
        setError('连接中断，尚未确认处理结果。可用同一请求重新核对。')
      } else {
        setError(failure instanceof ApiError ? failure.message : '未能确认操作结果。请刷新后再核对。')
      }
    } finally {
      locks.current.delete(group)
    }
  }
  async function commit(input: Command) {
    if (!outdated && await send(input)) show()
  }
  const failure = error && <div role="alert" className="p2-note">
    <p>{error}</p>
    {retry ? <button onClick={async () => {
      setRetry(undefined)
      if (await send(retry.input, retry.requestId)) show()
    }}>重试同一请求</button> : <button onClick={() => {
      void refresh().then(() => setError('')).catch(() => setError('暂时无法刷新，请稍后再试。'))
    }}>刷新状态</button>}
  </div>
  const configured = !!state?.config
  const active = state?.config?.basis
  const basis = snapshot.messages.find(row => row.id === active?.messageId && row.version === active.version)
  return <div ref={container} className="p2" data-matter-version={snapshot.version}>
    <div className="p2-row p2-top">
      <nav className="p2-nav" aria-label="个人决策">
        {(Object.keys(sections) as Panel[]).map(key => <button key={key} aria-pressed={panel === key}
          onClick={() => { jump.current = ''; choose(key); setNotice(''); if (key !== 'profile') evidence.clear() }}>
          <G name={sections[key][1]} size={18} />{sections[key][0]}
        </button>)}
      </nav>
      {configured && <button className="p2-main" disabled={blocked || state?.gate.stale} onClick={write}><G name="pen" size={17} />写下判断</button>}
    </div>
    {readonly && <p className="p2-note">当前仅可回看已有结果。</p>}
    {state?.gate.stale && panel !== 'profile' && <div className="p2-note">
      <p>原话有变。请先核对当前路线和条件，确认最新依据。</p>
      <button disabled={blocked} onClick={setup}>重新梳理</button>
    </div>}
    {basis && !state?.gate.stale && <details className="p2-basis">
      <summary>本题依据 · 第 {basis.version} 版　{basis.text.slice(0, 44)}{basis.text.length > 44 && '…'}</summary>
      <blockquote className="p2-quote">{basis.text}</blockquote>
      <button onClick={() => openChat()}>返回对话核对</button>
    </details>}
    <TaskStatus task={state?.task} event={ticket ? progress[ticket] : undefined} ticket={ticket} send={send}
      blocked={blocked || !snapshot.features.taskMode} readonly={readonly} />
    {error && !sheet && failure}
    {notice && <p className="p2-note" role="status">{notice}</p>}
    {!configured && panel !== 'history' && <section className="p2-start">
      <G name={sections[panel][1]} size={58} width={1.25} />
      <h2>{sections[panel][0]}</h2>
      <p>{panel === 'lab' ? '列出想走的路，试试看哪些条件会改变结果。' : '核对你说过的话，找出假设、证据和可能忽略的地方。'}</p>
      <div className="p2-actions">
        <button className="p2-main" disabled={blocked} onClick={setup}>设置路线与条件</button>
        <button onClick={() => openChat()}>回到对话</button>
      </div>
    </section>}
    {configured && state && <>
      {!snapshot.features.taskMode && <p className="p2-note">任务模式已关闭，可继续手动调整和查看已有结果。</p>}
      {panel === 'lab' && <Lab state={state} controls={controls} setup={setup}
        history={() => { jump.current = 'references'; choose('history') }} />}
      {panel === 'profile' && <Profile state={state} controls={controls} setup={setup} chat={() => openChat()}
        materials={snapshot.features.retrieval ? openMaterial : undefined} messages={snapshot.messages}
        sources={evidence.sources} waitingForReview={running} />}
    </>}
    {panel === 'history' && (state && configured ? <Timeline state={state} controls={controls} write={write} /> :
      <div className="p2-card"><p>先设置当前事项，便可查看判断和引用历史条件。</p>
        <button disabled={blocked} onClick={setup}>设置路线与条件</button></div>)}
    {sheet && <Dialog wide={sheet.kind === 'setup'} close={() => show()} title={
      sheet.kind === 'approve' ? purposes[sheet.request.purpose] : sheet.kind === 'judge' ? '写下当前判断' : '路线与条件'
    }>
      {failure}
      {outdated && <p role="alert">依据已更新。请关闭并重新核对后再提交。</p>}
      {sheet.kind === 'setup' && (state?.references.some(row => row.used) ?
        <p>当前使用了历史条件。请先在时间机器撤销引用，再编辑配置。</p> :
        <Setup initial={state?.config ?? null} messages={snapshot.messages} fresh={fresh}
          blocked={blocked || !!outdated} commit={commit} />)}
      {sheet.kind === 'judge' && <Judgment draft={state?.draft} blocked={blocked || !!outdated} commit={commit} />}
      {sheet.kind === 'approve' && state && <Approval request={sheet.request} state={state} snapshot={snapshot} cancel={() => show()}
        blocked={!controls.canRun || !!outdated} submit={plan => {
          show()
          void send({ kind: 'decision_run', ...plan })
        }} />}
    </Dialog>}
  </div>
}
