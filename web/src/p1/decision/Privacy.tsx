import { useEffect, useRef, useState } from 'react'
import type { DecisionProps } from '../ports'
import { G } from '../../ui/glyphs'
import { matterUrl, request } from '../client'
import { Dialog } from './Dialog'

const countLabels = { messages: '消息修订', memories: '个人记忆', materials: '材料', tasks: '任务', decisions: '判断版本', references: '关联引用' }
type Counts = Record<keyof typeof countLabels, number>
type PrivacyDetails = {
  version: number
  scopeRevision: number
  expiresAt: number
  retention: Record<'matterDays' | 'temporaryDays' | 'traceDays' | 'evaluationDays' | 'billingDays' | 'backupDays', number>
  counts: Counts
}

function CountsList({ counts }: { counts: Counts }) {
  return <dl className="p2-counts">{(Object.keys(countLabels) as (keyof Counts)[]).map(key =>
    <div key={key}><dt>{countLabels[key]}</dt><dd>{counts[key]}</dd></div>)}</dl>
}

export function Privacy(props: DecisionProps) {
  if (!props.isolated) return null
  return <PrivacyContent key={props.snapshot.matterId} {...props} />
}

function PrivacyContent({ snapshot, persisted: created, deleted, refresh, recheckAccess, openChat }: DecisionProps) {
  const url = matterUrl(snapshot.matterId)
  const [details, setDetails] = useState<PrivacyDetails>()
  const [error, setError] = useState('')
  const [reload, setReload] = useState(0)
  const [pending, setPending] = useState<'delete' | 'export'>()
  const [confirm, setConfirm] = useState<{ requestId: string; details: PrivacyDetails }>()
  const active = useRef<AbortController | null>(null)
  const current = details?.version === snapshot.version && Number.isSafeInteger(details.scopeRevision) &&
    details.scopeRevision > 0 ? details : undefined
  const reviewed = !!current && current.version === confirm?.details.version && current.scopeRevision === confirm.details.scopeRevision

  useEffect(() => {
    if (!created) return
    const controller = new AbortController()
    setError('')
    void request<PrivacyDetails>(url + '/privacy', AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]))
      .then(next => {
        if (!controller.signal.aborted) {
          if (next.version !== snapshot.version || !Number.isSafeInteger(next.scopeRevision) || next.scopeRevision < 1) {
            setError('事项有新变化，请刷新后再核对。')
          } else setDetails(next)
        }
      }).catch(() => {
        if (!controller.signal.aborted) setError('暂时无法读取保留期限与清除范围。')
      })
    return () => controller.abort()
  }, [url, created, snapshot, reload])
  useEffect(() => () => { active.current?.abort() }, [])

  async function perform(kind: 'delete' | 'export') {
    if (active.current || !current || (kind === 'delete' && !reviewed)) return
    const controller = active.current = new AbortController()
    // A security reset may unmount this page before the server acknowledges deletion.
    // Finish reading its receipt, without allowing a late download or navigation.
    const deadline = AbortSignal.timeout(30_000)
    const signal = kind === 'delete' ? deadline : AbortSignal.any([controller.signal, deadline])
    setPending(kind)
    setError('')
    try {
      const response = await fetch(url + '/' + kind, kind === 'delete' ? {
        signal, method: 'POST', cache: 'no-store', redirect: 'error', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ requestId: confirm!.requestId, expectedVersion: current.version,
          expectedScopeRevision: current.scopeRevision, confirm: true }),
      } : { signal, cache: 'no-store', redirect: 'error' })
      if (controller.signal.aborted) return
      if (response.status === 503) recheckAccess()
      if (response.status === 409) {
        setConfirm(undefined)
        await refresh()
        setReload(n => n + 1)
        setError('事项已更新。请核对新范围，再选择是否清除。')
        return
      }
      if (kind === 'delete') {
        if (response.status !== 204 && response.status !== 202) throw new Error()
        deleted(response.status === 202 ? 'sealed' : 'deleted')
      } else {
        if (!response.ok || !response.headers.get('content-type')?.includes('application/json')) throw new Error()
        const contents = await response.blob()
        if (signal.aborted) return
        const link = document.createElement('a')
        link.href = URL.createObjectURL(contents)
        link.download = 'PrismAgent-事项.json'
        link.click()
        setTimeout(() => URL.revokeObjectURL(link.href), 10_000)
      }
    } catch {
      if (!controller.signal.aborted) setError(kind === 'delete' ? '未收到清除回执。重新确认将核对同一笔请求。' : '未能下载，请稍后重试。')
    } finally {
      active.current = null
      setPending(undefined)
    }
  }

  const retention = current?.retention
  return <section className="p2 p2-privacy" aria-label="数据管理">
    <h2>我的数据</h2>
    {retention && <p>本事项在末次活动 {retention.matterDays} 天后到期。临时材料和结果缓存最多保留 {retention.temporaryDays} 天。</p>}
    {!created && <>
      <p>当前还没有需要管理的数据。发送消息、添加材料或开始比较后，可在这里核对保留期限、导出和清除。</p>
      <button className="p2-main" onClick={() => openChat()}>回到对话</button>
    </>}
    {current && retention && <div className="p2-card">
      <div className="p2-row"><h3>当前事项</h3><span>到期时间　{new Date(current.expiresAt).toLocaleString('zh-CN')}</span></div>
      <CountsList counts={current.counts} />
      <details>
        <summary>其他记录保留多久？</summary>
        <p>调试追踪 {retention.traceDays} 天。获准的脱敏评测副本 {retention.evaluationDays} 天复核。无正文的计费凭证 {retention.billingDays} 天。备份 {retention.backupDays} 天轮转，恢复前会核对清除清单。</p>
      </details>
      <h3>导出与清除</h3>
      <p>可下载本人仍有权查看的内容。导出文件可能包含私人信息，清除后无法远程收回已下载的副本。</p>
      <div className="p2-actions">
        <button disabled={!!pending} onClick={() => perform('export')}><G name="doc" size={18} />{pending === 'export' ? '正在下载…' : '导出本事项'}</button>
        <button className="p2-danger" disabled={!!pending} onClick={() => {
          setError(''); setConfirm({ requestId: crypto.randomUUID(), details: current })
        }}>清除本事项</button>
      </div>
    </div>}
    {created && !error && !current && <p role="status">正在核对保留期限和清除范围…</p>}
    {error && !confirm && <div role="alert"><p>{error}</p><button onClick={() => {
      void refresh().catch(() => {}); setReload(n => n + 1)
    }}>重新读取</button></div>}
    {confirm && <Dialog title="永久清除本事项？" close={() => { if (!pending) setConfirm(undefined) }}>
      <p>将停止所有在途任务并撤销授权，清除本事项全部题目、判断、原话、派生内容及关联副本。此操作无法撤销。</p>
      <CountsList counts={confirm.details.counts} />
      {error && <p role="alert">{error}</p>}
      {!reviewed && <p role="alert">事项已更新，请返回重新核对范围。</p>}
      <div className="p2-actions">
        <button disabled={!!pending} onClick={() => setConfirm(undefined)}>保留数据</button>
        <button className="p2-danger" disabled={!!pending || !reviewed}
          onClick={() => perform('delete')}>{pending ? '清除中…' : '确认永久清除'}</button>
      </div>
    </Dialog>}
  </section>
}
