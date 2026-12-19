import { useEffect, useRef, useState } from 'react'
import type { FormEvent, ReactNode } from 'react'
import type { FrozenVariable, PlanReview, RuleMatter } from '../domain/types'
import { labRouteContext } from '@prism/shared/domain/lab'
import type { Command } from '../api/client'
import './labScenario.css'
import { basisSentence } from './labText.ts'

type WorkspaceProps = {
  matter: Pick<RuleMatter, 'topic' | 'known' | 'knownNotes' | 'profiles' | 'clues' | 'reasons' | 'messages' | 'conditions' | 'geoV2'>
  plan: PlanReview
  plans: PlanReview[]
  changed: boolean
  controls: ReactNode
  onSelectRoute: (routeId: string) => void
}

const endSentence = (text: string) => /[。！？]$/u.test(text) ? text : text + '。'
const spokenProse = (text: string) => text.replace(/\s*[（(]\s*([^（）()]+)\s*[）)]/gu, '，$1')
  .replace(/，\s*([，。！？；])/gu, '$1').replace(/，$/u, '').trim()

function impactParts(text: string) {
  const encoded = /^(.+?) · (.+?) · (有利|不利|无影响)(?:[。；](.*))?$/su.exec(text.trim())
  return encoded && { label:encoded[1], value:encoded[2], effect:encoded[3], note:encoded[4]?.trim() }
}

function describeImpact(text: string) {
  const impact = impactParts(text)
  if (!impact) return endSentence(spokenProse(text))
  if (impact.note) {
    const conditional = /^(.{2,24}?)则(.+)$/su.exec(impact.note)
    if (conditional) return endSentence(spokenProse(`如果${conditional[1]}，${conditional[2]}`))
    return endSentence(spokenProse(impact.note))
  }
  return `现有资料只记录了这项条件${impact.effect === '无影响' ? '没有直接影响' : `对路线${impact.effect}`}，具体原因仍需核实。`
}

function materialUrl(raw: string | undefined) {
  if (!raw) return undefined
  try {
    const url = new URL(raw)
    if (url.protocol === 'https:' || url.protocol === 'http:') return url.href
  } catch { return undefined }
}

function realityConstraints(matter: WorkspaceProps['matter']) {
  const rows = new Map<string, Set<string>>()
  function add(value: string | undefined, source: string) {
    const text = value?.trim()
    if (!text) return
    const key = [...rows.keys()].find(row => row.replace(/[。；，\s]/gu, '') === text.replace(/[。；，\s]/gu, '')) ?? text
    const sources = rows.get(key) ?? new Set<string>()
    sources.add(source)
    rows.set(key, sources)
  }
  for (const slot of ['limit', 'deadline'] as const) {
    const note = matter.knownNotes?.[slot]
    if ((!note || note.status === 'answered') && !note?.carriedFromTopicRevision) {
      add(matter.known?.[slot], slot === 'deadline' ? '对话中的期限' : '对话中的限制')
    }
  }
  for (const profile of matter.profiles ?? []) {
    if (profile.category === 'constraints' || profile.slot === 'limit' || profile.slot === 'deadline') {
      add(profile.text, '本次引用的个人资料')
    }
  }
  return [...rows]
}

