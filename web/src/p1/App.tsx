import { useEffect, useState } from 'react'
import { G, type GlyphName } from '../ui/glyphs'
import type { AccessProps, DecisionProps, Features, Mode, Slots } from './ports'
import { identifier, startSession } from './client'
import { useMatter } from './useMatter'
import { Chat } from './Chat'
import { Materials, Recall } from './Recall'
import { Tasks } from './Tasks'
import type { Permission } from './types'

type Panel = 'chat' | 'recall' | 'materials' | 'task' | 'decision' | 'privacy'
export type Controls = DecisionProps & {
  run: (kind: string, fields?: Record<string, unknown>, done?: (value: unknown) => void) => void
  grant: (permission: Permission) => void
}
function readRoute() {
  const [, , value, page] = location.hash.split('/')
  const id = identifier.test(value ?? '') ? value : crypto.randomUUID()
  return { id, page: page || 'chat' }
}
function Session({ children }: AccessProps) {
  const [state, set] = useState<'loading' | 'failed' | 'ready'>('loading')
  useEffect(() => { void startSession().then(() => set('ready'), () => set('failed')) }, [])
  if (state === 'ready') return children('normal', false)
  return <div className="p1-status" role="status">{state === 'loading' ? '正在连接…' :
    <>暂时无法连接内测服务。 <button onClick={() => location.reload()}>重新连接</button></>}</div>
}

export function App({ Access = Session, ...slots }: Slots) {
  const [route, setRoute] = useState(readRoute)
  const [revision, setRevision] = useState(0)
  const [notice, notify] = useState('')
  const reset: DecisionProps['deleted'] = status => {
    notify(status === 'sealed' ? '事项已封存，后台正在清理。' : status === 'deleted' ? '事项已删除。' : '该事项已不可用，已清除本页内容。')
    setRoute({ id: crypto.randomUUID(), page: 'chat' })
  }
  useEffect(() => {
    const change = () => setRoute(readRoute())
    window.addEventListener('hashchange', change)
    return () => window.removeEventListener('hashchange', change)
  }, [])
  return <div className="p1-app"><Access revision={revision} startSession={startSession}>
    {(mode, isolated, features) => <>
      {notice && <div className="p1-status" role="status">{notice} <button onClick={() => notify('')}>知道了</button></div>}
      <Workspace reset={reset} features={features} key={route.id + mode} {...slots} {...route} mode={mode} isolated={isolated}
      recheckAccess={() => setRevision(n => n + 1)} navigate={setRoute} /></>}
  </Access></div>
}

function Workspace({ Decision, Privacy, id, page, mode, isolated, features, recheckAccess, navigate, reset }: Slots & {
  id: string; page: string; mode: Mode; isolated: boolean; features?: Features; recheckAccess: () => void
  reset: DecisionProps['deleted']
  navigate: (route: ReturnType<typeof readRoute>) => void
}) {
  const { snapshot: view, persisted, command, run, retry, temporary, progress, pending, refresh, ready, deleted, problem, setProblem } = useMatter(id, mode, reset, recheckAccess)
  const [draft, setDraft] = useState('')
  const [material, setMaterial] = useState('')
  const [ignore, setIgnore] = useState(false)
  const snapshot = view.messages.length ? view : {
    ...view, features: { memory: false, taskMode: false, retrieval: features?.retrieval ?? view.features.retrieval },
  }
  const [excerpt, setExcerpt] = useState<string>()
  const [selected, choose] = useState<string[]>([])
  const [request, setRequest] = useState<Permission>()
  const { memory, retrieval, taskMode } = snapshot.features
  const links: [Panel, GlyphName, string][] = [['chat', 'pen', '对话'], ['recall', 'book', '我记住了什么']]
  if (retrieval || snapshot.materials.length || snapshot.revokedMaterials?.length) links.push(['materials', 'clip', '材料'])
  if (taskMode || snapshot.tasks.length) links.push(['task', 'stack', '任务'])
  const canDecide = !!Decision && !!(persisted ? snapshot.extensions?.decision : features?.decisions)
  if (canDecide) links.push(['decision', 'fork', '比较与决策'])
  if (Privacy && isolated) links.push(['privacy', 'sliders', '数据管理'])
  const panel = links.find(([name]) => name === page)?.[0] ?? 'chat'
  const go = (page: Panel) => navigate({ id, page })
  useEffect(() => {
    if (ready) history.replaceState(null, '', '#/p1/' + id + '/' + panel)
  }, [id, panel, ready])
  useEffect(() => { choose([]) }, [snapshot.consentVersion, snapshot.topic, snapshot.messages.at(-1)?.id])
  useEffect(() => { if (!ready) { setRequest(undefined); choose([]) } }, [ready])
  const controls: Controls = {
    snapshot, persisted, command, pending, progress, refresh, mode, isolated, recheckAccess, deleted,
    openChat: text => { if (text !== undefined) setDraft(text); go('chat') },
    openMaterial: () => go('materials'), openDecision: () => go('decision'), openPrivacy: () => go('privacy'),
    run,
    grant: permission => {
      setRequest(permission)
      go(({ start_task: 'task', search: 'materials', use_memory: 'recall', read_history: 'decision' } as const)[permission.purpose])
    },
  }
  return <>
    <header><div><strong>PrismAgent</strong><span>个人决策 · 本机模拟</span></div>
      <button disabled={mode === 'readonly' || !!pending.length} onClick={() => { location.hash = '/p1/' + crypto.randomUUID() + '/chat' }}>
        <G name="plus" />新事项</button></header>
    {problem && <div className="p1-status" role="alert">{problem} <button onClick={() =>
      void refresh().then(() => setProblem(''), () => location.reload())}>刷新</button></div>}
    {retry && mode === 'normal' && <div className="p1-status">请求结果尚未确认。
      <button onClick={retry.send}>按原请求重试</button> <button onClick={retry.dismiss}>放弃重试</button></div>}
    {mode === 'readonly' && <p className="p1-status">当前只读，可回看已有内容或取消在途任务。</p>}
    {!ready ? !problem && <p role="status" className="p1-status">正在读取事项…</p> : <div className="p1-layout" data-matter-id={id}>
      <nav aria-label="事项导航">{links.map(([name, icon, label]) => <button type="button" key={name}
        aria-current={name === panel ? 'page' : undefined} onClick={() => go(name)}><G name={icon} />{label}</button>)}</nav>
      <main key={panel}>
        {panel === 'chat' && <Chat {...controls} ignore={ignore} setIgnore={setIgnore} temporary={temporary} waiting={retry?.kind === 'chat'} draft={draft} setDraft={setDraft} selected={selected} choose={choose}
          paste={value => { setMaterial(value); go('materials') }} canDecide={canDecide} openTask={taskMode ? () => go('task') : undefined}
          excerpt={message => { setExcerpt(message.id); go('recall') }} />}
        {panel === 'recall' && <Recall {...controls} excerpt={memory ? excerpt : undefined} selected={selected} choose={choose} />}
        {panel === 'materials' && <Materials {...controls} text={material} set={setMaterial} />}
        {panel === 'task' && <Tasks {...controls} request={request?.purpose === 'start_task' ? request : undefined} />}
        {panel === 'decision' && Decision && <Decision {...controls} />}
        {panel === 'privacy' && Privacy && <Privacy {...controls} />}
      </main>
    </div>}
  </>
}
