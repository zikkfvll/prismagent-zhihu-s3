// 五层认知剖面（内测构建）：沿用原站剖面页的五层顺序与名称（原始主张 → 隐含假设 → 证据 → 盲区 → 候选变量），
// 数据来自 /api/p1 决策包的 board；节点带主张核查标注，依据可回跳原话或材料。生成、补全依据都由本人点按钮触发。
import type { Board, Node } from '../../../packages/contracts/src/decision'
import type { P1BetaClient, P1OnlineMatter } from '../api/p1Adapter.ts'
import { recallFocus } from '../api/recall.ts'
import { profileDraft } from '../api/p1Profile.ts'
import { betaEvents } from './betaStore.ts'
import { MaterialViewer, useBetaFlags, verdictLabels, type Rt } from './betaFeatures.ts'

type Layer = Board['layers'][number]['kind']
const order: Layer[] = ['claim', 'assumption', 'evidence', 'blind', 'variable']
const titles: Record<Layer, string> = { claim: '原始主张', evidence: '证据', assumption: '隐含假设', blind: '盲区', variable: '候选变量' }
const hints: Record<Layer, string> = {
  claim: '你的起点、目标与现实条件', assumption: '拆开结论背后的前提', evidence: '核对支持与反向材料的适用范围',
  blind: '寻找被遗漏的选择与约束', variable: '带走真正会改变判断的条件',
}
const gaps: Record<string, string> = {
  routes: '认可至少两条路线', lean: '说明倾向，或明确说没有倾向', claims: '核对路线和当前主张',
  evidence: '为每条路线补充具体理由', assumptions: '写下一项前提或假设', variables: '把条件关联到理由',
  current_message: '用本题最新的原话作依据',
}
const reviewLabels = { pass: '通过', return: '退回', uncertain: '存疑' }
const choiceLabels = { accept: '已认可', reject: '已驳回', supplement: '已补充' }

type DecisionState = {
  config?: { routes: { id: string; label: string; accepted: boolean }[]; reasons?: { id: string; routeId: string; text: string }[]; assumption?: string; lean?: string | null } | null
  gate?: { ready: boolean; progress: number; blockers: string[]; missing: string[]; stale: boolean }
  board?: Board
  task?: { runId: string; purpose: string; status?: string; missing?: string[] } | null
}

type Props = Rt & { matter: P1OnlineMatter; beta?: P1BetaClient; go: (page: 'chat' | 'lab') => void }

function gapText(code: string, state: DecisionState) {
  if (code.startsWith('reason:')) return '为「' + (state.config?.routes.find(r => r.id === code.slice(7))?.label ?? '路线') + '」补充理由'
  return gaps[code] ?? code
}

