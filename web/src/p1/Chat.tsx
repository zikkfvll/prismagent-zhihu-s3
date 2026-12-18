import { useLayoutEffect, useRef, useState } from 'react'
import type { Controls } from './App'
import { citedMessage } from './client'
import type { Answer, Citation, Message, Permission } from './types'
import { G } from '../ui/glyphs'

export function PermissionNote({ value }: { value: Permission }) {
  const details = value.purpose === 'search' ? [...value.search.queries, ...value.search.platforms.map(name => name === 'web' ? '网页' : name === 'zhihu' ? '知乎' : name)] :
    value.purpose === 'start_task' ? [value.task.goal, ...value.task.plan] :
      value.purpose === 'use_memory' ? value.memory.items : value.history.versions
  return <><strong>需要你确认</strong><p>{value.reason}</p><ul>{details.map((line, i) => <li key={i}>{line}</li>)}</ul></>
}

type Focus = { cite: Citation; origin: HTMLButtonElement }
type Props = Controls & {
  temporary?: Answer; waiting: boolean; paste: (text: string) => void
  ignore: boolean; setIgnore: (value: boolean) => void
  draft: string; setDraft: (text: string) => void; selected: string[]; choose: (ids: string[]) => void
  excerpt: (message: Message) => void; openTask?: () => void; canDecide: boolean
}

function Reply({ answer, controls, jump }: { answer: Answer; controls: Props; jump: (focus: Focus) => void }) {
  const { snapshot, grant, canDecide, openDecision, openTask } = controls
  const { reply, citations, source, question } = answer
  if (reply.name === 'request_permission') {
    const action = reply.args.purpose
    const available = { start_task: openTask, use_memory: snapshot.features.memory,
      read_history: canDecide, search: snapshot.features.retrieval }[action]
    return <section className="p1-reply"><PermissionNote value={reply.args} />
      {action === 'search' && available && snapshot.messages.at(-1)?.id === answer.requestId && controls.mode === 'normal'
        ? <button disabled={!!controls.pending.length} onClick={() => controls.run('chat',
          { text: '允许按上述范围检索一次。', searchApproval: answer.runId, ignoreMemory: true })}>允许按上述范围检索一次</button>
        : available ? <button onClick={() => grant(reply.args)}>查看范围与权限</button>
          : <small>此功能暂未开启</small>}</section>
  }
  const { text, cites, next } = reply.args
  const separate = question && text.endsWith(question) ? question : ''
  return <section className="p1-reply">
    <small>{source === 'program' ? '系统提示 · 程序生成' : '认知勘探'}
      {controls.temporary === answer && ' · 本轮临时回复，刷新后不保留'}</small>
    <p>{separate ? text.slice(0, -separate.length).trimEnd() : text}
      {cites.map((ref, index) => {
        const cite = citations.find(c => c.ref === ref && c.allowed === true)
        if (cite && citedMessage(snapshot, cite)) return <button key={ref} className="prism-cite" data-quote={cite.quote}
          aria-label={`引用 ${index + 1}，定位到原话「${cite.quote}」${cite.kind === 'memory' ? '（授权记忆）' : ''}`}
          onClick={event => jump({ cite, origin: event.currentTarget })}>
            {cite.kind === 'memory' && '授权记忆 · '}{index + 1}</button>
        if (cite && (cite.kind === 'source' || cite.kind === 'memory' && !cite.local))
          return <span className="p1-quote" key={ref}>{cite.kind === 'source' ? '材料' : '授权记忆'}「{cite.quote}」</span>
        return <small key={ref}>〔依据已变化〕</small>
      })}</p>
    {separate && <p data-question>{separate}</p>}
    {next?.map(({ command, label }) => {
      const open = command === 'start_task' ? openTask : canDecide ? openDecision : null
      return open && <button key={command} onClick={open}>{label}</button>
    })}
  </section>
}

