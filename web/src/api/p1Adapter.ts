// 线上前端（web/）接新后端（/api/p1/*）的适配层：
// 对外实现 OnlinePrismClient，让定稿美术稿无需大改即可走新后端的会话、目录、对话流、账本与决策接口。
import type {
  Command, MatterConnection, OnlineMatterEvent, OnlinePrismClient, Reply,
} from './client.ts'
import type { ModelService } from './modelSettings.ts'
import { ApiError, defaultBackoff, guard } from './remote.ts'
import { betaSessionConfirmed, confirmBetaSession, featureFlags, getBetaFlags, updateBetaFlags } from './p1Flags.ts'
import { betaEvents, type BetaEvent } from '../ui/betaStore.ts'
import { notifyBetaAccessCheck } from '../ui/betaAccess.ts'
import { uid } from '@prism/shared/domain/id'
import { scenarioGuides } from '@prism/shared/domain/scenarios'
import { profileConfig, profileEnough, profileDraft, type ProfileInput } from './p1Profile.ts'
import type { Board, Config as DecisionConfig } from '@prism/contracts/decision'
import { blankLocal, boardClues, dropLocal, readLocal, reduceGeo, writeLocal, type BoardLocal } from './p1Board.ts'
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

/** 后端仍需要 chat 文本。用请求号标记按钮动作，不能按这两句话过滤本人输入。 */
export const RESEND_TEXT = '请根据我刚才的回答继续。'
const SEARCH_APPROVAL_TEXT = '同意，请搜索'

/** 快照按固定 position 返回，改答只增加 version。重试指向点击的那一轮，连续失败只留最后一张卡。 */
function chatActions(turns: P1Snapshot['messages'], answers: Map<string, P1Answer>) {
  const automatic = new Set<string>()
  const replaced = new Set<string>()
  for (const [index, turn] of turns.entries()) {
    if (turn.version !== 1) continue
    if (turn.text === SEARCH_APPROVAL_TEXT && (turn.id.startsWith('ui_search_') || answers.get(turn.id)?.search?.requestId === turn.id)) {
      automatic.add(turn.id)
    }
    const retry = turn.text === RESEND_TEXT && /^ui_retry_(\d+)_(\d+)_/.exec(turn.id)
    if (!retry) continue
    automatic.add(turn.id)
    const target = turns[Number(retry[1])]
    if (Number(retry[1]) < index && target?.version === Number(retry[2])) replaced.add(target.id)
    else replaced.add(turn.id) // 目标已改答，不能再给旧重试单独挂一张失败卡。
  }
  return { automatic, replaced }
}

/** 联网搜索来源（收口_搜索接口.md §3）：时间是毫秒时间戳。 */
export interface P1WebOrigin {
  id: string
  title: string
  url: string
  site?: string
  siteName?: string
  provider?: string
  platform: 'web' | 'zhihu'
  publishedAt?: number | null
  fetchedAt?: number
  expiresAt?: number
  query?: string
  revoked?: boolean
}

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
  /** 记忆引用：原话所在事项。 */
  sourceMatterId?: string
  sourceTopic?: number
  /** 联网来源：只有网页来源带。 */
  origin?: P1WebOrigin
}

export type P1ClaimVerdict = 'supported' | 'contradicted' | 'insufficient' | 'preference'
export interface P1ClaimCheck {
  verdict: P1ClaimVerdict
  reason?: string
  claims?: { text: string; verdict: P1ClaimVerdict; reason?: string; flaggedSpans?: { start: number; end: number }[] }[]
  flaggedSpans?: { start: number; end: number }[]
}

export interface P1SearchResult {
  requestId?: string
  state: 'done' | 'empty' | 'failed' | 'cancelled' | 'revoked'
  reason?: string
  queries: string[]
  sources: P1WebOrigin[]
  paidMicros?: number
  pendingMicros?: number
  gaps?: string[]
  sourceTtlMs?: number
}

export interface P1PermissionArgs {
  purpose: string
  reason: string
  search?: { queries: string[]; platforms?: ('web' | 'zhihu')[] }
  task?: { goal?: string; plan?: string[]; tier?: 'quick' | 'standard' | 'deep' }
}

export interface P1Answer {
  requestId: string
  runId: string
  source: 'model' | 'program'
  question?: string
  citations: P1Citation[]
  claimCheck?: P1ClaimCheck
  search?: P1SearchResult
  reply:
    | { name: 'request_permission'; args: P1PermissionArgs }
    | { name: 'answer'; args: { text: string; cites: string[]; next?: { label: string; command: string }[] } }
}

export interface P1MemoryRights { excerpt: boolean; retain: boolean; recommend: boolean; cite: boolean; crossDomain: boolean }
export interface P1Memory {
  id: string
  subject: string
  slot: string
  value: string
  unit?: string
  polarity?: 'positive' | 'negative'
  shared?: boolean
  sourceId?: string
  sourceVersion?: number
  exactSpan?: { start: number; end: number; quote: string }
  scope?: { matterId: string; topic: number }
  conflicts?: string[]
}

