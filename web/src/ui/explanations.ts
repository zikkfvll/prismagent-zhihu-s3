import type { ComponentType, createElement, CSSProperties, ReactNode, useEffect, useRef, useState } from 'react'
import { comparisonSignature, type JudgmentDiff } from '@prism/shared/domain/rules'
import { labExplanationKey } from '@prism/shared/domain/lab'
import { changeTypeLabels, changeTypes, type ChangeSuggestion, type ChangeType, type Matter, type Message, type PlanReview } from '@prism/shared/domain/types'
import type { AnyPrismClient, Command } from '../api/client'

type H = typeof createElement
type Runtime = { React: { useEffect: typeof useEffect; useRef: typeof useRef; useState: typeof useState }; H: H }

type ExplanationMatter = Pick<Matter, 'clues' | 'conditions' | 'facts'>
export function ExplanationDetails({ H, matter, message }: { H: H; matter: ExplanationMatter; message: Message }) {
  const explanation = message.explanation
  if (!message.done || !explanation) return null
  const sources = new Map<string, {label: string; quote?: string}>()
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
  const citations = explanation.citedIds.filter(id => sources.has(id))
  return H('div', { className: 'experiment-explanation' },
    H('dl', null, H('dt', null, '依据'), H('dd', null, explanation.basis),
      H('dt', null, '尚不能判断'), H('dd', null, explanation.cannotJudge),
      H('dt', null, '如何核实'), H('dd', null, explanation.howToVerify)),
    citations.length > 0 && H('details', null, H('summary', null, '查看引用来源'),
      H('ul', null, citations.map(id => {
        const { label, quote } = sources.get(id)!
        return H('li', { key: id }, label, quote && quote !== label && H('blockquote', null, quote))
      }))))
}

type LabExplanationProps = Runtime & {
  matter: Pick<Matter, 'id' | 'seq' | 'messages' | 'clues' | 'conditions' | 'facts'>
  plan: PlanReview
  run: (command: Command, revision: number) => Promise<unknown>
  disabled?: boolean
}

export function LabResultExplanation(props: LabExplanationProps) {
  const { H, matter, plan } = props
  const signature = labExplanationKey(plan)
  return H(RouteExplanation, { ...props, signature, key: JSON.stringify([matter.id, plan.route.id, signature]) })
}

function RouteExplanation({H, React, matter, plan, run, signature, disabled}: LabExplanationProps & { signature: string }) {
  const message = matter.messages.findLast(item => item.labAsk?.routeId === plan.route.id && item.labAsk.signature === signature)
  const pending = React.useRef(false)
  const [requesting, setRequesting] = React.useState(false)
  React.useEffect(() => { pending.current = false; setRequesting(false) }, [message?.id])
  async function request() {
    if (pending.current || disabled) return
    pending.current = true
    setRequesting(true)
    const command: Command = { type: 'assist', mode: 'ask', place: 'lab', routeId: plan.route.id, text: '请解释这条路线的结果。' }
    let accepted = false
    try { accepted = Boolean(await run(command, matter.seq)) }
    finally {
      if (!accepted) {
        pending.current = false
        setRequesting(false)
      }
    }
  }
  const busy = requesting || Boolean(message && !message.done)
  const ready = message && (message.done || message.text)
  return H('div', { className: 'lab-explanation-control' },
    (!message || message.explanation?.fallback) && H('button', {
      type: 'button', className: 'lab-text-action', disabled: disabled || busy, onClick: request,
    }, message ? '重新解释这个结果' : '解释这个结果'),
    busy && H('p', { role: 'status' }, '正在解释当前路线…'),
    ready && H('div', { className: 'lab-explanation-answer' }, H('p', null, message.text),
      H(ExplanationDetails, { H, matter, message })))
}

type ChangeComparisonProps = Runtime & {
  api: Pick<AnyPrismClient, 'changeExplanation'>
  Modal: ComponentType<{ title: string; close: () => void; children?: ReactNode }>
  sourceId: string
  target: string
  matterId: string | null
  referenceIds?: string[]
  diffs: JudgmentDiff[]
}

export function ChangeComparison(props: ChangeComparisonProps) {
  const { H, sourceId, target, matterId, referenceIds, diffs } = props
  if (!diffs.length) return null
  const signature = comparisonSignature(diffs, referenceIds)
  return H(ComparisonEditor, { ...props, signature, key: JSON.stringify([sourceId, target, matterId, signature]) })
}

