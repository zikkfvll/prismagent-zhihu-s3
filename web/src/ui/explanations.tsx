import { useEffect, useRef, useState, type CSSProperties } from 'react'
import { comparisonSignature, type JudgmentDiff } from '@prism/shared/domain/rules'
import { labExplanationKey } from '@prism/shared/domain/lab'
import {
  changeTypeLabels,
  changeTypes,
  type ChangeSuggestion,
  type ChangeType,
  type Message,
  type PlanReview,
  type RuleMatter,
} from '@prism/shared/domain/types'
import type { AnyPrismClient, Command } from '../api/client'
import { Dialog } from './Dialog'

type ExplanationMatter = Pick<RuleMatter, 'clues' | 'conditions' | 'facts'>

/** A5 回答下方的三项不确定性：依据、尚不能判断、如何核实；引用只列仍可见的来源。 */
export function ExplanationDetails({ matter, message }: { matter: ExplanationMatter; message: Message }) {
  const explanation = message.explanation
  if (!message.done || !explanation) return null
  const sources = new Map<string, { label: string; quote?: string }>()
  for (const condition of [...matter.conditions, ...Object.values(matter.facts)]) {
    sources.set(condition.id, { label: condition.label })
  }
  for (const clue of matter.clues) {
    if (clue.status === '不相关' || clue.basedOnOldTopic) continue
    sources.set(clue.id, { label: clue.text, quote: clue.quote })
    for (const material of clue.materials) {
      if (!material.quote) continue
      sources.set(material.id, { label: material.source, quote: material.quote })
    }
  }
  const citations = explanation.citedIds.filter((id) => sources.has(id))
  return (
    <div className="experiment-explanation">
      <dl>
        <dt>依据</dt>
        <dd>{explanation.basis}</dd>
        <dt>尚不能判断</dt>
        <dd>{explanation.cannotJudge}</dd>
        <dt>如何核实</dt>
        <dd>{explanation.howToVerify}</dd>
      </dl>
      {citations.length > 0 && (
        <details>
          <summary>查看引用来源</summary>
          <ul>
            {citations.map((id) => {
              const { label, quote } = sources.get(id)!
              return (
                <li key={id}>
                  {label}
                  {quote && quote !== label && <blockquote>{quote}</blockquote>}
                </li>
              )
            })}
          </ul>
        </details>
      )}
    </div>
  )
}

type LabExplanationProps = {
  matter: Pick<RuleMatter, 'id' | 'seq' | 'messages' | 'clues' | 'conditions' | 'facts'>
  plan: PlanReview
  run: (command: Command, expectedRevision?: number) => Promise<unknown>
  disabled?: boolean
}

/**
 * 实验结果旁的「解释这个结果」：只针对这一条路线提问，
 * 回答直接复用 ask 命令，绑定路线和当时的结果签名，路线结果一变就重新问。
 */
export function LabResultExplanation({ matter, plan, run, disabled }: LabExplanationProps) {
  const signature = labExplanationKey(plan)
  const message = [...matter.messages]
    .reverse()
    .find((item) => item.labAsk?.routeId === plan.route.id && item.labAsk.signature === signature)
  const pending = useRef(false)
  const [requesting, setRequesting] = useState(false)
  useEffect(() => {
    pending.current = false
    setRequesting(false)
  }, [message?.id])
  async function request() {
    if (pending.current || disabled) return
    pending.current = true
    setRequesting(true)
    let accepted = false
    try {
      accepted = Boolean(
        await run(
          { type: 'assist', mode: 'ask', place: 'lab', routeId: plan.route.id, text: '请解释这条路线的结果。' },
          matter.seq,
        ),
      )
    } finally {
      if (!accepted) {
        pending.current = false
        setRequesting(false)
      }
    }
  }
  const busy = requesting || Boolean(message && !message.done)
  const ready = message && (message.done || message.text)
  return (
    <div className="lab-explanation-control">
      {(!message || message.explanation?.fallback) && (
        <button type="button" className="lab-text-action" disabled={disabled || busy} onClick={request}>
          {message ? '重新解释这个结果' : '解释这个结果'}
        </button>
      )}
      {busy && <p role="status">正在解释当前路线…</p>}
      {ready && (
        <div className="lab-explanation-answer">
          <p>{message.text}</p>
          <ExplanationDetails matter={matter} message={message} />
        </div>
      )}
    </div>
  )
}

type ChangeComparisonProps = {
  api: Pick<AnyPrismClient, 'changeExplanation'>
  sourceId: string
  target: string
  matterId: string | null
  diffs: JudgmentDiff[]
}

/** 变化解释：类型和依据分开展示，确认写回后端，刷新后由后端回读。 */
export function ChangeComparison(props: ChangeComparisonProps) {
  const { sourceId, target, matterId } = props
  if (!props.diffs.length) return null
  const signature = comparisonSignature(props.diffs)
  return <ComparisonEditor {...props} signature={signature} key={JSON.stringify([sourceId, target, matterId, signature])} />
}

