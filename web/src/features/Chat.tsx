import { createElement, Fragment, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { filterQuestionOptions } from '@prism/shared/domain/rules'
import { LedgerNotebookReasons, RouteLedger, TopicBasisBanner, TopicChangeChoices, withThinking } from '../ui/ledger'
import '../ui/thinking.css'
import { useClaimEditor } from '../ui/useClaimEditor'
import { useSession } from '../ui/context'
import { boardLimitText, canGenerateBoard, hasCurrentBoard, known, missingCoreSlots, progress, slots } from '../domain/rules'
import type { Message, Slot } from '../domain/types'
import { I } from '../ui/art'
import { Bar } from '../ui/Bar'
import { Dialog } from '../ui/Dialog'
import { AiMsg, UserMsg } from '../ui/Messages'
import { ExplanationDetails } from '../ui/explanations'
import { useMedia, PHONE } from '../ui/useMedia'
import { useSpeech } from '../ui/useSpeech'
import { ChatTrail } from './Trail'

/** 当前该回答的提示：最后一条提问 / 到上限 / 已补齐，且之后用户还没回答。 */
function currentPrompt(messages: Message[]) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const x = messages[i]
    if (x.via) continue
    if (x.role === 'user') return undefined
    if (['question', 'limit', 'complete'].includes(x.kind) || x.retry) return x
  }
}