function NodeCard({ React, H, matter, beta, board, node, layer, go, view }: Props & {
  board: Board; node: Node; layer: Layer; view: (t: { id: string; version?: number; start?: number; end?: number }) => void
}) {
  const [mode, setMode] = React.useState<'' | 'supplement' | 'reject' | 'select'>('')
  const [text, setText] = React.useState(node.supplement ?? '')
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState('')
  const locked = !beta || board.readOnly || busy || !!node.choice || !!node.selected
  const act = async (action: 'seen' | 'accept' | 'reject' | 'supplement' | 'select') => {
    if (!beta) return
    setBusy(true); setError('')
    try { await beta.nodeAction(matter.id, board.id, node.id, action, action === 'supplement' ? text.trim() : undefined); setMode('') }
    catch (e) { setError(e instanceof Error ? e.message : '没有保存，请重试。') }
    finally { setBusy(false) }
  }
  const messages = matter.p1Recall?.messages ?? []
  const basis = node.basis.map(id => {
    if (node.basisKind === 'message') {
      const message = messages.find(m => m.id === id)
      if (!message) return null
      return H('button', { key: id, type: 'button', className: 'prism-basis', 'aria-label': '回到原话「' + message.text + '」',
        onClick: () => { recallFocus.set({ ref: 'node:' + node.id, messageId: id, version: message.version, start: 0, end: message.text.length }); go('chat') } },
        '原话', H('q', null, message.text.length > 40 ? message.text.slice(0, 38) + '…' : message.text))
    }
    if (node.basisKind === 'source') return H('button', { key: id, type: 'button', className: 'prism-basis', onClick: () => view({ id }) }, '查看材料原文')
    if (node.basisKind === 'reason') {
      const reason = (matter.p1Decision?.config as DecisionState['config'])?.reasons?.find(r => r.id === id)
      return reason ? H('span', { key: id, className: 'prism-basis' }, '你的理由', H('q', null, reason.text)) : null
    }
    if (node.basisKind === 'assumption') return H('span', { key: id, className: 'prism-basis' }, '你确认的前提')
    return null
  }).filter(Boolean)
  const check = node.claimCheck
  const flagged = check?.verdict === 'contradicted' && check.flaggedSpans?.length
    ? (() => {
      const parts: unknown[] = []
      let at = 0
      for (const span of [...check.flaggedSpans].sort((a, b) => a.start - b.start)) {
        if (span.start < at || span.end > node.text.length) continue
        parts.push(node.text.slice(at, span.start), H('mark', { key: span.start }, node.text.slice(span.start, span.end)))
        at = span.end
      }
      parts.push(node.text.slice(at))
      return parts
    })() : [node.text]
  return H('article', { className: 'prism-node', 'data-node-id': node.id },
    H('div', { className: 'prism-node-head' },
      H('h4', null, ...flagged as never[]),
      check && H('span', { className: 'prism-claim-badge', 'data-verdict': check.verdict, title: check.reason }, verdictLabels[check.verdict])),
    basis.length ? H('div', { className: 'prism-node-basis' }, ...basis) : H('small', null, '这项暂时没有可回看的依据。'),
    node.review && H('details', { className: 'prism-node-review' },
      H('summary', null, '反方审查 · ' + reviewLabels[node.review.verdict]),
      H('p', null, H('strong', null, '支持　'), node.review.support),
      H('p', null, H('strong', null, '反例　'), node.review.counter),
      H('p', null, H('strong', null, '适用范围　'), node.review.scope)),
    node.choice && H('small', { className: 'prism-chip' }, '我的标记 · ' + choiceLabels[node.choice]),
    node.supplement && H('p', { className: 'prism-node-note' }, node.supplement),
    !board.readOnly && H('div', { className: 'prism-row prism-node-actions' },
      H('button', { type: 'button', className: 'v2-secondary', disabled: locked, onClick: () => act('accept') }, '认可'),
      H('button', { type: 'button', className: 'v2-secondary', disabled: locked, onClick: () => setMode('supplement') }, '补充'),
      H('button', { type: 'button', className: 'v2-secondary', disabled: locked, onClick: () => setMode('reject') }, '驳回'),
      layer === 'variable' && H('button', { type: 'button', className: 'v2-secondary', disabled: !beta || busy || !node.selectable || !!node.selected,
        onClick: () => setMode('select') }, node.selected ? '已带入实验室' : '带入实验室')),
    layer === 'variable' && !node.selectable && !node.selected && H('small', null, '依据或审查尚未通过，暂不能带入实验室。'),
    mode && H('div', { className: 'prism-inline-form' },
      mode === 'supplement' ? H('label', null, '补充内容', H('textarea', { rows: 2, maxLength: 300, value: text, autoFocus: true,
        onChange: (e: { target: HTMLTextAreaElement }) => setText(e.target.value) }))
        : H('p', null, mode === 'reject' ? '驳回后，依赖这项判断的变量也会受影响。' : '把这个变量带入当前实验，取值仍需你核实。'),
      H('button', { type: 'button', className: 'primary sm', disabled: busy || mode === 'supplement' && !text.trim(), onClick: () => act(mode) },
        mode === 'reject' ? '确认驳回' : mode === 'supplement' ? '保存补充' : '确认带入'),
      H('button', { type: 'button', className: 'ghost sm', onClick: () => setMode('') }, '取消')),
    error && H('small', { role: 'alert' }, error))
}

