// 待 T02 替换本地协议类型；T11 负责确认修订号、显示终止原因。
import type { Command, MatterConnection, OnlineMatterEvent, OnlinePrismClient, Reply } from './client'
import { deletedWorkspaceKey, forgetRecall, localRecallIds } from './recall.ts'
import type { ThinkingEvent } from '@prism/shared'
import type { ChangeExplanation, ChangeExplanationAction, View, Workspace } from '@prism/shared/domain/types'

import type { ApiErrorBody, CommandData, CommandEnvelope, RemoteOptions, SseFrame, StopReason, WorkspaceEvent } from './wire'
import { uid as uuidv7 } from '@prism/shared/domain/id'
import { CHAIN_STEPS, COMMAND_DISPOSITION, PATCH_NULLABLE_KEYS, requiresRevision } from '@prism/shared'

const PATCH_NULLABLE = new Set<string>(PATCH_NULLABLE_KEYS)
export type { ApiErrorBody, CommandData, CommandEnvelope, RemoteOptions, SseFrame, StopReason, WorkspaceEvent } from './wire'

export class ApiError extends Error {
  readonly status: number
  readonly code: string
  readonly details: ApiErrorBody['details']
  readonly traceId?: string
  constructor(status: number, body: ApiErrorBody, traceId?: string) {
    super(body.message)
    this.name = 'ApiError'
    this.status = status
    this.code = body.code
    this.details = body.details
    this.traceId = traceId
  }
}

export class ReadAfterWriteError extends Error {
  readonly receipt: CommandData
  readonly cause: unknown
  constructor(receipt: CommandData, cause: unknown) {
    super(cause instanceof ReadGenerationError ? '命令已提交，当前工作区属于另一会话。' : '命令已提交，读取最新工作区失败。')
    this.name = 'ReadAfterWriteError'
    this.receipt = receipt
    this.cause = cause
  }
}

export class WriteOutcomeUnknownError extends Error {
  readonly requestId: string
  constructor(requestId: string) {
    super('无法确认原会话中的写入结果。')
    this.name = 'WriteOutcomeUnknownError'
    this.requestId = requestId
  }
}

// ---------- SSE 分帧（WHATWG EventSource 解析规则的子集） ----------

export class SseParser {
  private decoder = new TextDecoder('utf-8')
  private buffer = ''
  private pendingCR = false
  private id: string | undefined
  private event = ''
  private data: string[] = []
  private hasData = false

  push(chunk: Uint8Array): SseFrame[] {
    return this.lines(this.decoder.decode(chunk, { stream: true }))
  }

  end(): SseFrame[] {
    this.lines(this.decoder.decode())
    this.buffer = ''
    this.reset()
    return []
  }

  private lines(text: string): SseFrame[] {
    const frames: SseFrame[] = []
    if (!text) return frames
    let s = text
    if (this.pendingCR) {
      this.pendingCR = false
      if (s.startsWith('\n')) s = s.slice(1)
    }
    this.buffer += s
    for (;;) {
      const m = /\r\n|\r|\n/.exec(this.buffer)
      if (!m) break
      // 末尾单独的 \r 可能是被切开的 \r\n，先按行结束处理，并吞掉下一段开头的 \n
      if (m[0] === '\r' && m.index === this.buffer.length - 1) this.pendingCR = true
      const line = this.buffer.slice(0, m.index)
      this.buffer = this.buffer.slice(m.index + m[0].length)
      const frame = this.line(line)
      if (frame) frames.push(frame)
    }
    return frames
  }

  private line(line: string): SseFrame | undefined {
    if (line === '') {
      if (!this.hasData && !this.event && this.id === undefined) {
        this.reset()
        return undefined
      }
      const frame = { id: this.id, event: this.event, data: this.data.join('\n') }
      this.reset()
      return frame
    }
    if (line.startsWith(':')) return undefined
    const colon = line.indexOf(':')
    const field = colon < 0 ? line : line.slice(0, colon)
    let value = colon < 0 ? '' : line.slice(colon + 1)
    if (value.startsWith(' ')) value = value.slice(1)
    if (field === 'data') {
      this.data.push(value)
      this.hasData = true
    } else if (field === 'event') this.event = value
    else if (field === 'id' && !value.includes('\0')) this.id = value
    else throw new ProtocolError('Unknown SSE field')
    return undefined
  }

  private reset() {
    this.id = undefined
    this.event = ''
    this.data = []
    this.hasData = false
  }
}

export function defaultBackoff(attempt: number): number {
  return Math.round(Math.min(10_000, 500 * 2 ** attempt * (1 + Math.random() * 0.2)))
}

