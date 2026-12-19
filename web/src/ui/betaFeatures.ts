// 收口批次新能力接进定稿页面：没拿到回答的轮次、回答出处（记忆 / 材料 / 网页）与主张核查、
// 材料与任务入口、联网授权卡、「我记住了什么」里的长期记忆与材料管理。
// 和 betaDecision.ts 一样由定稿页面传入 React 与 createElement；数据只读 matter.p1Beta 与 p1Recall，写入只走 beta 客户端。
import type { createElement, ReactNode } from 'react'
import type {
  P1Answer, P1BetaClient, P1BetaState, P1Citation, P1ClaimVerdict, P1Memory, P1OnlineMatter, P1Task, P1WebOrigin,
} from '../api/p1Adapter.ts'
import { getBetaFlags, subscribeBetaFlags } from '../api/p1Flags.ts'
import { betaEvents } from './betaStore.ts'

export type Rt = { React: typeof import('react'); H: typeof createElement }
type Props = Rt & { matter: P1OnlineMatter; beta?: P1BetaClient }
type Message = { id: string; role: string; retry?: boolean; done?: boolean; text: string }

export const verdictLabels: Record<P1ClaimVerdict, string> = {
  supported: '已核实', contradicted: '存疑（与依据冲突）', insufficient: '依据不足', preference: '个人偏好',
}
const failureLabels: Record<string, string> = {
  model: '生成失败', restart: '服务重启中断', timeout: '等待超时', network: '网络中断', unknown: '没有拿到回答',
  edited: '原话已更正', stale: '旧回答已作废', rejected: '未发出', lab: '',
}

export function useBetaFlags(React: Rt['React']) {
  return React.useSyncExternalStore(subscribeBetaFlags, getBetaFlags, getBetaFlags)
}
function useBetaEvent(React: Rt['React'], matterId: string) {
  React.useSyncExternalStore(betaEvents.subscribe, betaEvents.version, betaEvents.version)
  return betaEvents.latest(matterId)
}
const errorText = (error: unknown) => error instanceof Error && error.message ? error.message : '操作没有完成，请稍后重试。'

/** 按钮统一处理忙碌与错误；错误就地显示，不弹到别处。 */
function useAction(React: Rt['React']) {
  const [busy, setBusy] = React.useState('')
  const [error, setError] = React.useState('')
  const run = async (key: string, fn: () => Promise<unknown>) => {
    if (busy) return false
    setBusy(key)
    setError('')
    try { await fn(); return true } catch (e) { setError(errorText(e)); return false } finally { setBusy('') }
  }
  return { busy, error, setError, run }
}

function answerOf(matter: P1OnlineMatter, message: Message): P1Answer | undefined {
  if (!message.id.startsWith('ai:')) return undefined
  const [, requestId, runId] = message.id.split(':')
  return matter.p1Recall?.answers.find(a => a.requestId === requestId && a.runId === runId) as P1Answer | undefined
}

// ---------- 没拿到回答的轮次：类型标签 + 就地「重试本轮」（UX-03） ----------
export function BetaTurnStatus({ React, H, matter, message, beta }: Props & { message: Message }) {
  const { busy, error, run } = useAction(React)
  if (!message.retry || !message.id.startsWith('retry:') || !matter.p1Beta) return null
  const userId = message.id.split(':')[1]
  const failure = matter.p1Beta.failures[userId]
  if (!failure || failure.kind === 'lab') return null
  const live = matter.messages.some(m => m.role === 'ai' && !m.done)
  return H('div', { className: 'prism-turn-status', 'data-kind': failure.kind },
    H('span', { className: 'prism-turn-tag' }, failureLabels[failure.kind] ?? '没有拿到回答'),
    beta && H('button', { type: 'button', className: 'text-link prism-turn-retry', disabled: live || !!busy || getBetaFlags().readonly,
      onClick: () => run('retry', () => beta.retryTurn(matter.id, userId)) }, busy ? '正在重试…' : '重试本轮'),
    error && H('small', { role: 'alert' }, error))
}

// ---------- 回答出处：主张核查、记忆、材料、网页 ----------
/** 逐句核查的大白话标签：有引用且核实 → 已核实；与依据冲突 → 存疑；需要用户补充的问句 → 信息有待获取；
 *  其余是 AI 的建议或判断：没有可核实的事实时写「AI 建议」，含事实但缺依据时写「AI 建议（依据不足）」。 */
