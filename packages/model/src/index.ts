export interface ToolSpec {
  type: 'function'
  function: { name: string, description: string, parameters: Record<string, unknown>, strict: boolean }
}

export interface NativeCall {
  index: number
  callId: string
  name: string
  argsJson: string
}

export type ModelMessage =
  | { role: 'user', content: string }
  | { role: 'assistant', content: string, calls?: readonly NativeCall[] }
  | { role: 'tool', callId: string, content: string }

export type ToolChoice = 'auto' | 'none' | { type: 'function', function: { name: string } }
export interface ModelRequest {
  system: string
  messages: readonly ModelMessage[]
  tools: readonly ToolSpec[]
  toolChoice?: ToolChoice
  jsonObject?: boolean
  maxTokens: number
  effort: 'low' | 'high'
  timeoutMs: number
}

export interface Usage {
  inputMissTokens: number
  inputHitTokens: number
  outputTokens: number
}

export interface ModelReceipt {
  usage: Usage
  providerRequestId?: string
}

export type StopReason = 'stop' | 'length' | 'tool_calls' | 'content_filter' | 'insufficient_system_resource' | 'aborted' | 'unknown'
type Delta =
  | { type: 'text_delta', text: string }
  | { type: 'tool_call_delta', index: number, name?: string, callId?: string, argsDelta: string }
  | ({ type: 'tool_call' } & NativeCall)
export type ModelEvent =
  | Delta
  | ({ type: 'usage' } & ModelReceipt)
  | { type: 'done', stopReason: StopReason }

// 对业务仍只发布约定的停止枚举。核验器可在消费原事件时取回供应商新增的未识别值。
// 弱引用随本次事件释放，不把额外字符串写入通用事件、trace 或存档。
type DoneEvent = Extract<ModelEvent, { type: 'done' }>
const rawReasons = new WeakMap<DoneEvent, string>()
export function rawFinishReason(event: DoneEvent) {
  return rawReasons.get(event) ?? event.stopReason
}

export type ModelEventStream = AsyncIterable<ModelEvent>
// 只传首个非空片段的类型。正文仍走事件流，推理文字只保留在传输层。
export type ContentKind = 'thinking' | 'tool' | 'text'
export type FirstContent = (kind: ContentKind) => void
export function contentKind(e: ModelEvent): ContentKind | undefined {
  if (e.type === 'text_delta') return e.text.length ? 'text' : undefined
  if (e.type === 'tool_call' || e.type === 'tool_call_delta' && (e.name || e.callId || e.argsDelta)) return 'tool'
}

export interface Model {
  generate(req: ModelRequest, signal: AbortSignal, first?: FirstContent): ModelEventStream
  discardReasoning(): void
  fork?(thinking?: boolean): Model
  reasoningBytes?(req: ModelRequest): number
}

// 供应商适配器将一帧展平为零到多个片段。一个帧可同时携带用量和结束原因。
export interface Frame {
  sequence: number
  // 来自本次供应商响应头或帧元数据，不能用工具 callId 代替。
  providerRequestId?: string
  parts?: readonly Delta[]
  reasoning_content?: string
  usage?: Usage & { promptTokens?: number, totalTokens?: number }
  finish?: string
}

// 仅交给同一运行内的传输实现。在权限缩小/运行结束时清空，重启没有恢复入口。
export type StreamFactory = (
  req: ModelRequest, signal: AbortSignal, reasoningFor: (callId: string) => string | undefined,
) => AsyncIterable<Frame>

const MAX_BYTES = 1_048_576
const valid = (n: number) => Number.isSafeInteger(n) && n >= 0
const nonempty = (s: unknown): s is string => typeof s === 'string' && !!s.trim()