export interface P1Task {
  runId: string
  runVersion: number
  status: 'running' | 'paused' | 'done' | 'partial' | 'cancelled' | 'stale' | 'migration_required'
  tier: 'quick' | 'standard' | 'deep'
  funding?: 'team' | 'personal'
  plan: string[]
  progress?: { step: number; actions: string[]; changeReason?: string }[]
  report?: { summary: string; findings: { text: string; confidence?: string }[]; open_questions: string[] }
  pause?: { action: 'ask_user' | 'request_permission'; payload: { question?: string; why?: string; purpose?: string; reason?: string } }
  budget?: { limit: number; reserved: number; pending: number; settled: number }
  /** 服务端给出的未完成原因（部分完成、取消、费用待核等）。 */
  missing?: string[]
  notice?: string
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
  /** T2c：六个理解维度（决策问题与选项、约束与资源、在意/担心、倾向及理由、关键前提、不确定与盲区）。字段以后端为准，缺省时不展示。 */
  dimensions?: { key: string; label: string; score: number; level: number; evidence: number; points: string[]; quotes?: string[] }[]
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
  gate?: { stale: boolean; ready?: boolean; progress?: number; blockers?: string[]; missing?: string[] }
  board?: Board
  task?: { runId: string; purpose: string; status?: string; steps?: number; missing?: string[] } | null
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
  features: { memory: boolean; retrieval: boolean; taskMode: boolean; webSearch?: boolean }
  extensions?: { decision?: P1DecisionExtension }
  memories?: P1Memory[]
  rights?: P1MemoryRights
  consentVersion?: number
  materials?: { id: string; version: number; filename?: string; excerpt?: string; chars?: number; createdAt?: number }[]
  revokedMaterials?: { id: string; version: number }[]
  tasks?: P1Task[]
  activeTask?: P1Task | null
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

/** 没拿到回答的一轮，按失败原因显示可操作的提示。 */
export type P1TurnFailure = { kind: 'model' | 'restart' | 'timeout' | 'network' | 'rejected' | 'unknown' | 'edited' | 'stale' | 'lab'; message: string }

/** 收口批次新能力在页面上的投影：组件只读这里，写入走 client.beta。 */
export interface P1BetaState {
  memories: P1Memory[]
  rights: P1MemoryRights
  consentVersion: number
  materials: { id: string; version: number; filename?: string; excerpt?: string; chars?: number; createdAt?: number }[]
  revokedMaterials: { id: string; version: number }[]
  tasks: P1Task[]
  activeTask: P1Task | null
  features: P1Snapshot['features']
  /** 只随第一次响应交付、不进历史的联网回答（按 requestId）。 */
  ephemeral: Record<string, P1Answer>
  failures: Record<string, P1TurnFailure>
  /** 当前待处理的授权卡（搜索或任务），来自最后一条回答。 */
  permission?: { requestId: string; runId: string; args: P1PermissionArgs }
}

export type P1OnlineMatter = OnlineMatter & {
  p1Decision?: P1DecisionExtension
  /** 服务端理解进度原样保留（含后续按维度的得分与要点），进度面板据此用大白话列出还可以补充什么。 */
  p1Progress?: P1Progress
  p1Recall?: P1RecallPayload
  p1Version?: number
  p1Topic?: number
  p1Beta?: P1BetaState
}

const deniedRights: P1MemoryRights = { excerpt: false, retain: false, recommend: false, cite: false, crossDomain: false }

/** 每类失败给用户看的说明。不把模型失败说成「服务刚更新」（UX-03）。 */
export function failureText(kind: P1TurnFailure['kind'], seconds?: number): string {
  switch (kind) {
    case 'model': return '这一轮没有生成出可用的回答（模型输出没通过核对）。你的原话已保存，可以点「重试本轮」，也可以继续补充。'
    case 'restart': return '服务重启打断了这一轮。你的原话已保存，可以点「重试本轮」重新生成。'
    case 'timeout': return `这一轮等了${seconds ? ' ' + seconds + ' 秒' : '很久'}还没有回答，已停止等待。你的原话已保存，可以点「重试本轮」。`
    case 'network': return '网络中断，这一轮没有拿到回答。你的原话已保存，可以点「重试本轮」。'
    case 'edited': return '原话已更正，你可以点击「重试本轮」重新生成回复，或继续输入补充。'
    case 'stale': return '前面的原话改过，这一轮的旧回答已作废。可以点「重试本轮」按新内容重新生成，或继续输入补充。'
    case 'lab': return '你已为这个问题建好了路线比较。想先聊聊情况的话，可以直接输入补充。'
    case 'rejected': return '这一轮没有发出去。'
    default: return '这一轮没有拿到回答（可能是生成失败或服务中断）。你的原话已保存，可以点「重试本轮」。'
  }
}

export interface P1AdapterOptions {
  fetch?: typeof fetch
  base?: string
  requestTimeoutMs?: number
  chatFastFailMs?: number
  /** 对话 POST 最长等待；服务端整轮上限 20 秒加排队。 */
  chatTimeoutMs?: number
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
    board?: BoardLocal
    /** 本页发起的剖面生成：running 时叠等待层，failed 时给重试。 */
    generating?: 'running' | 'failed'
    updatedAt?: number
    topic?: string
    stagedRoutes?: LedgerRoute[]
    /** 当前标签页里记下的失败原因（按请求号）。 */
    failures?: Map<string, P1TurnFailure>
    /** 只随第一次响应交付、不进历史的回答（联网搜索）。 */
    ephemeral?: Map<string, P1Answer>
  } = {},
): P1OnlineMatter {
  const scenario: Scenario = options.scenario === 'career' ? 'career' : 'research'
  const answersByReq = new Map(snap.answers.map(a => [a.requestId, a]))
  for (const [id, answer] of options.ephemeral ?? []) if (!answersByReq.has(id)) answersByReq.set(id, answer)
  const dec = snap.extensions?.decision
  const failureRecord: Record<string, P1TurnFailure> = {}
  const messages: (Message & { version?: number })[] = []
  const dialogue: { slot: 'topic' | 'routes' | 'lean' | 'reason' | 'limit' | 'deadline' | 'experience'; question: string; answer: string; skip?: boolean }[] = []

  const firstMsg = snap.messages[0]?.text ?? options.pending?.text ?? options.topic ?? ''
  const allUserMsgs = [...snap.messages]
  if (options.pending && !allUserMsgs.some(m => m.id === options.pending!.requestId)) {
    allUserMsgs.push({ id: options.pending.requestId, version: 1, text: options.pending.text })
  }

  const { automatic, replaced } = chatActions(allUserMsgs, answersByReq)
  const originals = snap.messages.filter(m => !automatic.has(m.id))
  let lastQuestion = '请说说你正在考虑的决定。'
  for (let i = 0; i < allUserMsgs.length; i++) {
    const m = allUserMsgs[i]
    if (!automatic.has(m.id)) {
      const skipped = m.text === '这题先跳过'
      messages.push({ id: m.id, role: 'user', kind: skipped ? 'skip' : 'answer', text: m.text, done: true, version: m.version })
      if (i > 0) dialogue.push({ slot: 'reason', question: lastQuestion, answer: m.text, ...(skipped && { skip: true }) })
    }
    const ans = answersByReq.get(m.id)
    if (ans && ans.source !== 'program') {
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
      })
    } else if (options.pending && options.pending.requestId === m.id) {
      messages.push({
        id: 'ai-live:' + m.id,
        role: 'ai',
        kind: 'question',
        text: options.pending.streamingText,
        done: false,
      })
    } else if (!replaced.has(m.id)) {
      // 只收起被重试的失败卡，继续补充或重试其他轮次不能让这张卡消失。
      const isLabInit = dec?.initialQuestionId === m.id && m.version === 1
      const known = m.version === 1 ? options.failures?.get(m.id) : undefined
      const isLast = i === allUserMsgs.length - 1
      const failure: P1TurnFailure = isLabInit ? { kind: 'lab', message: failureText('lab') }
        : ans?.source === 'program' ? { kind: 'model', message: failureText('model') }
        : known ?? (isLast && options.interrupted?.requestId === m.id ? { kind: 'unknown', message: options.interrupted.message }
          : m.version > 1 ? { kind: 'edited', message: failureText('edited') }
          : allUserMsgs.slice(0, i).some(prev => prev.version > 1) ? { kind: 'stale', message: failureText('stale') }
          : { kind: 'unknown', message: failureText('unknown') })
      failureRecord[m.id] = failure
      messages.push({
        id: `retry:${m.id}:v${m.version}:m${snap.version}`,
        role: 'ai',
        kind: 'question',
        text: failure.message,
        done: true,
        retry: true,
      })
    }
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
  const boardTask = dec?.task?.purpose === 'profile' ? dec.task : undefined
  const boardRunning = options.generating === 'running' || (!dec?.board && boardTask?.status === 'running')
  const clues = dec?.board && dec.config ? boardClues(dec.board, dec.config as unknown as DecisionConfig, {
    sources: snap.answers.flatMap(x => x.search?.state === 'done' ? x.search.sources : [])
      .filter((x, i, all) => !x.revoked && all.findIndex(y => y.url === x.url) === i),
    materials: snap.materials, messages: originals,
  }, options.board ?? blankLocal()) : []
  // 等待层按原站三步显示：材料在对话里已经查过；先整理主张与假设，再由独立反方核对。
  const step = boardRunning && boardTask?.status === 'running' && (dec?.board || (boardTask.steps ?? 0) >= 1)
  const generation = boardRunning ? { A3_1: step ? 'completed' : 'running', A3_2: step ? 'completed' : 'running', A2: step ? 'running' : 'pending' }
    : options.generating === 'failed' && !dec?.board ? { A3_1: 'failed', A3_2: 'failed', A2: 'failed' }
      : dec?.board ? { A3_1: 'completed', A3_2: 'completed', A2: 'completed' } : undefined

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
    clues,
    cursor: clues.length,
    generating: boardRunning,
    status: boardRunning ? '正在整理你的主张、前提和盲区…' : dec?.board ? '剖面已生成，逐层往下看。' : '',
    geoV2: options.board?.geo,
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
    generation: generation as OnlineMatter['generation'],

    p1Decision: dec,
    p1Progress: snap.progress,
    p1Version: snap.version,
    p1Topic: snap.topic,
    p1Recall: {
      messages: originals,
      answers: [...answersByReq.values()].filter(a => a.source !== 'program'),
      ledger: snap.ledger,
      boundaries: snap.boundaries,
    },
    p1Beta: {
      memories: snap.memories ?? [],
      rights: snap.rights ?? deniedRights,
      consentVersion: snap.consentVersion ?? 0,
      materials: snap.materials ?? [],
      revokedMaterials: snap.revokedMaterials ?? [],
      tasks: snap.tasks ?? [],
      activeTask: snap.activeTask ?? null,
      features: snap.features,
      ephemeral: Object.fromEntries(options.ephemeral ?? []),
      failures: failureRecord,
      permission: pendingPermission(snap, answersByReq),
    },
  }
}

