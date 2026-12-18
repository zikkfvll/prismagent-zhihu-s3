// 线上前端（web/）接新后端（/api/p1/*）的适配层：
// 对外实现 OnlinePrismClient，让定稿美术稿无需大改即可走新后端的会话、目录、对话流、账本与决策接口。
import type {
  Command, MatterConnection, OnlineMatterEvent, OnlinePrismClient, Reply,
} from './client.ts'
import type { ModelService } from './modelSettings.ts'
import { ApiError, defaultBackoff, guard } from './remote.ts'
import { getBetaFlags, updateBetaFlags } from './p1Flags.ts'
import { notifyBetaAccessCheck } from '../ui/betaAccess.ts'
import { uid } from '@prism/shared/domain/id'
import { scenarioGuides } from '@prism/shared/domain/scenarios'
import type { Config as P1DecisionConfig, LabVariable as P1LabVariable, Scenario as P1ContractScenario } from '@prism/contracts/decision'
import {
  addCustomVariable, applyRouteCommand, buildDecisionConfig, buildLabV2State,
  decisionScenarioToPin, editCustomVariable, formatLabVariableSummary,
  removeCustomVariable, updateCustomVariableValue, type LocalLabDraft,
} from './p1Lab.ts'
import type {
  ChangeExplanation, ChangeExplanationAction, Condition, ExperimentArchive,
  Matter as OnlineMatter, MatterSummary, Message, Pin, Scenario, Version, View, Workspace,
} from '@prism/shared/domain/types'
import type { LedgerRoute } from '@prism/shared/domain/ledger'

/** 「重试本轮」发出的固定原话。 */
export const RESEND_TEXT = '请根据我刚才的回答继续。'

export interface P1Citation {
  ref: string
  kind: 'message' | 'memory' | 'source'
  messageId: string
  version: number
  start: number
  end: number
  quote: string
  allowed: true
  local?: boolean
}

export interface P1Answer {
  requestId: string
  runId: string
  source: 'model' | 'program'
  question?: string
  citations: P1Citation[]
  reply:
    | { name: 'request_permission'; args: { purpose: string; reason: string } }
    | { name: 'answer'; args: { text: string; cites: string[]; next?: { label: string; command: string }[] } }
}

export interface P1LedgerCite {
  ref: string
  messageId: string
  version: number
  start: number
  end: number
  quote: string
}

export interface P1Ledger {
  routes: { id: string; label: string; status: 'confirmed' | 'pending'; lean: boolean; source?: P1LedgerCite }[]
  facts: { id: string; slot: 'lean' | 'limit' | 'deadline' | 'experience'; text: string; status: 'confirmed' | 'pending' | 'none' | 'unsure'; routeId?: string; source?: P1LedgerCite }[]
  reasons: { id: string; text: string; routeId?: string; status: 'confirmed' | 'pending'; source?: P1LedgerCite }[]
  conditions: { id: string; name: string; values: [string, string]; routes: string[]; status: 'confirmed' | 'pending'; source?: P1LedgerCite }[]
  corrections: { id: string; subject: string; slot?: string; oldValues: string[]; newValue: string; status: 'confirmed' | 'pending'; source: P1LedgerCite }[]
  refusals: { id: string; topic: string; quote: string; source?: P1LedgerCite }[]
  candidates: { id: string; slot: string; text: string; source?: P1LedgerCite }[]
  gaps: { key: string; kind: string; question: string; status: string; blocking: boolean }[]
  messageHistory: Record<string, { version: number; text: string }[]>
}

export interface P1Progress {
  understanding: number
  ready: boolean
  blockers: string[]
  missing: string[]
  reason?: string
}

export interface P1DecisionRoute {
  id: string
  label: string
  accepted: boolean
}

export interface P1DecisionCondition {
  id: string
  label: string
  options: [string, string]
  effects?: { routeId: string; values: ('favor' | 'against' | 'none' | null)[] }[]
  weeks?: [number, number]
}

export interface P1DecisionValue {
  conditionId: string
  value: 0 | 1 | null
  verified?: 0 | 1 | null
  correctionId?: string
  referenceId?: string
}

export interface P1DecisionScenario {
  id: string
  name?: string
  createdAt?: number
  archived?: boolean
  readOnly?: boolean
  ruleVersion?: number
  config: { routes: P1DecisionRoute[]; conditions: P1DecisionCondition[]; variables?: P1LabVariable[] }
  values: P1DecisionValue[]
  result: { routeId: string; lines: { conditionId: string; value: 0 | 1 | null; effect: string | null; basis: string }[] }[]
}

export interface P1DecisionVersion {
  id: string
  number: number
  savedAt?: number
  readOnly?: boolean
  draft?: { stance: string; reason: string; next: string }
  stance?: string
  reasons?: string[]
  conditions?: string[]
  uncertainty?: string
  confidence?: string
  next?: string
  config?: { routes: P1DecisionRoute[]; conditions: P1DecisionCondition[]; variables?: P1LabVariable[] }
  values?: P1DecisionValue[]
}

export interface P1DecisionExtension {
  initialQuestionId?: string
  draft?: { stance: string; reason: string; next: string }
  gate?: { stale: boolean }
  enabled: boolean
  config?: {
    routes: P1DecisionRoute[]
    lean?: string | null
    reasons?: { id: string; routeId: string; text: string }[]
    assumption?: string
    conditions: P1DecisionCondition[]
    variables?: P1LabVariable[]
    weekLimit?: number
    basis?: { messageId: string; version: number }
  }
  values: P1DecisionValue[]
  corrections: { id: string; conditionId: string; value: 0 | 1; undone?: boolean }[]
  scenarios: P1DecisionScenario[]
  result: { routeId: string; lines: { conditionId: string; value: 0 | 1 | null; effect: string | null; basis: string }[] }[]
  versions: P1DecisionVersion[]
  history?: { matterId: string; topic: number; versionId: string; number: number; title?: string; conditions: { id: string; label: string; verified: 0 | 1 | null }[] }[]
}

export interface P1Snapshot {
  matterId: string
  topic: number
  version: number
  messages: { id: string; version: number; text: string }[]
  answers: P1Answer[]
  ledger?: P1Ledger
  progress?: P1Progress
  boundaries: { targetObjectKey: string; targetRevision: number; action: string; quote: string }[]
  features: { memory: boolean; retrieval: boolean; taskMode: boolean }
  extensions?: { decision?: P1DecisionExtension }
}

export interface P1DirectoryResponse {
  matters: {
    matterId: string
    topic: number
    version: number
    title: string
    messageCount: number
    updatedAt: number
    hasLab?: boolean
    versionCount: number
  }[]
  versions?: {
    matterId: string
    topic: number
    id: string
    number: number
    readOnly: boolean
    data: Record<string, unknown>
  }[]
}

export interface P1RecallPayload {
  messages: { id: string; version: number; text: string }[]
  answers: P1Answer[]
  ledger?: P1Ledger
  boundaries: P1Snapshot['boundaries']
}

export type P1OnlineMatter = OnlineMatter & {
  p1Decision?: P1DecisionExtension
  p1Recall?: P1RecallPayload
  p1Version?: number
  p1Topic?: number
}

export interface P1AdapterOptions {
  fetch?: typeof fetch
  base?: string
  requestTimeoutMs?: number
  chatFastFailMs?: number
  newRequestId?: () => string
  backoff?: (attempt: number) => number
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
}

export interface P1SseFrame {
  id?: string
  data: string
}

/** 解析 /api/p1/matters/:id/events 的 SSE 帧：只要求 id:/data:，不要求 event:。 */
export class P1SseParser {
  private decoder = new TextDecoder('utf-8')
  private buffer = ''
  private id: string | undefined
  private data: string[] = []

  push(chunk: Uint8Array): P1SseFrame[] {
    this.buffer += this.decoder.decode(chunk, { stream: true })
    const frames: P1SseFrame[] = []
    for (;;) {
      const idx = this.buffer.search(/\r\n|\r|\n/)
      if (idx < 0) break
      const sep = this.buffer.slice(idx, idx + 2) === '\r\n' ? 2 : 1
      const line = this.buffer.slice(0, idx)
      this.buffer = this.buffer.slice(idx + sep)
      if (line === '') {
        if (this.data.length) frames.push({ id: this.id, data: this.data.join('\n') })
        this.id = undefined
        this.data = []
        continue
      }
      if (line.startsWith(':')) continue
      const colon = line.indexOf(':')
      const field = colon < 0 ? line : line.slice(0, colon)
      let value = colon < 0 ? '' : line.slice(colon + 1)
      if (value.startsWith(' ')) value = value.slice(1)
      if (field === 'data') this.data.push(value)
      else if (field === 'id') this.id = value
    }
    return frames
  }
}

