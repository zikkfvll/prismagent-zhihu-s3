import { useLayoutEffect, useRef, useState, type RefObject } from 'react'
import type { Controls } from './App'
import type { Memory, Message, Rights } from './types'

type Props = Controls & { excerpt?: string; selected: string[]; choose: (ids: string[]) => void }
const choices = [
  ['excerpt', '本轮允许摘录我选中的原话'], ['retain', '允许保留我确认的记忆'],
  ['recommend', '允许后续对话主动使用并标出处'], ['cite', '允许本轮引用我选中的条目'],
] as const

function Grants({ snapshot, run, pending, title }: Props & { title: RefObject<HTMLLegendElement | null> }) {
  const [rights, set] = useState<Rights>(snapshot.rights)
  const changed = choices.some(([k]) => rights[k] !== snapshot.rights[k])
  const revoke = choices.some(([k]) => snapshot.rights[k] && !rights[k])
  return <fieldset className="p1-box"><legend ref={title}>使用范围</legend>
    {choices.map(([key, label]) => <label key={key} className="p1-check">
      <input type="checkbox" checked={rights[key]} onChange={e => set({ ...rights, [key]: e.target.checked })} />{label}</label>)}
    <small>摘录和指定引用只在本轮生效。保存摘录需同时允许保留。跨领域使用始终关闭。</small>
    {revoke && <p role="status">撤回后，已有记忆将不再用于后续对话。重新授权不会自动恢复。</p>}
    <button className="p1-primary" disabled={!changed || pending.some(p => p.kind === 'memory_grant')}
      onClick={() => run('memory_grant', { expectedConsentVersion: snapshot.consentVersion, rights: { ...rights, crossDomain: false } })}>
      {revoke ? '确认撤回并更新' : '保存权限'}</button>
  </fieldset>
}

function Excerpt({ source, old, controls, close }: { source: Message; old?: Memory; controls: Props; close: () => void }) {
  const [quote, setQuote] = useState(source.text)
  const [shared, share] = useState(false)
  const [result, notify] = useState('')
  const [manual, mark] = useState(false)
  const [slot, setSlot] = useState(old?.slot ?? '')
  const [value, setValue] = useState('')
  const [negative, negate] = useState(old?.polarity === 'negative')
  const [from, start] = useState('')
  const [ids, select] = useState<string[]>([])
  const { snapshot, run, pending } = controls
  const unique = !!quote.trim() && quote.length <= 2048 && source.text.includes(quote) && source.text.indexOf(quote) === source.text.lastIndexOf(quote)
  const choices = old ? snapshot.memories.filter(m => m.scope.matterId === snapshot.matterId && m.scope.topic === snapshot.topic &&
    m.subject === old.subject && m.slot === old.slot && m.unit === old.unit) : []
  const oldIds = choices.filter(m => ids.includes(m.id)).map(m => m.id)
  function save() {
    const label = manual && { subject: old?.subject ?? '本人', slot: slot.trim(), unit: old?.unit ?? '', value: value.trim(),
      polarity: negative ? 'negative' : 'positive', ...(from && { dates: { from } }) }
    const body = { messageId: source.id, sourceVersion: source.version, quote, shared, ...(label && { label }),
      expectedConsentVersion: snapshot.consentVersion, ...(old && { oldIds }) }
    run(old ? 'memory_correct' : 'memory_save', body, data => {
      const change = data as { action: string; reason?: string }
      if (change.action !== 'NOOP') return close()
      if (change.reason === 'select-exact-quote') {
        mark(true)
        notify('请核对原句和含义。旧消息如缺少时间，还需要填写生效日期。')
      } else notify(change.reason === 'duplicate' ? '这条记忆已经存在。' : '未保存，请核对授权和原话后重试。')
    })
  }
  return <div className="p1-box">
    {old && <fieldset className="p1-box"><legend>勾选需要替换的说法</legend>
      {choices.map(item => <label className="p1-check" key={item.id}>
        <input type="checkbox" checked={ids.includes(item.id)} onChange={e =>
          select(e.target.checked ? [...ids, item.id] : ids.filter(id => id !== item.id))} />
        <q>{item.exactSpan.quote}</q></label>)}</fieldset>}
    <label>要摘录的原话<textarea rows={3} value={quote} onChange={e => setQuote(e.target.value)} /></label>
    {!unique && <small>请保留原话中连续、只出现一次且不超过 2048 字的片段。</small>}
    <label className="p1-check"><input type="checkbox" checked={manual} onChange={e => mark(e.target.checked)} />
      由我指定含义和生效日期</label>
    {manual && <>
      <div className="p1-line">
        <label>记忆主题<input value={slot} disabled={!!old} maxLength={512} onChange={e => setSlot(e.target.value)} /></label>
        <label>具体内容（从原话选取）<input value={value} maxLength={512} onChange={e => setValue(e.target.value)} /></label>
      </div>
      <label>生效日期（可选，按 UTC 计算）<input type="date" value={from} onChange={e => start(e.target.value)} /></label>
      <label className="p1-check"><input type="checkbox" checked={negative} onChange={e => negate(e.target.checked)} />这是否定表述</label>
    </>}
    <label className="p1-check"><input type="checkbox" checked={shared} onChange={e => share(e.target.checked)} />
      允许在本人其他个人决策中使用这一条</label>
    {result && <p role="status">{result}</p>}
    <button disabled={!unique || !!pending.length || !!old && !oldIds.length ||
      manual && (!slot.trim() || !value.trim() || !quote.includes(value.trim()))}
      onClick={save}>{old ? '确认更正' : '确认保存摘录'}</button>
    <button onClick={close}>取消</button>
  </div>
}