export function guard<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    promise.catch(() => {})
    return Promise.reject(signal.reason ?? new DOMException('aborted', 'AbortError'))
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      signal.removeEventListener('abort', onAbort)
      reject(signal.reason ?? new DOMException('aborted', 'AbortError'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

function browserWhenVisible(signal: AbortSignal): Promise<void> {
  if (typeof document === 'undefined' || document.visibilityState !== 'hidden') return Promise.resolve()
  return new Promise((resolve) => {
    const done = () => {
      if (document.visibilityState === 'hidden' && !signal.aborted) return
      document.removeEventListener('visibilitychange', done)
      signal.removeEventListener('abort', done)
      resolve()
    }
    document.addEventListener('visibilitychange', done)
    signal.addEventListener('abort', done, { once: true })
  })
}

export { uuidv7 }

export const VISITOR_COMMANDS: ReadonlySet<string> = new Set(
  Object.entries(COMMAND_DISPOSITION).filter(([, disposition]) => disposition.channel === 'V').map(([name]) => name),
)

class ReadGenerationError extends Error {
  constructor() {
    super('工作区属于另一会话。')
  }
}

function retryable(error: unknown): boolean {
  return !(error instanceof ApiError) || error.status >= 500 || error.status === 429
}

export function isStartupNetworkError(error: unknown): boolean {
  return error instanceof TypeError || error instanceof DOMException && error.name === 'AbortError'
    || error instanceof ApiError && [502, 503, 504].includes(error.status)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

const integer = (v: unknown): v is number => Number.isSafeInteger(v) && Number(v) >= 0
const positiveInteger = (v: unknown): v is number => integer(v) && v > 0
const string = (v: unknown) => typeof v === 'string'
const bool = (v: unknown) => typeof v === 'boolean'
const number = (v: unknown) => typeof v === 'number' && Number.isFinite(v)
const arrayOf = (item: (v: unknown) => boolean) => (v: unknown) => Array.isArray(v) && v.every(item)
const list = arrayOf(isRecord)
const note = (v: unknown) => isRecord(v) && string(v.id) && string(v.text)
const notes = arrayOf(note)
const optionPair = (v: unknown) => Array.isArray(v) && v.length === 2 && v.every(string)
const condition = (v: unknown): v is Record<string, unknown> => isRecord(v) && string(v.id) && string(v.label) &&
  optionPair(v.values) && (v.verified === null || v.verified === 0 || v.verified === 1)
const projectedCondition = (v:unknown) => condition(v) && positiveInteger(v.revision) &&
  (v.detail===undefined || string(v.detail)) && (v.status===undefined || ledgerStatus(v.status)) &&
  (v.effects===undefined || arrayOf(effect=>isRecord(effect) && string(effect.route) &&
    (effect.value===0 || effect.value===1) && oneOf('favor against none')(effect.effect) &&
    string(effect.note) && oneOf('user ai')(effect.origin))(v.effects))
const oneOf = (choices: string) => (v: unknown) => typeof v === 'string' && choices.split(' ').includes(v)
const message = (v: unknown) => isRecord(v) && string(v.id) && string(v.text) && bool(v.done) &&
  oneOf('user ai')(v.role) && oneOf('intro question limit complete note answer skip explain')(v.kind)
const material = (v: unknown) => isRecord(v) && string(v.id) &&
  (v.published === undefined || Number.isSafeInteger(v.published))
const clue = (v: unknown) => isRecord(v) && positiveInteger(v.revision) && string(v.id) && string(v.text) && string(v.quote) && bool(v.picked) &&
  (v.routeId===undefined || string(v.routeId)) &&
  (v.condition === undefined
    ? v.conditionRevision === undefined && v.conditionLabel === undefined && v.conditionOptions === undefined
    : string(v.condition) && positiveInteger(v.conditionRevision) && string(v.conditionLabel) && optionPair(v.conditionOptions)) &&
  oneOf('可选方向 可能原因 可能没想到 可以试做')(v.kind) && oneOf('表层 中层 深层')(v.depth) &&
  oneOf('候选 已认可 已改 不相关')(v.status) && Array.isArray(v.links) && v.links.every(string) && arrayOf(material)(v.materials)
const labCandidate = (v: unknown) => note(v) && isRecord(v) &&
  (v.kind === 'route' ? v.valueA === undefined && v.valueB === undefined :
    v.kind === 'condition' && string(v.valueA) && string(v.valueB))
const versionedNote = (v: unknown): v is Record<string, unknown> => isRecord(v) && note(v) && positiveInteger(v.revision)
const reason = (v: unknown) => versionedNote(v) && string(v.route) && oneOf('user node reference')(v.source) &&
  arrayOf(link => isRecord(link) && string(link.condition) && (link.value === 0 || link.value === 1))(v.links)
const pendingChange = (v: unknown) => isRecord(v) && string(v.id) && positiveInteger(v.revision) &&
  string(v.toText) && string(v.quote) && oneOf('pending confirmed kept')(v.status)
const chainSteps = new Set<string>(CHAIN_STEPS)
const taskStatus = oneOf('pending running completed failed uncertain cancelled')
const generation = (v: unknown) => isRecord(v) &&
  Object.entries(v).every(([step,status]) => chainSteps.has(step) && taskStatus(status))
const strings = (v: unknown) => Array.isArray(v) && v.every(string)
const ledgerStatus = oneOf('candidate accepted withdrawn')
const ledgerRoute = (v:unknown)=>isRecord(v) && string(v.id) && string(v.label) && ledgerStatus(v.status) &&
  oneOf('user ai reference')(v.origin) && bool(v.lean) && bool(v.inLab) && positiveInteger(v.revision)
const labEntry = (v:unknown)=>isRecord(v) && oneOf('auto pick needMore')(v.mode) && strings(v.routeIds)
const topicBasis = (v: unknown) => isRecord(v) && positiveInteger(v.revision) &&
  bool(v.needsReframe) && bool(v.boardBasedOnOldTopic) && bool(v.labBasedOnOldTopic)
const fields: Record<string, (v: unknown) => boolean> = {
  id: string, seq: integer, topicRevision: positiveInteger, topicBasis, topic: string, scenario: oneOf('research career'), updated: integer, draft: bool,
  known: isRecord, knownNotes: isRecord, profiles: notes, dialogue: list, messages: v => Array.isArray(v) && v.every(message),
  understanding: v => integer(v) && v <= 100, understandingReason: string, understandingEnough: bool,
  allowance: number, loss: string, clues: v => Array.isArray(v) && v.every(clue), cursor: integer, generating: bool,
  status: string, missingMaterial: bool, routes: notes, conditions: arrayOf(projectedCondition), facts: v => isRecord(v) && Object.values(v).every(projectedCondition),
  routeLedger: arrayOf(ledgerRoute), labEntry,
  setup: v => isRecord(v) && notes(v.routes) && arrayOf(condition)(v.conditions),
  labReady: bool, values: isRecord, metrics: isRecord, reasons: arrayOf(reason), pins: list,
  corrections: list, audit: list, references: list, returnFromLab: bool, boardCarry: strings,
  geoV2: isRecord, labV2: isRecord, modelMode: oneOf('live replay'), pendingChanges: arrayOf(pendingChange), labCandidates: arrayOf(labCandidate),
  generation,
}
const snapshotFields: typeof fields = { ...fields, seen: strings, versionCount: integer }
const required = 'id seq modelMode topic topicRevision scenario updated draft known profiles dialogue messages allowance loss clues cursor generating status routes conditions facts labReady values metrics reasons pins corrections audit references returnFromLab boardCarry'.split(' ')
type Event = OnlineMatterEvent | WorkspaceEvent
type Channel = 'matter' | 'workspace'
class ProtocolError extends Error {}
function parseEvent(frame: SseFrame, channel: Channel, matterId?: string): Event | ThinkingEvent {
  let e: unknown
  try { e = JSON.parse(frame.data) } catch { throw new ProtocolError('Invalid event JSON') }
  if (channel==='matter' && frame.event==='thinking' && isRecord(e) && e.type==='thinking' && string(e.message) && !frame.id) {
    const keys = e.done===true ? ['type','message','done','ms'] : ['type','message','offset','chunk']
    if (Object.keys(e).every(k=>keys.includes(k)) && (e.done===true ? integer(e.ms) : integer(e.offset) && string(e.chunk)))
      return e as ThinkingEvent
    throw new ProtocolError('Invalid thinking event')
  }
  if (!isRecord(e) || !integer(e.seq) || frame.id !== String(e.seq) || frame.event !== e.type) {
    throw new ProtocolError('Invalid event header or sequence')
  }
  const payloadKeys: Record<string, string[]> = { workspace: ['changed'], snapshot: ['matter'], patch: ['set'],
    message: ['message'], node: ['node'], text: ['message','offset','chunk'], gone: [] }
  const keys = payloadKeys[frame.event]
  if (!Array.isArray(keys) || Object.keys(e).some(k => k !== 'type' && k !== 'seq' && !keys.includes(k))) throw new ProtocolError('Unknown event fields')
  let valid = false
  if (channel === 'workspace') {
    valid = e.type === 'workspace' && Array.isArray(e.changed) &&
      e.changed.every(oneOf('matters versions profiles reflections experiments'))
  } else switch (e.type) {
    case 'snapshot': case 'patch': {
      const snapshot = e.type === 'snapshot'
      const data = snapshot ? e.matter : e.set
      const schema = snapshot ? snapshotFields : fields
      valid = isRecord(data) && (!snapshot || (data.id === matterId && data.seq === e.seq && required.every(k => k in data))) &&
        ((!('topic' in data) && !('topicRevision' in data)) || ('topic' in data && 'known' in data && 'topicRevision' in data)) &&
        Object.entries(data).every(([k,v]) => Object.hasOwn(schema, k) && ((!snapshot && v === null) ? PATCH_NULLABLE.has(k) : schema[k](v)))
      break
    }
    case 'gone': valid = true; break
    case 'message': valid = message(e.message); break
    case 'node': valid = clue(e.node); break
    case 'text': valid = string(e.message) && integer(e.offset) && string(e.chunk); break
  }
  if (!valid) throw new ProtocolError('Invalid ' + channel + ' payload')
  return e as unknown as Event
}

type Cursor = { applied?: number; failures: number; protocols: number; renewals: number }
type Close = 'protocol' | 'error' | 'eof' | 'idle' | 'auth' | 'generation'
const initial = (applied?: number): Cursor => ({ applied, failures: 0, protocols: 0, renewals: 0 })
function transition(state: Cursor, close: Close, applied: number | undefined, progress: boolean, connected: boolean): Cursor {
  if (close === 'generation') return { ...initial(), renewals: state.renewals }
  return {
    applied: close === 'protocol' ? undefined : applied,
    failures: close !== 'protocol' && progress ? 0 : state.failures + 1,
    protocols: close === 'protocol' ? state.protocols + 1 : close === 'eof' || close === 'idle' ? 0 : state.protocols,
    renewals: close === 'auth' ? state.renewals + 1 : connected ? 0 : state.renewals,
  }
}

// All tabs share the HttpOnly cookie. Fence a possible replacement before sending POST /session.
// Browser tests and the server transport use the same check at every delivery boundary.
const sessionKey = 'prismagent.session-generation'
const memoryEpochs = new WeakMap<NonNullable<RemoteOptions['fetch']>, string>()
const startupBackoffs = [1000, 2000, 4000, 8000]
const startupBudgetMs = 60_000

function combineSignals(sources: AbortSignal[]) {
  if (typeof AbortSignal.any === 'function') {
    return { signal: AbortSignal.any(sources), dispose: () => {} }
  }
  const controller = new AbortController()
  const abort: EventListener = event => controller.abort((event.currentTarget as AbortSignal).reason)
  const aborted = sources.find(signal => signal.aborted)
  if (aborted) controller.abort(aborted.reason)
  else for (const signal of sources) signal.addEventListener('abort', abort, { signal: controller.signal })
  return {
    signal: controller.signal,
    dispose: () => { for (const signal of sources) signal.removeEventListener('abort', abort) },
  }
}

export function createRemoteClient(options: RemoteOptions = {}) {
  const fetcher = options.fetch ?? fetch
  const base = options.base ?? '/api'
  const retries = options.commandRetries ?? 3
  const maxRenewals = options.maxAuthRenewals ?? 3
  const requestTimeoutMs = options.requestTimeoutMs ?? 20_000
  const id = options.newRequestId ?? uuidv7
  const now = options.now ?? (() => performance.now())
  const backoff = options.backoff ?? defaultBackoff
  const schedule = options.schedule ?? ((ms, fire) => { const timer = setTimeout(fire, ms); return () => clearTimeout(timer) })
  const always = new AbortController().signal
  const sleep = options.sleep ?? ((ms: number, signal = always) => new Promise<void>(resolve => {
    const done = () => { cancel(); signal.removeEventListener('abort', done); resolve() }
    const cancel = schedule(ms, done)
    if (signal.aborted) done()
    else signal.addEventListener('abort', done, { once: true })
  }))
  const wait = (ms: number, signal = always) => guard(sleep(Math.max(1, Math.min(10_000, ms)), signal), signal)
  const visible = options.whenVisible ?? browserWhenVisible
  const operations = new EventTarget()
  let op = 0
  const nudge = () => { op++; operations.dispatchEvent(new Event('operation')) }
  const resume = options.whenResumed ?? ((signal: AbortSignal) => new Promise<void>(resolve => {
    const done = () => {
      signal.removeEventListener('abort', done)
      operations.removeEventListener('operation', done)
      globalThis.document?.removeEventListener('visibilitychange', show)
      resolve()
    }
    const show = () => { if (document.visibilityState === 'visible') done() }
    operations.addEventListener('operation', done)
    globalThis.document?.addEventListener('visibilitychange', show)
    signal.addEventListener('abort', done, { once: true })
    if (signal.aborted) done()
  }))

  function deadline(parent: AbortSignal, ms: number) {
    const ctl = new AbortController()
    const clear = schedule(ms, () => ctl.abort(new TypeError('network timeout')))
    const { signal } = combineSignals([parent, ctl.signal])
    return { signal, clear, close: () => { clear(); ctl.abort() } }
  }
  async function responseData(res: Response, signal: AbortSignal, exporting = false) {
    let body
    try { body = await guard(res.json(), signal) } catch (error) {
      if (res.ok && !(error instanceof SyntaxError)) throw error
      // A platform error may return HTML or its body may never arrive. Use the known HTTP status.
    }
    if (!res.ok) {
      const error = body?.ok === false && typeof body.error?.message === 'string' && typeof body.error.code === 'string'
        ? body.error : { code: 'HTTP_ERROR', message: 'HTTP ' + res.status }
      throw new ApiError(res.status, error, body?.traceId)
    }
    if (exporting) {
      if (body?.format !== 'PrismAgent.export' || body.schemaVersion !== 1) throw new Error('服务端导出格式无效。')
      return body
    }
    if (body?.ok !== true || !isRecord(body.data)) throw new ProtocolError('Invalid success envelope')
    return body.data
  }
  async function json(path: string, init: RequestInit, parent: AbortSignal) {
    parent.throwIfAborted()
    const timed = deadline(parent, requestTimeoutMs)
    try {
      const res = await guard(fetcher(base + path, { ...init, credentials: 'same-origin', signal: timed.signal }), timed.signal)
      return await responseData(res, timed.signal, path === '/me/export')
    } finally { timed.close() }
  }

  const browser = typeof window !== 'undefined'
  const marker = () => browser ? window.localStorage.getItem(sessionKey) : memoryEpochs.get(fetcher)
  const mark = (value: string) => {
    if (browser) window.localStorage.setItem(sessionKey, value)
    else memoryEpochs.set(fetcher, value)
  }
  let generation = ''
  let active = false
  let epoch = new AbortController()
  const invalidate = () => { active = false; epoch.abort() }
  const current = (gen: string | undefined) => active && gen === generation && gen === marker()
  function adopt(stamp: string) {
    epoch.abort()
    epoch = new AbortController()
    generation = stamp
    active = true
    return stamp
  }
  let sessionCount = 0
  type Pending = { ctl: AbortController; promise: Promise<string>; users: number }
  let pending: Pending | undefined
  async function session(signal = always): Promise<string> {
    signal.throwIfAborted()
    const stamp = marker()
    if (active && stamp && !stamp.startsWith('pending:')) return stamp === generation ? generation : adopt(stamp)
    if (!pending) {
      const ctl = new AbortController()
      sessionCount++
      const timed = deadline(ctl.signal, options.sessionTimeoutMs ?? 20_000)
      const renew = async () => {
        const next = crypto.randomUUID()
        mark('pending:' + next)
        const response = await guard(fetcher(base + '/session', {method:'POST', credentials:'same-origin', signal:timed.signal}), timed.signal)
        await responseData(response, timed.signal)
        timed.signal.throwIfAborted()
        mark(next)
        return adopt(next)
      }
      // Serialize Set-Cookie responses across tabs. A tab that closes releases its browser lock.
      const promise = (browser ? navigator.locks.request(sessionKey, { signal:timed.signal }, renew) : renew())
        .finally(() => { timed.close(); if (pending?.ctl === ctl) pending = undefined })
      pending = { ctl, promise, users: 0 }
    }
    const job = pending
    job.users++
    try { return await guard(job.promise, signal) } finally {
      if (--job.users === 0 && pending === job) { pending = undefined; job.ctl.abort() }
    }
  }

  type Startup = { signal: AbortSignal; onRetry: () => void }
  async function retryStartup<T>(run: () => Promise<T>, startup: Startup, signal = startup.signal): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted()
      try { return await run() } catch (error) {
        signal.throwIfAborted()
        if (!isStartupNetworkError(error) || attempt >= startupBackoffs.length) throw error
      }
      startup.onRetry()
      await wait(startupBackoffs[attempt], signal)
    }
  }

  type Write = { requestId: string; command?: unknown; expectedRevision?: number; matterId?: string }
  async function request<T>(path: string, write?: Write, bound?: string, startup?: Startup) {
    const init = write ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(write) } : {}
    let sent: string | undefined
    let renewals = 0
    const unknown = () => new WriteOutcomeUnknownError(write!.requestId)
    for (let attempt = 0; ; attempt++) {
      let gen: string
      try { gen = startup ? await retryStartup(() => session(startup.signal), startup) : await session() } catch (error) {
        if (sent !== undefined) throw unknown()
        if (!write || !retryable(error) || attempt >= retries) throw error
        await wait(backoff(attempt))
        continue
      }
      if (bound !== undefined && bound !== gen) throw new ReadGenerationError()
      if (sent !== undefined && sent !== gen) throw unknown()
      const signal = epoch.signal
      const scope = startup && combineSignals([signal, startup.signal])
      let failure
      try {
        const load = () => {
          if (!current(gen)) throw new ReadGenerationError()
          if (write) sent = gen
          return json(path, init, scope ? scope.signal : signal)
        }
        const data = startup && scope ? await retryStartup(load, startup, scope.signal) : await load()
        if (!current(gen)) throw new ReadGenerationError()
        signal.throwIfAborted()
        startup?.signal.throwIfAborted()
        return { data: data as T, generation: gen, requestId: write?.requestId }
      } catch (error) { failure = error } finally { scope?.dispose() }
      startup?.signal.throwIfAborted()
      if (signal.aborted || !current(gen)) {
        if (sent !== undefined) throw unknown()
        throw new ReadGenerationError()
      }
      if (failure instanceof ApiError && failure.status === 401) {
        invalidate()
        if (write) throw unknown()
        if (++renewals > maxRenewals) throw failure
      } else {
        if (write && failure instanceof ApiError && ([400, 409].includes(failure.status) || failure.status===422 && (failure.code==='RULE_VIOLATION' || failure.details?.reason==='personal_api_required'))) throw failure
        if (!write || !retryable(failure) || attempt >= retries) {
          if (write) throw unknown()
          throw failure
        }
      }
      const retryAfter = failure instanceof ApiError ? failure.details?.retryAfterMs : undefined
      try { await wait(number(retryAfter) ? retryAfter! : backoff(attempt), active ? signal : startup?.signal ?? always) }
      catch (error) { if (write) throw unknown(); throw error }
    }
  }
  async function sendWithReceipt(command: CommandEnvelope['command'], matterId: string | null, revision?: number) {
    if (!Object.hasOwn(COMMAND_DISPOSITION, command.type)) {
      throw new ApiError(400, {code:'INVALID_ARGUMENT',message:'未知命令。',details:{reason:'unknown_command'}})
    }
    const disposition = COMMAND_DISPOSITION[command.type]
    if (disposition.reject) {
      throw new ApiError(422, {code:'RULE_VIOLATION',message:'本机操作',details:{reason:disposition.reject}})
    }
    const visitor = disposition.channel === 'V'
    if (disposition.channel === null || (!visitor && !matterId)) {
      throw new ApiError(400, {code:'INVALID_ARGUMENT',message:'旧命令或缺少事项 ID'})
    }
    const needsRevision = requiresRevision(command)
    const validRevision = command.type === 'editClaim' ? positiveInteger : integer
    if (needsRevision && !validRevision(revision)) {
      throw new ApiError(400, { code: 'INVALID_ARGUMENT', message: '缺少所编辑对象的修订号，请刷新后重试。' })
    }
    nudge()
    const path = visitor ? '/commands' : '/matters/' + encodeURIComponent(matterId!) + '/commands'
    let bound: string | undefined
    for (;;) {
      try {
        const receipt = await request<CommandData>(path, { requestId: id(), command, expectedRevision: needsRevision ? revision : undefined, matterId: matterId ?? undefined }, bound)
        if (command.type === 'deleteDraft' && 'deleted' in receipt.data && receipt.data.deleted === true) forgetRecall(command.id)
        if (command.type === 'profileClear' && 'cleared' in receipt.data && receipt.data.cleared === true) forgetRecall()
        return receipt
      } catch (error) {
        if (!needsRevision || !(error instanceof ApiError) || error.status !== 409 || error.code !== 'REVISION_CONFLICT' || !options.onRevisionConflict || bound !== undefined) throw error
        bound = generation
        const confirmed = await options.onRevisionConflict({ command, matterId, currentRevision: error.details?.currentRevision })
        if (!validRevision(confirmed)) throw error
        revision = confirmed
      }
    }
  }
  async function execute(command: Command, matterId: string | null, expectedRevision?: number): Promise<Reply<Workspace>> {
    const receipt = await sendWithReceipt(command, matterId, expectedRevision)
    for (let attempt = 0; ; attempt++) {
      try {
        const view = await request<View>('/workspace', undefined, receipt.generation)
        if (!current(receipt.generation)) throw new ReadGenerationError()
        return { state: view.data.state, ...(receipt.data.seq !== undefined ? {seq:receipt.data.seq} : {}), created: receipt.data.created, message: receipt.data.notice }
      } catch (error) {
        if (!current(receipt.generation) || error instanceof ReadGenerationError) throw new WriteOutcomeUnknownError(receipt.requestId!)
        if (!retryable(error) || attempt >= retries) {
          throw new ReadAfterWriteError(receipt.data, error)
        }
        await wait(backoff(attempt))
      }
    }
  }

  type Refresh = (signal: AbortSignal, gen: string) => Promise<void>
  async function* stream(channel: Channel, matterId: string | undefined, since: number | undefined,
    signal: AbortSignal, refresh?: Refresh, onConnection?: (state: MatterConnection) => void): AsyncGenerator<Event> {
    const path = matterId !== undefined ? '/matters/' + encodeURIComponent(matterId) + '/events' : '/workspace/events'
    let state = initial(since)
    let lastGen: string | undefined
    let delay = 0
    let idleOp: number | undefined
    const stopped = (kind: StopReason['kind'], cause?: unknown) => {
      const reason = { kind, cause, matterId }
      if (options.onStop) options.onStop(reason, channel)
      else globalThis.window?.dispatchEvent(new CustomEvent('prism:subscription-stop', { detail: { channel, ...reason } }))
    }
    while (!signal.aborted) {
      let scope = signal
      let combined: ReturnType<typeof combineSignals> | undefined
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
      let conn: ReturnType<typeof deadline> | undefined
      let close: Close = 'error'
      let applied = state.applied
      let progress = false
      let connected = false
      let gone: number | undefined
      let fatal: unknown
      try {
        if (current(lastGen)) {
          combined = combineSignals([signal, epoch.signal])
          scope = combined.signal
        }
        if (delay) await wait(delay, scope)
        if (idleOp === op && current(lastGen)) await guard(resume(scope), scope)
        idleOp = undefined
        await guard(visible(scope), scope)
        const gen = await session(scope)
        signal.throwIfAborted()
        if (!current(gen)) { close = 'generation' }
        else {
          if (lastGen !== undefined && lastGen !== gen) { applied = undefined; state = { ...initial(), renewals: state.renewals } }
          lastGen = gen
          combined?.dispose()
          combined = combineSignals([signal, epoch.signal])
          scope = combined.signal
          const headers: Record<string,string> = { accept: 'text/event-stream' }
          if (applied !== undefined) headers['last-event-id'] = String(applied)
          const url = base + path + (applied === undefined ? '' : '?since=' + applied)
          conn = deadline(scope, options.connectTimeoutMs ?? 30_000)
          conn.signal.throwIfAborted()
          const res = await guard(fetcher(url, { headers, method: 'GET', credentials: 'same-origin', signal: conn.signal }), conn.signal)
          if (res.status === 404) {
            void res.body?.cancel().catch(() => {})
            gone = applied === undefined ? 0 : applied + 1
          } else {
            if (!res.ok) await responseData(res, conn.signal)
            if (!res.body || res.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'text/event-stream') {
              void res.body?.cancel().catch(() => {})
              throw new TypeError('Expected SSE')
            }
            conn.clear()
            connected = true
            onConnection?.('connected')
            reader = res.body.getReader()
            const parser = new SseParser()
            let first = true
            let activity = now()
            let lastOp = op
            if (refresh && applied === undefined) await refresh(scope, gen)
            for (;;) {
              const timed = deadline(scope, options.streamReadTimeoutMs ?? 60_000)
              let chunk
              try { chunk = await guard(reader.read(), timed.signal) } finally { timed.close() }
              if (chunk.done) {
                const threshold = (options.idleCloseMs ?? 300_000) - (options.idleCloseToleranceMs ?? 10_000)
                close = now() - activity >= threshold ? 'idle' : 'eof'
                if (close === 'idle') idleOp = lastOp
                break
              }
              for (const frame of parser.push(chunk.value)) {
                if (!current(gen)) throw new ReadGenerationError()
                scope.throwIfAborted()
                const event = parseEvent(frame, channel, matterId)
                if (event.type==='thinking') {
                  globalThis.window?.dispatchEvent(new CustomEvent('prism:thinking',{detail:{matterId,event}}))
                  continue
                }
                const snapshot = event.type === 'snapshot'
                if (gone !== undefined || (snapshot ? !first && event.seq <= applied! :
                  applied === undefined ? channel === 'matter' : event.seq !== applied + 1)) throw new ProtocolError('Invalid event order')
                first = false
                if (event.type === 'gone') { gone = event.seq; continue }
                if (refresh) await refresh(scope, gen)
                else yield event
                scope.throwIfAborted()
                applied = event.seq
                progress = true
                activity = now()
                lastOp = op
              }
            }
          }
        }
      } catch (error) {
        gone = undefined
        if (error instanceof ReadGenerationError) close = 'generation'
        else if (error instanceof ProtocolError) close = 'protocol'
        else if (error instanceof ApiError && error.status === 401) {
          close = 'auth'
        } else if (!retryable(error)) fatal = error
      } finally {
        conn?.close()
        combined?.dispose()
        if (reader) { void reader.cancel().catch(() => {}); reader.releaseLock() }
      }
      if (signal.aborted) return
      if (scope.aborted || close === 'generation' || (active && lastGen !== undefined && !current(lastGen))) {
        close = 'generation'
        lastGen = undefined
        gone = undefined
        fatal = undefined
      }
      if (gone !== undefined) {
        stopped('gone')
        if (!signal.aborted && channel === 'matter' && matterId) {
          forgetRecall(matterId)
          yield { type: 'gone', seq: gone }
        }
        return
      }
      state = transition(state, close, applied, progress, connected)
      if (close === 'auth' && lastGen === generation) invalidate()
      if (state.protocols >= 5 || state.renewals > maxRenewals || fatal) {
        const kind = state.protocols >= 5 ? 'protocol' : fatal ? 'fatal' : 'auth'
        const reason = fatal ?? (kind === 'auth' ? new ApiError(401, { code: 'UNAUTHENTICATED', message: '会话续期耗尽' })
          : new ProtocolError('连续五次协议错误'))
        stopped(kind, reason)
        throw reason
      }
      delay = close === 'idle' || close === 'generation' ? 0 : Math.max(1, backoff(Math.max(0, state.failures - 1)))
      if (close !== 'idle') onConnection?.('reconnecting')
    }
  }
  async function read(startup?: Startup) {
    nudge()
    const view = await request<View>('/workspace', undefined, undefined, startup)
    if (!current(view.generation)) throw new ReadGenerationError()
    return view.data
  }
  const client = {
    read: () => read(),
    async openWorkspace(onRetry?: (attempt: number) => void, signal = always) {
      const timed = deadline(signal, startupBudgetMs)
      let attempt = 0
      try {
        // 只比对打开前已缓存的事项，避免删到另一标签页刚创建、未进本次快照的事项。
        const existing = localRecallIds()
        const view = await read({ signal: timed.signal, onRetry: () => onRetry?.(++attempt) })
        if (existing.size && Array.isArray(view.state?.matters)) {
          const active = new Set(view.state.matters.map(m => m.id))
          for (const id of existing) if (!active.has(id)) forgetRecall(id)
        }
        return view
      } finally { timed.close() }
    },
    execute,
    async send(command: CommandEnvelope['command'], matterId: string | null, revision?: number) {
      const result = await sendWithReceipt(command, matterId, revision)
      if (!current(result.generation)) throw new WriteOutcomeUnknownError(result.requestId!)
      return result.data
    },
    watch(matterId: string, since: number | undefined, signal: AbortSignal, onConnection?: (state: MatterConnection) => void) {
      return stream('matter', matterId, since, signal, undefined, onConnection) as AsyncIterable<OnlineMatterEvent>
    },
    subscribe(listener: () => void | Promise<void>) {
      const ctl = new AbortController()
      const refresh: Refresh = async (signal, gen) => {
        for (let attempt = 0; ; attempt++) {
          signal.throwIfAborted()
          if (!current(gen)) throw new ReadGenerationError()
          try { await guard(Promise.resolve(listener()), signal); return } catch { signal.throwIfAborted() }
          await wait(backoff(attempt), signal)
        }
      }
      void stream('workspace', undefined, undefined, ctl.signal, refresh).next().catch(() => {})
      const resetDeletedWorkspace = (event: StorageEvent) => {
        if (event.key === deletedWorkspaceKey) window.location.reload()
      }
      if (browser) window.addEventListener('storage', resetDeletedWorkspace)
      return () => {
        ctl.abort()
        if (browser) window.removeEventListener('storage', resetDeletedWorkspace)
      }
    },
    async changeExplanation(version: string, target: string, matterId: string | null,
      signature: string, action: ChangeExplanationAction) {
      nudge()
      const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(signature))
      const command = { ...action, target: target === 'current' ? 'matter' : target, matterId,
        signature: Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('') }
      const commandId = id()
      const receipt = await request<ChangeExplanation>('/versions/' + encodeURIComponent(version) + '/explanations', { requestId: commandId, command })
      if (!current(receipt.generation)) throw new WriteOutcomeUnknownError(commandId)
      return receipt.data
    },
    async exportWorkspace() {
      const result = await request<Record<string, unknown>>('/me/export', undefined, generation || undefined)
      if (!current(result.generation)) throw new ReadGenerationError()
      return result.data
    },
    async clearOnlineWorkspace() {
      const result = await request<{cleared: boolean}>('/commands', {
        requestId: id(), command: {type: 'profileClear'},
      }, generation || undefined)
      if (!result.data.cleared) throw new Error('未收到服务端的删除确认。')
      forgetRecall()
      invalidate()
      if (browser) window.localStorage.setItem(deletedWorkspaceKey, result.requestId!)
    },
    async modelSettings(change?:import('./modelSettings').ModelChange, generation?:string) {
      const result=await request<import('./modelSettings').ModelStatus>('/me/model-settings',change,generation)
      return {...result.data,generation:result.generation}
    },
    get sessionCount() { return sessionCount },
  } satisfies OnlinePrismClient & { send(c: CommandEnvelope['command'], m: string | null, r?: number): Promise<CommandData>; sessionCount: number }
  return client
}