function ComparisonEditor({ H, React, api, Modal, sourceId, target, matterId, signature, diffs }:
  ChangeComparisonProps & { signature: string }) {
  const [consent, setConsent] = React.useState(false)
  const [busy, setBusy] = React.useState('')
  const pending = React.useRef('')
  const [suggestions, setSuggestions] = React.useState<Record<string, ChangeSuggestion>>({})
  const [choices, setChoices] = React.useState<Record<string, ChangeType>>({})
  const [confirmed, setConfirmed] = React.useState<Record<string, ChangeType>>({})
  const [ready, setReady] = React.useState(false)
  const [readRetry, setReadRetry] = React.useState(0)
  const [notice, setNotice] = React.useState('')
  const [error, setError] = React.useState('')
  const active = React.useRef(false)
  const call = (action: Parameters<typeof api.changeExplanation>[4]) => api.changeExplanation(sourceId, target, matterId, signature, action)
  React.useEffect(() => {
    active.current = true
    let reading = true
    void api.changeExplanation(sourceId, target, matterId, signature, { type: 'readChangeConfirmations' }).then(result => {
      if (!reading) return
      setConfirmed(Object.fromEntries((result.confirmations ?? []).map(({ id, type }) => [id, type])))
      setReady(true)
    }, () => { if (reading) setError('暂时无法读取已确认的类型。') })
    return () => { reading = false; active.current = false }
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
      setSuggestions(Object.fromEntries((result.suggestions ?? []).map(item => [item.id, item])))
      setNotice(result.notice || '')
      setConsent(false)
    } catch (error) {
      if (active.current) setError(error instanceof Error ? error.message : '解释暂不可用。')
    } finally { finish() }
  }
  async function confirm(diffId: string, classification: ChangeType) {
    if (!start(diffId)) return
    try {
      const result = await call({ type: 'confirmChange', diffId, classification })
      if (active.current) setConfirmed(Object.fromEntries((result.confirmations ?? []).map(({ id, type }) => [id, type])))
    } catch (error) {
      if (active.current) setError(error instanceof Error ? error.message : '保存失败，请重试。')
    } finally { finish() }
  }
  return H('div', { className: 'change-explanation' },
    diffs.map((diff, index) => {
      const { id, kind, name, left, right } = diff
      const suggestion = suggestions[id]
      const saved = confirmed[id]
      const selected = saved || choices[id] || suggestion?.type || ''
      return H('div', { key: id, className: 'diff', style: { '--diff-order': Math.min(index, 6) } as CSSProperties },
        H('b', null, kind + ' · ' + name),
        left && H('p', null, '原先 · ', left), right && H('p', null, '现在 · ', right),
        suggestion && H('p', { className: 'change-suggestion-basis' },
          H('strong', null, 'AI 建议 · ', changeTypeLabels[suggestion.type]), H('br'), suggestion.basis),
        ready && H('div', { className: 'actions' },
          H('select', { 'aria-label': '变化类型', value: selected, disabled: Boolean(saved || busy),
            onChange: event => {
              const type = event.currentTarget.value as ChangeType
              setChoices(previous => ({ ...previous, [id]: type }))
            },
          }, H('option', { value: '', disabled: true }, '选择变化类型'),
          changeTypes.map(type => H('option', { key: type, value: type }, changeTypeLabels[type]))),
          H('button', { type: 'button', disabled: !selected || Boolean(saved || busy),
            onClick: () => { if (selected) void confirm(id, selected) },
          }, saved ? '已确认' : busy === id ? '正在保存…' : '确认此类型')))
    }),
    notice && H('p', { role: 'status' }, notice),
    !consent && error && H('p', { role: 'alert' }, error),
    !ready && error && H('button', { type: 'button', onClick: () => { setError(''); setReadRetry(value => value + 1) } }, '重新读取'),
    ready && H('button', { type: 'button', disabled: Boolean(busy), onClick: () => { setError(''); setConsent(true) } }, '请 AI 解释变化'),
    consent && H(Modal, { title: '授权解释本次对照', close: () => { if (!pending.current) setConsent(false) } },
      H('p', null, '允许 AI 使用当前两次判断之间列出的差异？授权仅用于这一次解释。'),
      error && H('p', { role: 'alert' }, error),
      H('button', { type: 'button', className: 'primary', disabled: Boolean(busy), onClick: explain },
        busy ? '正在解释…' : '授权这一次')))
}
