import type { Answer, Citation, Snapshot } from './types'
import type { Progress } from './ports'

const base = '/api/p1'
export const identifier = /^[A-Za-z0-9_-]{1,64}$/
export function matterUrl(id: string) {
  if (!identifier.test(id)) throw new ApiError(400, 'invalid_id')
  return base + '/matters/' + id
}
export class ApiError extends Error {
  status: number
  code: string
  constructor(status: number, code: string, seconds = 0) {
    const messages: Record<number, string> = {
      400: '请检查输入后再试。', 401: '会话已过期，请重新打开页面。', 403: '这项操作需要授权。',
      404: '内容已不可用。', 409: '内容有更新，请核对后再提交。', 429: seconds > 0 ? `请在 ${seconds} 秒后再试。` : '操作过快，请稍后再试。',
      503: code === 'read_only' ? '当前仅供查看。' : '此功能暂时不可用。',
    }
    super(messages[status] ?? '暂时无法连接服务，请稍后刷新核对。')
    this.status = status
    this.code = code
  }
}
export async function request<T>(url: string, signal: AbortSignal, init: RequestInit = {}): Promise<T> {
  if (!/^\/api\/p1\/[\w-]+(?:\/[\w-]+)*(?:\?[^#]*)?$/.test(url)) throw new ApiError(400, 'invalid_path')
  const response = await fetch(url, { ...init, signal, credentials: 'same-origin', cache: 'no-store', redirect: 'error' })
    .catch(() => { throw new ApiError(0, 'network') })
  if (!response.ok) {
    const error = await response.json().catch(() => null)
    throw new ApiError(response.status, error?.error, Number(response.headers.get('Retry-After')))
  }
  if (response.status === 204) return undefined as T
  return response.json().catch(() => { throw new ApiError(0, 'network') })
}
export async function startSession(invite?: string) {
  await request<void>(base + '/session', AbortSignal.timeout(15_000), {
    method: 'POST', headers: invite ? { 'X-Prism-Invite': invite } : {},
  })
}

export function blank(matterId: string): Snapshot {
  return { matterId, topic: 1, version: 0, messages: [], answers: [], activeTask: null, tasks: [],
    features: { memory: false, retrieval: false, taskMode: false },
    memories: [], consentVersion: 0, rights: { excerpt: false, retain: false, recommend: false, cite: false, crossDomain: false },
    materials: [], boundaries: [] }
}

/** 引用只有在来源仍有效、范围和逐字内容都一致时才可高亮。 */
export function citedMessage(view: Snapshot, cite: Citation) {
  const { start, end, quote } = cite
  if (cite.allowed !== true || cite.local === false || !(cite.kind === 'message' || cite.kind === 'memory' && cite.local)) return
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start >= end || /[\uD800-\uDFFF]/u.test(quote)) return
  const message = view.messages.find(m => m.id === cite.messageId && m.version === cite.version)
  if (message && end <= message.text.length && message.text.slice(start, end) === quote) return message
}

export const terminal = /^(reply|task_(paused|done|partial|migration_required|cancelled|stale)|decision_result)$/
/** 每轮只消费同一运行的增量，已结束的预览不会被迟到片段复活。 */
export function advance(previous: Progress | undefined, event: Progress): Progress {
  if (previous && (previous.type === 'reset' || terminal.test(previous.type) || previous.runId && event.runId &&
    previous.runId !== event.runId || previous.requestId !== event.requestId)) return previous
  if (event.type === 'reset') return { type: 'reset', requestId: event.requestId }
  const displayed = previous?.type === 'answer_delta' ? String(previous.text) : ''
  if (event.type === 'answer_delta') return { ...event, text: displayed + (typeof event.text === 'string' ? event.text : '') }
  if (event.type === 'reply' && displayed) return { ...event, text: displayed }
  return event
}

/** 网络中断后，用户主动用同一编号重试不能悄悄换版本、内容或命令。 */
export function commandBody(view: Snapshot, kind: string, requestId: string, fields: Record<string, unknown>, saved?: string) {
  if (!identifier.test(requestId) || requestId.startsWith('__prism_')) throw new ApiError(400, 'invalid_request_id')
  const prior = saved && JSON.parse(saved)
  const body = JSON.stringify({ ...fields, kind, requestId, topic: prior?.topic ?? view.topic,
    expectedVersion: prior?.expectedVersion ?? view.version })
  if (saved && saved !== body) throw new ApiError(409, 'different_retry')
  return body
}

/** 终答可能只确认已显示的部分，或来自只在本轮可用的材料。只允许挂在同一版本的最后一条原话下。 */
export function transientAnswer(before: Snapshot, after: Snapshot, id: string, result: unknown) {
  const item = result as Answer
  const last = after.messages.at(-1)
  if (item?.requestId !== id || !['program', 'model'].includes(item.source) || !item.reply ||
    last?.id !== id || last.version !== 1 || after.version !== before.version + 1 || before.topic !== after.topic ||
    before.matterId !== after.matterId || after.answers.some(answer => answer.requestId === id)) return
  if (before.version && (before.consentVersion !== after.consentVersion ||
    JSON.stringify(before.features) !== JSON.stringify(after.features))) return
  if (!Array.isArray(item.citations) || !item.citations.every(c => {
    if (c.allowed !== true) return false
    if (c.kind === 'message') return !!citedMessage(after, c)
    if (c.kind === 'memory') return after.features.memory && (c.local === false
      ? before.rights.recommend && after.rights.recommend
      : after.memories.some(m => 'memory:' + m.id === c.ref && m.sourceId === c.messageId && m.sourceVersion === c.version))
    return c.kind === 'source' && after.features.retrieval &&
      (c.local === false || after.materials.some(m => m.id === c.messageId && m.version === c.version))
  })) return
  return item
}