export function claimLabel(claim: { text: string; verdict: P1ClaimVerdict; reason?: string }) {
  if (claim.verdict === 'contradicted') return { tone: 'contradicted', text: '存疑' }
  if (claim.verdict === 'supported') return { tone: 'supported', text: '已核实' }
  if (/[?？]\s*$/.test(claim.text)) return { tone: 'question', text: '信息有待获取' }
  if (claim.verdict === 'insufficient') return { tone: 'insufficient', text: 'AI 建议（依据不足）' }
  return { tone: 'advice', text: 'AI 建议' }
}

export function claimRows(check: NonNullable<P1Answer['claimCheck']>) {
  const rows = (check.claims ?? []).map(claim => ({ ...claim, label: claimLabel(claim) }))
  const contradicted = rows.filter(row => row.label.tone === 'contradicted').length
  return { rows, contradicted }
}

// 每条回答只挂一个小标签「核查 · N 句」，逐句明细默认收起，点开才看；有存疑时标签醒目，但仍默认收起。
function ClaimBadge({ H, answer }: Rt & { answer: P1Answer }) {
  const check = answer.claimCheck
  if (!check) return null
  const { rows, contradicted } = claimRows(check)
  if (!rows.length) return check.verdict === 'contradicted'
    ? H('div', { className: 'prism-claim' }, H('span', { className: 'prism-claim-badge', 'data-verdict': 'contradicted' }, '核查 · 存疑'))
    : null
  const label = '核查 · ' + rows.length + ' 句' + (contradicted ? ' · 存疑 ' + contradicted + ' 句' : '')
  return H('details', { className: 'prism-claim' },
    H('summary', { 'aria-label': label + '，展开逐句核查' },
      H('span', { className: 'prism-claim-badge', 'data-verdict': contradicted ? 'contradicted' : 'summary' }, label)),
    H('ul', { className: 'prism-claim-list' }, rows.slice(0, 8).map((row, i) =>
      H('li', { key: i, 'data-tone': row.label.tone },
        H('span', { className: 'prism-claim-tag' }, row.label.text),
        row.label.tone === 'contradicted' ? H('mark', null, row.text) : H('span', null, row.text)))))
}

function MemoryCite({ React, H, matter, beta, cite }: Props & { cite: P1Citation }) {
  const [mode, setMode] = React.useState<'' | 'correct' | 'delete'>('')
  const [draft, setDraft] = React.useState('')
  const { busy, error, run } = useAction(React)
  const factId = cite.ref.replace(/^memory:/, '')
  const title = cite.sourceMatterId === matter.id || cite.local ? '这个事项' : '《' + (beta?.title(cite.sourceMatterId ?? '') ?? '另一个事项') + '》'
  const blocked = !beta || getBetaFlags().readonly || !!busy
  return H('div', { className: 'prism-memory-cite' },
    H('p', null, '参考了你在', H('strong', null, title), '里说过的：', H('q', null, cite.quote),
      cite.local === false && H('small', { className: 'prism-chip' }, '跨事项')),
    H('div', { className: 'prism-memory-actions' },
      H('button', { type: 'button', className: 'text-link', disabled: blocked,
        onClick: () => run('ignore', () => beta!.ignoreMemoryOnce(matter.id)) }, busy === 'ignore' ? '重新生成中…' : '本次忽略'),
      H('button', { type: 'button', className: 'text-link', disabled: blocked, 'aria-expanded': mode === 'correct',
        onClick: () => { setMode(mode === 'correct' ? '' : 'correct'); setDraft(cite.quote) } }, '改正'),
      H('button', { type: 'button', className: 'text-link', disabled: blocked || !matter.p1Beta?.rights.recommend,
        onClick: () => run('stop', () => beta!.grantMemory(matter.id, { recommend: false })) },
        matter.p1Beta?.rights.recommend ? '停止使用' : '已停止主动引用'),
      H('button', { type: 'button', className: 'text-link', disabled: blocked, 'aria-expanded': mode === 'delete',
        onClick: () => setMode(mode === 'delete' ? '' : 'delete') }, '删除')),
    mode === 'correct' && H('form', { className: 'prism-inline-form', onSubmit: (e: Event) => {
      e.preventDefault()
      void run('correct', () => beta!.correctMemory(matter.id, factId, draft)).then(ok => ok && setMode(''))
    } },
      H('label', null, '改正为', H('input', { value: draft, maxLength: 300, required: true, autoFocus: true,
        onChange: (e: { target: HTMLInputElement }) => setDraft(e.target.value) })),
      H('small', null, '会以「更正：…」写进本次对话作为出处，旧记忆不再引用。'),
      H('button', { className: 'primary sm', disabled: blocked || !draft.trim() }, busy === 'correct' ? '保存中…' : '保存改正'),
      H('button', { type: 'button', className: 'ghost sm', onClick: () => setMode('') }, '取消')),
    mode === 'delete' && H('div', { className: 'prism-inline-form', role: 'group', 'aria-label': '确认删除这条记忆' },
      H('p', null, '删除后，所有事项都不会再引用这句话。'),
      H('button', { type: 'button', className: 'primary sm', disabled: blocked,
        onClick: () => void run('delete', () => beta!.deleteMemory(matter.id, factId, 'all')).then(ok => ok && setMode('')) }, '确认删除'),
      H('button', { type: 'button', className: 'ghost sm', onClick: () => setMode('') }, '取消')),
    error && H('small', { role: 'alert' }, error))
}