export function Recall(p: Props) {
  const heading = useRef<HTMLHeadingElement>(null)
  const usage = useRef<HTMLLegendElement>(null)
  const confirmed = useRef<HTMLHeadingElement>(null)
  useLayoutEffect(() => { heading.current?.focus({ preventScroll: true }) }, [])
  const { snapshot, mode, run, selected, choose, openChat, excerpt } = p
  const { memories, messages, features, boundaries, consentVersion, rights } = snapshot
  const [sourceId, pick] = useState(excerpt)
  const [correction, correct] = useState<string>()
  const [remove, deleting] = useState<string>()
  const [range, scope] = useState('original')
  const old = memories.find(m => m.id === correction)
  const source = messages.find(m => m.id === sourceId)
  const write = mode === 'normal'
  const canSave = features.memory && rights.excerpt && rights.retain
  function closeExcerpt() {
    pick(undefined)
    correct(undefined)
    usage.current?.scrollIntoView({ block: 'start' })
    confirmed.current?.focus()
  }
  return <div className="p1-panel">
    <h1 ref={heading} tabIndex={-1}>我记住了什么</h1>
    {!!boundaries.length && <section><h2>对话边界</h2>{boundaries.map(b =>
      <div className="p1-line" key={b.targetObjectKey}><q>{b.quote}</q>
        {write && <button onClick={() => run('revoke_ledger', { targetObjectKey: b.targetObjectKey,
          targetRevision: b.targetRevision, action: b.action })}>{b.action === 'relock' ? '恢复拒谈' : '撤销这条记录'}</button>}
      </div>)}</section>}
    {!features.memory && <p>{snapshot.version ? '记忆功能暂未开启。' : '发出第一条消息后，可以查看这个事项的可用权限。'}</p>}
    {write && features.memory && <Grants key={consentVersion + '.' + messages.at(-1)?.id} {...p} title={usage} />}
    <section><h2 ref={confirmed} tabIndex={-1}>已确认的记忆</h2>
      {!memories.length && <p>目前没有可查看的记忆。</p>}
      {memories.map(item => <div key={item.id} className="p1-box">
        <p><q>{item.exactSpan.quote}</q></p>
        <small>{item.shared ? '本人事项间共享' : '仅此事项'}{item.endUncertain && ' · 有效期待确认'}
          {item.validFrom === null ? ' · 起始日期待核对' : ' · ' + new Date(item.validFrom).toISOString().slice(0, 10) + ' 起'}
          {item.validTo !== null && ' · 截至 ' + new Date(item.validTo).toISOString().slice(0, 10) + ' 前'}</small>
        {!!item.conflicts?.length && <div role="status">有不同说法，请核对
          {memories.filter(m => item.conflicts!.includes(m.id)).map(m => <p key={m.id}><q>{m.exactSpan.quote}</q></p>)}</div>}
        {write && features.memory && <div className="p1-tools">
          {rights.cite && <label className="p1-check"><input type="checkbox" checked={selected.includes(item.id)}
            disabled={selected.length >= 3 && !selected.includes(item.id)}
            onChange={e => choose(e.target.checked ? [...selected, item.id] : selected.filter(id => id !== item.id))} />本轮引用</label>}
          {item.scope.matterId === snapshot.matterId && item.scope.topic === snapshot.topic && <>
            <button onClick={() => { correct(item.id); pick(messages.at(-1)?.id) }}>从原话更正</button>
            <button onClick={() => { deleting(item.id); scope('original') }}>删除</button>
          </>}
        </div>}
        {remove === item.id && write && <div>
          <label>删除范围<select value={range} onChange={e => scope(e.target.value)}>
            <option value="original">原件</option><option value="copies">副本</option><option value="all">原件和所有副本</option>
          </select></label>
          <button onClick={() => run('memory_delete', { id: item.id, range, expectedConsentVersion: consentVersion },
            () => { deleting(undefined); choose([]) })}>确认删除</button>
          <button onClick={() => deleting(undefined)}>取消</button>
        </div>}
      </div>)}
      {!!selected.length && <button onClick={() => openChat()}>回到对话，使用所选记忆</button>}
    </section>
    {write && features.memory && !!messages.length && <section>
      <h2>{old ? '用新的原话更正' : '从对话摘录'}</h2>
      {!canSave && <p>请先允许本轮摘录和保留。</p>}
      <label>选择原话<select value={source?.id ?? ''} onChange={e => pick(e.target.value)}>
        <option value="">请选择</option>
        {messages.map((m, i) => <option key={m.id} value={m.id}>{i + 1}. {m.text.slice(0, 48)}</option>)}
      </select></label>
      {canSave && source && (!correction || old) && <Excerpt key={[source.id, source.version, correction, consentVersion].join('.')}
        source={source} old={old} controls={p} close={closeExcerpt} />}
    </section>}
  </div>
}