export function mapP1Error(status: number, body: { error?: string } | null, retryAfterSeconds?: number): ApiError {
  const code = body?.error ?? 'unavailable'
  if (status === 422 && code === 'personal_api_required') {
    return new ApiError(422, { code: 'RULE_VIOLATION', message: '免费新事项已用完，请设置 DeepSeek API Key。已有事项仍可打开。', details: { reason: code } })
  }
  if (status === 401) {
    return new ApiError(401, { code: 'UNAUTHENTICATED', message: '会话已失效，请重新打开页面。' })
  }
  if (status === 403) {
    if (code === 'access_revoked' || code === 'invite_required' || code === 'invite_used') {
      notifyBetaAccessCheck()
      return new ApiError(403, { code: 'FORBIDDEN', message: '当前会话已失效或没有权限，请刷新页面后重试。', details: { reason: code } })
    }
    return new ApiError(403, { code: 'FORBIDDEN', message: '当前操作未获授权。', details: { reason: code } })
  }
  if (status === 409) {
    return new ApiError(409, { code: 'REVISION_CONFLICT', message: '内容刚有更新，请刷新后再试。', details: { reason: code } })
  }
  if (status === 429) {
    const sec = retryAfterSeconds && retryAfterSeconds > 0 ? retryAfterSeconds : 1
    return new ApiError(429, {
      code: 'RATE_LIMITED',
      message: sec > 1 ? `当前体验人数较多，请在 ${sec} 秒后再试。` : '当前体验人数较多，请稍后再试。',
      details: { reason: 'rate_limited', retryAfterMs: sec * 1000 },
    })
  }
  if (status === 503) {
    if (code === 'read_only') {
      updateBetaFlags({ readonly: true })
      return new ApiError(422, { code: 'RULE_VIOLATION', message: '当前为只读模式，暂不支持新写入。', details: { reason: 'read_only' } })
    }
    if (code === 'disabled') {
      return new ApiError(422, { code: 'RULE_VIOLATION', message: '该功能暂未开放。', details: { reason: 'disabled' } })
    }
    return new ApiError(503, { code: 'UNAVAILABLE', message: '服务暂不可用，请稍后重试。', details: { reason: code } })
  }
  if (status === 404) {
    return new ApiError(404, { code: 'NOT_FOUND', message: '事项不存在或已被删除。', details: { reason: code } })
  }
  return new ApiError(status || 503, { code: 'HTTP_ERROR', message: status === 400 ? '请检查输入后再试。' : '暂时无法连接服务，请稍后重试。', details: { reason: code } })
}

type PendingChat = {
  requestId: string
  text: string
  streamingText: string
  startedAt: number
}

type InterruptedTurn = {
  requestId: string
  message: string
}

function decisionVersionToLegacy(v: P1DecisionVersion, matterId: string, topic: string): Version {
  const conditions = [
    ...(v.config?.conditions.map(c => {
      const val = v.values?.find(x => x.conditionId === c.id)
      const bit = val?.verified ?? val?.value
      const text = bit == null ? c.label : `${c.label} · ${c.options[bit]}（${val?.verified == null ? '假设' : '已核实'}）`
      return { id: c.id, text, verifiedValue: val?.verified ?? null }
    }) ?? []),
    ...(v.config?.variables?.map(variable => ({
      id: variable.id,
      text: formatLabVariableSummary(variable),
      verifiedValue: null,
    })) ?? []),
  ]
  return {
    id: v.id,
    matter: matterId,
    number: v.number,
    time: v.savedAt ?? 0,
    topic,
    scenario: 'research',
    stance: v.draft?.stance ?? v.stance ?? '',
    reasons: (v.draft?.reason ? [v.draft.reason] : v.reasons ?? []).map((text, idx) => ({ id: `r-${idx}`, text })),
    conditions,
    uncertainty: v.uncertainty ?? '',
    confidence: (v.confidence as Version['confidence']) || '一般',
    next: v.draft?.next ?? v.next ?? '',
    pins: [],
    clues: [],
    profiles: [],
    known: { topic },
    evidence: [],
    references: [],
  } as unknown as Version
}

export function snapshotToMatter(
  snap: P1Snapshot,
  seq: number,
  options: {
    scenario?: Scenario
    pending?: PendingChat
    interrupted?: InterruptedTurn
    updatedAt?: number
    topic?: string
    stagedRoutes?: LedgerRoute[]
  } = {},
): P1OnlineMatter {
  const scenario: Scenario = options.scenario === 'career' ? 'career' : 'research'
  const answersByReq = new Map(snap.answers.map(a => [a.requestId, a]))
  const messages: (Message & { version?: number })[] = []
  const dialogue: { slot: 'topic' | 'routes' | 'lean' | 'reason' | 'limit' | 'deadline' | 'experience'; question: string; answer: string; skip?: boolean }[] = []

  const firstMsg = snap.messages[0]?.text ?? options.pending?.text ?? options.topic ?? ''
  const allUserMsgs = [...snap.messages]
  if (options.pending && !allUserMsgs.some(m => m.id === options.pending!.requestId)) {
    allUserMsgs.push({ id: options.pending.requestId, version: 1, text: options.pending.text })
  }

  let lastQuestion = '请说说你正在考虑的决定。'
  for (let i = 0; i < allUserMsgs.length; i++) {
    const m = allUserMsgs[i]
    const skipped = m.text === '这题先跳过'
    messages.push({
      id: m.id,
      role: 'user',
      kind: skipped ? 'skip' : 'answer',
      text: m.text,
      done: true,
      version: m.version,
    })
    if (i > 0) {
      dialogue.push({ slot: 'reason', question: lastQuestion, answer: m.text, ...(skipped && { skip: true }) })
    }
    const ans = answersByReq.get(m.id)
    if (ans) {
      const rawText = ans.reply.name === 'answer' ? ans.reply.args.text : ans.reply.args.reason
      const q = ans.question && rawText.endsWith(ans.question) ? ans.question : undefined
      const body = q ? rawText.slice(0, -q.length).trimEnd() : ''
      const displayText = q ?? rawText
      lastQuestion = displayText
      messages.push({
        id: 'ai:' + ans.requestId + ':' + ans.runId,
        role: 'ai',
        kind: 'question',
        text: displayText,
        ...(body && { reflection: body }),
        done: true,
        ...(ans.source === 'program' && { retry: true }),
      })
    } else if (options.pending && options.pending.requestId === m.id) {
      messages.push({
        id: 'ai-live:' + m.id,
        role: 'ai',
        kind: 'question',
        text: options.pending.streamingText,
        done: false,
      })
    }
  }

  // 如果最后一条用户原话既没有答复也没有在途请求（如服务重启中断或刚改答），补一条可重试提示，保持输入框与重试按钮可用。
  const dec = snap.extensions?.decision
  const lastUser = allUserMsgs.at(-1)
  if (lastUser && !answersByReq.has(lastUser.id) && options.pending?.requestId !== lastUser.id) {
    const isLabInit = dec?.initialQuestionId === lastUser.id && lastUser.version === 1
    const notice = options.interrupted?.message
      ?? (isLabInit
        ? '你已为这个问题建好了路线比较。想先聊聊情况的话，可以直接输入补充。'
        : lastUser.version > 1
          ? '原话已更正，你可以点击「重试本轮」重新生成回复，或继续输入补充。'
          : '服务刚更新，你的原话已保存，请点击「重试本轮」重新发送，或继续补充。')
    messages.push({
      id: `retry:${lastUser.id}:v${lastUser.version}:m${snap.version}`,
      role: 'ai',
      kind: 'question',
      text: notice,
      done: true,
      retry: true,
    })
  }

  const known: OnlineMatter['known'] = firstMsg ? { topic: firstMsg } : {}
  const knownNotes: NonNullable<OnlineMatter['knownNotes']> = {}
  const ledger = snap.ledger
  if (ledger) {
    for (const f of ledger.facts) {
      known[f.slot] = f.text
      knownNotes[f.slot] = {
        status: f.status === 'none' ? 'none' : f.status === 'unsure' ? 'unsure' : 'answered',
        source: f.source?.messageId,
      }
    }
    if (ledger.routes.length && !known.routes) {
      known.routes = ledger.routes.map(r => r.label).join('；')
    }
    if (ledger.reasons.length && !known.reason) {
      known.reason = ledger.reasons.map(r => r.text).join('；')
    }
  }

  const decConfig = dec?.config
  const routeLedger: LedgerRoute[] = options.stagedRoutes
    ? options.stagedRoutes
    : decConfig?.routes.length
      ? decConfig.routes.map(r => ({
          id: r.id,
          label: r.label,
          status: r.accepted ? 'accepted' : 'candidate',
          origin: 'user',
          lean: decConfig.lean === r.id,
          inLab: r.accepted,
          revision: Math.max(1, snap.version),
        }))
      : (ledger?.routes ?? []).map(r => ({
          id: r.id,
          label: r.label,
          status: r.status === 'confirmed' ? 'accepted' : 'candidate',
          origin: 'ai',
          lean: r.lean,
          inLab: false,
          revision: Math.max(1, snap.version),
          ...(r.source && { quote: r.source.quote, sourceMessageId: r.source.messageId }),
        }))

  const routes = options.stagedRoutes
    ? options.stagedRoutes.filter(r => r.status === 'accepted').map(r => ({ id: r.id, text: r.label }))
    : decConfig
      ? decConfig.routes.filter(r => r.accepted).map(r => ({ id: r.id, text: r.label }))
      : routeLedger.map(r => ({ id: r.id, text: r.label }))

  const conditions: Condition[] = (decConfig?.conditions ?? []).map(c => {
    const val = dec?.values.find(v => v.conditionId === c.id)
    return {
      id: c.id,
      label: c.label,
      values: c.options,
      verified: val?.verified ?? null,
      revision: Math.max(1, snap.version),
      status: 'accepted',
      effects: (c.effects ?? []).flatMap(e => e.values.flatMap((effect, value) => effect === null ? [] :
        [{ route: e.routeId, value: value as 0 | 1, effect, note: '', origin: 'user' as const }])),
    }
  })

  const values: Record<string, number> = {}
  const facts: Record<string, Condition> = {}
  for (const c of conditions) {
    const v = dec?.values.find(x => x.conditionId === c.id)
    const activeVal = v?.verified ?? v?.value
    if (activeVal === 0 || activeVal === 1) values[c.id] = activeVal
    if (v?.verified === 0 || v?.verified === 1) facts[c.id] = c
  }

  const corrections: OnlineMatter['corrections'] = (dec?.corrections ?? []).map(c => ({
    id: c.id,
    condition: c.conditionId,
    previous: null,
    previousValue: null,
    value: c.value,
    undone: !!c.undone,
  }))

  const pins: Pin[] = (dec?.scenarios ?? []).map((sc, idx) =>
    decisionScenarioToPin(sc as unknown as P1ContractScenario, idx, firstMsg, scenario),
  )

  const acceptedRouteIds = routeLedger.filter(r => r.status === 'accepted').map(r => r.id)
  const labReady = Boolean(!options.stagedRoutes && dec?.enabled && !dec.gate?.stale && decConfig && routes.length >= 2)
  const labV2 = buildLabV2State(decConfig?.variables)
  const flags = getBetaFlags()
  const understanding = snap.progress?.understanding ?? 0

  return {
    id: snap.matterId,
    seq,
    topicRevision: snap.topic,
    topicBasis: {
      revision: snap.topic,
      needsReframe: false,
      boardBasedOnOldTopic: false,
      labBasedOnOldTopic: false,
    },
    topic: firstMsg,
    scenario,
    updated: options.updatedAt ?? Date.now(),
    draft: true,
    known,
    knownNotes,
    profiles: [],
    dialogue,
    messages,
    understanding,
    understandingReason: snap.progress?.reason ?? (snap.progress?.ready ? '已了解核心处境与主要顾虑。' : '正在整理你的处境、选项与限制。'),
    understandingEnough: flags.board ? Boolean(snap.progress?.ready) : false,
    allowance: 20,
    loss: '',
    clues: [],
    cursor: 0,
    generating: false,
    status: '',
    routes,
    conditions,
    facts,
    routeLedger,
    labEntry: { mode: acceptedRouteIds.length >= 2 ? 'auto' : 'needMore', routeIds: acceptedRouteIds.slice(0, 3) },
    labReady,
    labV2,
    values,
    metrics: {},
    reasons: [],
    pins,
    corrections,
    audit: [],
    references: [],
    returnFromLab: false,
    boardCarry: [],
    modelMode: 'live',
    pendingChanges: [],
    labCandidates: [
      ...routes.map(r => ({ kind: 'route' as const, id: r.id, text: r.text })),
      ...conditions.map(c => ({ kind: 'condition' as const, id: c.id, text: c.label, valueA: c.values[0], valueB: c.values[1] })),
    ],
    // 新后端没有旧版认知剖面；generation 留空，界面不会误报「剖面已生成」。
    generation: undefined,

    p1Decision: dec,
    p1Version: snap.version,
    p1Topic: snap.topic,
    p1Recall: {
      messages: snap.messages,
      answers: snap.answers,
      ledger: snap.ledger,
      boundaries: snap.boundaries,
    },
  }
}