/** 材料原文回看：按 UTF-16 区间 [start, end) 高亮原句，打开时滚到高亮处。 */
export function MaterialViewer({ React, H, matter, beta, target, close }: Props & {
  target: { id: string; version?: number; start?: number; end?: number }; close: () => void
}) {
  const ref = React.useRef<HTMLDialogElement>(null)
  const mark = React.useRef<HTMLElement>(null)
  const [state, setState] = React.useState<{ text?: string; error?: string }>({})
  React.useLayoutEffect(() => {
    const dialog = ref.current
    if (dialog && !dialog.open) dialog.showModal()
    return () => dialog?.close()
  }, [])
  React.useEffect(() => {
    let live = true
    beta?.readMaterial(matter.id, target.id, target.version)
      .then(data => { if (live) setState({ text: data.text }) })
      .catch(() => { if (live) setState({ error: '这份材料已撤权、删除或不可查看。' }) })
    return () => { live = false }
  }, [target.id, target.version])
  React.useEffect(() => { mark.current?.scrollIntoView({ block: 'center' }) }, [state.text])
  const { text } = state
  const ok = text !== undefined && target.start !== undefined && target.end !== undefined && target.start >= 0 && target.end <= text.length && target.start < target.end
  return H('dialog', { ref, className: 'dialog prism-material-dialog', 'aria-label': '材料原文',
    onCancel: (e: Event) => { e.preventDefault(); close() } },
    H('header', { className: 'dialog-head' }, H('h2', null, '材料原文'),
      H('button', { type: 'button', className: 'icon-btn', 'aria-label': '关闭', onClick: close }, '×')),
    H('div', { className: 'prism-material-body', tabIndex: 0 },
      state.error ? H('p', { role: 'alert' }, state.error)
        : text === undefined ? H('p', { role: 'status' }, '正在读取原文…')
        : ok ? H('p', null, text.slice(0, target.start), H('mark', { ref: mark, className: 'prism-recall-mark' }, text.slice(target.start, target.end)), text.slice(target.end))
        : H('p', null, text)))
}

function SourceCite({ React, H, matter, beta, cite, open }: Props & { cite: P1Citation; open: (t: { id: string; version?: number; start?: number; end?: number }) => void }) {
  if (cite.origin) return H(WebOriginCard, { React, H, origin: cite.origin, quote: cite.quote })
  return H('button', { type: 'button', className: 'prism-source-cite', disabled: !beta,
    'aria-label': '查看材料原文，定位到「' + cite.quote + '」',
    onClick: () => open({ id: cite.messageId, version: cite.version, start: cite.start, end: cite.end }) },
    H('span', null, '材料'), H('q', null, cite.quote))
}