export function BetaProfile({ React, H, matter, beta, go }: Props) {
  const flags = useBetaFlags(React)
  React.useSyncExternalStore(betaEvents.subscribe, betaEvents.version, betaEvents.version)
  const event = betaEvents.latest(matter.id)
  const [active, setActive] = React.useState<Layer>('claim')
  const [assumption, setAssumption] = React.useState('')
  const [leanChoice, setLeanChoice] = React.useState<string>('')
  const [reasonText, setReasonText] = React.useState<Record<string, string>>({})
  const [conditionText, setConditionText] = React.useState('')
  const [busy, setBusy] = React.useState('')
  const [error, setError] = React.useState('')
  const [viewing, setViewing] = React.useState<{ id: string; version?: number; start?: number; end?: number } | null>(null)
  const state = (matter.p1Decision ?? {}) as DecisionState
  const gate = state.gate
  // 进度条与对话页的完成度圆环同源（快照的 understanding）；门槛里的 progress 只在整理时刷新，会滞后。
  // 整理后的门槛分（gate.progress）更高时以它为准，避免按钮已可用、进度条仍停在对话的分数。
  const understanding = (matter as { understanding?: number }).understanding
  const score = Math.max(0, Math.min(100, Math.round(Math.max(understanding ?? 0, gate && !gate.stale ? gate.progress : 0))))
  const board = state.board
  const running = state.task && (!state.task.status || state.task.status === 'running') && state.task.purpose === 'profile'
  // 生成没跑完（模型输出不完整、被中断）时服务端给 partial 且没有剖面：要明说，别让按钮静默恢复。
  const unfinished = !board && !busy && state.task?.purpose === 'profile' && (state.task.status === 'partial' || state.task.status === 'cancelled')
  const act = async (key: string, fn: () => Promise<unknown>) => {
    setBusy(key); setError('')
    try { await fn() } catch (e) { setError(e instanceof Error ? e.message : '没有完成，请重试。') } finally { setBusy('') }
  }
  const ledger = matter.p1Recall?.ledger
  const routes = state.config?.routes.filter(r => r.accepted) ?? []
  const draft = profileDraft(ledger, state.config as never)
  const lean = leanChoice || draft.leanHint?.routeId || ''
  // 准备卡只问还缺的几句；门槛里与这些输入对应的条目不再重复列出。
  // 口径（12/19）：到 60% 就能生成，准备卡默认只给「补充一句前提（可选）」；只有服务端门槛仍挡着时才就地问缺的几句。
  const blocked = !!gate && !gate.ready && draft.routes.length >= 2
  const asks = { lean: blocked && draft.needs.lean, reasons: blocked ? draft.routes.filter(r => draft.needs.reasons.includes(r.id)) : [],
    assumption: draft.needs.assumption, condition: blocked && draft.needs.condition }
  const covered = (code: string) => asks.lean && (code === 'lean' || code === 'claims') ||
    asks.reasons.length > 0 && (code.startsWith('reason:') || code === 'evidence') ||
    asks.assumption && code === 'assumptions' || asks.condition && code === 'variables'
  const missing = gate ? [...new Set([...gate.blockers, ...gate.missing])].filter(code => !covered(code)) : []
  const needAssumption = asks.assumption
  const filled = (!asks.lean || !!lean) && asks.reasons.every(r => !!reasonText[r.id]?.trim()) && (!asks.condition || !!conditionText.trim())
  // 到 60% 且需要的几句都已从对话带入或补齐：「生成认知剖面」一键先整理再生成，不用先手动点整理。
  const oneClick = blocked && filled && score >= 60
  const prepare = () => beta!.prepareProfile(matter.id, {
    ...(assumption.trim() && { assumption: assumption.trim() }),
    ...(asks.lean && lean && { lean }),
    ...(asks.reasons.length && { reasons: Object.fromEntries(asks.reasons.map(r => [r.id, reasonText[r.id]?.trim() ?? '']).filter(([, t]) => t)) }),
    ...(asks.condition && conditionText.trim() && { condition: conditionText.trim() }),
  })
  const layers = order.map(kind => ({ kind, nodes: board?.layers.find(l => l.kind === kind)?.nodes ?? [] }))
  const current = layers.find(l => l.kind === active)!
  const disabled = !beta || flags.readonly || !!busy
  return H('main', { className: 'prism-profile', id: 'v2-main', 'aria-labelledby': 'prism-profile-title' },
    H('header', { className: 'prism-profile-head' },
      H('p', { className: 'v2-section-tag' }, '认知剖面'),
      H('h1', { id: 'prism-profile-title' }, '五层认知剖面'),
      H('p', { className: 'prism-profile-topic' }, matter.topic),
      H('div', { className: 'prism-row' },
        H('button', { type: 'button', className: 'v2-secondary', onClick: () => go('chat') }, '← 回认知勘探'),
        flags.decisions && H('button', { type: 'button', className: 'v2-secondary', onClick: () => go('lab') }, '去岔路实验室'))),
    (!board || gate?.stale) && H('section', { className: 'prism-profile-card', 'aria-label': '生成前的准备' },
      H('h2', null, gate?.stale ? '原话有更新，需要重新整理' : '生成前的准备'),
      H('div', { className: 'prism-progress', role: 'progressbar', 'aria-label': '认知完成度', 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': score },
        H('i', { style: { width: score + '%' } })),
      H('small', null, '认知完成度 ' + score + '% · ' + (score >= 60 ? '已经大致了解你，可以生成剖面；还没聊到的部分会在剖面里标「待补充」。' : '聊到 60% 就能生成剖面。')),
      draft.routes.length >= 2 && H('p', null, (routes.length >= 2 ? '已整理的路线：' : '对话里的路线：') + draft.routes.map(r => r.label).join('、')),
      draft.routes.length < 2 && H('p', null, '对话里还没有整理出两条路线。回到对话说说你在考虑哪几个选择，或去岔路实验室手动添加。'),
      blocked && !filled && missing.length > 0 && H('ul', { className: 'prism-gap-list' }, missing.slice(0, 5).map(code => H('li', { key: code }, gapText(code, state)))),
      asks.lean && H('fieldset', { className: 'prism-field prism-lean-field' },
        H('legend', null, '你目前更倾向哪条路线？'),
        draft.leanHint && H('small', null, '你在对话里说过：「' + draft.leanHint.text + '」'),
        H('div', { className: 'prism-row prism-choice-row' }, [...draft.routes, { id: 'none', label: '还没有倾向' }].map(route =>
          H('label', { key: route.id, className: 'prism-choice' },
            H('input', { type: 'radio', name: 'prism-lean-' + matter.id, value: route.id, checked: lean === route.id,
              onChange: () => setLeanChoice(route.id) }), route.label)))),
      asks.reasons.map(route => H('label', { key: route.id, className: 'prism-field' }, '你考虑「' + route.label + '」的理由是什么？（一句话）',
        H('input', { value: reasonText[route.id] ?? '', maxLength: 300, placeholder: '例如：离父母近，接送有人帮忙',
          onChange: (e: { target: HTMLInputElement }) => setReasonText({ ...reasonText, [route.id]: e.target.value }) }),
        draft.looseReasons.length > 0 && H('span', { className: 'prism-row prism-reason-chips' },
          H('small', null, '对话里说过：'),
          draft.looseReasons.slice(0, 3).map(r => H('button', { key: r.id, type: 'button', className: 'prism-chip-button',
            'aria-label': '把「' + r.text + '」作为「' + route.label + '」的理由',
            onClick: () => setReasonText({ ...reasonText, [route.id]: r.text }) }, r.text.length > 24 ? r.text.slice(0, 23) + '…' : r.text))))),
      needAssumption && H('label', { className: 'prism-field' }, '补充一句前提（可选）',
        H('input', { value: assumption, maxLength: 300, placeholder: '例如：家里一年内不需要我负担开销',
          onChange: (e: { target: HTMLInputElement }) => setAssumption(e.target.value) })),
      asks.condition && H('label', { className: 'prism-field' }, '什么情况变了，你的选择就会跟着变？（一句话）',
        H('input', { value: conditionText, maxLength: 100, placeholder: '例如：孩子能在北京正常入学',
          onChange: (e: { target: HTMLInputElement }) => setConditionText(e.target.value) })),
      H('div', { className: 'prism-row' },
        H('button', { type: 'button', className: 'v2-secondary',
          disabled: disabled || draft.routes.length < 2,
          onClick: () => act('prepare', prepare) },
          busy === 'prepare' ? '整理中…' : '从对话整理路线与理由'),
        H('button', { type: 'button', className: 'primary', disabled: disabled || !(gate?.ready || oneClick) || !!running,
          onClick: () => act('run', async () => { if (!gate?.ready) await prepare(); await beta!.runProfile(matter.id) }) },
          busy === 'run' || running ? '正在生成…' : '生成认知剖面')),
      blocked && !filled && H('small', { className: 'prism-profile-next' }, '目前还差上面这几句（每句一句话即可），补上就能生成。')),
    running && H('p', { className: 'prism-dock-note', role: 'status' }, H('i', { className: 'prism-dot', 'aria-hidden': true }),
      event?.type === 'decision' && event.step ? `正在生成剖面 · 第 ${event.step} 步` : '正在生成剖面…',
      state.task && H('button', { type: 'button', className: 'text-link', disabled: !!busy,
        onClick: () => act('cancel', () => beta!.cancelProfile(matter.id, state.task!.runId)) }, '取消')),
    error && H('p', { role: 'alert', className: 'prism-sheet-error' }, error),
    !error && unfinished && H('p', { role: 'alert', className: 'prism-sheet-error' },
      (state.task!.status === 'cancelled' ? '剖面生成已停止。' : '这次剖面没有生成完整。') + (state.task!.missing?.[0] ? state.task!.missing[0].replace(/[。.]$/, '') + '。' : '') + '可以再点一次「生成认知剖面」。'),
    board && !gate?.stale && H('div', { className: 'prism-profile-body' },
      H('nav', { className: 'prism-layer-nav', 'aria-label': '剖面五层' }, layers.map((layer, i) =>
        H('button', { key: layer.kind, type: 'button', 'aria-current': active === layer.kind ? 'step' : undefined, onClick: () => setActive(layer.kind) },
          H('span', { className: 'prism-layer-no', 'aria-hidden': true }, String(i + 1).padStart(2, '0')),
          H('span', null, titles[layer.kind]),
          H('small', null, layer.nodes.length ? layer.nodes.filter(n => n.seen).length + '/' + layer.nodes.length + ' 已阅' : '待补充')))),
      H('section', { className: 'prism-profile-card', 'aria-labelledby': 'prism-layer-title' },
        H('h2', { id: 'prism-layer-title' }, titles[current.kind]),
        H('p', { className: 'prism-layer-hint' }, hints[current.kind]),
        board.missing.length > 0 && H('small', null, '仍需核对：' + board.missing.join('、')),
        !current.nodes.length && H('div', { className: 'prism-layer-empty' },
          H('p', null, H('span', { className: 'prism-chip' }, '待补充'), ' 对话里还没聊到这一层。回到对话说一两句，重新整理后这里会补上。'),
          H('button', { type: 'button', className: 'v2-secondary', onClick: () => go('chat') }, '回对话补充这一层')),
        ...current.nodes.map(node => H(NodeCard, { key: node.id, React, H, matter, beta, go, board, node, layer: current.kind, view: setViewing })),
        H('div', { className: 'prism-row' },
          order.indexOf(current.kind) < order.length - 1
            ? H('button', { type: 'button', className: 'primary', onClick: () => setActive(order[order.indexOf(current.kind) + 1]) }, '下一层：' + titles[order[order.indexOf(current.kind) + 1]])
            : H('button', { type: 'button', className: 'primary', onClick: () => go('lab') }, '带着变量去岔路实验室')))),
    viewing && H(MaterialViewer, { React, H, matter, beta, target: viewing, close: () => setViewing(null) }))
}