function readUsage(value: NonNullable<Frame['usage']>): Usage {
  if (!value || typeof value !== 'object') throw new Error('invalid_usage')
  const { inputMissTokens, inputHitTokens, outputTokens, promptTokens, totalTokens } = value
  const input = inputMissTokens + inputHitTokens
  const total = input + outputTokens
  if (Object.keys(value).some(k => !['inputMissTokens', 'inputHitTokens', 'outputTokens', 'promptTokens', 'totalTokens'].includes(k)) ||
    ![inputMissTokens, inputHitTokens, outputTokens, input, total].every(valid) ||
    (promptTokens !== undefined && input !== promptTokens) || (totalTokens !== undefined && total !== totalTokens)) {
    throw new Error('invalid_usage')
  }
  return { inputMissTokens, inputHitTokens, outputTokens }
}

function stop(value: string): StopReason {
  switch (value) {
    case 'stop':
    case 'tool_calls':
    case 'length':
    case 'content_filter':
    case 'insufficient_system_resource':
    case 'aborted': return value
    default: return 'unknown'
  }
}

function assembler() {
  const calls = new Map<number, NativeCall>()
  const closed = new Set<number>()
  const ids = new Map<string, number>()
  let size = 0

  function add(part: Delta): ModelEvent | undefined {
    size += Buffer.byteLength(JSON.stringify(part))
    if (size > MAX_BYTES) throw new Error('stream_too_large')
    if (part.type === 'text_delta' && typeof part.text === 'string') return { type: 'text_delta', text: part.text }
    if (part.type !== 'tool_call_delta' && part.type !== 'tool_call') throw new Error('invalid_frame')
    const { index, name, callId } = part
    if (!valid(index) || index > calls.size || closed.has(index)) throw new Error('invalid_index')
    const call = calls.get(index) ?? { index, name: '', callId: '', argsJson: '' }
    if (callId !== undefined) {
      if (!nonempty(callId) || (call.callId && callId !== call.callId) || (ids.has(callId) && ids.get(callId) !== index)) {
        throw new Error('invalid_call_id')
      }
      call.callId = callId
      ids.set(callId, index)
    }
    if (name !== undefined) {
      if (!nonempty(name) || (call.name && call.name !== name)) throw new Error('invalid_name')
      call.name = name
    }
    if (part.type === 'tool_call') {
      if (!nonempty(callId) || !nonempty(name) || typeof part.argsJson !== 'string' ||
        (calls.has(index) && call.argsJson !== part.argsJson)) throw new Error('invalid_call')
      call.argsJson = part.argsJson
      closed.add(index)
      calls.set(index, call)
      return
    }
    if (typeof part.argsDelta !== 'string') throw new Error('invalid_delta')
    call.argsJson += part.argsDelta
    calls.set(index, call)
    return {
      type: 'tool_call_delta', index, ...(name !== undefined && { name }),
      ...(callId !== undefined && { callId }), argsDelta: part.argsDelta,
    }
  }

  function complete() {
    const result = [...calls.values()]
    if (result.some(c => !c.name || !c.callId)) throw new Error('incomplete_call')
    return result
  }
  return { add, complete }
}