export function LabScenarioWorkspace({ matter, plan, plans, changed, controls, onSelectRoute }: WorkspaceProps) {
  const constraints = realityConstraints(matter)
  const explained = new Set(plan.reasons.flatMap(reason => [reason.text, reason.context]))
  const impacts = [...new Set(plan.effects)].filter(text => !explained.has(text) &&
    !text.startsWith('补充这一前提的情景取值'))
  const isUnlinked = (text: string) => text.includes('还没有对应的条件')
  const unknown = plan.uncertain.filter(reason => !isUnlinked(reason.text))
  const checks = [...new Set(plan.verification)].filter(text =>
    !isUnlinked(text) && !explained.has(text) && !impacts.includes(text) &&
    !unknown.some(reason => reason.text === text.replace(/^补充/, '') + '尚未设置影响'))
  const benefits = [...new Set(plan.satisfied.map(reason => reason.text))]
  const risks = [...new Set(plan.unmet.map(reason => reason.text))]
  const {routeReasons, blindSpots, premises} = labRouteContext(matter,plan)
  const uncertainties = [...new Set([...unknown.map(reason => reason.text), ...checks])]
    .filter(text => !blindSpots.some(clue => clue.text === text || clue.howToVerify === text))
  const outcomeProse = new Set([...benefits, ...risks].map(describeImpact))
  const additionalImpacts = impacts.filter(text => !outcomeProse.has(describeImpact(text)))
  function evidenceDetails(text: string) {
    const reason = plan.reasons.find(row => row.text === text)
    const impact = impactParts(text)
    const clueIds = new Set([reason?.id, ...routeReasons.filter(row => row.text === text).map(row => row.id)])
    const visible = (matter.clues ?? []).filter(clue => !clue.basedOnOldTopic && clue.status !== '不相关' && !clue.missingSlot)
    const direct = visible.filter(clue => clueIds.has(clue.id) ||
      (impact && (Boolean(reason?.id) && clue.condition === reason?.id || clue.conditionLabel === impact.label)) || clue.text === text)
    const links = new Set(direct.flatMap(clue => clue.links))
    const related = [...new Set([...direct, ...visible.filter(clue => links.has(clue.id))])]
    const quotes = [...new Set(related.filter(clue => clue.quote && (clue.said || clue.source === 'user' ||
      matter.messages?.some(message => message.role === 'user' && message.text.includes(clue.quote)))).map(clue => clue.quote))]
    const materials = [...new Map(related.flatMap(clue => clue.materials.map(item => [item.id, item] as const))).values()]
    return <details className="lab-evidence">
      <summary>查看依据</summary>
      <p>{reason?.basis === '已核实' ? '条件状态：已核实。' : '这条解释来自对应实验条件下的推演。'}</p>
      {impact && <p>情景依据：{impact.label}取「{impact.value}」。</p>}
      {quotes.length > 0 && <><p>用户原话</p>{quotes.map(quote => <blockquote key={quote}>{quote}</blockquote>)}</>}
      {materials.length > 0 && <ul>{materials.map(item => {
        const href = materialUrl(item.url) ?? materialUrl(item.source)
        return <li key={item.id}>
          {href ? <a href={href} target="_blank" rel="noreferrer">{item.source}</a> : item.source}
          {item.status !== '原文可核对' && <small>{item.status}</small>}
          {(item.quote || item.excerpt || item.supports) && <blockquote>{item.quote || item.excerpt || item.supports}</blockquote>}
          {item.limit && <p>{item.limit}</p>}
        </li>
      })}</ul>}
      {!quotes.length && !materials.length && <p>暂无与这一判断直接关联的原话或外部材料。</p>}
    </details>
  }
  const actionNotes = [...new Set(blindSpots.flatMap(clue => !clue.verification && clue.howToVerify?.trim() ? [clue.howToVerify.trim()] : []))]
  const riskInput = risks.map(impactParts).find(Boolean)
  const benefitInput = benefits.map(impactParts).find(Boolean)
  const nextSteps = actionNotes.length ? actionNotes.map(endSentence) :
    uncertainties.length ? uncertainties.slice(0, 2).map(text =>
      endSentence(`先确认「${text.replace(/[。！？]$/u, '')}」，再用核实后的条件重跑这一情景`)) :
    riskInput ? [`先查清「${riskInput.label}」对执行这条路线的具体限制，并为这个风险设一个复核节点，再决定要追加多少时间或资源。`] :
    benefitInput ? [`先用一条实际机会核实「${benefitInput.label}」是否支持这条路线，再决定是否扩大投入。`] :
    ['先找一条可核对的实际信息，补到最可能改变判断的条件上，再比较情景。']
  const constraintQuotes = ['deadline', 'limit'].flatMap(slot => {
    const note = matter.knownNotes?.[slot as 'deadline' | 'limit']
    if (note?.status !== 'answered' || note.carriedFromTopicRevision || !note.source) return []
    return matter.messages?.filter(message => message.id === note.source && message.role === 'user').map(message => message.text) ?? []
  })
  const deadlineNote = matter.knownNotes?.deadline
  const deadline = !deadlineNote || deadlineNote.status === 'answered' && !deadlineNote.carriedFromTopicRevision
    ? matter.known?.deadline?.trim().replace(/[。；]+$/u, '') : undefined
  const distinctImpacts = (items: string[]) => [...new Map(items.map(text => [describeImpact(text), text])).entries()]
  const originalReason = routeReasons.find(reason => reason.source === 'user')
  const premise = premises.find(item => item.text !== originalReason?.text)
  const mainSupport = benefits.find(text => text !== originalReason?.text && text !== premise?.text)
  const mainRisk = risks[0]
  function consequence(text: string, risk = false) {
    const reason = plan.reasons.find(row => row.text === text)
    const basis = reason?.context && !impactParts(text) ? basisSentence(reason.context) : ''
    return describeImpact(text) + basis + (risk && deadline
      ? '考虑到你有明确的时间要求，需要确认这个问题能否在期限内处理。' : '')
  }

  return <div className="lab-scenario-workspace">
    <aside className="lab-scenario-risk" aria-label="实验风险提示">
      <strong>实验风险提示</strong> 实验结果由 AI 辅助生成，并基于当前条件和假设推演，仅供参考。请自行核实关键信息并作出决定，PrismAgent 不对据此作出的决定及其后果负责。
    </aside>
    <section className="lab-scenario-analysis" aria-label="当前情景分析">
      <header className="lab-insight-header">
        <h2>当前情景分析</h2>
      </header>
      <nav className="lab-route-selector" aria-label="切换分析路线">
        {plans.map((item, index) => <button key={item.route.id} type="button" className="v2-secondary"
          aria-pressed={item.route.id === plan.route.id} onClick={() => onSelectRoute(item.route.id)}>
          {String.fromCharCode(65 + index)} · {item.route.text}
        </button>)}
      </nav>
      <section className="lab-insight-section">
        <h3>01 · 当前取舍</h3>
        <h4>1.1 · 支持这条路线的理由</h4>
        <div className="lab-analysis-point">
          <p aria-live="polite" aria-atomic="true" className={changed ? 'lab-comparison-status' : undefined}>
            {mainSupport ? describeImpact(mainSupport) : mainRisk ? describeImpact(mainRisk) : '目前还缺少能连接你的原始判断和这组取值的理由。'}
            {mainSupport && mainRisk && <>不过，{describeImpact(mainRisk)}{deadline
              ? '所以，判断这条路是否适合你，关键是这项风险能否在期限内化解。'
              : '这项限制如果解决不了，就不宜只凭有利因素决定投入。'}</>}</p>
          {(originalReason || premise || constraintQuotes.length > 0) && <details className="lab-evidence">
            <summary>查看判断依据</summary>
            {originalReason && <><p>之前记录的理由</p><blockquote>{originalReason.text}</blockquote></>}
            {premise && <><p>相关前提</p><blockquote>{premise.text}</blockquote></>}
            {constraintQuotes.length > 0 && <><p>相关对话原话</p>
              {[...new Set(constraintQuotes)].map(quote => <blockquote key={quote}>{quote}</blockquote>)}</>}
          </details>}
          {mainSupport && evidenceDetails(mainSupport)}
        </div>
        <h4>1.2 · 可能获得的收益</h4>
        {benefits.length ? <ol>{distinctImpacts(benefits).map(([,text]) => <li className="lab-analysis-point" key={text}><p>{consequence(text)}</p>{evidenceDetails(text)}</li>)}</ol>
          : <p>目前的关联条件还不足以说明具体收益。</p>}
        <h4>1.3 · 当前面临的风险与代价</h4>
        {risks.length ? <ol>{distinctImpacts(risks).map(([,text]) => <li className="lab-analysis-point" key={text}><p>{consequence(text,true)}</p>{evidenceDetails(text)}</li>)}</ol>
          : <p>已有依据尚未指出具体风险。</p>}
      </section>
      {additionalImpacts.length > 0 && <details className="lab-evidence"><summary>查看当前情景的其他影响</summary>
        <ol>{distinctImpacts(additionalImpacts).map(([prose,text]) => <li key={text}><p>{prose}</p>{evidenceDetails(text)}</li>)}</ol>
      </details>}
      <section className="lab-insight-section">
        <h3>02 · 盲区与不确定性</h3>
        {(blindSpots.length > 0 || uncertainties.length > 0) && <ol>{blindSpots.map(clue => {
          const test = plan.reasons.find(reason => clue.experimentIds.includes(reason.id) && reason.state !== 'unknown')
          return <li key={clue.id}>
          <p>{endSentence(spokenProse(clue.text))}
            {test && test.text !== clue.text ? <>按现在的设定，{describeImpact(test.text)}但这个结果只有在相关前提成立时才适用。</>
              : clue.scope === 'shared' ? '这个盲区来自原始主张或已确认的前提，需要先判断它是否适用于这条路线。'
                : <>它与{plan.route.text}的判断依据有关，当前选定的取值还不足以确认这项盲区是否排除。</>}
            {!clue.verification && clue.howToVerify && <>可以先做这个核实：{endSentence(spokenProse(clue.howToVerify))}</>}</p>
          {clue.verification && <div className="lab-blind-verification">
            <p><strong>已核对 · 你的核实记录</strong></p>
            <p className="lab-verification-text">{clue.verification}</p>
            <p>{test
              ? '把核实记录和上面的试算放在一起看：如果记录支持本次采用的前提，这条影响仍可参考；如果发现了新的限制，先更新关联条件再比较路线。'
              : '这条记录补上了判断依据，但当前情景还没有与它直接对应的变量。先看它会不会改变你考虑这条路线的理由。'}</p>
          </div>}
          {(clue.premise || clue.notes.length > 0) && <details className="lab-evidence">
            <summary>查看相关前提和补充</summary>
            {clue.premise && <blockquote>{clue.premise}</blockquote>}
            {clue.notes.map((note,index) => <blockquote key={index}>{note}</blockquote>)}
          </details>}
          {evidenceDetails(clue.text)}
        </li>})}{uncertainties.map(text => <li key={text}>{endSentence(text)}</li>)}</ol>}
        {!blindSpots.length && !uncertainties.length && <p>目前未记录与这条路线直接相关的待核实事项。</p>}
      </section>
      <section className="lab-insight-section lab-next-steps">
        <h3>03 · 下一步怎么做</h3>
        <ol>{nextSteps.map(step => <li key={step}>{step}</li>)}</ol>
      </section>
    </section>
    <section className="lab-scenario-controls" aria-label="变量控制台">
      <details className="lab-reality-constraints">
        <summary>现实约束{constraints.length ? `（${constraints.length} 项）` : ''}</summary>
        {constraints.length ? <ul>{constraints.map(([text, sources]) => <li key={text}>
          {text}<small>{[...sources].join(' · ')}</small>
        </li>)}</ul> : <p>还没有识别到明确的期限或限制。可以在对话中补充。</p>}
      </details>
      {controls}
      <p className="lab-judgment-hint">实验完，可以点击右上角形成我的判断，进入认知时间机器。</p>
    </section>
  </div>
}

