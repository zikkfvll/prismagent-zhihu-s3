import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { Judgment, Profile, Slot, Version } from '../domain/types'
import { changes, draftJudgment, slots } from '../domain/rules'
import { useSession } from '../ui/context'
import { I } from '../ui/art'
import { Dialog } from '../ui/Dialog'
import { ChangeComparison } from '../ui/explanations'
import { PinCard } from './Lab'
import { V2LabArchives, V2LabPinView } from '../v2/lab'
import { V2ProfileLegacyShortcut, V2ProfileScrollTarget, V2SavedProfileContext } from '../v2/center'
import { River, RiverCompare } from './River'
import { RiverVoyage, type RiverPosition } from './RiverVoyage'

export type Tab = 'saved' | 'drafts' | 'profiles' | 'experiments'
const tabs: Record<Tab, string> = {
  saved: '保存的判断',
  drafts: '未保存的事项',
  profiles: '个人资料',
  experiments: '实验情景',
}
const date = (time: number) =>
  new Date(time).toLocaleDateString('zh-CN', { month: 'long', day: 'numeric' })
function Detail({ v }: { v: Version }) {
  return (
    <article className="version-detail">
      <h3>{v.stance}</h3>
      <V2SavedProfileContext profiles={v.profiles} />
      <h4>当时的理由</h4>
      {v.reasons.map((n) => (
        <p key={n.id}>{n.text}</p>
      ))}
      <h4>成立条件</h4>
      {v.conditions.map((n) => (
        <p key={n.id}>{n.text}</p>
      ))}
      {!v.conditions.length && <p>未记录</p>}
      {v.confidence && <p>信心 · {v.confidence}</p>}
      {v.next && <p>下一步 · {v.next}</p>}
      <h4>认知剖面缩略图</h4>
      <div className="board-thumb">
        <b>{v.topic}</b>
        {v.clues.map((n) => (
          <span key={n.id}>{n.text}</span>
        ))}
      </div>
      <h4>固定过的情景</h4>
      {v.pins.length ? (
        v.pins.map((p, i) =>
          'review' in p ? (
            <V2LabPinView key={p.id} pin={p} index={i} />
          ) : (
            <PinCard key={p.id} p={p} index={i} />
          ),
        )
      ) : (
        <p className="muted">当时尚未固定情景。</p>
      )}
    </article>
  )
}
function Compare({
  v,
  target,
  onTargetChange,
}: {
  v: Version
  target: string
  onTargetChange: (id: string) => void
}) {
  const { view, m, api } = useSession(),
    others = view.state.versions.filter((n) => n.id !== v.id)
  const b: Judgment | undefined =
    target === 'current' && m
      ? draftJudgment(m, view.scenarios[m.scenario])
      : others.find((n) => n.id === target)
  const delta = b ? changes(v, b) : []
  return (
    <section className="compare">
      <h3>版本对照</h3>
      <label>
        与 V{v.number} 对照的内容
        <select
          value={target}
          onChange={(e) => {
            onTargetChange(e.target.value)
          }}
        >
          {m && <option value="current">当前事项</option>}
          {others.map((n) => (
            <option key={n.id} value={n.id}>
              {n.topic} · V{n.number}
            </option>
          ))}
        </select>
      </label>
      {b && (
        <div className="compare-stance">
          <p>
            <small>原判断</small>
            {v.stance}
          </p>
          <p>
            <small>对照判断</small>
            {b.stance}
          </p>
        </div>
      )}
      <ChangeComparison api={api} sourceId={v.id} target={target} matterId={m?.id ?? null} diffs={delta} />
      {b && !delta.length && <p>两者的理由和条件一致。</p>}
      {!b && <p>还需要另一个版本或当前事项。</p>}
    </section>
  )
}
export function History({
  initial,
  close,
  focused,
}: {
  initial: Tab
  close: () => void
  focused?: { id: string }
}) {
  const { m, view, run, open, home } = useSession(),
    [tab, setTab] = useState<Tab>(initial),
    [search, write] = useState('')
  const [detail, openDetail] = useState(focused?.id ?? ''),
    [recordCompare, setRecordCompare] = useState<{ sourceId: string; targetId: string }>(),
    [ref, reference] = useState<Version>(),
    [riverSourceId, setRiverSourceId] = useState(''),
    [riverTargetId, setRiverTargetId] = useState<string | null>(null)
  const compareButton = useRef<HTMLButtonElement>(null)
  const bookmark = useRef<RiverPosition | null>(null)
  const restoreVoyageFocus = useRef(false)
  const [journeyMode, setJourneyMode] = useState<'voyage' | 'timeline'>('voyage')
  const [readingId, setReadingId] = useState<string | null>(null)
  const reading = view.state.versions.find(v => v.id === readingId)
  const compareTitle = useRef<HTMLHeadingElement>(null)
  const restoreCompareFocus = useRef(false)
  const [remove, setRemove] = useState<{
    type: 'deleteDraft' | 'deleteVersion' | 'deleteSeries'
    id: string
    label: string
  }>()
  const removedVersions = new Set(view.state.versions.filter(v =>
    remove?.type === 'deleteSeries' ? v.matter === remove.id : remove?.type === 'deleteVersion' && v.id === remove.id,
  ).map(v => v.id))
  const removedReflections = view.state.reflections?.filter(r => r.version && removedVersions.has(r.version)).length ?? 0
  const saved = view.state.versions
  const newest = useMemo(
    () => saved.reduce<Version | undefined>(
      (latest, version) => (!latest || version.time > latest.time ? version : latest),
      undefined,
    ),
    [saved],
  )
  const riverSource = saved.find((v) => v.id === riverSourceId) ?? newest
  const defaultTarget = (sourceId: string) =>
    m ? 'current' : (saved.find((v) => v.id !== sourceId)?.id ?? '')
  const validTarget = (sourceId: string, targetId: string) => {
    if (targetId === 'current' ? m : saved.some((v) => v.id === targetId && v.id !== sourceId)) return targetId
    return defaultTarget(sourceId)
  }
  const riverComparison = riverSource && riverTargetId !== null
    ? { source: riverSource, targetId: validTarget(riverSource.id, riverTargetId) }
    : null
  const riverOther = riverComparison?.targetId === 'current' && m
    ? { time: m.updated, label: '当前事项' }
    : saved.find((v) => v.id === riverComparison?.targetId)
  const showingRiverComparison = Boolean(riverComparison)
  useLayoutEffect(() => {
    if (!restoreCompareFocus.current) return
    restoreCompareFocus.current = false
    if (showingRiverComparison) compareTitle.current?.focus()
    else compareButton.current?.focus()
  }, [showingRiverComparison])
  const versions = saved
    .filter((v) =>
      [v.topic, v.stance, ...v.reasons.map((r) => r.text), ...v.conditions.map((c) => c.text)]
        .join(' ')
        .includes(search.trim()),
    )
    .sort((a, b) => b.time - a.time)
  const drafts = view.state.matters.filter((x) => x.draft).sort((a, b) => b.updated - a.updated)
  // 从认知资产跳过来时滚到对应记录
  useEffect(() => {
    if (!focused?.id || tab !== 'saved') return
    const frame = requestAnimationFrame(() =>
      V2ProfileScrollTarget(
        document.querySelector('.record[data-history-asset="' + CSS.escape(focused.id) + '"]'),
      ),
    )
    return () => cancelAnimationFrame(frame)
  }, [focused, tab])
  const showingRiver = tab === 'saved' && !search
  return (
    <Dialog title="认知时间机器" close={close} mode="history">
      <div className="history-content">
        <label className="search">
          <I name="search" />
          <input
            aria-label="搜索保存的判断"
            placeholder="搜索历史决策、判断主题或关键词"
            value={search}
            onChange={(e) => {
              write(e.target.value)
              setTab('saved')
            }}
          />
          {search && (
            <button className="link" onClick={() => write('')}>
              清空
            </button>
          )}
        </label>
        <div className="tabs">
          {(Object.keys(tabs) as Tab[]).map((k) => (
            <button
              key={k}
              aria-pressed={k === tab}
              onClick={() => {
                setTab(k)
                write('')
              }}
            >
              {tabs[k]}
            </button>
          ))}
        </div>
        <h2>{tabs[tab]}</h2>
        {tab === 'profiles' && <V2ProfileLegacyShortcut />}
        {tab === 'experiments' && <V2LabArchives focused={focused} />}
        {tab === 'drafts' && (
          <>
            {!drafts.length && <p className="empty">没有未保存的事项。</p>}
            {drafts.map((d) => (
              <article className="record" key={d.id}>
                <small>未保存、7 天后清除 · {date(d.updated)}</small>
                <h3>{d.topic}</h3>
                <div className="actions">
                  <button
                    onClick={() => {
                      close()
                      open(d.id)
                    }}
                  >
                    继续事项
                  </button>
                  <button
                    onClick={() => setRemove({ type: 'deleteDraft', id: d.id, label: d.topic })}
                  >
                    删除事项
                  </button>
                </div>
              </article>
            ))}
          </>
        )}
        {showingRiver && !riverComparison && saved.length > 0 && (
          <nav className="history-journey-modes" aria-label="已保存判断的浏览方式">
            <button type="button" aria-pressed={journeyMode === 'voyage'} onClick={() => setJourneyMode('voyage')}>顺流漫游</button>
            <button type="button" aria-pressed={journeyMode === 'timeline'} onClick={() => setJourneyMode('timeline')}>时间轴</button>
          </nav>
        )}
        {showingRiver && (riverComparison ? (
          <RiverCompare
            v={riverComparison.source}
            other={riverOther}
            backLabel={journeyMode === 'voyage' ? '返回顺流漫游' : '返回时间轴'}
            titleRef={compareTitle}
            onBack={() => {
              restoreCompareFocus.current = true
              if (journeyMode === 'voyage') restoreVoyageFocus.current = true
              setRiverTargetId(null)
            }}
          >
            <Compare
              key={riverComparison.source.id}
              v={riverComparison.source}
              target={riverComparison.targetId}
              onTargetChange={setRiverTargetId}
            />
          </RiverCompare>
        ) : journeyMode === 'voyage' ? (
          saved.length > 0 && <RiverVoyage
            versions={saved}
            bookmark={bookmark}
            restoreFocus={restoreVoyageFocus}
            active={!reading}
            onOpen={id => { setRiverSourceId(id); setReadingId(id) }}
          />
        ) : (
          <River
            versions={saved}
            selected={riverSource?.id ?? ''}
            onSelect={setRiverSourceId}
            compareButtonRef={compareButton}
            onCompare={() => {
              if (!riverSource) return
              restoreCompareFocus.current = true
              setRiverSourceId(riverSource.id)
              setRiverTargetId(defaultTarget(riverSource.id))
            }}
          />
        ))}
        {tab === 'saved' && (search || !riverComparison) && (
          <>
            {!versions.length && (
              <p className="empty">{search ? '没有匹配的已保存判断。' : '还没有保存的判断。'}</p>
            )}
            {versions.map((v) => {
              const r = m?.references.find((r) => r.version === v.id)
              return (
                <article className="record" key={v.id} data-history-asset={v.id}>
                  <div className="row between">
                    <span className="eyeline time">
                      <I name="time" size={15} />
                      {date(v.time)} · V{v.number}
                    </span>
                    {view.demo && <small>演示数据</small>}
                  </div>
                  <h3>{v.topic}</h3>
                  <p>{v.stance}</p>
                  <div className="actions">
                    <button onClick={() => openDetail(detail === v.id ? '' : v.id)}>
                      {detail === v.id ? '收起详情' : '查看判断'}
                    </button>
                    <button onClick={() => setRecordCompare(recordCompare?.sourceId === v.id
                      ? undefined
                      : { sourceId: v.id, targetId: defaultTarget(v.id) })}>
                      版本对照
                    </button>
                    {m &&
                      (r ? (
                        <button
                          onClick={async () => {
                            if (await run({ type: 'revoke', id: r.id })) close()
                          }}
                        >
                          撤销引用
                        </button>
                      ) : (
                        <button onClick={() => reference(v)}>引用到当前事项</button>
                      ))}
                  </div>
                  {detail === v.id && (
                    <>
                      <Detail v={v} />
                      <div className="actions">
                        <button
                          onClick={() =>
                            setRemove({ type: 'deleteVersion', id: v.id, label: '这个判断版本' })
                          }
                        >
                          删除此版本
                        </button>
                        <button
                          onClick={() =>
                            setRemove({
                              type: 'deleteSeries',
                              id: v.matter,
                              label: '此判断的全部版本',
                            })
                          }
                        >
                          删除整条判断
                        </button>
                      </div>
                    </>
                  )}
                  {recordCompare?.sourceId === v.id && (
                    <Compare
                      v={v}
                      target={validTarget(v.id, recordCompare.targetId)}
                      onTargetChange={(targetId) => setRecordCompare({ sourceId: v.id, targetId })}
                    />
                  )}
                </article>
              )
            })}
          </>
        )}
        {reading && (
          <Dialog title="已保存的判断" close={() => {
            restoreVoyageFocus.current = true
            setReadingId(null)
          }}>
            <p>{date(reading.time)} · V{reading.number}　{reading.topic}</p>
            <Detail v={reading} />
            <button type="button" className="primary" onClick={() => {
              restoreCompareFocus.current = true
              setRiverSourceId(reading.id)
              setRiverTargetId(defaultTarget(reading.id))
              setReadingId(null)
            }}>版本对照</button>
          </Dialog>
        )}
        {ref && (
          <Dialog title="引用到当前事项？" close={() => reference(undefined)}>
            <p>
              {ref.topic} · V{ref.number}
            </p>
            <p>本事项可以使用这条判断的理由和条件。你可以随时撤销引用。</p>
            <button
              className="primary"
              onClick={async () => {
                if (await run({ type: 'reference', version: ref.id })) {
                  reference(undefined)
                  close()
                }
              }}
            >
              确认引用
            </button>
          </Dialog>
        )}
        {remove && (
          <Dialog title="确认删除？" close={() => setRemove(undefined)}>
            <p>将删除「{remove.label}」。{remove.type !== 'deleteDraft' && `关联的 ${removedReflections} 条反思也会删除。`}</p>
            <button
              onClick={async () => {
                if (!await run({ type: remove.type, id: remove.id })) return
                if (remove.type === 'deleteDraft' && remove.id === m?.id) {
                  close()
                  home()
                }
                setRemove(undefined)
              }}
            >
              确认删除
            </button>
          </Dialog>
        )}
      </div>
    </Dialog>
  )
}