function ComparisonEditor({ api, sourceId, target, matterId, signature, diffs }: ChangeComparisonProps & {
  signature: string
}) {
  const [consent, setConsent] = useState(false)
  const [busy, setBusy] = useState('')
  const pending = useRef('')
  const [suggestions, setSuggestions] = useState<Record<string, ChangeSuggestion>>({})
  const [choices, setChoices] = useState<Record<string, ChangeType>>({})
  const [confirmed, setConfirmed] = useState<Record<string, ChangeType>>({})
  const [ready, setReady] = useState(false)
  const [readRetry, setReadRetry] = useState(0)
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const active = useRef(false)
  const call = (action: Parameters<typeof api.changeExplanation>[4]) =>
    api.changeExplanation(sourceId, target, matterId, signature, action)
  useEffect(() => {
    active.current = true
    let reading = true
    void api
      .changeExplanation(sourceId, target, matterId, signature, { type: 'readChangeConfirmations' })
      .then(
        (result) => {
          if (!reading) return
          setConfirmed(Object.fromEntries((result.confirmations ?? []).map(({ id, type }) => [id, type])))
          setReady(true)
        },
        () => {
          if (reading) setError('暂时无法读取已确认的类型。')
        },
      )
    return () => {
      reading = false
      active.current = false
    }
  }, [api, sourceId, target, matterId, signature, readRetry])
  function start(operation: string) {
    if (pending.current || !ready) return false
    pending.current = operation
    setBusy(operation)
    setError('')
    return true
  }
  function finish() {
    pending.current = ''
    if (active.current) setBusy('')
  }
  async function explain() {
    if (!start('explain')) return
    setNotice('')
    setSuggestions({})
    try {
      const result = await call({ type: 'explainChanges', authorized: true })
      if (!active.current) return
      setSuggestions(Object.fromEntries((result.suggestions ?? []).map((item) => [item.id, item])))
      setNotice(result.notice || '')
      setConsent(false)
    } catch (error) {
      if (active.current) setError(error instanceof Error ? error.message : '解释暂不可用。')
    } finally {
      finish()
    }
  }
  async function confirm(diffId: string, classification: ChangeType) {
    if (!start(diffId)) return
    try {
      const result = await call({ type: 'confirmChange', diffId, classification })
      if (active.current)
        setConfirmed(Object.fromEntries((result.confirmations ?? []).map(({ id, type }) => [id, type])))
    } catch (error) {
      if (active.current) setError(error instanceof Error ? error.message : '保存失败，请重试。')
    } finally {
      finish()
    }
  }
  return (
    <div className="change-explanation">
      {diffs.map((diff, index) => {
        const { id, kind, name, left, right } = diff
        const suggestion = suggestions[id]
        const saved = confirmed[id]
        const selected = saved || choices[id] || suggestion?.type || ''
        return (
          <div key={id} className="diff" style={{ '--diff-order': Math.min(index, 6) } as CSSProperties}>
            <b>
              {kind} · {name}
            </b>
            {left && <p>原先 · {left}</p>}
            {right && <p>现在 · {right}</p>}
            {suggestion && (
              <p className="change-suggestion-basis">
                <strong>AI 建议 · {changeTypeLabels[suggestion.type]}</strong>
                <br />
                {suggestion.basis}
              </p>
            )}
            {ready && (
              <div className="actions">
                <select
                  aria-label="变化类型"
                  value={selected}
                  disabled={Boolean(saved || busy)}
                  onChange={(event) => {
                    const type = event.currentTarget.value as ChangeType
                    setChoices((previous) => ({ ...previous, [id]: type }))
                  }}
                >
                  <option value="" disabled>
                    选择变化类型
                  </option>
                  {changeTypes.map((type) => (
                    <option key={type} value={type}>
                      {changeTypeLabels[type]}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  disabled={!selected || Boolean(saved || busy)}
                  onClick={() => {
                    if (selected) void confirm(id, selected)
                  }}
                >
                  {saved ? '已确认' : busy === id ? '正在保存…' : '确认此类型'}
                </button>
              </div>
            )}
          </div>
        )
      })}
      {notice && <p role="status">{notice}</p>}
      {!consent && error && <p role="alert">{error}</p>}
      {!ready && error && (
        <button
          type="button"
          onClick={() => {
            setError('')
            setReadRetry((value) => value + 1)
          }}
        >
          重新读取
        </button>
      )}
      {ready && (
        <button
          type="button"
          disabled={Boolean(busy)}
          onClick={() => {
            setError('')
            setConsent(true)
          }}
        >
          请 AI 解释变化
        </button>
      )}
      {consent && (
        <Dialog
          title="授权解释本次对照"
          close={() => {
            if (!pending.current) setConsent(false)
          }}
        >
          <p>允许 AI 使用当前两次判断之间列出的差异？授权仅用于这一次解释。</p>
          {error && <p role="alert">{error}</p>}
          <button type="button" className="primary" disabled={Boolean(busy)} onClick={explain}>
            {busy ? '正在解释…' : '授权这一次'}
          </button>
        </Dialog>
      )}
    </div>
  )
}