export function Materials({ snapshot, mode, run, pending, text, set, openChat }: Controls & {
  text: string; set: (value: string) => void
}) {
  const [error, notify] = useState('')
  const [loading, lock] = useState(false)
  async function read(file: File) {
    lock(true)
    notify('')
    try {
      if (file.size > 400_000 || !/\.(txt|md)$/i.test(file.name)) throw Error()
      const contents = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer())
      if (!contents.trim() || contents.length > 100_000 || contents.includes('\0')) throw Error()
      set(contents)
    } catch { notify('请选择不超过 10 万字的 UTF-8 纯文本或 Markdown 文件。') }
    finally { lock(false) }
  }
  const [remove, deleting] = useState<string>()
  const enabled = snapshot.features.retrieval && mode === 'normal'
  const files = [...snapshot.materials, ...(snapshot.revokedMaterials ?? [])]
  return <div className="p1-panel"><h1>本人材料</h1>
    {enabled && <div className="p1-box">
      <label>粘贴材料<textarea rows={5} value={text} disabled={loading} onChange={e => { set(e.target.value); notify('') }} /></label>
      <label>或选择文本附件<input type="file" accept=".txt,.md" disabled={loading || !!text} onChange={e => {
        const file = e.target.files?.[0]
        if (file) void read(file)
        e.target.value = ''
      }} /></label>
      {error && <small role="alert">{error}</small>}
      {text.length > 100_000 && <small role="alert">材料过长，请分成较小的几份。</small>}
      <small>超过 500 字的粘贴内容会在此预览。确认后才保存并允许在这个事项内检索，请只提供有权使用的内容。</small>
      <button className="p1-primary" disabled={!text.trim() || !!pending.length || loading || text.length > 100_000}
        onClick={() => run('material_add', { text }, () => set(''))}>允许读取并添加</button>
      {text && <button disabled={loading || !!pending.length} onClick={() => { set(''); openChat() }}>放弃并返回对话</button>}
    </div>}
    {files.map(({ id, version }, i) => <div key={id} className="p1-line">
      <span>材料 {i + 1} · 版本 {version}{i >= snapshot.materials.length && ' · 已撤销读取'}</span>
      {mode === 'normal' && <div>
        {i < snapshot.materials.length && <button onClick={() => run('material_revoke', { id })}>撤销读取</button>}
        {remove === id ? <>
          <button onClick={() => run('material_delete', { id }, () => deleting(undefined))}>确认删除</button>
          <button onClick={() => deleting(undefined)}>取消</button>
        </> : <button onClick={() => deleting(id)}>删除材料</button>}
      </div>}
    </div>)}
  </div>
}
