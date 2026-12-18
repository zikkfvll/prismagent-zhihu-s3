import { contentKind, type FirstContent, type Model, type ModelEvent, type ModelReceipt, type ModelRequest, type NativeCall, type StopReason } from '@prism/model'
export type PreviewEvent = { type: 'answer_delta', text: string } | { type: 'reset', reason?: 'security_abort' | 'cancelled' }

// 消费到流的末端或模型端口抛错。预览失败也不能提早退出，最后一帧可能还有 usage。
export async function collect(
  model: Model, request: ModelRequest, signal: AbortSignal,
  onText?: (text: string) => Promise<void>, first?: FirstContent,
  onToolDelta?: (e: Extract<ModelEvent, { type: 'tool_call_delta' }>) => Promise<void>,
) {
  const calls: NativeCall[] = []
  let receipt: ModelReceipt | null = null
  let stop: StopReason | undefined
  let error: unknown
  let previewError: unknown
  let text = ''
  let sawTool = false
  const arrived: FirstContent = kind => {
    if (!signal.aborted) first?.(kind)
    first = undefined
  }
  try {
    for await (const e of model.generate(request, signal, first && arrived)) {
      // 自定义模型可能只实现原有的两参数端口。
      const kind = contentKind(e)
      if (first && kind) arrived(kind)
      if (kind === 'tool') sawTool = true
      switch (e.type) {
        case 'usage': receipt = { usage: e.usage, providerRequestId: e.providerRequestId }; break
        case 'done': stop = e.stopReason; break
        case 'text_delta':
          text += e.text
          if (!signal.aborted && !previewError && onText) {
            try { await onText(e.text) } catch (e) { previewError = e }
          }
          break
        case 'tool_call': calls.push({ index: e.index, name: e.name, callId: e.callId, argsJson: e.argsJson }); break
        case 'tool_call_delta':
          if (!signal.aborted && !previewError && onToolDelta) {
            try { await onToolDelta(e) } catch (err) { previewError = err }
          }
          break
      }
    }
  } catch (e) { error = e }
  return { calls, receipt, stop, text, sawTool, error: error ?? previewError }
}
