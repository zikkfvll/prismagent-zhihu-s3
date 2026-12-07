import { uid } from '../domain/id'
import { useEffect, useRef, useState } from 'react'
import type { Clue, Note } from '../domain/types'
import { V2LabJudgment } from '../v2/labState'
import { useSession } from '../ui/context'
import { I } from '../ui/art'
import { Dialog } from '../ui/Dialog'
import { FactEditor, kindClass } from './Board'
import { AiMsg, UserMsg } from '../ui/Messages'
import { ExplanationDetails } from '../ui/explanations'

export function JudgmentPanel({ close }: { close: () => void }) {
  const { m, view, run, history, home } = useSession(),
    [draft, update] = useState(() => V2LabJudgment(m!, view.scenarios[m!.scenario]))
  const [reasons, setReasons] = useState<Note[]>(
    draft.reasons.length ? draft.reasons : [{ id: uid(), text: '' }],
  )
  return (
    <Dialog title="形成我的判断" close={close}>
      <p className="muted">{m!.topic}</p>
      <label>
        我的判断
        <input
          value={draft.stance}
          onChange={(e) => update({ ...draft, stance: e.target.value })}
        />
      </label>
      <div className="choices inline">
        {['保持原倾向', '改变判断', '暂不判断'].map((t) => (
          <button key={t} onClick={() => update({ ...draft, stance: t })}>
            {t}
          </button>
        ))}
      </div>
      <h3>我的理由</h3>
      {reasons.map((r, i) => (
        <div className="edit-row" key={r.id}>
          <input
            aria-label={'理由 ' + (i + 1)}
            value={r.text}
            onChange={(e) =>
              setReasons(reasons.map((n) => (n.id === r.id ? { ...n, text: e.target.value } : n)))
            }
          />
          <button
            aria-label={'移除理由 ' + (i + 1)}
            onClick={() => setReasons(reasons.filter((n) => n.id !== r.id))}
          >
            移除
          </button>
        </div>
      ))}
      <button className="link" onClick={() => setReasons([...reasons, { id: uid(), text: '' }])}>
        ＋ 添加理由
      </button>
      <h3>成立条件</h3>
      {draft.conditions.length ? (
        draft.conditions.map((c, i) => (
          <div className="edit-row" key={c.id}>
            <input
              aria-label={'成立条件 ' + (i + 1)}
              value={c.text}
              onChange={(e) =>
                update({
                  ...draft,
                  conditions: draft.conditions.map((n) =>
                    n.id === c.id ? { ...n, text: e.target.value } : n,
                  ),
                })
              }
            />
            <button
              onClick={() =>
                update({ ...draft, conditions: draft.conditions.filter((n) => n.id !== c.id) })
              }
            >
              移除
            </button>
          </div>
        ))
      ) : (
        <p className="muted">当前没有已核实的条件。</p>
      )}
      <label>
        信心（可选）
        <select
          value={draft.confidence}
          onChange={(e) => update({ ...draft, confidence: e.target.value })}
        >
          {['', '高', '中', '低'].map((v) => (
            <option key={v} value={v}>
              {v || '暂不填写'}
            </option>
          ))}
        </select>
      </label>
      <label>
        下一步（可选）
        <input value={draft.next} onChange={(e) => update({ ...draft, next: e.target.value })} />
      </label>
      <div className="actions footer-actions">
        <button
          className="primary"
          onClick={async () => {
            if (
              await run({
                type: 'save',
                judgment: { ...draft, reasons: reasons.filter((n) => n.text.trim()) },
              })
            ) {
              close()
              history('saved')
            }
          }}
        >
          存入时间机器
        </button>
        <button
          onClick={async () => {
            if (await run({ type: 'decline' })) {
              close()
              home()
              history('drafts')
            }
          }}
        >
          不保存，结束
        </button>
      </div>
    </Dialog>
  )
}
const modes = ['纠正或补充事实', '加节点或加条件', '问问题'] as const
type Mode = (typeof modes)[number]
const modeKey: Record<Mode, 'fact' | 'add' | 'ask'> = {
  纠正或补充事实: 'fact',
  加节点或加条件: 'add',
  问问题: 'ask',
}