export function createModel(open: StreamFactory): Model {
  let generation = 0
  const memory = new Map<string, string>()

  return {
    discardReasoning() {
      generation++
      memory.clear()
    },
    fork: () => createModel(open),
    reasoningBytes(req) {
      // 只返回线上序列化增加的字节数，绝不把续传内容交给调用方。
      const prior = new Set(req.messages.flatMap(m => m.role === 'tool' ? [m.callId] : []))
      return req.messages.reduce((n, m) => {
        const id = m.role === 'assistant' && m.calls?.[0]?.callId
        const value = id && prior.has(id) && memory.get(id)
        return n + (value ? Buffer.byteLength(JSON.stringify({ reasoning_content: value })) - 1 : 0)
      }, 0)
    },
    async *generate(req, signal, first) {
      if (!valid(req.timeoutMs) || req.timeoutMs > 2_147_483_647) throw new Error('invalid_timeout')
      const startGeneration = generation
      const deadline = performance.now() + req.timeoutMs
      const timeout = new AbortController()
      const timer = setTimeout(() => timeout.abort(), req.timeoutMs)
      const combined = AbortSignal.any([signal, timeout.signal])
      function check() {
        if (signal.aborted || startGeneration !== generation) throw new DOMException('model_aborted', 'AbortError')
        if (timeout.signal.aborted || performance.now() >= deadline) throw new DOMException('model_timeout', 'TimeoutError')
      }

      const stream = assembler()
      let sequence = 0
      let finish: StopReason | undefined, rawReason: string | undefined
      let reasoning = ''
      let providerRequestId: string | undefined
      let received: Usage | undefined
      const bill = (usage: Usage): ModelEvent => ({
        type: 'usage', usage: { ...usage },
        ...(providerRequestId !== undefined && { providerRequestId }),
      })
      let complete = false
      let usageSent = false
      const calls: NativeCall[] = []
      try {
        check()
        const prior = new Set(req.messages.flatMap(message => message.role === 'tool' ? [message.callId] : []))
        const frames = open(req, combined, id => prior.has(id) && generation === startGeneration ? memory.get(id) : undefined)
        for await (const frame of frames) {
          if (!frame || frame.sequence !== sequence++ || (frame.parts !== undefined && !Array.isArray(frame.parts))) {
            throw new Error('invalid_frame')
          }
          if (frame.providerRequestId !== undefined) {
            if (!nonempty(frame.providerRequestId)) throw new Error('invalid_provider_request_id')
            if (providerRequestId !== undefined && providerRequestId !== frame.providerRequestId) {
              throw new Error('conflicting_provider_request_id')
            }
            providerRequestId = frame.providerRequestId
          }
          if (frame.usage !== undefined) {
            const usage = readUsage(frame.usage)
            if (received && JSON.stringify(usage) !== JSON.stringify(received)) throw new Error('conflicting_usage')
            received = usage
          }
          check()
          if ((finish || complete) && (frame.parts?.length || frame.reasoning_content !== undefined)) throw new Error('late_delta')
          if (frame.reasoning_content !== undefined) {
            if (typeof frame.reasoning_content !== 'string') throw new Error('invalid_frame')
            reasoning += frame.reasoning_content
            if (Buffer.byteLength(reasoning) > MAX_BYTES) throw new Error('stream_too_large')
            if (first && frame.reasoning_content.length) { first('thinking'); first = undefined }
          }
          for (const part of frame.parts ?? []) {
            const event = stream.add(part)
            if (first) {
              const kind = contentKind(part)
              if (kind) { first(kind); first = undefined }
            }
            if (event) yield event
            check()
          }
          if (frame.finish !== undefined) {
            if (!nonempty(frame.finish) || finish) throw new Error('invalid_finish')
            finish = stop(frame.finish)
            if (finish !== frame.finish) rawReason = frame.finish
          }
          if (received && !usageSent) {
            calls.push(...stream.complete())
            complete = true
            for (const call of calls) {
              yield { type: 'tool_call', ...call }
              check()
            }
            usageSent = true
            yield bill(received)
            check()
          }
        }
        check()
        if (!finish) throw new Error('stream_interrupted')
        if (!complete) {
          calls.push(...stream.complete())
          for (const call of calls) {
            yield { type: 'tool_call', ...call }
            check()
          }
        }
        if (reasoning && finish === 'tool_calls') {
          for (const call of calls) memory.set(call.callId, reasoning)
        }
        const done: DoneEvent = { type: 'done', stopReason: finish }
        if (rawReason) rawReasons.set(done, rawReason)
        yield done
      } catch (error) {
        // 包括末帧已经到达、调用方恰在读片段时取消的情况。
        if (received && !usageSent) yield bill(received)
        check()
        throw error
      } finally {
        clearTimeout(timer)
      }
    },
  }
}