export function createP1AdapterClient(options: P1AdapterOptions = {}) {
  const fetcher = options.fetch ?? fetch
  const base = options.base ?? '/api/p1'
  const requestTimeoutMs = options.requestTimeoutMs ?? 30_000
  const chatFastFailMs = options.chatFastFailMs ?? 150
  const newId = options.newRequestId ?? uid
  const backoff = options.backoff ?? defaultBackoff
  const sleep = options.sleep ?? ((ms: number, signal?: AbortSignal) => new Promise<void>(resolve => {
    const timer = setTimeout(done, ms)
    function done() {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    if (signal?.aborted) done()
    else signal?.addEventListener('abort', done, { once: true })
  }))

  let revision = 0
  let sessionReady = false
  const snapshots = new Map<string, P1Snapshot>()
  const matterSeqs = new Map<string, number>()
  const scenarios = new Map<string, Scenario>()
  const pendingChats = new Map<string, PendingChat>()
  const interruptedTurns = new Map<string, InterruptedTurn>()
  const optimisticMatters = new Map<string, { title: string; updatedAt: number }>()
  const localLabs = new Map<string, LocalLabDraft>()
  const stagedRoutes = new Map<string, LedgerRoute[]>()
  const writeQueues = new Map<string, Promise<unknown>>()
  const watchTriggers = new Map<string, Set<() => void>>()
  const workspaceListeners = new Set<() => void | Promise<void>>()

  const nextSeq = (matterId: string) => {
    const s = (matterSeqs.get(matterId) ?? 0) + 1
    matterSeqs.set(matterId, s)
    return s
  }

  function triggerWatch(matterId: string) {
    const set = watchTriggers.get(matterId)
    if (!set) return
    for (const fn of set) fn()
  }

  function triggerWorkspace() {
    for (const fn of workspaceListeners) void Promise.resolve(fn()).catch(() => {})
  }

  async function rawFetch(path: string, init: RequestInit = {}, signal?: AbortSignal, timeoutMs = requestTimeoutMs) {
    const ctl = new AbortController()
    const timer = setTimeout(() => ctl.abort(new TypeError('network timeout')), timeoutMs)
    const combined = signal ? AbortSignal.any([signal, ctl.signal]) : ctl.signal
    try {
      const res = await guard(fetcher(base + path, {
        ...init,
        credentials: 'same-origin',
        cache: 'no-store',
        redirect: 'error',
        signal: combined,
      }), combined)
      if (res.status === 204) return { status: 204, data: undefined }
      const body = await res.json().catch(() => null)
      if (!res.ok) {
        if (res.status === 401 || res.status === 403 && ['access_revoked','invite_required'].includes(body?.error)) {
          sessionReady = false
          notifyBetaAccessCheck()
        }
        // A quota rejection also confirms support, so a failed settings GET can show Retry.
        if (res.status === 422 && body?.error === 'personal_api_required' && getBetaFlags().isolated) {
          updateBetaFlags({ personalApi: true })
        }
        const retrySec = Number(res.headers.get('Retry-After')) || undefined
        throw mapP1Error(res.status, body, retrySec)
      }
      return { status: res.status, data: body }
    } finally {
      clearTimeout(timer)
    }
  }

  // Only isolated live servers expose this endpoint. A 404 leaves fake and older builds unchanged.
  const modelSettings: ModelService = async change => {
    await ensureSession()
    const { isolated, readonly, personalApi } = getBetaFlags()
    if (!isolated || readonly || (change && !personalApi)) throw Error('个人 API 暂不可用。')
    try {
      const { data } = await rawFetch('/model-access', change ? {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: change.config?.key ?? null }),
      } : { method: 'GET' })
      if (!Number.isInteger(data?.remaining) || data.remaining < 0 || data.remaining > 2 ||
          typeof data.configured !== 'boolean' || (data.configured &&
          (typeof data.lastFour !== 'string' || data.lastFour.length !== 4))) throw Error()
      updateBetaFlags({ personalApi: true })
      return { remaining: data.remaining, revision: 0, config: data.configured ? {
        protocol: 'chat', baseUrl: 'https://api.deepseek.com', model: 'deepseek-flash', lastFour: data.lastFour,
      } : null }
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) updateBetaFlags({ personalApi: false })
      throw Error('无法更新个人 API，请检查配置后重试。')
    }
  }

  async function ensureSession(signal?: AbortSignal) {
    if (sessionReady) return
    try {
      const access = await fetcher(base + '/access', { credentials: 'same-origin', cache: 'no-store', signal })
      if (access.status === 404) {
        await rawFetch('/session', { method: 'POST' }, signal)
        sessionReady = true
        return
      }
      if (access.ok) {
        const data = await access.json().catch(() => null) as {
          mode?: string; features?: { memory?: boolean; retrieval?: boolean; taskMode?: boolean; decisions?: boolean }
        } | null
        if (data?.mode === 'open' || data?.mode === 'readonly') {
          updateBetaFlags({
            isolated: true,
            readonly: data.mode === 'readonly',
            profile: false,
            retrieval: false,
            decisions: !!data.features?.decisions,
          })
          sessionReady = true
          return
        }
        if (data?.mode === 'invite' || data?.mode === 'legacy' || data?.mode === 'paused') {
          notifyBetaAccessCheck()
          throw new ApiError(403, { code: 'FORBIDDEN', message: '当前无法开始新的会话，请刷新页面。', details: { reason: 'invite_required' } })
        }
      }
      if (access.status === 403) {
        notifyBetaAccessCheck()
        throw mapP1Error(403, await access.json().catch(() => null))
      }
    } catch (error) {
      if (error instanceof ApiError) throw error
      // 回退到常规非隔离会话
      await rawFetch('/session', { method: 'POST' }, signal)
      sessionReady = true
    }
  }

  async function fetchSnapshot(matterId: string, signal?: AbortSignal): Promise<P1Snapshot> {
    const res = await rawFetch(`/matters/${encodeURIComponent(matterId)}`, { method: 'GET' }, signal)
    const snap = res.data as P1Snapshot
    if ((snapshots.get(matterId)?.version ?? -1) > snap.version) return snapshots.get(matterId)!
    snapshots.set(matterId, snap)
    if (snap.messages.length) optimisticMatters.delete(matterId)
    return snap
  }

  async function postCommand(matterId: string, payload: Record<string, unknown>, timeoutMs = requestTimeoutMs) {
    const res = await rawFetch(`/matters/${encodeURIComponent(matterId)}/commands`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    }, undefined, timeoutMs)
    return res.data as Record<string, unknown>
  }

  function serialize<T>(matterId: string, task: () => Promise<T>): Promise<T> {
    const prev = writeQueues.get(matterId) ?? Promise.resolve()
    const run = prev.catch(() => {}).then(task)
    writeQueues.set(matterId, run)
    const clear = () => { if (writeQueues.get(matterId) === run) writeQueues.delete(matterId) }
    void run.then(clear, clear)
    return run
  }

  async function buildWorkspace(signal?: AbortSignal): Promise<View> {
    await ensureSession(signal)
    const dirRes = await rawFetch('/matters', { method: 'GET' }, signal)
    const dir = dirRes.data as P1DirectoryResponse
    const seenIds = new Set<string>()
    const matters: MatterSummary[] = []
    for (const item of dir.matters ?? []) {
      seenIds.add(item.matterId)
      matters.push({
        id: item.matterId,
        topic: item.title || '未命名事项',
        scenario: scenarios.get(item.matterId) ?? 'research',
        updated: item.updatedAt || Date.now(),
        draft: true,
        entry: item.hasLab ? 'lab' : 'explore',
        labReady: Boolean(item.hasLab),
        understanding: 0,
        understandingEnough: false,
        versionCount: item.versionCount ?? 0,
        clues: [],
        routes: item.hasLab ? [{ id: 'lab', text: '' }] : [],
      } as unknown as MatterSummary)
    }
    for (const [id, draft] of localLabs) {
      if (seenIds.has(id)) continue
      seenIds.add(id)
      matters.unshift({
        id,
        topic: draft.topic || '未命名事项',
        scenario: draft.scenario,
        updated: draft.updatedAt,
        draft: true,
        entry: 'lab',
        labReady: false,
        setup: { routes: draft.routes.map(r => ({ id: r.id, text: r.label })), conditions: [] },
        understanding: 0,
        understandingEnough: false,
        versionCount: 0,
        clues: [],
        routes: draft.routes.map(r => ({ id: r.id, text: r.label })),
      } as unknown as MatterSummary)
    }
    for (const [id, opt] of optimisticMatters) {
      if (seenIds.has(id)) continue
      matters.unshift({
        id,
        topic: opt.title,
        scenario: scenarios.get(id) ?? 'research',
        updated: opt.updatedAt,
        draft: true,
        entry: 'explore',
        understanding: 0,
        understandingEnough: false,
        versionCount: 0,
        clues: [],
        routes: [],
      } as unknown as MatterSummary)
    }
    const titleById = new Map(matters.map(m => [m.id, m.topic]))
    const versions: Version[] = (dir.versions ?? []).map(v =>
      decisionVersionToLegacy(v.data as unknown as P1DecisionVersion, v.matterId, titleById.get(v.matterId) ?? ''),
    )
    const experiments: ExperimentArchive[] = []
    for (const [mid, snap] of snapshots) {
      const topic = snap.messages[0]?.text ?? titleById.get(mid) ?? ''
      const scene = scenarios.get(mid) ?? 'research'
      for (const [idx, sc] of (snap.extensions?.decision?.scenarios ?? []).entries()) {
        if (!sc.archived) continue
        const pin = decisionScenarioToPin(sc as unknown as P1ContractScenario, idx, topic, scene)
        experiments.push({
          ...pin,
          name: pin.name || `冻结情景 ${idx + 1}`,
          matter: mid,
          topic,
          time: pin.time ?? 0,
          profiles: [],
          known: { topic },
        })
      }
    }
    revision++
    const state: Workspace = {
      revision,
      matters,
      versions,
      profiles: [],
      reflections: [],
      experiments,
    }
    return { demo: false, state, scenarios: scenarioGuides }
  }

  /** 对话命令：原话先上屏，正文靠 SSE；POST 遇 502/503/网络中断时用同一 requestId 有限重放。 */
  async function launchChat(matterId: string, text: string, opening: boolean): Promise<void> {
    if (pendingChats.has(matterId)) throw new ApiError(409, { code: 'REVISION_CONFLICT', message: '请等待本轮对话结束。' })
    const snap = opening ? undefined : (snapshots.get(matterId) ?? await fetchSnapshot(matterId))
    const topic = snap?.topic ?? 1
    const expectedVersion = opening ? 0 : (snap?.version ?? 0)
    const requestId = newId()
    const payload = { kind: 'chat', requestId, topic, expectedVersion, text }
    const pending: PendingChat = { requestId, text, streamingText: '', startedAt: Date.now() }
    pendingChats.set(matterId, pending)
    interruptedTurns.delete(matterId)
    if (opening) optimisticMatters.set(matterId, { title: text, updatedAt: Date.now() })
    triggerWatch(matterId)

    const sendWithReplay = async () => {
      let lastError: unknown
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const result = await postCommand(matterId, payload, 35_000)
          if (result && (result.source === 'interrupted' || result.source === 'stale')) {
            interruptedTurns.set(matterId, {
              requestId,
              message: '服务刚更新，你的原话已保存，请点击「重试本轮」重新发送。',
            })
          }
          await fetchSnapshot(matterId).catch(() => {})
          return result
        } catch (error) {
          lastError = error
          if (error instanceof ApiError && error.status === 409 && !opening) {
            await fetchSnapshot(matterId)
            triggerWatch(matterId)
          }
          const retryable = !(error instanceof ApiError) || [502, 503, 504].includes(error.status)
          if (!retryable || attempt >= 2) throw error
          await sleep(backoff(attempt))
        }
      }
      throw lastError
    }

    const job = sendWithReplay()
    let settled = false
    let syncError: unknown
    const wrapped = job.then(
      () => {
        settled = true
        if (pendingChats.get(matterId)?.requestId === requestId) pendingChats.delete(matterId)
        triggerWatch(matterId)
        triggerWorkspace()
      },
      (error: unknown) => {
        settled = true
        syncError = error
        if (pendingChats.get(matterId)?.requestId === requestId) pendingChats.delete(matterId)
        if (opening) optimisticMatters.delete(matterId)
        interruptedTurns.set(matterId, {
          requestId,
          message: error instanceof ApiError ? error.message : '本轮请求中断，请点击「重试本轮」重新发送。',
        })
        triggerWatch(matterId)
        triggerWorkspace()
      },
    )

    // 短窗口等待快速失败（429/403/400/503 只读或假模型即时返回）；真实模型长流立刻返回交由 SSE 接管。
    await Promise.race([wrapped, sleep(chatFastFailMs)])
    // Do not clear the home draft until the server accepts this new matter.
    // A visible snapshot lets SSE take over before a slow model finishes.
    if (opening && getBetaFlags().isolated && !settled) {
      const accepted = async () => {
        while (!settled) {
          try {
            const { data } = await rawFetch(`/matters/${encodeURIComponent(matterId)}`)
            if (data?.messages?.length) return
          } catch { /* Admission may still be pending. The POST owns the error. */ }
          if (!settled) await sleep(500)
        }
      }
      await Promise.race([wrapped, accepted()])
    }
    if (settled && syncError) throw syncError
  }

  /** 带 409 重读保护的手动写入：目标原话未变时自动按最新 version 重试一次。 */
  async function editMessage(matterId: string, messageId: string, text: string) {
    return serialize(matterId, async () => {
      let snap = snapshots.get(matterId) ?? await fetchSnapshot(matterId)
      const target = snap.messages.find(m => m.id === messageId)
      if (!target) throw new ApiError(404, { code: 'NOT_FOUND', message: '找不到要修改的原话。' })
      const originalVersion = target.version
      const originalText = target.text
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          await postCommand(matterId, {
            kind: 'edit',
            requestId: newId(),
            topic: snap.topic,
            expectedVersion: snap.version,
            messageId,
            sourceVersion: originalVersion,
            text,
          })
          interruptedTurns.delete(matterId)
          await fetchSnapshot(matterId)
          triggerWatch(matterId)
          triggerWorkspace()
          return
        } catch (error) {
          if (attempt === 0 && error instanceof ApiError && error.status === 409) {
            snap = await fetchSnapshot(matterId)
            const latest = snap.messages.find(m => m.id === messageId)
            if (latest && latest.version === originalVersion && latest.text === originalText) continue
          }
          throw error
        }
      }
    })
  }

  // 明确确认的决策必须和提交前看到的版本一致，不能把另一页的新草稿直接存版。
  async function decisionStep(matter: P1OnlineMatter, payload: Record<string, unknown>) {
    if (!getBetaFlags().decisions || getBetaFlags().readonly) throw Error('当前暂不能修改判断。')
    return serialize(matter.id, async () => {
      const { id, p1Version, p1Topic } = matter
      try {
        await postCommand(id, { ...payload, requestId: newId(), topic: p1Topic, expectedVersion: p1Version })
      } finally {
        await fetchSnapshot(id).catch(() => {})
        triggerWatch(id)
        triggerWorkspace()
      }
    })
  }

  /** 手动写入只在决策内容未变化时重试一次。 */
  async function sendDecisionCommand(
    matterId: string,
    buildPayload: (snap: P1Snapshot) => Record<string, unknown>,
  ): Promise<{ version?: number; receipt?: Record<string, unknown> }> {
    return serialize(matterId, async () => {
      let snap = snapshots.get(matterId) ?? await fetchSnapshot(matterId)
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const payload = { ...buildPayload(snap), requestId: newId(), topic: snap.topic, expectedVersion: snap.version }
          const receipt = await postCommand(matterId, payload)
          await fetchSnapshot(matterId)
          triggerWatch(matterId)
          triggerWorkspace()
          return { version: typeof receipt.version === 'number' ? receipt.version : undefined, receipt }
        } catch (error) {
          if (attempt === 0 && error instanceof ApiError && error.status === 409) {
            const before = snap
            snap = await fetchSnapshot(matterId)
            triggerWatch(matterId)
            if (before.topic === snap.topic && JSON.stringify(before.extensions?.decision) === JSON.stringify(snap.extensions?.decision)) continue
          }
          throw error
        }
      }
      return {}
    })
  }

  async function deleteMatter(matterId: string) {
    const priv = await rawFetch(`/matters/${encodeURIComponent(matterId)}/privacy`, { method: 'GET' })
    const info = priv.data as { version: number; scopeRevision: number }
    await rawFetch(`/matters/${encodeURIComponent(matterId)}/delete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        requestId: newId(),
        expectedVersion: info.version,
        expectedScopeRevision: info.scopeRevision,
        confirm: true,
      }),
    })
    snapshots.delete(matterId)
    pendingChats.delete(matterId)
    interruptedTurns.delete(matterId)
    optimisticMatters.delete(matterId)
    localLabs.delete(matterId)
    stagedRoutes.delete(matterId)
    triggerWatch(matterId)
    triggerWorkspace()
  }

  function latestBasis(snap: P1Snapshot) {
    const last = snap.messages.at(-1)
    return last ? { messageId: last.id, version: last.version } : undefined
  }

  function localLabToMatter(matterId: string, draft: LocalLabDraft, seq: number): P1OnlineMatter {
    const blankSnap: P1Snapshot = {
      matterId,
      topic: 1,
      version: 0,
      messages: [],
      answers: [],
      boundaries: [],
      features: { memory: false, retrieval: false, taskMode: false },
      extensions: {
        decision: {
          enabled: getBetaFlags().decisions,
          values: [],
          corrections: [],
          scenarios: [],
          result: [],
          versions: [],
        },
      },
    }
    return snapshotToMatter(blankSnap, seq, {
      scenario: draft.scenario,
      updatedAt: draft.updatedAt,
      topic: draft.topic,
      stagedRoutes: draft.routes,
    })
  }

  function routeListFromSnapshot(matterId: string, snap: P1Snapshot): LedgerRoute[] {
    const staged = stagedRoutes.get(matterId)
    if (staged) return staged
    const decConfig = snap.extensions?.decision?.config
    if (decConfig?.routes.length) {
      return decConfig.routes.map(r => ({
        id: r.id,
        label: r.label,
        status: r.accepted ? 'accepted' : 'candidate',
        origin: 'user',
        lean: decConfig.lean === r.id,
        inLab: r.accepted,
        revision: Math.max(1, snap.version),
      }))
    }
    return (snap.ledger?.routes ?? []).map(r => ({
      id: r.id,
      label: r.label,
      status: r.status === 'confirmed' ? 'accepted' : 'candidate',
      origin: 'ai',
      lean: r.lean,
      inLab: false,
      revision: Math.max(1, snap.version),
    }))
  }

  async function execute(command: Command, matterId: string | null): Promise<Reply<Workspace>> {
    await ensureSession()
    const beforeSeq = matterId ? (matterSeqs.get(matterId) ?? 0) : 0
    let mutatedMatter = false
    let created: string | undefined
    let notice: string | undefined

    if ((command as { type: string }).type === 'openDraft') {
      const view = await buildWorkspace()
      const currentSeq = matterId ? matterSeqs.get(matterId) : undefined
      return { state: view.state, ...(currentSeq !== undefined && { seq: currentSeq }) }
    }

    switch (command.type) {
      case 'start': {
        const id = newId()
        const scene: Scenario = command.scenario === 'career' ? 'career' : 'research'
        scenarios.set(id, scene)
        const { entry, labConfig } = command as Command & { entry?: string; labConfig?: object }
        if (entry === 'lab') {
          if (!getBetaFlags().decisions) throw new ApiError(422, { code: 'RULE_VIOLATION', message: '岔路实验室暂未开放。' })
          if (labConfig) {
            await postCommand(id, {
              kind: 'decision_init',
              requestId: newId(),
              topic: 1,
              expectedVersion: 0,
              text: command.topic,
              config: labConfig,
            })
            await fetchSnapshot(id)
          } else {
            // 原站先填问题再逐条加路线：点「开始比较」前留在页面本地，不消耗免费次数。
            localLabs.set(id, {
              topic: command.topic.trim(),
              scenario: scene,
              routes: [],
              updatedAt: Date.now(),
            })
          }
        } else {
          await launchChat(id, command.topic, true)
        }
        created = id
        break
      }
      case 'deleteDraft': {
        if (localLabs.has(command.id)) {
          localLabs.delete(command.id)
          triggerWatch(command.id)
          triggerWorkspace()
          notice = '已删除该事项'
          break
        }
        if (!getBetaFlags().isolated) {
          throw new ApiError(422, { code: 'RULE_VIOLATION', message: '非隔离开发模式暂不支持删除事项。' })
        }
        await deleteMatter(command.id)
        notice = '已删除该事项'
        break
      }
      case 'answer': {
        if (!matterId) throw new ApiError(400, { code: 'INVALID_ARGUMENT', message: '缺少事项 ID' })
        const text = command.skip ? '这题先跳过' : command.text.trim()
        if (!text) throw new ApiError(400, { code: 'INVALID_ARGUMENT', message: '请输入回答内容。' })
        await launchChat(matterId, text, false)
        break
      }
      case 'reviseAnswer': {
        if (!matterId) throw new ApiError(400, { code: 'INVALID_ARGUMENT', message: '缺少事项 ID' })
        await editMessage(matterId, command.target, command.text.trim())
        notice = '原话已更新'
        break
      }
      case 'rethink':
      case 'continueChat': {
        if (!matterId) throw new ApiError(400, { code: 'INVALID_ARGUMENT', message: '缺少事项 ID' })
        const active = pendingChats.get(matterId)
        if (active) {
          await postCommand(matterId, { kind: 'chat_cancel', requestId: newId(), targetRequestId: active.requestId }).catch(() => {})
          pendingChats.delete(matterId)
        }
        // 新后端没有「按原话重新生成」命令：改答或中断后，用一句固定原话开新一轮（新请求号），不复制用户原文。
        await fetchSnapshot(matterId).catch(() => snapshots.get(matterId))
        await launchChat(matterId, RESEND_TEXT, false)
        break
      }
      // ---------- W5：实验室与时间机器（映射到 /api/p1 手动 decision_* 命令） ----------
      case 'carryToExplore': {
        if (matterId && localLabs.has(matterId)) {
          const draft = localLabs.get(matterId)!
          localLabs.delete(matterId)
          await launchChat(matterId, draft.topic || '我想理清一个决定', true)
          break
        }
        // 已落库事项同一事项内返回勘探，不创建副本，也不重复计费。
        break
      }
      case 'labCarry': {
        if (matterId && !localLabs.has(matterId)) {
          await fetchSnapshot(matterId).catch(() => {})
        }
        break
      }
      case 'route': {
        if (!matterId) throw new ApiError(400, { code: 'INVALID_ARGUMENT', message: '缺少事项 ID' })
        if (!getBetaFlags().decisions) throw new ApiError(422, { code: 'RULE_VIOLATION', message: '实验室功能暂未开放。' })
        const draft = localLabs.get(matterId)
        if (draft) {
          draft.routes = applyRouteCommand(draft.routes, command, newId, (matterSeqs.get(matterId) ?? 0) + 1)
          draft.updatedAt = Date.now()
          triggerWatch(matterId)
          triggerWorkspace()
          mutatedMatter = true
          break
        }
        const snap = snapshots.get(matterId) ?? await fetchSnapshot(matterId)
        const current = routeListFromSnapshot(matterId, snap)
        const next = applyRouteCommand(current, command, newId, snap.version + 1)
        const accepted = next.filter(r => r.status === 'accepted')
        if (accepted.length >= 2 && snap.extensions?.decision?.config) {
          await sendDecisionCommand(matterId, s => ({
            kind: 'decision_configure',
            config: buildDecisionConfig({
              routes: next.map(r => ({ id: r.id, label: r.label, accepted: r.status === 'accepted', lean: r.lean })),
              previous: s.extensions?.decision?.config as P1DecisionConfig | undefined,
              basis: latestBasis(s),
            }),
          }))
          stagedRoutes.delete(matterId)
        } else {
          stagedRoutes.set(matterId, next)
          triggerWatch(matterId)
        }
        mutatedMatter = true
        break
      }
      case 'setup': {
        if (!matterId) throw new ApiError(400, { code: 'INVALID_ARGUMENT', message: '缺少事项 ID' })
        if (!getBetaFlags().decisions) throw new ApiError(422, { code: 'RULE_VIOLATION', message: '实验室功能暂未开放。' })
        if (!('routes' in command)) break
        const mapped: LedgerRoute[] = command.routes
          .filter(r => r.text.trim())
          .map(r => ({
            id: r.id,
            label: r.text.trim(),
            status: 'accepted',
            origin: 'user',
            lean: false,
            inLab: true,
            revision: (matterSeqs.get(matterId) ?? 0) + 1,
          }))
        const draft = localLabs.get(matterId)
        if (draft) {
          draft.routes = mapped
          draft.updatedAt = Date.now()
          triggerWatch(matterId)
          mutatedMatter = true
          break
        }
        stagedRoutes.set(matterId, mapped)
        triggerWatch(matterId)
        mutatedMatter = true
        break
      }
      case 'configure': {
        if (!matterId) throw new ApiError(400, { code: 'INVALID_ARGUMENT', message: '缺少事项 ID' })
        if (!getBetaFlags().decisions) throw new ApiError(422, { code: 'RULE_VIOLATION', message: '实验室功能暂未开放。' })
        const draft = localLabs.get(matterId)
        if (draft) {
          const pickedRoutes = 'routes' in command
            ? command.routes.map(r => ({ id: r.id, label: r.text, accepted: true, lean: false }))
            : draft.routes
                .filter(r => r.status === 'accepted' && (!command.routeIds.length || command.routeIds.includes(r.id)))
                .map(r => ({ id: r.id, label: r.label, accepted: true, lean: r.lean }))
          const conditions = 'conditions' in command
            ? command.conditions.map(c => ({ id: c.id, label: c.label, options: c.values, reasonIds: [] }))
            : []
          const config = buildDecisionConfig({ routes: pickedRoutes, conditions })
          await serialize(matterId, async () => {
            await postCommand(matterId, {
              kind: 'decision_init',
              requestId: newId(),
              topic: 1,
              expectedVersion: 0,
              text: draft.topic,
              config,
            })
            localLabs.delete(matterId)
            await fetchSnapshot(matterId)
            triggerWatch(matterId)
            triggerWorkspace()
          })
          mutatedMatter = true
          break
        }
        await sendDecisionCommand(matterId, snap => {
          const prev = snap.extensions?.decision?.config as P1DecisionConfig | undefined
          const pool = routeListFromSnapshot(matterId, snap)
          const pickedRoutes = 'routes' in command
            ? command.routes.map(r => ({ id: r.id, label: r.text, accepted: true, lean: false }))
            : pool
                .filter(r => r.status === 'accepted' && command.routeIds.includes(r.id))
                .map(r => ({ id: r.id, label: r.label, accepted: true, lean: r.lean }))
          const conditions = 'conditions' in command
            ? command.conditions.map(c => ({
                id: c.id,
                label: c.label,
                options: c.values,
                reasonIds: [],
              }))
            : (prev?.conditions ?? []).filter(c => command.conditionIds.includes(c.id))
          const config = buildDecisionConfig({
            routes: pickedRoutes,
            previous: prev,
            conditions,
            basis: latestBasis(snap),
          })
          return { kind: 'decision_configure', config }
        })
        stagedRoutes.delete(matterId)
        mutatedMatter = true
        break
      }
      case 'labAdd': {
        if (!matterId) throw new ApiError(400, { code: 'INVALID_ARGUMENT', message: '缺少事项 ID' })
        if (!getBetaFlags().decisions) throw new ApiError(422, { code: 'RULE_VIOLATION', message: '实验室功能暂未开放。' })
        await sendDecisionCommand(matterId, snap => {
          const prev = snap.extensions?.decision?.config as P1DecisionConfig | undefined
          if (!prev) throw new ApiError(422, { code: 'RULE_VIOLATION', message: '请先确认要比较的路线。' })
          const variables = addCustomVariable(prev, command.spec, newId)
          return {
            kind: 'decision_configure',
            config: buildDecisionConfig({ routes: prev.routes, previous: prev, variables, basis: latestBasis(snap) }),
          }
        })
        notice = '变量已添加'
        mutatedMatter = true
        break
      }
      case 'labEdit': {
        if (!matterId) throw new ApiError(400, { code: 'INVALID_ARGUMENT', message: '缺少事项 ID' })
        if (!getBetaFlags().decisions) throw new ApiError(422, { code: 'RULE_VIOLATION', message: '实验室功能暂未开放。' })
        await sendDecisionCommand(matterId, snap => {
          const prev = snap.extensions?.decision?.config as P1DecisionConfig | undefined
          if (!prev) throw new ApiError(422, { code: 'RULE_VIOLATION', message: '请先确认要比较的路线。' })
          const variables = editCustomVariable(prev, command)
          return {
            kind: 'decision_configure',
            config: buildDecisionConfig({ routes: prev.routes, previous: prev, variables, basis: latestBasis(snap) }),
          }
        })
        notice = '变量已更新'
        mutatedMatter = true
        break
      }
      case 'labRemove': {
        if (!matterId) throw new ApiError(400, { code: 'INVALID_ARGUMENT', message: '缺少事项 ID' })
        if (!getBetaFlags().decisions) throw new ApiError(422, { code: 'RULE_VIOLATION', message: '实验室功能暂未开放。' })
        await sendDecisionCommand(matterId, snap => {
          const prev = snap.extensions?.decision?.config as P1DecisionConfig | undefined
          if (!prev) throw new ApiError(422, { code: 'RULE_VIOLATION', message: '请先确认要比较的路线。' })
          const variables = removeCustomVariable(prev, command.id)
          return {
            kind: 'decision_configure',
            config: buildDecisionConfig({ routes: prev.routes, previous: prev, variables, basis: latestBasis(snap) }),
          }
        })
        notice = '已移除自定义变量'
        mutatedMatter = true
        break
      }
      case 'labValue': {
        if (!matterId) throw new ApiError(400, { code: 'INVALID_ARGUMENT', message: '缺少事项 ID' })
        if (!getBetaFlags().decisions) throw new ApiError(422, { code: 'RULE_VIOLATION', message: '实验室功能暂未开放。' })
        await sendDecisionCommand(matterId, snap => {
          const prev = snap.extensions?.decision?.config as P1DecisionConfig | undefined
          const isCondition = prev?.conditions.some(c => c.id === command.id)
          if (!isCondition && prev) {
            const nextVars = updateCustomVariableValue(prev, command.id, command.value)
            if (nextVars) {
              return {
                kind: 'decision_configure',
                config: buildDecisionConfig({ routes: prev.routes, previous: prev, variables: nextVars, basis: latestBasis(snap) }),
              }
            }
          }
          const val = command.value === 0 || command.value === 1 ? command.value : null
          return { kind: 'decision_value', conditionId: command.id, value: val }
        })
        mutatedMatter = true
        break
      }
      case 'switch': {
        if (!matterId) throw new ApiError(400, { code: 'INVALID_ARGUMENT', message: '缺少事项 ID' })
        if (!getBetaFlags().decisions) throw new ApiError(422, { code: 'RULE_VIOLATION', message: '实验室功能暂未开放。' })
        for (const [conditionId, v] of Object.entries(command.values)) {
          const bit = v === 0 || v === 1 ? v : null
          await sendDecisionCommand(matterId, () => ({ kind: 'decision_value', conditionId, value: bit }))
        }
        mutatedMatter = true
        break
      }
      case 'labReset': {
        if (!matterId) throw new ApiError(400, { code: 'INVALID_ARGUMENT', message: '缺少事项 ID' })
        if (!getBetaFlags().decisions) throw new ApiError(422, { code: 'RULE_VIOLATION', message: '实验室功能暂未开放。' })
        await sendDecisionCommand(matterId, () => ({ kind: 'decision_reset' }))
        notice = '已恢复初始条件'
        mutatedMatter = true
        break
      }
      case 'correct': {
        if (!matterId) throw new ApiError(400, { code: 'INVALID_ARGUMENT', message: '缺少事项 ID' })
        if (!getBetaFlags().decisions) throw new ApiError(422, { code: 'RULE_VIOLATION', message: '实验室功能暂未开放。' })
        const value = command.value === 1 ? 1 : 0
        await sendDecisionCommand(matterId, () => ({ kind: 'decision_correct', conditionId: command.condition, value }))
        mutatedMatter = true
        break
      }
      case 'undo': {
        if (!matterId) throw new ApiError(400, { code: 'INVALID_ARGUMENT', message: '缺少事项 ID' })
        if (!getBetaFlags().decisions) throw new ApiError(422, { code: 'RULE_VIOLATION', message: '实验室功能暂未开放。' })
        await sendDecisionCommand(matterId, () => ({ kind: 'decision_undo', correctionId: command.id }))
        mutatedMatter = true
        break
      }
      case 'pin': {
        if (!matterId) throw new ApiError(400, { code: 'INVALID_ARGUMENT', message: '缺少事项 ID' })
        if (!getBetaFlags().decisions) throw new ApiError(422, { code: 'RULE_VIOLATION', message: '实验室功能暂未开放。' })
        await sendDecisionCommand(matterId, () => ({ kind: 'decision_freeze' }))
        notice = '已冻结当前试算情景'
        mutatedMatter = true
        break
      }
      case 'labSaveScenario':
      case 'labArchive': {
        if (!matterId) throw new ApiError(400, { code: 'INVALID_ARGUMENT', message: '缺少事项 ID' })
        if (!getBetaFlags().decisions) throw new ApiError(422, { code: 'RULE_VIOLATION', message: '实验室功能暂未开放。' })
        const name = command.name.trim()
        if (!name) throw new ApiError(400, { code: 'INVALID_ARGUMENT', message: '请填写情景名称。' })
        const archived = command.type === 'labArchive'
        await sendDecisionCommand(matterId, () => ({ kind: 'decision_freeze', name, archived }))
        notice = archived ? '实验情景已存入认知时间机器' : '实验情景已保存'
        mutatedMatter = true
        break
      }
      case 'labUnarchive': {
        if (!getBetaFlags().decisions) throw new ApiError(422, { code: 'RULE_VIOLATION', message: '时间机器功能暂未开放。' })
        let targetMatterId = matterId
        if (!targetMatterId) {
          for (const [mid, snap] of snapshots) {
            if (snap.extensions?.decision?.scenarios.some(sc => sc.id === command.id)) {
              targetMatterId = mid
              break
            }
          }
        }
        if (!targetMatterId) throw new ApiError(404, { code: 'NOT_FOUND', message: '找不到要移除的实验存档。' })
        await sendDecisionCommand(targetMatterId, () => ({ kind: 'decision_archive', scenarioId: command.id, archived: false }))
        notice = '已移除存档'
        break
      }
      case 'save': {
        if (!matterId) throw new ApiError(400, { code: 'INVALID_ARGUMENT', message: '缺少事项 ID' })
        if (!getBetaFlags().decisions) throw new ApiError(422, { code: 'RULE_VIOLATION', message: '判断存版功能暂未开放。' })
        const j = command.judgment
        await sendDecisionCommand(matterId, () => ({
          kind: 'decision_draft',
          stance: j.stance,
          reason: j.reasons.map(r => r.text).join('；'),
          next: j.next,
        }))
        await sendDecisionCommand(matterId, () => ({ kind: 'decision_save' }))
        notice = '判断版本已保存'
        mutatedMatter = true
        break
      }
      case 'decline': {
        if (!matterId) throw new ApiError(400, { code: 'INVALID_ARGUMENT', message: '缺少事项 ID' })
        if (!getBetaFlags().decisions) throw new ApiError(422, { code: 'RULE_VIOLATION', message: '实验室功能暂未开放。' })
        await sendDecisionCommand(matterId, () => ({ kind: 'decision_decline' }))
        mutatedMatter = true
        break
      }
      case 'deleteVersion': {
        if (!matterId) throw new ApiError(400, { code: 'INVALID_ARGUMENT', message: '缺少事项 ID' })
        if (!getBetaFlags().decisions) throw new ApiError(422, { code: 'RULE_VIOLATION', message: '时间机器功能暂未开放。' })
        await sendDecisionCommand(matterId, () => ({ kind: 'decision_delete_version', versionId: command.id }))
        notice = '已删除该判断版本'
        break
      }
      case 'profileAppearance': {
        // 外观留在浏览器本地，不发给后端。
        break
      }
      default: {
        throw new ApiError(422, { code: 'RULE_VIOLATION', message: '该功能暂未开放。', details: { reason: 'unsupported_in_beta' } })
      }
    }

    const view = await buildWorkspace()
    const currentSeq = matterId ? matterSeqs.get(matterId) : undefined
    const seq = mutatedMatter && matterId && watchTriggers.has(matterId)
      ? Math.max(currentSeq ?? 0, beforeSeq + 1)
      : currentSeq
    return {
      state: view.state,
      ...(seq !== undefined && { seq }),
      ...(created && { created }),
      ...(notice && { message: notice }),
    }
  }

  async function* watch(
    matterId: string,
    _since: number | undefined,
    signal: AbortSignal,
    onConnection?: (state: MatterConnection) => void,
  ): AsyncGenerator<OnlineMatterEvent> {
    let lastEventId: string | undefined
    let failures = 0

    // 用于从外部 execute / 重试立刻唤醒快照重读
    const queue: (() => void)[] = []
    let wakeup: (() => void) | undefined
    const poke = () => {
      if (wakeup) { const fn = wakeup; wakeup = undefined; fn() }
      else queue.push(() => {})
    }
    const set = watchTriggers.get(matterId) ?? new Set()
    set.add(poke)
    watchTriggers.set(matterId, set)

    const waitLocalWake = () => {
      if (queue.length > 0) { queue.shift(); return Promise.resolve() }
      return new Promise<void>(resolve => {
        const onAbort = () => { wakeup = undefined; resolve() }
        if (signal.aborted) { resolve(); return }
        signal.addEventListener('abort', onAbort, { once: true })
        wakeup = () => { signal.removeEventListener('abort', onAbort); resolve() }
      })
    }

    const emitCurrentSnapshot = async (): Promise<OnlineMatterEvent | null> => {
      try {
        const snap = await fetchSnapshot(matterId, signal)
        const seq = nextSeq(matterId)
        const matter = snapshotToMatter(snap, seq, {
          scenario: scenarios.get(matterId),
          pending: pendingChats.get(matterId),
          interrupted: interruptedTurns.get(matterId),
          stagedRoutes: stagedRoutes.get(matterId),
        })
        return { type: 'snapshot', seq, matter }
      } catch (error) {
        if (error instanceof ApiError && error.status === 404) {
          const pending = pendingChats.get(matterId)
          if (pending) {
            const seq = nextSeq(matterId)
            const blankSnap: P1Snapshot = {
              matterId,
              topic: 1,
              version: 0,
              messages: [],
              answers: [],
              boundaries: [],
              features: { memory: false, retrieval: false, taskMode: false },
            }
            const matter = snapshotToMatter(blankSnap, seq, {
              scenario: scenarios.get(matterId),
              pending,
              interrupted: interruptedTurns.get(matterId),
            })
            return { type: 'snapshot', seq, matter }
          }
          return { type: 'gone', seq: nextSeq(matterId) }
        }
        throw error
      }
    }

    try {
      await ensureSession(signal)
      while (!signal.aborted && localLabs.has(matterId)) {
        const draft = localLabs.get(matterId)!
        const seq = nextSeq(matterId)
        onConnection?.('connected')
        yield { type: 'snapshot', seq, matter: localLabToMatter(matterId, draft, seq) }
        await waitLocalWake()
      }
      if (signal.aborted) return

      const initial = await emitCurrentSnapshot()
      if (initial) {
        yield initial
        if (initial.type === 'gone') return
      }

      while (!signal.aborted) {
        let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
        try {
          const headers: Record<string, string> = { accept: 'text/event-stream' }
          if (lastEventId) headers['last-event-id'] = lastEventId
          const res = await guard(fetcher(`${base}/matters/${encodeURIComponent(matterId)}/events`, {
            method: 'GET',
            headers,
            credentials: 'same-origin',
            cache: 'no-store',
            redirect: 'error',
            signal,
          }), signal)
          if (res.status === 404) {
            yield { type: 'gone', seq: nextSeq(matterId) }
            return
          }
          if (!res.ok) {
            const body = await res.json().catch(() => null)
            throw mapP1Error(res.status, body, Number(res.headers.get('Retry-After')) || undefined)
          }
          if (!res.body) throw new TypeError('Missing SSE body')
          failures = 0
          onConnection?.('connected')
          reader = res.body.getReader()
          const parser = new P1SseParser()

          let readPromise = reader.read()
          for (;;) {
            // 本地唤醒复用未决读取，连续命令无需等待下一个网络分块。
            const localWake = queue.length > 0
              ? Promise.resolve<'wake'>('wake').then(v => { queue.shift(); return v })
              : new Promise<'wake'>(resolve => { wakeup = () => resolve('wake') })
            const raced = await Promise.race([
              readPromise.then(chunk => ({ kind: 'chunk' as const, chunk })),
              localWake.then(() => ({ kind: 'wake' as const })),
            ])
            if (raced.kind === 'wake') {
              const refreshed = await emitCurrentSnapshot()
              if (refreshed) {
                yield refreshed
                if (refreshed.type === 'gone') return
              }
              continue
            }
            wakeup = undefined
            if (raced.chunk.done) throw new TypeError('SSE closed')
            readPromise = reader.read()
            void readPromise.catch(() => {})
            for (const frame of parser.push(raced.chunk.value)) {
              const events = await handleFrame(frame)
              for (const ev of events) {
                yield ev
                if (ev.type === 'gone') return
              }
            }
          }
        } catch (error) {
          if (signal.aborted) return
          if (error instanceof ApiError && (error.status === 401 || error.status === 403)) {
            notifyBetaAccessCheck()
            throw error
          }
          failures++
          onConnection?.('reconnecting')
          await sleep(backoff(Math.min(failures - 1, 5)), signal)
          const refreshed = await emitCurrentSnapshot().catch(() => null)
          if (refreshed) {
            yield refreshed
            if (refreshed.type === 'gone') return
          }
        } finally {
          wakeup = undefined
          if (reader) { void reader.cancel().catch(() => {}); reader.releaseLock() }
        }
      }
    } finally {
      set.delete(poke)
      if (!set.size) watchTriggers.delete(matterId)
    }

    async function handleFrame(frame: P1SseFrame): Promise<OnlineMatterEvent[]> {
      if (frame.id) lastEventId = frame.id
      let payload: Record<string, unknown>
      try { payload = JSON.parse(frame.data) as Record<string, unknown> } catch { return [] }
      const type = String(payload.type ?? '')
      if (type === 'reading_material') {
        globalThis.window?.dispatchEvent(new CustomEvent('prism:thinking', {
          detail: { matterId, event: { type: 'thinking', message: 'ai-live', offset: 0, chunk: '正在核对材料…' } },
        }))
        return []
      }
      if (type === 'answer_delta' && typeof payload.text === 'string') {
        const reqId = typeof payload.requestId === 'string' ? payload.requestId : pendingChats.get(matterId)?.requestId
        const pending = pendingChats.get(matterId)
        if (pending && (!reqId || pending.requestId === reqId)) {
          const offset = pending.streamingText.length
          pending.streamingText += payload.text
          const seq = nextSeq(matterId)
          return [{ type: 'text', seq, message: 'ai-live:' + pending.requestId, offset, chunk: payload.text }]
        }
        return []
      }
      if (type === 'reset') {
        const pending = pendingChats.get(matterId)
        if (pending) pending.streamingText = ''
        const refreshed = await emitCurrentSnapshot()
        return refreshed ? [refreshed] : []
      }
      if (type === 'reply' || type === 'refresh' || type.startsWith('decision_') || type.startsWith('task_')) {
        if (type === 'reply') {
          const reqId = typeof payload.requestId === 'string' ? payload.requestId : undefined
          if (!reqId || pendingChats.get(matterId)?.requestId === reqId) pendingChats.delete(matterId)
        }
        const refreshed = await emitCurrentSnapshot()
        if (type === 'reply' || type === 'decision_result') triggerWorkspace()
        return refreshed ? [refreshed] : []
      }
      return []
    }
  }

  function subscribe(listener: () => void | Promise<void>) {
    workspaceListeners.add(listener)
    const onFocus = () => {
      if (typeof document === 'undefined' || document.visibilityState !== 'hidden') {
        void Promise.resolve(listener()).catch(() => {})
      }
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('focus', onFocus)
      document.addEventListener('visibilitychange', onFocus)
    }
    return () => {
      workspaceListeners.delete(listener)
      if (typeof window !== 'undefined') {
        window.removeEventListener('focus', onFocus)
        document.removeEventListener('visibilitychange', onFocus)
      }
    }
  }

  async function exportWorkspace(): Promise<Record<string, unknown>> {
    await ensureSession()
    const dir = (await rawFetch('/matters', { method: 'GET' })).data as P1DirectoryResponse
    const items: Record<string, unknown>[] = []
    for (const m of dir.matters ?? []) {
      const path = getBetaFlags().isolated
        ? `/matters/${encodeURIComponent(m.matterId)}/export`
        : `/matters/${encodeURIComponent(m.matterId)}`
      const res = await rawFetch(path, { method: 'GET' })
      items.push(res.data as Record<string, unknown>)
    }
    return {
      format: 'PrismAgent.export',
      schemaVersion: 2,
      exportedAt: new Date().toISOString(),
      matters: items,
    }
  }

  async function clearOnlineWorkspace(): Promise<void> {
    await ensureSession()
    if (!getBetaFlags().isolated) {
      throw new ApiError(422, { code: 'RULE_VIOLATION', message: '非隔离开发模式不支持一键清空。' })
    }
    const dir = (await rawFetch('/matters', { method: 'GET' })).data as P1DirectoryResponse
    for (const m of dir.matters ?? []) {
      await deleteMatter(m.matterId)
    }
    sessionReady = false
  }

  async function changeExplanation(
    _version: string,
    _target: string,
    _matterId: string | null,
    _signature: string,
    _action: ChangeExplanationAction,
  ): Promise<ChangeExplanation> {
    return { confirmations: [], suggestions: [], notice: '可直接核对上方列出的差异。' }
  }

  return {
    decisionStep,
    modelSettings,
    read: () => buildWorkspace(),
    openWorkspace: async (_onRetry, signal) => buildWorkspace(signal),
    execute,
    watch,
    subscribe,
    exportWorkspace,
    clearOnlineWorkspace,
    changeExplanation,
  } satisfies OnlinePrismClient & { decisionStep: typeof decisionStep }
}
