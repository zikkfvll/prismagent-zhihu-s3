import { createModel, type Frame, type Model, type ModelMessage, type ModelRequest, type StreamFactory } from './index.ts'

export const flash = 'deepseek-flash'
const endpoint = 'https://api.deepseek.com/beta/chat/completions'
type Lookup = Parameters<StreamFactory>[2]

function payload(req: ModelRequest, lookup: Lookup, thinking: boolean) {
  return JSON.stringify({
    model: flash, messages: [{ role: 'system', content: req.system }, ...req.messages.map(m => wire(m, lookup))],
    stream: true, stream_options: { include_usage: true }, max_tokens: req.maxTokens,
    thinking: { type: thinking ? 'enabled' : 'disabled' }, ...(thinking && { reasoning_effort: req.effort }),
    ...(req.jsonObject && !req.tools.length && { response_format: { type: 'json_object' } }),
    ...(req.tools.length ? { tools: req.tools, tool_choice: req.toolChoice ?? 'auto' } : { tool_choice: 'none' }),
  })
}

export function measureWire(req: ModelRequest, model?: Model, strictBytes = false) {
  const body = payload(req, () => undefined, true), extra = model?.reasoningBytes?.(req) ?? 0
  const ascii = body.replace(/[^\x00-\x7f]/g, '').length
  return extra + 128 + (strictBytes ? Buffer.byteLength(body)
    : ascii + Math.ceil((Buffer.byteLength(body) - ascii) * 0.55) + 8 * (req.messages.length + 1))
}

function wire(m: ModelMessage, lookup: Lookup) {
  if (m.role === 'tool') return { role: m.role, tool_call_id: m.callId, content: m.content }
  if (m.role === 'user' || !m.calls?.length) return { role: m.role, content: m.content }
  const reasoning_content = lookup(m.calls[0].callId)
  return {
    role: m.role, content: m.content, reasoning_content,
    tool_calls: m.calls.map(c => ({ id: c.callId, type: 'function', function: { name: c.name, arguments: c.argsJson } })),
  }
}

// 只支持一个 choice。空 choices 是独立计量帧，finish_reason 也可能与计量同帧。
interface Chunk {
  id?: string
  usage?: { prompt_tokens: number, completion_tokens: number, total_tokens?: number,
    prompt_cache_hit_tokens?: number, prompt_cache_miss_tokens?: number, prompt_tokens_details?: { cached_tokens?: number } }
  choices: { index: number, finish_reason?: string, delta?: {
    reasoning_content?: string, content?: string,
    tool_calls?: { index: number, id?: string, function?: { name?: string, arguments?: string } }[]
  } }[]
}

function parse(data: string, sequence: number, requestId?: string): Frame {
  let chunk: Chunk
  try { chunk = JSON.parse(data) } catch { throw new Error('invalid_frame') }
  if (!chunk || !Array.isArray(chunk.choices) || chunk.choices.length > 1 ||
    (chunk.choices.length && chunk.choices[0]?.index !== 0)) throw new Error('invalid_frame')
  const choice = chunk.choices[0]
  const d = choice?.delta
  const parts: NonNullable<Frame['parts']>[number][] = []
  if (d?.content != null && d.content !== '') parts.push({ type: 'text_delta', text: d.content })
  for (const c of d?.tool_calls ?? []) {
    parts.push({ type: 'tool_call_delta', index: c.index, name: c.function?.name ?? undefined,
      callId: c.id ?? undefined, argsDelta: c.function?.arguments ?? '' })
  }
  const frame: Frame = { sequence, providerRequestId: chunk.id ?? requestId, parts,
    reasoning_content: d?.reasoning_content ?? undefined, finish: choice?.finish_reason ?? undefined }
  const u = chunk.usage
  if (u) {
    const hit = u.prompt_cache_hit_tokens ?? u.prompt_tokens_details?.cached_tokens
    const miss = u.prompt_cache_miss_tokens
    if (!Number.isSafeInteger(u.prompt_tokens) || (hit == null && miss == null)) throw new Error('invalid_usage')
    frame.usage = { inputMissTokens: miss ?? u.prompt_tokens - hit!, inputHitTokens: hit ?? u.prompt_tokens - miss!,
      outputTokens: u.completion_tokens, promptTokens: u.prompt_tokens, totalTokens: u.total_tokens }
  }
  return frame
}

async function* events(response: Response) {
  if (!response.body) throw new Error('stream_interrupted')
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const reader = response.body.getReader()
  let buffer = '', data = '', sequence = 0
  const header = response.headers.get('x-request-id') ?? undefined
  let id: string | undefined
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) throw new Error('stream_interrupted')
      buffer += decoder.decode(value, { stream: true })
      let end: number
      while ((end = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, end).replace(/\r$/, '')
        buffer = buffer.slice(end + 1)
        if (line.startsWith('data:')) data += (data ? '\n' : '') + line.slice(5).replace(/^ /, '')
        if (data.length > 1_048_576) throw new Error('stream_too_large')
        if (line || !data) continue
        if (data.trim() === '[DONE]') return
        const frame = parse(data, sequence++, id)
        id = frame.providerRequestId
        if (frame.usage && !id) {
          if (!header?.trim()) throw new Error('invalid_provider_request_id')
          id = frame.providerRequestId = header
        }
        yield frame
        data = ''
      }
      if (buffer.length > 1_048_576) throw new Error('stream_too_large')
    }
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

export function deepSeekModel({ thinking = true, apiKey }: {thinking?:boolean, apiKey?:()=>Promise<string|undefined>} = {}): Model {
  const model = createModel(async function* (req, signal, lookup) {
    const key = (await apiKey?.())?.trim() || (apiKey ? '' : process.env.DEEPSEEK_API_KEY?.trim())
    if (!key) throw new Error('model_unavailable')
    const body = payload(req, lookup, thinking)
    let response: Response
    try {
      response = await fetch(endpoint, { method: 'POST', redirect: 'error', signal, body,
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key } })
    } catch {
      throw Object.assign(new Error('upstream_connection_failed'), { name: 'NetworkError' })
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      const retry = response.headers.get('retry-after')
      const ms = retry && /^\d+$/.test(retry) ? Number(retry) * 1000 : undefined
      throw Object.assign(new Error('upstream_http'), { status: response.status, retryAfterMs: ms })
    }
    yield* events(response)
  })
  return { ...model, fork: (enabled = thinking) => deepSeekModel({ thinking: enabled, apiKey }) }
}