export function Chat() {
  const { m: active, run, go } = useSession(),
    m = active!
  const [answer, write] = useState(''),
    [picked, pick] = useState<string[]>([]),
    [review, setReview] = useState(false),
    [sent, setSent] = useState('')
  const claim = useClaimEditor()
  const scroller = useRef<HTMLDivElement>(null)
  const submitted = useRef('')
  const info = known(m),
    pct = progress(m)
  const missing = missingCoreSlots(info)
  const prompt = currentPrompt(m.messages)
  // 已回答过的提示在新提示到达前不再接受输入，避免重复提交。
  const ready = !m?.topicBasis?.needsReframe && !!prompt?.done && !prompt.retry && prompt.id !== sent
  const q = prompt?.kind === 'question' ? prompt : undefined
  const items = filterQuestionOptions(q?.options?.items ?? [])
  const atLimit = prompt?.kind === 'limit'
  const turn = Math.min(m.dialogue.length + 1, m.allowance)
  const existingBoard = hasCurrentBoard(m)
  const canGenerate = canGenerateBoard(m)
  const canBoard = existingBoard || canGenerate
  const last = m.messages.at(-1)
  const retry = prompt?.retry === true
  const messageText = new Map(m.messages.map(message => [message.id, message.text]))
  useEffect(() => pick([]), [prompt?.id])
  useLayoutEffect(() => {
    const el = scroller.current
    if (el) el.scrollTop = el.scrollHeight
  }, [m.messages.length, last?.text, ready])
  const send = async (text: string, skip = false) => {
    if (!ready || !q || !text.trim() || submitted.current === q.id) return
    submitted.current = q.id
    setSent(q.id)
    let ok = false
    try {
      ok = !!(await run({ type: 'answer', ...(q.slot ? { slot: q.slot } : {}), question: q.text, text: text.trim(), skip }))
      if (ok) {
        write('')
        pick([])
      }
    } finally {
      if (!ok && submitted.current === q.id) {
        submitted.current = ''
        setSent('')
      }
    }
  }
  const submit = () => {
    const parts = [...picked, answer.trim()].filter(Boolean)
    if (parts.length) void send(parts.join(' / '))
  }
  const toBoard = async () => {
    if (existingBoard || (canGenerate && await run({ type: 'board' }))) go('board')
  }
  // 下一步：有待答问题就跳过它进入下一题；已到上限则继续补充；否则进入认知剖面。
  const next = () => {
    if (q) void send('暂时跳过', true)
    else if (atLimit) void run({ type: 'continueChat' })
    else void toBoard()
  }
  const canNext = ready && (!!q || atLimit || canBoard)
  // 撤回：选错选项后回到上一问重答。只在最近一次回答还在、对话没往后走远（提示已就绪）时可用。
  const [undoing, setUndoing] = useState(false)
  const canUndo = ready && !undoing && m.dialogue.length > 0 && m.messages.at(-1)?.role === 'ai' && !m.generating
  const undo = async () => {
    if (!canUndo) return
    setUndoing(true)
    try {
      if (await run({ type: 'undoAnswer' })) {
        submitted.current = ''
        setSent('')
        write('')
        pick([])
      }
    } finally {
      setUndoing(false)
    }
  }
  const nextLabel = q ? '下一步' : atLimit ? '继续补充' : existingBoard ? '回到认知剖面' : '下一步'
  // 手机版语音输入：识别出的文字追加到输入框。
  const phone = useMedia(PHONE)
  const speech = useSpeech((text) => write((previous) => (previous ? previous + ' ' : '') + text))
  const voice = phone && speech.supported
  const msg = (x: Message, i: number) =>
    x.role === 'user' ? (
      <UserMsg
        key={x.id}
        muted={x.kind === 'skip'}
        name={i === 0 ? 'topic' : undefined}
        via={!!x.via}
      >
        {x.text}
      </UserMsg>
    ) : withThinking({React:{useState,useEffect},H:createElement,matterId:m.id,message:x,node:(
      <AiMsg
        key={x.id}
        text={x === prompt && atLimit && x.done ? boardLimitText(canGenerate && !existingBoard) : x.text}
        done={x.done}
        why={x.why}
        reflection={x.reflection}
        live={x === prompt || (x === last && !x.done)}
        note={x.kind === 'note' || !!x.via}
      >
        <ExplanationDetails matter={m} message={x} />
        {x.kind === 'intro' && !!m.profiles.length && (
          <div className="profile-note">
            <p>这些来自你的个人资料，已经算进了解清单。不适用的可以去掉：</p>
            <div className="chips">
              {m.profiles.map((p) => (
                <button
                  key={p.id}
                  className="chip"
                  onClick={() => run({ type: 'detachProfile', id: p.id })}
                >
                  {p.text} ×
                </button>
              ))}
            </div>
          </div>
        )}
      </AiMsg>
    )})
  const rest = Math.max(0, missing.length - 2)
  return (
    <div className="screen chat pdf-chat">
      <ChatTrail pct={pct} />
      <h1 className="sr-only">认知勘探</h1>
      <Bar module="explore">
        <div className="meter" aria-label={'了解程度 ' + pct + '%'}>
          <span className="turn">
            第 {turn}/{m.allowance} 轮
          </span>
          <span className="track" aria-hidden="true">
            <i style={{ width: pct + '%' }} />
          </span>
          <b className="percent">{pct}%</b>
        </div>
        <div className="gaps">
          {missing.length ? (
            <>
              <span className="muted">还差</span>
              {missing.slice(0, 2).map((slot) => (
                <span className="gap" key={slot}>
                  {slots[slot]}
                </span>
              ))}
              {rest > 0 && <span className="muted">等 {missing.length} 项</span>}
            </>
          ) : (
            <span className="muted">核心四项已回答</span>
          )}
          <button className="text-link" onClick={() => setReview(true)}>
            查看全部
          </button>
        </div>
      </Bar>
      <TopicBasisBanner H={createElement} matter={m} area="chat" run={run}/>
      <div className="chat-scroll" ref={scroller}>
        <div className="thread">
          {m.messages.map((x, i) =>
            x.via && (i === 0 || !m.messages[i - 1].via) ? (
              <Fragment key={x.id}>
                <p className="via-label">来自勘探助手 · {x.place === 'lab' ? '认知岔路' : '认知剖面'}</p>
                {msg(x, i)}
              </Fragment>
            ) : (
              msg(x, i)
            ),
          )}
        </div>
      </div>
      <div className="dock">
        <div className="dock-inner">
          {retry && <button className="pill" onClick={() => run({ type: 'continueChat' })}>重试本轮</button>}
          {ready && prompt?.kind === 'complete' && !canBoard && (
            <button className="pill" onClick={() => run({ type: 'askSlot', slot: missing[0] ?? 'reason' })}>继续补充</button>
          )}
          {canBoard && !atLimit && (
            <div className="board-hint" role="status">
              <I name="layers" size={16} />
              <span>
                {existingBoard ? '认知剖面已经生成，可以随时回去看。' : '已经可以生成认知剖面了'}
              </span>
              <button className="primary sm" onClick={toBoard}>
                {existingBoard ? '回到认知剖面' : '生成认知剖面'}
              </button>
            </div>
          )}
          {ready && (atLimit || items.length > 0) && (
            <div className="pills" role="group" aria-label="可选回答" key={prompt!.id}>
              {atLimit ? (
                <>
                  <button
                    className="pill"
                    style={{ ['--i' as string]: 0 }}
                    onClick={() => run({ type: 'continueChat' })}
                  >
                    继续补充
                  </button>
                  {canBoard && <button className="pill" style={{ ['--i' as string]: 1 }} onClick={toBoard}>
                    {existingBoard ? '回到认知剖面' : '停止问答，生成认知剖面'}
                  </button>}
                </>
              ) : (
                <>
                  {items.map((c, i) => (
                    <button
                      key={c.text}
                      style={{ ['--i' as string]: i }}
                      className="pill"
                      aria-pressed={picked.includes(c.text)}
                      onClick={() => pick((previous) => previous.includes(c.text)
                        ? previous.filter((text) => text !== c.text)
                        : [...previous, c.text])}
                    >
                      {picked.includes(c.text) && <I name="check" size={14} />}
                      {c.text}
                    </button>
                  ))}
                </>
              )}
            </div>
          )}
          {ready && items.length > 0 && <p className="pills-note">可多选；选项不贴切也可以直接写你的情况</p>}
          {(canUndo || canNext) && (
            <div className="step-actions">
              {canUndo && (
                <button className="undo-step" onClick={undo}>
                  <I name="back" size={16} />
                  撤回上一题
                </button>
              )}
              {canNext && (
                <button className="next-step" onClick={next}>
                  {nextLabel}
                  <I name="arrow" size={16} />
                </button>
              )}
            </div>
          )}
          {voice && speech.error && (
            <p className="pills-note" role="status">
              {speech.error}
            </p>
          )}
          <div className="composer chat-composer" style={{ viewTransitionName: 'composer' }}>
            <textarea
              rows={1}
              aria-label="自己的回答"
              value={answer}
              disabled={!q}
              placeholder={speech.listening ? speech.interim || '正在听…' : q ? (items.length ? '也可以写下你的回答或补充' : '写下你的回答') : '对话暂停'}
              onChange={(e) => write(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault()
                  if (ready) submit()
                }
              }}
            />
            {q && ready && (
              <button className="text-link skip" onClick={() => send('暂时跳过', true)}>
                暂时跳过
              </button>
            )}
            {voice && (
              <button
                className={'mic' + (speech.listening ? ' on' : '')}
                aria-label={speech.listening ? '停止语音输入' : '语音输入'}
                aria-pressed={speech.listening}
                disabled={!q || !ready}
                onClick={speech.listening ? speech.stop : speech.start}
              >
                <I name={speech.listening ? 'stop' : 'mic'} size={18} />
              </button>
            )}
            <button
              className="send"
              aria-label="发送"
              disabled={!q || !ready || (!answer.trim() && !picked.length)}
              onClick={submit}
            >
              <I name="up" size={18} />
            </button>
          </div>
        </div>
      </div>
      {review && (
        <Dialog title="了解清单" close={() => { claim.close(); setReview(false) }}>
          <p className="muted small">{m.understandingReason || '已了解的项可以撤回或存为个人资料。'}</p>
          <RouteLedger React={{useState,useEffect}} H={createElement} matter={m} run={run}/>
          <LedgerNotebookReasons React={{useState,useEffect}} H={createElement} matter={m} run={run}/>
          {Object.entries(info).filter(([key])=>!m.routeLedger || key!=='routes' && key!=='reason').map(([k, v]) => {
            const note = m.knownNotes?.[k as Slot]
            const source = note?.source && messageText.get(note.source)
            return (
              <article className="row-item" key={k}>
                <div>
                  <strong>{slots[k as Slot]}</strong>
                  {note?.carriedFromTopicRevision && <small>含旧题内容</small>}
                  {k === 'topic' && claim.draft !== null ? (
                    <form
                      className="inline-form"
                      onSubmit={async (e) => {
                        e.preventDefault()
                        await claim.save()
                      }}
                    >
                      <input
                        aria-label="当前主张"
                        value={claim.draft.text}
                        disabled={claim.saving}
                        onChange={(e) => claim.write(e.target.value)}
                      />
                      <TopicChangeChoices H={createElement} value={claim.draft.changeType} onChange={claim.choose} disabled={claim.saving}/>
                      {claim.conflict && <p role="status">主张已更新为「{claim.conflict.topic}」。要用输入的内容覆盖吗？</p>}
                      <button disabled={claim.saving || !claim.draft.text.trim() || !claim.draft.changeType}>{claim.conflict ? '确认覆盖并保存' : '确认改写主张'}</button>
                    </form>
                  ) : (
                    <p>{note?.status === 'none' ? '没有' : note?.status === 'unsure' ? '还不确定' : v}</p>
                  )}
                  {note && (
                    <details>
                      <summary>AI 整理{note.turn ? ` · 第 ${note.turn} 轮` : source ? ' · 开场' : ''}</summary>
                      {source && <p>{source}</p>}
                    </details>
                  )}
                </div>
                <div className="row-actions">
                  {k === 'topic' && claim.draft === null && (
                    <button className="ghost" onClick={claim.open}>
                      改写原始主张
                    </button>
                  )}
                  {!!note?.carriedFromTopicRevision && !m.topicBasis?.needsReframe && (
                    <button className="ghost" onClick={async () => {
                      if (await run({ type: 'askSlot', slot: k as Slot })) setReview(false)
                    }}>
                      更新这项
                    </button>
                  )}
                  {k !== 'topic' && (
                    <button
                      className="ghost"
                      onClick={() => run({ type: 'retractAnswer', slot: k as Slot })}
                    >
                      撤回这项
                    </button>
                  )}
                  {!['topic', 'routes'].includes(k) && (!note || note.status === 'answered') && (
                    <button
                      className="ghost"
                      onClick={() => run({ type: 'profile', slot: k as Slot, text: v! })}
                    >
                      存为我的个人资料
                    </button>
                  )}
                </div>
              </article>
            )
          })}
          {missing.map((slot) => (
            <article className="row-item pending" key={slot}>
              <div>
                <strong>{slots[slot]}</strong>
                <p className="muted">还没聊到</p>
              </div>
            </article>
          ))}
        </Dialog>
      )}
    </div>
  )
}