function WebOriginCard({ H, origin, quote }: Rt & { origin: P1WebOrigin; quote?: string }) {
  const revoked = !!origin.revoked
  const expired = !revoked && origin.expiresAt !== undefined && Date.now() > origin.expiresAt
  const site = origin.siteName || origin.site || (origin.platform === 'zhihu' ? '知乎' : '公开网页')
  const fetched = origin.fetchedAt ? new Date(origin.fetchedAt).toLocaleString('zh-CN', { hour12: false }) : ''
  return H('div', { className: 'prism-web-card' },
    H('strong', null, origin.title || site),
    H('small', null, site + (fetched ? ' · 抓取于 ' + fetched : '')),
    !revoked && quote && H('p', null, H('q', null, quote), H('small', null, ' · 来自搜索摘要')),
    revoked ? H('small', null, '联网授权已撤回，来源已失效')
      : expired ? H('small', null, '来源已过期')
      : /^https?:\/\//i.test(origin.url) && H('a', { href: origin.url, target: '_blank', rel: 'noopener noreferrer' }, '打开来源'))
}

/** AI 回答下方的出处区：主张核查标注、记忆引用、材料与网页来源。 */
export function BetaAnswerExtras({ React, H, matter, message, beta }: Props & { message: Message }) {
  const [viewing, setViewing] = React.useState<{ id: string; version?: number; start?: number; end?: number } | null>(null)
  const answer = answerOf(matter, message)
  if (!answer) return null
  const memory = answer.citations.filter(c => c.kind === 'memory')
  const sources = answer.citations.filter(c => c.kind === 'source')
  const search = answer.search
  const unused = (search?.sources ?? []).filter(origin => !sources.some(c => c.origin?.id === origin.id))
  if (!answer.claimCheck && !memory.length && !sources.length && !search) return null
  return H('div', { className: 'prism-answer-extras' },
    H(ClaimBadge, { React, H, answer }),
    ...memory.map(cite => H(MemoryCite, { key: cite.ref, React, H, matter, beta, cite })),
    sources.length > 0 && H('div', { className: 'prism-source-list', role: 'group', 'aria-label': '回答引用的材料' },
      ...sources.map(cite => H(SourceCite, { key: cite.ref, React, H, matter, beta, cite, open: setViewing }))),
    unused.length > 0 && H('details', { className: 'prism-web-more' }, H('summary', null, `本次还搜到 ${unused.length} 个来源`),
      ...unused.map(origin => H(WebOriginCard, { key: origin.id, React, H, origin }))),
    search?.gaps?.map((gap, i) => H('small', { key: i, className: 'prism-search-gap' }, gap)),
    !!search?.pendingMicros && H('small', { className: 'prism-search-gap' }, '有一笔搜索费用待核。'),
    viewing && H(MaterialViewer, { React, H, matter, beta, target: viewing, close: () => setViewing(null) }))
}

// ---------- 输入框旁：附材料、任务模式 ----------
export function BetaComposerTools({ React, H, matter, beta }: Props) {
  const flags = useBetaFlags(React)
  const [open, setOpen] = React.useState(false)
  if (!beta || !matter.p1Beta || (!flags.retrieval && !flags.taskMode)) return null
  return H(React.Fragment, null,
    H('button', { type: 'button', className: 'prism-compose-more', 'aria-label': flags.taskMode ? '添加材料或开始任务' : '添加材料',
      'aria-haspopup': 'dialog', disabled: flags.readonly, onClick: () => setOpen(true) },
      H('svg', { viewBox: '0 0 24 24', width: 18, height: 18, 'aria-hidden': true, fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round' },
        H('path', { d: 'M12 5v14M5 12h14' }))),
    open && H(ComposerSheet, { React, H, matter, beta, close: () => setOpen(false) }))
}

function ComposerSheet({ React, H, matter, beta, close }: Props & { beta: P1BetaClient; close: () => void }) {
  const flags = useBetaFlags(React)
  const ref = React.useRef<HTMLDialogElement>(null)
  const [tab, setTab] = React.useState<'paste' | 'file' | 'task'>(flags.retrieval ? 'paste' : 'task')
  const [text, setText] = React.useState('')
  const [plan, setPlan] = React.useState('')
  const [done, setDone] = React.useState('')
  const { busy, error, run } = useAction(React)
  React.useLayoutEffect(() => {
    const dialog = ref.current
    if (dialog && !dialog.open) dialog.showModal()
    return () => dialog?.close()
  }, [])
  const tabs = ([['paste', '粘贴材料', flags.retrieval], ['file', '上传 .txt / .md', flags.retrieval], ['task', '任务模式', flags.taskMode]] as const)
    .filter(([, , on]) => on)
  const add = (input: { text: string } | { file: File }) => run('add', async () => {
    await beta.addMaterial(matter.id, input)
    setText('')
    setDone('材料已加入本事项。之后的回答会先读材料，引用处可点开回看原文。')
  })
  const steps = plan.split('\n').map(s => s.trim()).filter(Boolean)
  return H('dialog', { ref, className: 'dialog prism-compose-sheet', 'aria-labelledby': 'prism-compose-title',
    onCancel: (e: Event) => { e.preventDefault(); close() } },
    H('header', { className: 'dialog-head' }, H('h2', { id: 'prism-compose-title' }, '补充材料与任务'),
      H('button', { type: 'button', className: 'icon-btn', 'aria-label': '关闭', onClick: close }, '×')),
    H('div', { className: 'prism-tabs', role: 'tablist' }, tabs.map(([key, label]) =>
      H('button', { key, type: 'button', role: 'tab', 'aria-selected': tab === key, onClick: () => { setTab(key); setDone('') } }, label))),
    tab === 'paste' && H('form', { className: 'prism-sheet-body', onSubmit: (e: Event) => { e.preventDefault(); void add({ text }) } },
      H('label', null, '把要读的材料粘贴在这里', H('textarea', { rows: 7, value: text, maxLength: 100_000,
        onChange: (e: { target: HTMLTextAreaElement }) => setText(e.target.value) })),
      H('small', null, `${text.length.toLocaleString()} / 100,000 字 · 只在本事项内使用，可随时撤权或删除。`),
      H('button', { className: 'primary', disabled: !!busy || !text.trim() }, busy ? '正在保存…' : '加入材料')),
    tab === 'file' && H('div', { className: 'prism-sheet-body' },
      H('label', { className: 'prism-file' }, '选择文件（.txt 或 .md，256 KB 以内）',
        H('input', { type: 'file', accept: '.txt,.md,text/plain,text/markdown', disabled: !!busy,
          onChange: (e: { target: HTMLInputElement }) => {
            const file = e.target.files?.[0]
            e.target.value = ''
            if (file) void add({ file })
          } })),
      busy && H('p', { role: 'status' }, '正在上传并识别编码…')),
    tab === 'task' && H('form', { className: 'prism-sheet-body', onSubmit: (e: Event) => {
      e.preventDefault()
      void run('task', () => beta.startTask(matter.id, steps)).then(ok => ok && close())
    } },
      H('p', null, '任务模式会按你确认的步骤连续执行，过程中可以暂停、取消，结束后给出带出处的报告。'),
      H('label', null, '执行计划（每行一步）', H('textarea', { rows: 4, value: plan, required: true, placeholder: '例如：\n整理两条路线各自的风险\n列出还需要核实的信息',
        onChange: (e: { target: HTMLTextAreaElement }) => setPlan(e.target.value) })),
      steps.length > 0 && H('ol', { className: 'prism-plan-preview', 'aria-label': '计划预览' }, steps.map((step, i) => H('li', { key: i }, step))),
      H('small', null, '快速档，团队额度，本次上限 ¥0.30。'),
      H('button', { className: 'primary', disabled: !!busy || !steps.length }, busy === 'task' ? '任务执行中…' : '确认计划，开始任务')),
    done && H('p', { className: 'prism-sheet-done', role: 'status' }, done),
    error && H('p', { className: 'prism-sheet-error', role: 'alert' }, error))
}

// ---------- 对话底部的状态：正在读材料、联网授权与进度、任务、慢回答 ----------
const taskLabels: Record<P1Task['status'], string> = {
  running: '执行中', paused: '等你回复', done: '已完成', partial: '部分完成', cancelled: '已取消', stale: '依据已变化', migration_required: '需要重新确认计划',
}

function TaskCard({ React, H, matter, beta, task }: Props & { beta: P1BetaClient; task: P1Task }) {
  const [text, setText] = React.useState('')
  const { busy, error, run } = useAction(React)
  const event = useBetaEvent(React, matter.id)
  const steps = task.plan.length || 1
  const done = Math.min(steps, task.progress?.length ?? (event?.type === 'task' && event.step ? event.step : 0))
  const pct = task.status === 'done' ? 100 : Math.round(done / steps * 100)
  const active = ['running', 'paused', 'migration_required'].includes(task.status)
  const pause = task.pause
  const asking = task.status === 'paused' && !!pause
  const cancel = active && H('button', { type: 'button', className: 'ghost sm', disabled: !!busy,
    onClick: () => run('cancel', () => beta.cancelTask(matter.id, task.runId)) }, busy === 'cancel' ? '正在取消…' : '取消任务')
  return H('section', { className: 'prism-task-card', 'aria-label': '任务进度' },
    H('header', null, H('strong', null, '任务 · ' + taskLabels[task.status]),
      H('small', null, `${done}/${steps} 步`)),
    H('div', { className: 'prism-progress', role: 'progressbar', 'aria-label': '任务进度', 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': pct },
      H('i', { style: { width: pct + '%' } })),
    H('ol', null, task.plan.map((step, i) => H('li', { key: i, 'data-done': i < done ? '' : undefined }, step))),
    asking && pause && H('form', { className: 'prism-inline-form', onSubmit: (e: Event) => {
      e.preventDefault()
      void run('resume', () => beta.resumeTask(matter.id, task, pause.action === 'request_permission' ? { approved: true } : { text: text.trim() }))
    } },
      pause.action === 'request_permission'
        ? H('p', null, '任务暂停，需要你的授权：' + (pause.payload.reason ?? pause.payload.purpose ?? ''))
        : H('label', null, pause.payload.question ?? '任务需要你补充一句', H('input', { value: text, required: true, onChange: (e: { target: HTMLInputElement }) => setText(e.target.value) })),
      pause.payload.why && H('small', null, pause.payload.why),
      H('div', { className: 'prism-row' },
        H('button', { className: 'primary sm', disabled: !!busy || pause.action !== 'request_permission' && !text.trim() }, busy === 'resume' ? '继续中…' : pause.action === 'request_permission' ? '同意并继续' : '回复并继续'),
        cancel)),
    task.report && H('div', { className: 'prism-task-report' }, H('p', null, task.report.summary),
      task.report.findings.map((f, i) => H('p', { key: i }, f.text, H('small', null, f.confidence === 'verified' ? ' · 已核对' : ' · 仍需核对'))),
      task.report.open_questions.length > 0 && H('small', null, '尚待确认：' + task.report.open_questions.join('、'))),
    !active && (task.missing?.length ?? 0) > 0 && H('ul', { className: 'prism-task-missing', 'aria-label': '未完成原因' },
      task.missing!.map((m, i) => H('li', { key: i }, m))),
    task.status === 'stale' && H('small', null, '事项或授权已变化，旧任务内容不可再读取。'),
    task.status === 'migration_required' && H('small', null, '任务版本已更新，旧任务不会自动续跑，请取消后按新计划重新开始。'),
    !asking && cancel,
    error && H('small', { role: 'alert' }, error))
}

export function BetaDockStatus({ React, H, matter, beta }: Props) {
  const flags = useBetaFlags(React)
  const event = useBetaEvent(React, matter.id)
  const [, tick] = React.useState(0)
  const [declined, setDeclined] = React.useState('')
  const [seenTask, setSeenTask] = React.useState('')
  const { busy, error, run } = useAction(React)
  const state = matter.p1Beta
  const live = matter.messages.find(m => m.role === 'ai' && !m.done)
  const since = beta?.pendingSince(matter.id)
  React.useEffect(() => {
    if (!since) return
    const timer = setInterval(() => tick(n => n + 1), 1000)
    return () => clearInterval(timer)
  }, [since])
  if (!beta || !state) return null
  const rows: ReactNode[] = []
  const reading = live && (event?.type === 'reading_material' || flags.retrieval && state.materials.length > 0 && !event?.type.startsWith('search'))
  if (reading) rows.push(H('p', { key: 'reading', className: 'prism-dock-note', role: 'status' }, H('i', { className: 'prism-dot', 'aria-hidden': true }), '正在读材料…'))
  if (live && (event?.type === 'search_started' || event?.type === 'search_progress')) {
    const total = event.type === 'search_progress' ? event.total : event.count
    const done = event.type === 'search_progress' ? event.done : 0
    rows.push(H('div', { key: 'search', className: 'prism-dock-note', role: 'status' }, H('i', { className: 'prism-dot', 'aria-hidden': true }),
      `正在搜索 ${done}/${total || '…'}`,
      H('button', { type: 'button', className: 'text-link', disabled: !!busy, onClick: () => run('stop', () => beta.stopChat(matter.id)) }, '停止')))
  }
  const elapsed = since ? Math.floor((Date.now() - since) / 1000) : 0
  if (live && elapsed >= 15 && !rows.length) rows.push(H('div', { key: 'slow', className: 'prism-dock-note', role: 'status' },
    `这一轮比平时慢（已等 ${elapsed} 秒），仍在生成。`,
    H('button', { type: 'button', className: 'text-link', disabled: !!busy, onClick: () => run('stop', () => beta.stopChat(matter.id)) }, '停止等待')))
  const permission = state.permission
  if (!live && permission && permission.runId !== declined) {
    const { args } = permission
    if (args.purpose === 'search' && args.search) {
      rows.push(H('section', { key: 'perm', className: 'prism-permission', 'aria-labelledby': 'prism-search-title' },
        H('h3', { id: 'prism-search-title' }, '要联网搜索吗'),
        args.reason && H('p', null, args.reason),
        H('ul', null, args.search.queries.map((q, i) => H('li', { key: i }, H('q', null, q)))),
        H('small', null, '平台：' + (args.search.platforms ?? ['web']).map(p => p === 'zhihu' ? '知乎（优先）' : '公开网页').join('、') + ' · 同意前不会外发任何内容'),
        H('div', { className: 'prism-row' },
          H('button', { type: 'button', className: 'primary sm', disabled: !!busy || !flags.webSearch || flags.readonly,
            onClick: () => run('approve', () => beta.approveSearch(matter.id, permission.runId)) }, busy === 'approve' ? '正在搜索…' : '同意并搜索'),
          H('button', { type: 'button', className: 'ghost sm', onClick: () => setDeclined(permission.runId) }, '不用了')),
        !flags.webSearch && H('small', null, '联网搜索暂未开放。')))
    } else if (args.purpose === 'start_task' && flags.taskMode && !state.activeTask) {
      const plan = args.task?.plan ?? []
      rows.push(H('section', { key: 'perm', className: 'prism-permission', 'aria-labelledby': 'prism-task-title' },
        H('h3', { id: 'prism-task-title' }, '要交给任务模式吗'),
        H('p', null, args.task?.goal ?? args.reason),
        plan.length > 0 && H('ol', { className: 'prism-plan-preview', 'aria-label': '计划预览' }, plan.map((step, i) => H('li', { key: i }, step))),
        H('small', null, '快速档，团队额度，本次上限 ¥0.30。'),
        H('div', { className: 'prism-row' },
          H('button', { type: 'button', className: 'primary sm', disabled: !!busy || !plan.length || flags.readonly,
            onClick: () => run('task', () => beta.startTask(matter.id, plan)) }, busy === 'task' ? '任务执行中…' : '确认计划，开始任务'),
          H('button', { type: 'button', className: 'ghost sm', onClick: () => setDeclined(permission.runId) }, '先不用'))))
    }
  }
  // 进行中的任务一直显示；结束的任务（含部分完成、取消、依据已变化）显示最近一个，本人收起后不再出现。
  const task = state.activeTask ?? state.tasks.find(t => t.runId !== seenTask && !['running', 'paused', 'migration_required'].includes(t.status))
  if (flags.taskMode && task) rows.push(H('div', { key: 'task', className: 'prism-task-wrap' },
    H(TaskCard, { React, H, matter, beta, task }),
    !state.activeTask && H('button', { type: 'button', className: 'text-link', onClick: () => setSeenTask(task.runId) }, task.report ? '收起报告' : '收起')))
  if (error) rows.push(H('small', { key: 'err', role: 'alert' }, error))
  return rows.length ? H('div', { className: 'prism-dock-status' }, ...rows) : null
}

// ---------- 「我记住了什么」：长期记忆授权、记住原话、材料管理 ----------
const rightsLabels: [keyof P1BetaState['rights'], string][] = [
  ['cite', '回答里可以引用我记下的原话'], ['recommend', '可以主动提起我在别的事项里说过的话'],
]

export function BetaMemoryPanel({ React, H, matter, beta }: Props) {
  const flags = useBetaFlags(React)
  const [viewing, setViewing] = React.useState<{ id: string; version?: number } | null>(null)
  const [confirm, setConfirm] = React.useState('')
  const { busy, error, run } = useAction(React)
  const state = matter.p1Beta
  if (!beta || !state || (!flags.memory && !flags.retrieval)) return null
  const rights = state.rights
  const allowed = rights.excerpt && rights.retain && rights.cite
  const blocked = !!busy || flags.readonly || matter.messages.some(m => m.role === 'ai' && !m.done)
  const own = (matter.p1Recall?.messages ?? []).slice(-6).reverse()
  const remembered = new Set(state.memories.map(m => m.sourceId))
  return H('div', { className: 'prism-memory-panel' },
    flags.memory && H('section', { 'aria-labelledby': 'prism-ltm-title' },
      H('h3', { id: 'prism-ltm-title' }, '长期记忆'),
      H('label', { className: 'prism-switch' },
        H('input', { type: 'checkbox', role: 'switch', checked: allowed, disabled: blocked,
          onChange: () => run('grant', () => beta.grantMemory(matter.id, allowed
            ? { excerpt: false, retain: false, recommend: false, cite: false }
            : { excerpt: true, retain: true, recommend: true, cite: true })) }),
        H('span', null, '允许记住我说过的话，并在之后的回答里引用')),
      allowed && rightsLabels.map(([key, label]) => H('label', { key, className: 'prism-switch prism-switch-sub' },
        H('input', { type: 'checkbox', role: 'switch', checked: rights[key], disabled: blocked,
          onChange: () => run('grant', () => beta.grantMemory(matter.id, { [key]: !rights[key] })) }), H('span', null, label))),
      !allowed && H('small', null, '默认关闭。打开后可以把某句原话记下来，换个事项聊时也能被引用；随时可停止或删除。'),
      allowed && state.memories.length > 0 && H('ul', { className: 'prism-memory-list', 'aria-label': '已记下的原话' },
        state.memories.map((m: P1Memory) => H('li', { key: m.id },
          H('q', null, m.exactSpan?.quote ?? m.value),
          m.shared && H('small', { className: 'prism-chip' }, '可跨事项'),
          confirm === m.id
            ? H('span', { className: 'prism-row' }, H('button', { type: 'button', className: 'text-link', disabled: blocked,
                onClick: () => void run('del:' + m.id, () => beta.deleteMemory(matter.id, m.id, 'all')).then(() => setConfirm('')) }, '确认删除'),
              H('button', { type: 'button', className: 'text-link', onClick: () => setConfirm('') }, '取消'))
            : H('button', { type: 'button', className: 'text-link', disabled: blocked, onClick: () => setConfirm(m.id) }, '删除')))),
      allowed && own.length > 0 && H('details', { className: 'prism-remember' },
        H('summary', null, '从本事项记住一句原话'),
        H('ul', null, own.map(message => H('li', { key: message.id },
          H('span', null, message.text.length > 60 ? message.text.slice(0, 58) + '…' : message.text),
          remembered.has(message.id) ? H('small', null, '已记住')
            : H('button', { type: 'button', className: 'text-link', disabled: blocked || message.text.length > 300,
              onClick: () => run('save:' + message.id, () => beta.saveMemory(matter.id, message.id, message.text)) },
              busy === 'save:' + message.id ? '记住中…' : '记住这句')))))),
    flags.retrieval && H('section', { 'aria-labelledby': 'prism-mat-title' },
      H('h3', { id: 'prism-mat-title' }, '材料'),
      !state.materials.length && !state.revokedMaterials.length && H('small', null, '还没有材料。可以在输入框旁的「＋」里粘贴或上传 .txt / .md。'),
      state.materials.length > 0 && H('ul', { className: 'prism-memory-list', 'aria-label': '本事项材料' },
        state.materials.map((item, i) => {
          const title = item.filename || item.excerpt || ('材料 ' + (i + 1))
          const meta = [
            item.chars !== undefined ? `${item.chars} 字` : '',
            item.createdAt ? new Date(item.createdAt).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }) : '',
            '第 ' + item.version + ' 版',
          ].filter(Boolean).join(' · ')
          return H('li', { key: item.id },
            H('span', null, title + (meta ? '（' + meta + '）' : '')),
            H('button', { type: 'button', className: 'text-link', onClick: () => setViewing(item) }, '查看原文'),
            H('button', { type: 'button', className: 'text-link', disabled: blocked, onClick: () => run('revoke:' + item.id, () => beta.revokeMaterial(matter.id, item.id)) }, '撤权'),
            confirm === item.id
              ? H('button', { type: 'button', className: 'text-link', disabled: blocked,
                  onClick: () => void run('mdel:' + item.id, () => beta.deleteMaterial(matter.id, item.id)).then(() => setConfirm('')) }, '确认删除原文')
              : H('button', { type: 'button', className: 'text-link', disabled: blocked, onClick: () => setConfirm(item.id) }, '删除'))
        })),
      state.revokedMaterials.length > 0 && H('ul', { className: 'prism-memory-list', 'aria-label': '已撤权材料' },
        state.revokedMaterials.map(item => H('li', { key: item.id }, H('span', null, '已撤权的材料（不再被读取）'),
          H('button', { type: 'button', className: 'text-link', disabled: blocked, onClick: () => run('mdel:' + item.id, () => beta.deleteMaterial(matter.id, item.id)) }, '彻底删除'))))),
    error && H('small', { role: 'alert' }, error),
    viewing && H(MaterialViewer, { React, H, matter, beta, target: viewing, close: () => setViewing(null) }))
}