/** 最后一条原话得到的是授权卡（搜索或开任务）时，返回这张卡；之后有新原话就作废。 */
function pendingPermission(snap: P1Snapshot, answers: Map<string, P1Answer>): P1BetaState['permission'] {
  const last = snap.messages.at(-1)
  const answer = last && answers.get(last.id)
  if (!answer || answer.reply.name !== 'request_permission') return undefined
  return { requestId: answer.requestId, runId: answer.runId, args: answer.reply.args }
}

export function createP1AdapterClient(options: P1AdapterOptions = {}) {
  const fetcher = options.fetch ?? fetch
  const base = options.base ?? '/api/p1'
  const requestTimeoutMs = options.requestTimeoutMs ?? 30_000
  const chatFastFailMs = options.chatFastFailMs ?? 150
  const newId = options.newRequestId ?? uid
  const chatTimeoutMs = options.chatTimeoutMs ?? 35_000
  const unconfirmedOpenings = new Set<string>()
  const isTimeout = (error: unknown) => error instanceof TypeError && /timeout/i.test(error.message)
    || error instanceof DOMException && error.name === 'TimeoutError'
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
  const turnFailures = new Map<string, Map<string, P1TurnFailure>>()
  const ephemeralAnswers = new Map<string, Map<string, P1Answer>>()
  const matterTitles = new Map<string, string>()
  const inflightSnapshots = new Map<string, { epoch: number; job: Promise<P1Snapshot> }>()
  // 写入或服务端推来变更后加一：之前发出的读取可能早于这次变更，不能拿来顶替新的读取。
  const writeEpochs = new Map<string, number>()
  const bumpEpoch = (matterId: string) => writeEpochs.set(matterId, (writeEpochs.get(matterId) ?? 0) + 1)
  /** 快照是在哪个写入代次读到的：本地唤醒时若之后没有新的写入，直接复用，不再多等一次往返。 */
  const freshEpochs = new Map<string, number>()
  const cachedFresh = (matterId: string) => freshEpochs.get(matterId) === (writeEpochs.get(matterId) ?? 0) ? snapshots.get(matterId) : undefined
  let inflightSession: Promise<void> | undefined
  let inflightDirectory: Promise<View> | undefined
  // 历史快照不含生成失败原因。同一标签页只留请求号和原因码，不保存原话、回答或服务端错误文本。
  const failureKey = (matterId: string) => 'prism.turnFailures.' + matterId
  function failuresFor(matterId: string) {
    const cached = turnFailures.get(matterId)
    if (cached) return cached
    const map = new Map<string, P1TurnFailure>()
    try {
      const saved = JSON.parse(sessionStorage.getItem(failureKey(matterId)) ?? '{}')
      for (const [id, kind] of Object.entries(saved)) {
        if (kind === 'model' || kind === 'restart' || kind === 'timeout' || kind === 'network') {
          map.set(id, { kind, message: failureText(kind, Math.round(chatTimeoutMs / 1000)) })
        }
      }
    } catch { /* 禁用存储时沿用页内状态。 */ }
    turnFailures.set(matterId, map)
    return map
  }
  const recordFailure = (matterId: string, requestId: string, failure: P1TurnFailure) => {
    const map = failuresFor(matterId)
    map.set(requestId, failure)
    try {
      sessionStorage.setItem(failureKey(matterId), JSON.stringify(Object.fromEntries([...map].map(([id, f]) => [id, f.kind]))))
    } catch { /* 不影响对话。 */ }
  }
  const matterOptions = (matterId: string) => ({
    scenario: scenarios.get(matterId),
    pending: pendingChats.get(matterId),
    interrupted: interruptedTurns.get(matterId),
    stagedRoutes: stagedRoutes.get(matterId),
    failures: failuresFor(matterId),
    ephemeral: ephemeralAnswers.get(matterId),
    board: readLocal(matterId, snapshots.get(matterId)?.extensions?.decision?.board?.id),
    generating: boardRuns.get(matterId),
  })
  const optimisticMatters = new Map<string, { title: string; updatedAt: number }>()
  const localLabs = new Map<string, LocalLabDraft>()
  const boardRuns = new Map<string, 'running' | 'failed'>()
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
          confirmBetaSession(false)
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
    // 门禁页刚确认过会话与开关：直接沿用，不再重复请求 /access（UX-08）。
    if (betaSessionConfirmed()) { sessionReady = true; return }
    // 并发调用共用同一次检查。
    inflightSession ??= checkSession(signal).finally(() => { inflightSession = undefined })
    return inflightSession
  }

  async function checkSession(signal?: AbortSignal) {
    try {
      const access = await fetcher(base + '/access', { credentials: 'same-origin', cache: 'no-store', signal })
      if (access.status === 404) {
        await rawFetch('/session', { method: 'POST' }, signal)
        sessionReady = true
        return
      }
      if (access.ok) {
        const data = await access.json().catch(() => null) as {
          mode?: string; features?: { memory?: boolean; retrieval?: boolean; taskMode?: boolean; decisions?: boolean; webSearch?: boolean }
        } | null
        if (data?.mode === 'open' || data?.mode === 'readonly') {
          updateBetaFlags({
            isolated: true,
            readonly: data.mode === 'readonly',
            profile: false,
            ...featureFlags(data.features),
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

  /** 同一事项并发的快照读取合并成一次请求（UX-08：SSE 回调与命令回调不再各读一遍）。 */
  function fetchSnapshot(matterId: string, signal?: AbortSignal): Promise<P1Snapshot> {
    const epoch = writeEpochs.get(matterId) ?? 0
    const running = inflightSnapshots.get(matterId)
    if (running && running.epoch === epoch) return running.job
    const job = (async () => {
      const res = await rawFetch(`/matters/${encodeURIComponent(matterId)}`, { method: 'GET' }, signal)
      const snap = res.data as P1Snapshot
      if ((snapshots.get(matterId)?.version ?? -1) > snap.version) return snapshots.get(matterId)!
      snapshots.set(matterId, snap)
      freshEpochs.set(matterId, epoch)
      if (snap.messages.length) optimisticMatters.delete(matterId)
      if (snap.features) updateBetaFlags({ memory: !!snap.features.memory, retrieval: !!snap.features.retrieval,
        taskMode: !!snap.features.taskMode, webSearch: !!snap.features.webSearch && !!snap.features.retrieval })
      return snap
    })()
    inflightSnapshots.set(matterId, { epoch, job })
    const clear = () => { if (inflightSnapshots.get(matterId)?.job === job) inflightSnapshots.delete(matterId) }
    void job.then(clear, clear)
    return job
  }

  async function postCommand(matterId: string, payload: Record<string, unknown>, timeoutMs = requestTimeoutMs) {
    try {
      const res = await rawFetch(`/matters/${encodeURIComponent(matterId)}/commands`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      }, undefined, timeoutMs)
      return res.data as Record<string, unknown>
    } finally {
      bumpEpoch(matterId)
    }
  }

  function serialize<T>(matterId: string, task: () => Promise<T>): Promise<T> {
    const prev = writeQueues.get(matterId) ?? Promise.resolve()
    const run = prev.catch(() => {}).then(task)
    writeQueues.set(matterId, run)
    const clear = () => { if (writeQueues.get(matterId) === run) writeQueues.delete(matterId) }
    void run.then(clear, clear)
    return run
  }

  /** 目录读取合并：一轮对话结束时多个回调同时要刷新目录，只发一次 GET /matters。 */
  function buildWorkspace(signal?: AbortSignal): Promise<View> {
    inflightDirectory ??= loadWorkspace(signal).finally(() => { inflightDirectory = undefined })
    return inflightDirectory
  }

  async function loadWorkspace(signal?: AbortSignal): Promise<View> {
    await ensureSession(signal)
    const dirRes = await rawFetch('/matters', { method: 'GET' }, signal)
    const dir = dirRes.data as P1DirectoryResponse
    const seenIds = new Set<string>()
    const matters: MatterSummary[] = []
    for (const item of dir.matters ?? []) {
      seenIds.add(item.matterId)
      matterTitles.set(item.matterId, item.title || '未命名事项')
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
  async function launchChat(matterId: string, text: string, opening: boolean, extra: Record<string, unknown> = {}, requestId = newId()): Promise<string> {
    if (pendingChats.has(matterId)) throw new ApiError(409, { code: 'REVISION_CONFLICT', message: '请等待本轮对话结束。' })
    const snap = opening ? undefined : (snapshots.get(matterId) ?? await fetchSnapshot(matterId))
    const topic = snap?.topic ?? 1
    const expectedVersion = opening ? 0 : (snap?.version ?? 0)
    const payload = { kind: 'chat', requestId, topic, expectedVersion, text, ...extra }
    const pending: PendingChat = { requestId, text, streamingText: '', startedAt: Date.now() }
    pendingChats.set(matterId, pending)
    interruptedTurns.delete(matterId)
    if (opening) {
      optimisticMatters.set(matterId, { title: text, updatedAt: Date.now() })
      unconfirmedOpenings.add(matterId)
    }
    triggerWatch(matterId)

    const sendWithReplay = async () => {
      let lastError: unknown
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const result = await postCommand(matterId, payload, chatTimeoutMs)
          unconfirmedOpenings.delete(matterId)
          if (result && (result.source === 'interrupted' || result.source === 'stale')) {
            recordFailure(matterId, requestId, { kind: 'restart', message: failureText('restart') })
          } else if (result?.source === 'program') {
            recordFailure(matterId, requestId, { kind: 'model', message: failureText('model') })
          }
          if (result?.search && !result.reply) {
            const search = result.search as P1SearchResult
            if (search.state !== 'done') recordFailure(matterId, requestId, { kind: 'rejected',
              message: search.state === 'cancelled' ? '已停止这次联网搜索，没有生成回答。' : search.state === 'revoked'
                ? '联网授权已撤回，这次搜索作废。' : (search.gaps?.[0] ?? '这次联网搜索没有完成。') })
          }
          await fetchSnapshot(matterId).catch(() => {})
          return result
        } catch (error) {
          lastError = error
          if (error instanceof ApiError && error.status === 409 && !opening) {
            await fetchSnapshot(matterId)
            triggerWatch(matterId)
          }
          // 超时不再用同一请求号连等三轮（UX-05 的 90 秒白等）：明确告诉用户超时，再读一次快照看看回答是否已落库。
          if (isTimeout(error)) {
            recordFailure(matterId, requestId, { kind: 'timeout', message: failureText('timeout', Math.round(chatTimeoutMs / 1000)) })
            await fetchSnapshot(matterId).catch(() => {})
            throw new ApiError(504, { code: 'TIMEOUT', message: '这一轮等待超时，原话已保存，可以点「重试本轮」。' })
          }
          const retryable = !(error instanceof ApiError) || [502, 503, 504].includes(error.status)
          if (!retryable || attempt >= 2) {
            if (!(error instanceof ApiError)) recordFailure(matterId, requestId, { kind: 'network', message: failureText('network') })
            throw error
          }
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
        unconfirmedOpenings.delete(matterId)
        if (pendingChats.get(matterId)?.requestId === requestId) pendingChats.delete(matterId)
        if (opening && !(error instanceof ApiError && error.status === 504)) optimisticMatters.delete(matterId)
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
      // 读目录确认事项已建好，不去读还不存在的事项（UX-08：新建事项不再先发一次 404）。
      const accepted = async () => {
        while (!settled) {
          try {
            const { data } = await rawFetch('/matters')
            const row = (data as P1DirectoryResponse | undefined)?.matters?.find(m => m.matterId === matterId)
            if (row && row.messageCount > 0) { unconfirmedOpenings.delete(matterId); triggerWatch(matterId); return }
          } catch { /* Admission may still be pending. The POST owns the error. */ }
          if (!settled) await sleep(500)
        }
      }
      await Promise.race([wrapped, accepted()])
    }
    if (settled && syncError) throw syncError
    return requestId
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
    turnFailures.delete(matterId)
    try { sessionStorage.removeItem(failureKey(matterId)) } catch { /* 存储不可用 */ }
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

  async function execute(command: Command | { type: 'continueChat'; target: string }, matterId: string | null): Promise<Reply<Workspace>> {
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
        dropLocal(command.id)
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
        const snap = await fetchSnapshot(matterId).catch(() => snapshots.get(matterId))
        const index = snap ? ('target' in command ? snap.messages.findIndex(m => m.id === command.target) : snap.messages.length - 1) : -1
        const target = snap?.messages[index]
        if (!target) throw new ApiError(409, { code: 'REVISION_CONFLICT', message: '这轮对话已更新，请刷新后再试。' })
        await launchChat(matterId, RESEND_TEXT, false, {}, `ui_retry_${index}_${target.version}_${newId()}`)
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
          // 只是带着同一组路线进实验室时，路线和倾向原样沿用，剖面才不会因此作废。
          const same = prev && !('routes' in command) && prev.routes.length === command.routeIds.length &&
            prev.routes.every(r => r.accepted && command.routeIds.includes(r.id))
          const pickedRoutes = 'routes' in command
            ? command.routes.map(r => ({ id: r.id, label: r.text, accepted: true, lean: false }))
            : same ? prev.routes.map(r => ({ ...r, lean: r.id === prev.lean })) : pool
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
      case 'board': {
        if (!matterId) throw new ApiError(400, { code: 'INVALID_ARGUMENT', message: '缺少事项 ID' })
        if (!getBetaFlags().board) throw new ApiError(422, { code: 'RULE_VIOLATION', message: '认知剖面暂未开放。' })
        if (boardRuns.get(matterId) === 'running') break
        const snap = await fetchSnapshot(matterId)
        const dec = snap.extensions?.decision
        if (dec?.board && !dec.gate?.stale) break
        if (!snap.progress?.ready) throw new ApiError(422, { code: 'RULE_VIOLATION', message: '再聊几句，认知完成度到 60% 就能生成剖面。' })
        const draft = profileDraft(snap.ledger, dec?.config as never, snap.progress.dimensions)
        if (draft.routes.length < 2) throw new ApiError(422, { code: 'RULE_VIOLATION', message: '先在对话里说说你在考虑哪两个选择，再生成剖面。' })
        if (!profileEnough(profileConfig(draft, {}, uid))) throw new ApiError(422, { code: 'RULE_VIOLATION', message: '先在对话里说一句你为什么倾向某个选择，再生成剖面。' })
        // 生成约十秒。先进剖面页看等待画面，完成后由快照刷新，不把页面按住。
        boardRuns.set(matterId, 'running')
        const id = matterId
        void (async () => {
          let state: 'failed' | undefined
          try {
            if (!dec?.gate?.ready || dec.gate.stale) await beta.prepareProfile(id)
            // 模型输出偶尔不完整：自动再试一次，仍不行才请本人重试。
            for (let attempt = 0; attempt < 2; attempt++) {
              await beta.runProfile(id).catch(error => { if (attempt) throw error })
              if ((await fetchSnapshot(id)).extensions?.decision?.board) { state = undefined; break }
              state = 'failed'
            }
          } catch { state = 'failed' }
          if (state) boardRuns.set(id, state)
          else boardRuns.delete(id)
          await fetchSnapshot(id).catch(() => {})
          triggerWatch(id)
          triggerWorkspace()
        })()
        mutatedMatter = true
        triggerWatch(id)
        break
      }
      case 'condition': {
        // 候选变量页编辑或删除一项条件：改的是本人确认的决策配置，实验室随之更新。
        if (!matterId) throw new ApiError(400, { code: 'INVALID_ARGUMENT', message: '缺少事项 ID' })
        const { id, op, label, values } = command as { id: string; op: string; label?: string; values?: [string, string] }
        await sendDecisionCommand(matterId, snap => {
          const prev = snap.extensions?.decision?.config as P1DecisionConfig | undefined
          if (!prev?.conditions.some(c => c.id === id)) throw new ApiError(404, { code: 'NOT_FOUND', message: '这项条件已更新，请刷新后再试。' })
          const conditions = op === 'edit' ? prev.conditions.map(c => c.id === id ? { ...c, ...(label && { label }), ...(values && { options: values }) } : c)
            : prev.conditions.filter(c => c.id !== id)
          return { kind: 'decision_configure', config: { ...prev, conditions, basis: latestBasis(snap) } }
        })
        mutatedMatter = true
        break
      }
      case 'geoBegin':
      case 'geoVisit':
      case 'geoAnnotate': {
        if (!matterId) throw new ApiError(400, { code: 'INVALID_ARGUMENT', message: '缺少事项 ID' })
        const local = readLocal(matterId)
        writeLocal(matterId, { ...local, geo: reduceGeo(local.geo, command as never) })
        mutatedMatter = true
        triggerWatch(matterId)
        break
      }
      case 'clue': {
        if (!matterId) throw new ApiError(400, { code: 'INVALID_ARGUMENT', message: '缺少事项 ID' })
        const { id, op, text } = command as { id: string; op: string; text?: string }
        const snap = snapshots.get(matterId) ?? await fetchSnapshot(matterId)
        const board = snap.extensions?.decision?.board
        const node = board?.layers.flatMap(l => l.nodes).find(n => n.id === id)
        if (!board || !node) throw new ApiError(404, { code: 'NOT_FOUND', message: '这条内容已更新，请刷新后再试。' })
        const local = readLocal(matterId)
        if (op === 'pick') {
          const picked = local.picked.includes(id)
          if (!picked && node.selectable && !node.selected) await beta.nodeAction(matterId, board.id, id, 'select')
          writeLocal(matterId, { ...local, picked: picked ? local.picked.filter(x => x !== id) : [...local.picked, id] })
        } else if (op === 'edit' && text?.trim()) {
          if (!node.choice) await beta.nodeAction(matterId, board.id, id, 'supplement', text.trim().slice(0, 300))
          writeLocal(matterId, { ...local, edited: { ...local.edited, [id]: text.trim().slice(0, 300) } })
        } else if (op === 'accept' || op === 'reject') {
          if (!node.choice) await beta.nodeAction(matterId, board.id, id, op)
        } else throw new ApiError(422, { code: 'RULE_VIOLATION', message: '这个操作暂未开放。' })
        mutatedMatter = true
        triggerWatch(matterId)
        break
      }
      case 'assist': {
        // 剖面页的勘探助手沿用同一段对话：发一句话，回答在右侧和完整对话里都能看到。
        if (!matterId) throw new ApiError(400, { code: 'INVALID_ARGUMENT', message: '缺少事项 ID' })
        const { text } = command as { text: string }
        await launchChat(matterId, text.trim(), false)
        mutatedMatter = true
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

    const blankPending = (): OnlineMatterEvent | null => {
      const pending = pendingChats.get(matterId)
      if (!pending) return null
      const seq = nextSeq(matterId)
      const blankSnap: P1Snapshot = {
        matterId, topic: 1, version: 0, messages: [], answers: [], boundaries: [],
        features: { memory: false, retrieval: false, taskMode: false },
      }
      return { type: 'snapshot', seq, matter: snapshotToMatter(blankSnap, seq, matterOptions(matterId)) }
    }

    const emitCurrentSnapshot = async (reuse = false): Promise<OnlineMatterEvent | null> => {
      // 新事项还没被服务端确认时，用本地占位画面，不去读一个必然 404 的地址（UX-08）。
      if (unconfirmedOpenings.has(matterId)) {
        const blank = blankPending()
        if (blank) return blank
      }
      try {
        const snap = (reuse && cachedFresh(matterId)) || await fetchSnapshot(matterId, signal)
        const seq = nextSeq(matterId)
        const matter = snapshotToMatter(snap, seq, matterOptions(matterId))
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
            const matter = snapshotToMatter(blankSnap, seq, matterOptions(matterId))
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
              // 本地命令刚写完并已读回快照时直接复用（一轮对话少等一次往返）。
              const refreshed = await emitCurrentSnapshot(true)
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
      const at = Date.now()
      const requestId = typeof payload.requestId === 'string' ? payload.requestId : undefined
      if (type === 'reading_material') {
        betaEvents.push(matterId, { type: 'reading_material', requestId, at })
        globalThis.window?.dispatchEvent(new CustomEvent('prism:thinking', {
          detail: { matterId, event: { type: 'thinking', message: 'ai-live', offset: 0, chunk: '正在读材料…' } },
        }))
        return []
      }
      if (type === 'search_started') {
        betaEvents.push(matterId, { type, requestId, at, queries: Array.isArray(payload.queries) ? payload.queries.map(String) : [],
          count: Number(payload.count) || 0, platforms: Array.isArray(payload.platforms) ? payload.platforms.map(String) : undefined })
        return []
      }
      if (type === 'search_progress') {
        betaEvents.push(matterId, { type, requestId, at, done: Number(payload.done) || 0, total: Number(payload.total) || 0 })
        return []
      }
      if (type === 'search_done' || type === 'search_failed' || type === 'search_cancelled' || type === 'search_revoked') {
        betaEvents.push(matterId, { type, requestId, at, state: typeof payload.state === 'string' ? payload.state : undefined,
          reason: typeof payload.reason === 'string' ? payload.reason : undefined,
          gaps: Array.isArray(payload.gaps) ? payload.gaps.map(String) : undefined })
        return []
      }
      if (type.startsWith('task_')) betaEvents.push(matterId, { type: 'task', event: type, at,
        runId: typeof payload.runId === 'string' ? payload.runId : undefined,
        step: typeof payload.step === 'number' ? payload.step : undefined,
        actions: Array.isArray(payload.actions) ? payload.actions.map(String) : undefined })
      if (type.startsWith('decision_')) betaEvents.push(matterId, { type: 'decision', event: type, at,
        runId: typeof payload.runId === 'string' ? payload.runId : undefined,
        step: typeof payload.step === 'number' ? payload.step : undefined,
        stage: typeof payload.stage === 'string' ? payload.stage : undefined,
        status: typeof payload.status === 'string' ? payload.status : undefined })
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
        bumpEpoch(matterId)
        if (type === 'reply') betaEvents.clear(matterId, ['reading_material', 'search_progress', 'search_started', 'search_done'])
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

  // ---------- 收口批次新能力：记忆、材料、任务、剖面、联网搜索 ----------
  /** 通用写入：按事项串行，带当前 topic/version，版本冲突时重读一次再试。返回服务端回执。 */
  async function betaCommand(matterId: string, build: (snap: P1Snapshot) => Record<string, unknown>, timeoutMs = requestTimeoutMs) {
    if (getBetaFlags().readonly) throw new ApiError(422, { code: 'RULE_VIOLATION', message: '当前为只读模式，暂不支持新写入。' })
    return serialize(matterId, async () => {
      let snap = snapshots.get(matterId) ?? await fetchSnapshot(matterId)
      for (let attempt = 0; ; attempt++) {
        try {
          const receipt = await postCommand(matterId, { ...build(snap), requestId: newId(), topic: snap.topic, expectedVersion: snap.version }, timeoutMs)
          await fetchSnapshot(matterId).catch(() => {})
          triggerWatch(matterId)
          triggerWorkspace()
          return receipt ?? {}
        } catch (error) {
          if (attempt === 0 && error instanceof ApiError && error.status === 409) {
            snap = await fetchSnapshot(matterId)
            triggerWatch(matterId)
            continue
          }
          await fetchSnapshot(matterId).catch(() => {})
          triggerWatch(matterId)
          throw error
        }
      }
    })
  }

  const consent = (snap: P1Snapshot) => snap.consentVersion ?? 0
  type MemoryChange = { action?: string; reason?: string; ids?: string[] }
  const memoryNoop: Record<string, string> = {
    'select-exact-quote': '这句话没法原样定位，请换一句完整的原话。', duplicate: '这句已经记下了。', superseded: '这句的旧版已被改正，不能再记。',
    unauthorized: '长期记忆授权已变化，请重新打开开关。', unavailable: '这句原话已不可用。', 'source-changed': '原话已被修改，请刷新后再记。',
    'stale-correction': '要改的记忆已变化，请刷新后再改。',
  }
  function memoryResult(receipt: unknown) {
    const change = receipt as MemoryChange
    if (change?.action === 'NOOP' && change.reason !== 'duplicate')
      throw new ApiError(409, { code: 'REVISION_CONFLICT', message: memoryNoop[change.reason ?? ''] ?? '这次没有记下，请稍后重试。' })
    return change
  }

  /** 等一轮对话完整结束（改正记忆要先把新原话写进对话，再登记替换）。 */
  async function chatAndWait(matterId: string, text: string, extra: Record<string, unknown> = {}) {
    const requestId = await launchChat(matterId, text, false, extra)
    for (let i = 0; i < 160 && pendingChats.get(matterId)?.requestId === requestId; i++) await sleep(250)
    return requestId
  }

  function encodeBase64(bytes: Uint8Array) {
    let binary = ''
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
    return btoa(binary)
  }

  const materialErrors: Record<string, string> = {
    unsupported_file_type: '只支持 .txt 或 .md 文件。',
    binary_file: '这个文件不是纯文本，无法读取。',
    invalid_encoding: '无法识别文件编码，请另存为 UTF-8 后再上传。',
    too_large: '文件超过 256 KB，请拆分后再上传。',
  }

  const beta = {
    title: (matterId: string) => matterTitles.get(matterId),
    /** 发一条对话（可带「本次不读记忆」、点选记忆或联网批准号）。 */
    chat: (matterId: string, text: string, extra: Record<string, unknown> = {}) => launchChat(matterId, text, false, extra),
    /** 只对这一轮生效：不读记忆，重新生成。 */
    async ignoreMemoryOnce(matterId: string) {
      if (pendingChats.has(matterId)) throw new ApiError(409, { code: 'REVISION_CONFLICT', message: '请等待本轮对话结束。' })
      await launchChat(matterId, RESEND_TEXT, false, { ignoreMemory: true })
    },
    grantMemory: (matterId: string, rights: Partial<P1MemoryRights>) =>
      betaCommand(matterId, snap => ({ kind: 'memory_grant', expectedConsentVersion: consent(snap),
        rights: { ...(snap.rights ?? deniedRights), ...rights, crossDomain: false } })),
    async saveMemory(matterId: string, messageId: string, quote: string, shared = true) {
      const build = (label?: Record<string, unknown>) => (snap: P1Snapshot) => {
        const message = snap.messages.find(m => m.id === messageId)
        if (!message) throw new ApiError(404, { code: 'NOT_FOUND', message: '找不到这句原话。' })
        return { kind: 'memory_save', expectedConsentVersion: consent(snap), messageId, sourceVersion: message.version, quote, shared, ...(label && { label }) }
      }
      // 先走后端规则抽取（「我偏好…」「预算：…」这类能分出槽位的句子）；抽不出时由本人点选的整句作值，槽位用句首几个字区分，避免不同原话被当成同一槽的冲突。
      const first = await betaCommand(matterId, build())
      if ((first as MemoryChange).action !== 'NOOP' || (first as MemoryChange).reason !== 'select-exact-quote') return memoryResult(first)
      const value = quote.trim()
      return memoryResult(await betaCommand(matterId, build({ subject: '本人', slot: '原话：' + value.slice(0, 20), value, polarity: 'positive' })))
    },
    async correctMemory(matterId: string, oldId: string, text: string) {
      const value = text.trim()
      if (!value) throw new ApiError(400, { code: 'INVALID_ARGUMENT', message: '请写下改正后的内容。' })
      // 改正也要有本人原话作出处：先把改正说进对话，再登记「新原话替换旧记忆」。
      const messageId = await chatAndWait(matterId, '更正：' + value)
      return memoryResult(await betaCommand(matterId, snap => {
        const message = snap.messages.find(m => m.id === messageId)
        if (!message) throw new ApiError(409, { code: 'REVISION_CONFLICT', message: '更正原话还没保存，请稍后重试。' })
        const old = snap.memories?.find(m => m.id === oldId)
        if (!old) throw new ApiError(409, { code: 'REVISION_CONFLICT', message: '这条记忆已经变化，请刷新后再改。' })
        // 改正沿用旧记忆的主体与槽位，后端才会把它当作同一件事的新版本、旧版不再引用。
        return { kind: 'memory_correct', expectedConsentVersion: consent(snap), messageId, sourceVersion: message.version,
          quote: value, shared: true, oldIds: [oldId],
          label: { subject: old.subject, slot: old.slot, value, polarity: old.polarity ?? 'positive', ...(old.unit && { unit: old.unit }) } }
      }))
    },
    deleteMemory: (matterId: string, id: string, range: 'original' | 'copies' | 'all' = 'all') =>
      betaCommand(matterId, snap => ({ kind: 'memory_delete', expectedConsentVersion: consent(snap), id, range })),
    async addMaterial(matterId: string, input: { text: string } | { file: File }) {
      let body: Record<string, unknown>
      if ('file' in input) {
        const name = input.file.name
        if (!/\.(txt|md)$/i.test(name)) throw new ApiError(400, { code: 'INVALID_ARGUMENT', message: materialErrors.unsupported_file_type })
        if (input.file.size > 256 * 1024) throw new ApiError(413, { code: 'INVALID_ARGUMENT', message: materialErrors.too_large })
        body = { filename: name, contentBase64: encodeBase64(new Uint8Array(await input.file.arrayBuffer())) }
      } else {
        const text = input.text.trim()
        if (!text) throw new ApiError(400, { code: 'INVALID_ARGUMENT', message: '请粘贴要读的材料。' })
        if (text.length > 100_000) throw new ApiError(413, { code: 'INVALID_ARGUMENT', message: '材料超过 10 万字，请拆分后再粘贴。' })
        body = { text }
      }
      try {
        return await betaCommand(matterId, () => ({ kind: 'material_add', ...body }))
      } catch (error) {
        const reason = error instanceof ApiError ? String((error.details as { reason?: string } | undefined)?.reason ?? '') : ''
        if (materialErrors[reason]) throw new ApiError(400, { code: 'INVALID_ARGUMENT', message: materialErrors[reason], details: { reason } })
        throw error
      }
    },
    revokeMaterial: (matterId: string, id: string) => betaCommand(matterId, () => ({ kind: 'material_revoke', id })),
    deleteMaterial: (matterId: string, id: string) => betaCommand(matterId, () => ({ kind: 'material_delete', id })),
    async readMaterial(matterId: string, id: string, version?: number): Promise<{ id: string; version: number; text: string }> {
      await ensureSession()
      const query = version ? '?version=' + version : ''
      const { data } = await rawFetch(`/matters/${encodeURIComponent(matterId)}/materials/${encodeURIComponent(id)}${query}`)
      return data as { id: string; version: number; text: string }
    },
    /** 同意授权卡上的搜索词：新请求号，带批准号；服务端按授权卡记录外发，客户端改不了词。 */
    approveSearch: (matterId: string, runId: string) => launchChat(matterId, SEARCH_APPROVAL_TEXT, false, { searchApproval: runId }, 'ui_search_' + newId()),
    async stopChat(matterId: string) {
      const active = pendingChats.get(matterId)
      if (!active) return
      await postCommand(matterId, { kind: 'chat_cancel', requestId: newId(), targetRequestId: active.requestId }).catch(() => {})
    },
    revokeSearch: (matterId: string) => betaCommand(matterId, () => ({ kind: 'search_revoke' })),
    startTask: (matterId: string, plan: string[], tier: 'quick' | 'standard' = 'quick') =>
      betaCommand(matterId, () => ({ kind: 'task_start', tier, funding: 'team', approvedCostLimit: tier === 'quick' ? 300_000 : 1_000_000, plan }), 180_000),
    resumeTask: (matterId: string, task: P1Task, input: { text?: string; approved?: true }) =>
      betaCommand(matterId, () => ({ kind: 'task_resume', runId: task.runId, runVersion: task.runVersion, ...input }), 180_000),
    async cancelTask(matterId: string, runId: string) {
      try { await postCommand(matterId, { kind: 'task_cancel', requestId: newId(), runId }) }
      finally {
        await fetchSnapshot(matterId).catch(() => {})
        triggerWatch(matterId)
      }
    },
    /** 从对话账本整理出剖面需要的路线、理由、倾向与前提，写成决策配置（本人点按钮才写）。 */
    prepareProfile: (matterId: string, input: ProfileInput = {}) => sendDecisionCommand(matterId, snap => {
      const prev = snap.extensions?.decision?.config as P1DecisionConfig | undefined
      const draft = profileDraft(snap.ledger, prev, snap.progress?.dimensions)
      if (draft.routes.length < 2) throw new ApiError(422, { code: 'RULE_VIOLATION', message: '还没有两条可比较的路线，请先在对话里说说你在考虑哪些选择。' })
      const next = profileConfig(draft, input, uid)
      const base = buildDecisionConfig({
        routes: next.routes,
        previous: prev ? { ...prev, reasons: next.reasons, conditions: next.conditions } : { routes: [], lean: null, reasons: next.reasons, assumption: '', conditions: next.conditions },
        basis: latestBasis(snap),
      })
      // 周数规则只在每个条件都有周数时成立；新补的条件没有周数，就整体不带周数。
      const conditions = base.weekLimit === undefined ? base.conditions.map(({ weeks: _weeks, ...c }) => c) : base.conditions
      return { kind: 'decision_configure', config: { ...base, conditions, lean: next.lean, assumption: next.assumption } }
    }),
    runProfile: (matterId: string) => betaCommand(matterId, () => ({ kind: 'decision_run', purpose: 'profile', tier: 'quick', funding: 'team', approvedCostLimit: 300_000 }), 180_000),
    cancelProfile: (matterId: string, runId: string) => betaCommand(matterId, () => ({ kind: 'decision_cancel', runId })),
    nodeAction: (matterId: string, boardId: string, nodeId: string, action: 'seen' | 'accept' | 'reject' | 'supplement' | 'select', text?: string) =>
      betaCommand(matterId, () => ({ kind: 'decision_node', boardId, nodeId, action, ...(text && { text }) })),
    retryTurn: (matterId: string, target?: string) => execute(target ? { type: 'continueChat', target } : { type: 'continueChat' }, matterId),
    pendingSince: (matterId: string) => pendingChats.get(matterId)?.startedAt,
  }

  return {
    beta,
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
  } satisfies OnlinePrismClient & { decisionStep: typeof decisionStep; beta: typeof beta }
}

export type P1BetaClient = ReturnType<typeof createP1AdapterClient>['beta']
