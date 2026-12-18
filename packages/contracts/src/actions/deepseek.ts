import { arr, compile, lit, obj, union, type Schema } from '@earendil-works/pi-schema'
import { next, parameters, parseBatch, permission, steps, text, type Mode, type ToolCall } from './index.ts'

export function chatEndTools(opts: { taskMode?: boolean, mode: 'ask' | 'stop' | 'independent', targetRef?: string, citeRefs: readonly string[] }) {
  const citeItem = opts.citeRefs.length ? { type: 'string', enum: [...opts.citeRefs] } : { type: 'string', pattern: '\\S' }
  const segments = { type: 'array', items: { type: 'object', properties: { cites: { type: 'array', items: citeItem }, text: { type: 'string', pattern: '\\S' } }, required: ['cites', 'text'], additionalProperties: false } }
  const fn = (name: string, description: string, properties: Record<string, unknown>) => ({
    type: 'function' as const, function: { name, strict: true as const, description, parameters: { type: 'object', properties, required: Object.keys(properties), additionalProperties: false } },
  })
  const links = strict(next)
  if (opts.taskMode === false) {
    const row = links.items as Schema
    const fields = row.properties as Record<string,Schema>
    fields.command = {...fields.command, enum:['open_lab','open_board']}
  }
  const answerSpec = fn('answer', '分段答复。每段先给 cites 再写 text，≤4 段每段≤300字；无后续入口 next 传 []。', { segments, next: links })
  const askSpec = fn('ask_user', '先分段陈述分析（segments，可空，≤4 段每段≤300字），再在 question 提出唯一自然问句。', {
    ...(opts.mode === 'ask' && opts.targetRef ? { target: { type: 'string', enum: [opts.targetRef] } } : {}),
    segments, question: { type: 'string', pattern: '\\S' },
  })
  return opts.mode === 'ask' ? [askSpec] : opts.mode === 'stop' ? [answerSpec] : [answerSpec, askSpec]
}

type Name = ToolCall['name']
const wire = {
  ...parameters,
  search_materials: obj({ query:text }),
  answer: obj({ cites: arr(text), text, next }),
  request_permission: obj({ request: permission }),
  plan: obj({ steps, change: union([obj({ kind: lit('initial') }), obj({ kind: lit('revision'), change_reason: text })]) }),
}

// 只转换本包使用的 schema 子集。将 op 内的单个可选字段展开为两个封闭分支。
// 供应商不支持的数组约束由 parseBatch 按领域合同二次检查。
function strict(schema: Schema): Schema {
  if (typeof schema.const === 'string') return { type: 'string', enum: [schema.const] }
  if (Array.isArray(schema.enum)) return { type: 'string', enum: schema.enum }
  if (Array.isArray(schema.anyOf)) {
    return { anyOf: schema.anyOf.flatMap(child => {
      const branch = strict(child)
      return Array.isArray(branch.anyOf) ? branch.anyOf : [branch]
    }) }
  }
  if (schema.type === 'object') {
    const entries = Object.entries(schema.properties as Record<string, Schema>)
    const optional = entries.filter(([key]) => !(schema.required as string[]).includes(key))
    const closed = (fields: typeof entries) => ({
      type: 'object', properties: Object.fromEntries(fields.map(([key, child]) => [key, strict(child)])),
      required: fields.map(([key]) => key), additionalProperties: false,
    })
    if (optional.length === 0) return closed(entries)
    if (optional.length !== 1) throw new Error('unsupported_optional_fields')
    return { anyOf: [closed(entries.filter(([key]) => key !== optional[0][0])), closed(entries)] }
  }
  if (schema.type === 'array') return { type: 'array', items: strict(schema.items as Schema) }
  if (schema.type === 'string' || schema.type === 'boolean') return schema
  throw new Error('unsupported_strict_schema')
}

const descriptions: Record<Name, string> = {
  answer: '对话答复。先列依据代号 cites，再写 text。没有后续入口时 next 传空数组。',
  ask_user: '只问一个当前可问的疑问，fills 给其代号。最多四个不重复选项，允许自由输入。',
  request_permission: '仅请求许可。request 按 purpose 选择唯一分支，不能代替用户授权。',
  propose: '提出一到八项操作。from 和 basis 只给本次的用户消息代号和连续原话。条件恰有两个不同值。',
  plan: '任务计划。初版用 initial，修改用 revision 并解释变动。',
  report: '任务结束。标明依据、核实程度和遗留疑问。',
  delegate: '提出调研意图，inputs 只使用本次给出的材料代号。',
  read_source: '读取一个当前许可的来源。ref 必须是本次代号。',
  search_materials: '在本轮授权的本地材料中按关键词查找，query 为 1 至 256 个字。仅结果中的 s 代号可作材料引用。',
  locate_quote: '在指定代号的原文里精确定位一段唯一的连续引文。',
}

export const deepSeekTools = (Object.keys(wire) as Name[]).map(name => ({
  type: 'function' as const,
  function: { name, strict: true as const, description: descriptions[name], parameters: strict(wire[name]) },
}))
const validators = new Map(deepSeekTools.map(tool => [tool.function.name, compile(tool.function.parameters)]))

export interface NativeCall {
  index: number
  callId: string
  name: string
  argsJson: string
}

function normalize({ name, argsJson }: NativeCall) {
  const validator = validators.get(name as Name)
  if (!validator) throw new Error('unknown_tool')
  let args: unknown
  try { args = JSON.parse(argsJson) } catch { throw new Error('invalid_args_json') }
  if (!validator.check(args)) throw new Error('invalid_strict_args')
  if (name === 'request_permission' && typeof args === 'object' && args && 'request' in args) {
    return { name, args: args.request }
  }
  if (name === 'plan' && typeof args === 'object' && args && 'steps' in args && 'change' in args) {
    const { steps, change } = args
    if (typeof change === 'object' && change && 'change_reason' in change) {
      return { name, args: { steps, change_reason: change.change_reason } }
    }
    return { name, args: { steps } }
  }
  if (name === 'answer' && typeof args === 'object' && args && 'next' in args && Array.isArray(args.next) && !args.next.length) {
    const { next: _, ...rest } = args
    return { name, args: rest }
  }
  return { name, args }
}

// checkActions 在流结束后使用。传输层无需导入这个模块。
export function decodeCalls(calls: readonly NativeCall[], mode: Mode) {
  if (!calls.length || calls.length > 4) throw new Error('invalid_batch_size')
  const ordered = [...calls].sort((a, b) => a.index - b.index)
  if (ordered.some((call, i) => call.index !== i || !call.callId.trim()) ||
    new Set(ordered.map(call => call.callId)).size !== ordered.length) throw new Error('invalid_calls')
  return parseBatch(ordered.map(normalize), mode).map((call, index) => ({ index, callId: ordered[index].callId, call }))
}