/** 勘探助手（W4）：纠正或补充事实、加节点或加条件、问问题。问答存进事项消息（V2），刷新后还在。 */
export function Bubble({ close }: { close: () => void }) {
  const { m: active, view, run, history, page, expand } = useSession(),
    m = active!,
    s = view.scenarios[m.scenario]
  const [mode, setMode] = useState<Mode>('纠正或补充事实'),
    [text, write] = useState(''),
    [kind, setKind] = useState<Clue['kind']>('可能原因'),
    [which, setWhich] = useState('')
  const place = page === 'lab' ? 'lab' : 'board'
  const log = m.messages.filter((x) => x.via === 'assistant')
  const end = useRef<HTMLDivElement>(null)
  const last = log.at(-1)
  useEffect(() => {
    end.current?.scrollIntoView({ block: 'end' })
  }, [log.length, last?.text])
  const boardLabels = new Map<string,string>()
  if (place === 'board') for (const n of m.clues) {
    if (!n.condition || n.status === '不相关') continue
    const label = n.conditionLabel ?? s.conditions.find(c => c.id === n.condition)?.label
    if (label !== undefined) boardLabels.set(n.condition, label)
  }
  const cs = place === 'lab' ? m.conditions : Array.from(boardLabels, ([id,label]) => ({id,label}))
  const latest = [...m.corrections].reverse().find((c) => !c.undone && m.facts[c.condition])
  const addingCondition = page === 'lab' && mode === '加节点或加条件'
  const label =
    mode === '问问题'
      ? '想了解哪一处已有结果？'
      : mode === '纠正或补充事实'
        ? '补充一条事实'
        : addingCondition
          ? '新条件名称'
          : '新线索内容'
  const submit = async () => {
    const said = text.trim()
    if (!said) return
    const reply = await run({ type: 'assist', mode: modeKey[mode], text: said, place, kind })
    if (reply) {
      if (mode === '加节点或加条件' && !addingCondition && kind === '可能没想到') expand()
      write('')
    }
  }
  return (
    <Dialog title="勘探助手" mode="bubble" close={close}>
      <div className="mini-thread">
        <AiMsg text="可以在这里纠正事实、加节点或条件，也可以问我已有的结果。我只解释，不替你做决定。" />
        {mode === '纠正或补充事实' && cs.length > 0 && (
          <div className="msg ai tool">
            <label>
              要更正的条件
              <select value={which || cs[0]?.id || ''} onChange={(e) => setWhich(e.target.value)}>
                {cs.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.label}
                  </option>
                ))}
              </select>
            </label>
            <FactEditor id={which || cs[0].id} place={place} />
            {latest && (
              <button onClick={() => run({ type: 'undo', id: latest.id }, m.facts[latest.condition]?.revision)}>撤销事实更正</button>
            )}
            {m.audit.length > 0 && (
              <small className="muted" role="status">
                {m.audit.at(-1)?.text}
              </small>
            )}
          </div>
        )}
        {log.map((e) =>
          e.role === 'user' ? (
            <UserMsg key={e.id}>{e.text}</UserMsg>
          ) : (
            <AiMsg key={e.id} text={e.text} done={e.done} live={e === last}>
              <ExplanationDetails matter={m} message={e} />
              {e.action === 'history' && (
                <button
                  className="sm"
                  onClick={() => {
                    close()
                    history()
                  }}
                >
                  <I name="time" size={15} />
                  打开认知时间机器
                </button>
              )}
            </AiMsg>
          ),
        )}
        <div ref={end} />
      </div>
      <div className="mini-dock">
        <div className="pills" role="group" aria-label="想做什么">
          {modes.map((t, i) => (
            <button
              key={t}
              className="pill"
              style={{ ['--i' as string]: i }}
              aria-pressed={mode === t}
              onClick={() => {
                setMode(t)
                write('')
              }}
            >
              {t}
            </button>
          ))}
        </div>
        {mode === '加节点或加条件' && page === 'board' && (
          <label className="inline-label">
            节点类型
            <select value={kind} onChange={(e) => setKind(e.target.value as Clue['kind'])}>
              {Object.keys(kindClass).map((k) => (
                <option key={k}>{k}</option>
              ))}
            </select>
          </label>
        )}
        <div className="composer mini-composer">
          <textarea
            rows={1}
            aria-label={label}
            placeholder={label}
            value={text}
            onChange={(e) => write(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault()
                void submit()
              }
            }}
          />
          <button
            className="send"
            aria-label={mode === '问问题' ? '解释已有结果' : '添加到当前事项'}
            disabled={!text.trim()}
            onClick={submit}
          >
            <I name="up" size={18} />
          </button>
        </div>
      </div>
    </Dialog>
  )
}