export function Chat(props: Props) {
  const { snapshot, run, pending, progress, draft, setDraft, mode, excerpt, selected, choose } = props
  const { messages, answers, features, rights, consentVersion } = snapshot
  const [editing, edit] = useState<Message>()
  const [pasteError, warn] = useState('')
  const { ignore, setIgnore } = props
  const [focus, jump] = useState<Focus>()
  const chat = pending.find(p => p.kind === 'chat')
  const event = chat && progress[chat.requestId]
  const restore = useRef<HTMLButtonElement | null>(null)
  const mark = useRef<HTMLElement>(null)
  const end = useRef<HTMLDivElement>(null)
  const memoryIds = rights.cite ? selected.filter(id => snapshot.memories.some(m => m.id === id)) : []
  const readOnly = mode === 'readonly'
  useLayoutEffect(() => {
    if (mark.current) { mark.current.scrollIntoView({ block: 'center' }); mark.current.focus({ preventScroll: true }) }
    else if (restore.current?.isConnected) {
      restore.current.scrollIntoView({ block: 'center' })
      restore.current.focus({ preventScroll: true })
      restore.current = null
    } else end.current?.scrollIntoView({ block: 'end' })
  }, [focus, messages.length, answers.length, event, props.temporary])
  const back = () => { restore.current = focus?.origin ?? null; jump(undefined) }
  const send = () => {
    const text = draft.trim()
    if (!text || chat || readOnly || props.waiting) return
    jump(undefined)
    const memory = !features.memory ? {} : ignore ? { ignoreMemory: true } : memoryIds.length ? { memoryIds, expectedConsentVersion: consentVersion } : {}
    run('chat', { text, ...memory }, () => { choose([]); setDraft(''); setIgnore(false) })
  }
  const current = focus && citedMessage(snapshot, focus.cite)
  return <div className="p1-chat">
    <div className="p1-thread" aria-label="对话记录">
      {!messages.length && !chat && <div className="p1-welcome">
        <div aria-hidden="true" className="p1-seal"><G name="fork" size={34} /></div>
        <h1>你在考虑什么决定？</h1>
        <p>说说你的选择、顾虑，或者还没想清楚的地方。</p>
        {isolatedNotice(props)}
      </div>}
      {messages.map(message => {
        const { id, text, version } = message
        const answer = answers.find(a => a.requestId === id) ?? (props.temporary?.requestId === id ? props.temporary : undefined)
        const cite = message === current && focus?.cite
        const editable = editing?.id === id && editing.version === version && !readOnly
        return <article key={id}>
          <section className="p1-said">
            {editable ? <form onSubmit={e => {
              e.preventDefault()
              run('edit', { messageId: id, sourceVersion: version, text: editing.text.trim() }, () => { edit(undefined); jump(undefined) })
            }}>
              <label>更正原话<textarea maxLength={4000} value={editing.text} autoFocus onChange={e => edit({ ...message, text: e.target.value })} /></label>
              <button disabled={!editing.text.trim() || editing.text.trim() === text || !!pending.length}>保存更正</button>
              <button type="button" onClick={() => edit(undefined)}>取消</button>
            </form> : <>
              <p>{cite ? <>{text.slice(0, cite.start)}<mark ref={mark} tabIndex={-1} className="prism-recall-mark"
                onKeyDown={e => { if (e.key === 'Escape') back() }}>{cite.quote}</mark>{text.slice(cite.end)}</> : text}</p>
              <div className="p1-tools">{cite && <button onClick={back}>回到引用处</button>}
                {!readOnly && <button onClick={() => edit(message)}>更正</button>}
                {!readOnly && features.memory && <button onClick={() => excerpt(message)}>摘录到记忆</button>}</div>
            </>}
          </section>
          {answer && <Reply answer={answer} controls={props} jump={jump} />}
        </article>
      })}
      {chat && !answers.some(a => a.requestId === chat.requestId) && <div>
        {!messages.some(m => m.id === chat.requestId) && 'text' in chat && typeof chat.text === 'string' &&
          <p className="p1-said">{chat.text}</p>}
        {event && ['answer_delta', 'reply'].includes(event.type) && event.text ? <p className="p1-reply" data-preview>{String(event.text)}</p> :
          <p role="status">{event?.type === 'reading_material' ? '正在读材料…' : event?.type === 'reset' ? '正在核对本轮状态…' : '正在整理…'}</p>}
      </div>}
      <div ref={end} />
    </div>
    {!readOnly && <form className="p1-composer" onSubmit={e => { e.preventDefault(); send() }}>
      <div className="p1-input"><textarea rows={2} maxLength={4000} aria-label="你的消息" placeholder="写下此刻的问题…" disabled={!!chat || props.waiting}
        value={chat ? '' : draft} onChange={e => { warn(''); setDraft(e.target.value) }}
        onPaste={e => {
          const text = e.clipboardData.getData('text/plain')
          if (text.length <= 500 || text.length <= 1000 && Array.from(text).length <= 500) return
          e.preventDefault()
          if (!features.retrieval) warn('未开启材料检索，长材料未发出。请改为简短说明。')
          else if (text.length > 100_000) warn('粘贴内容过长，请分成较小的材料。')
          else props.paste(text)
        }}
        onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); send() } }} />
        {chat ? <button type="button" onClick={() => run('chat_cancel', { targetRequestId: chat.requestId })}>停止</button> :
          <button className="p1-primary" disabled={!draft.trim() || props.waiting}>发送<G name="up" size={17} /></button>}</div>
      {pasteError && <small role="alert">{pasteError}</small>}
      {features.memory && (rights.recommend || !!memoryIds.length) && <label className="p1-check">
        <input type="checkbox" checked={ignore} onChange={e => setIgnore(e.target.checked)} />
        本次忽略记忆{memoryIds.length > 0 && (ignore ? '（不使用已选条目）' : `（已选 ${memoryIds.length} 条）`)}</label>}
    </form>}
  </div>
}

function isolatedNotice({ isolated }: Props) {
  return isolated && <small>事项在最后修改 30 天后删除。临时材料与任务缓存最多保留 7 天。</small>
}