export function LabVariableMetadata({ variable, run }: {
  variable: FrozenVariable
  run: (command: Command) => Promise<unknown>
}) {
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const dialog = useRef<HTMLDialogElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (open) dialog.current?.showModal()
  }, [open])
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    const data = new FormData(event.currentTarget)
    const label = String(data.get('label')).trim()
    if (!label) { setError('请填写变量名称。'); return }
    setBusy(true)
    setError('')
    try {
      const unit = data.get('unit')
      if (await run({ type: 'labEdit', id: variable.id, label, ...(typeof unit === 'string' ? { unit } : {}) })) {
        dialog.current?.close()
      } else setError('保存失败，请确认名称未被使用后重试。')
    } catch {
      setError('保存失败，请重试。')
    } finally {
      setBusy(false)
    }
  }
  return <>
    <button ref={trigger} type="button" className="v2-plain lab-variable-edit" aria-label={`编辑${variable.label}`}
      aria-haspopup="dialog" onClick={() => { setError(''); setOpen(true) }}>编辑</button>
    {open && <dialog className="lab-variable-edit-dialog" ref={dialog} aria-label="编辑变量"
      onCancel={event => { if (busy) event.preventDefault() }}
      onClose={() => { setOpen(false); trigger.current?.focus() }}>
      <form onSubmit={save}>
        <h2>编辑变量</h2>
        <label>变量名称<input name="label" required maxLength={100} defaultValue={variable.label} autoFocus disabled={busy}/></label>
        {variable.kind === 'number' && <label>单位<input name="unit" maxLength={32} defaultValue={variable.unit ?? ''} disabled={busy}/></label>}
        {error && <p role="alert">{error}</p>}
        <footer>
          <button type="button" className="v2-secondary" disabled={busy} onClick={() => dialog.current?.close()}>取消</button>
          <button type="submit" className="primary v2-main-button" disabled={busy}>保存修改</button>
        </footer>
      </form>
    </dialog>}
  </>
}
