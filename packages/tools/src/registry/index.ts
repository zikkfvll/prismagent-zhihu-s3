import {
  disposition, parseAction, parseRead, type Mode, type Quote, type ToolCall,
} from '@prism/contracts/actions'
import { deepSeekTools } from '@prism/contracts/actions/deepseek'

type Name = ToolCall['name']
export type Provider = { kind: 'local' } | { kind: 'mcp', server: string, tool: string }
export interface Registration {
  name: Name
  v: number
  provider: Provider
}

export function validateToolNames(names: readonly string[]) {
  if (new Set(names).size !== names.length || names.some(name => !/^[A-Za-z0-9_-]{1,64}$/.test(name))) {
    throw new Error('invalid_tool_name')
  }
}

// MCP 信息只用于服务端路由。登记不等于授权，也不会建立连接。
export function registerTools(entries: readonly Registration[]) {
  validateToolNames(entries.map(entry => entry.name))
  return entries.map(({ name, v, provider }) => {
    const spec = deepSeekTools.find(t => t.function.name === name)
    if (!spec || !Number.isSafeInteger(v) || v < 1) throw new Error('invalid_registration')
    if (provider.kind === 'mcp') {
      if (!provider.server.trim() || !isRead(name)) throw new Error('invalid_provider')
      validateToolNames([provider.tool])
    }
    return { name, v, provider: { ...provider }, spec: structuredClone(spec) }
  })
}

export const registry = registerTools(deepSeekTools.map(({ function: fn }) =>
  ({ name: fn.name, v: fn.name === 'search_materials' ? 3 : 2, provider: { kind: 'local' } })))

export interface SourceRef {
  readonly ref: string
  readonly kind: 'user_message' | 'source'
  readonly id: string
  readonly version: number
}

export interface ToolScope {
  readonly role: 'main' | 'expert'
  readonly mode: Mode
  readonly allowed: readonly Name[]
  readonly readable: readonly SourceRef[]
  readonly purpose: string
  readonly grantVersion: number
  readonly invocation: string
}

export interface ScopedReader {
  searchMaterials?(query:string): Promise<{ hits: { ref:string, kind:string, excerpt:string,
    start:number, end:number, score:number }[], rerank:'off' }>
  // 实现已绑定主体、事项、题目版本和用途。只读取获准的那一个版本。
  read(source: SourceRef): Promise<{ id: string, version: number, text: string } | null>
}

export function freezeRefs(scope: ToolScope) {
  const refs = scope.readable.map(({ ref, kind, id, version }) => Object.freeze({ ref, kind, id, version }))
  if (!scope.invocation.trim() || new Set(refs.map(r => r.ref)).size !== refs.length ||
    refs.some(r => !r.id.trim() || !r.ref.trim() || !Number.isSafeInteger(r.version) || r.version < 1)) {
    throw new Error('invalid_ref_table')
  }
  return Object.freeze({
    invocation: scope.invocation, purpose: scope.purpose, grantVersion: scope.grantVersion,
    role: scope.role, mode: scope.mode, readable: Object.freeze(refs),
  })
}

type Frozen = ReturnType<typeof freezeRefs>
export interface CallContext {
  frozen: Frozen
  current(): ToolScope
  reader: ScopedReader
}

function isRead(name: Name) {
  return name === 'read_source' || name === 'locate_quote' || name === 'search_materials'
}

function allowed(scope: ToolScope, name: Name) {
  if (name === 'search_materials' && (scope.mode !== 'chat' || scope.role !== 'main')) return false
  return (scope.role === 'main' || (scope.role === 'expert' && isRead(name))) &&
    disposition(name, scope.mode) !== 'denied' && scope.allowed.includes(name)
}

export function visibleTools(scope: ToolScope, entries = registry) {
  return entries.filter(entry => allowed(scope, entry.name)).map(entry => structuredClone(entry.spec))
}

function checkAccess(ctx: CallContext, name: Name) {
  const scope = ctx.current()
  const f = ctx.frozen
  if (scope.invocation !== f.invocation || scope.grantVersion !== f.grantVersion || scope.purpose !== f.purpose ||
    scope.role !== f.role || scope.mode !== f.mode || !allowed(scope, name)) throw new Error('tool_denied')
  return scope
}

function resolve(ctx: CallContext, name: Name, ref: string, kind?: SourceRef['kind']) {
  const scope = checkAccess(ctx, name)
  const original = ctx.frozen.readable.find(r => r.ref === ref)
  const current = scope.readable.filter(r => r.ref === ref)
  if (!original || current.length !== 1 || (kind && kind !== original.kind) ||
    current[0].id !== original.id || current[0].kind !== original.kind || current[0].version !== original.version) {
    throw new Error('source_unavailable')
  }
  return original
}

export function locateQuote(text: string, quote: string) {
  if (!quote.trim() || /[\uD800-\uDFFF]/u.test(quote)) throw new Error('quote_not_found')
  const start = text.indexOf(quote)
  const end = start + quote.length
  if (start < 0 || text.slice(start, end) !== quote) throw new Error('quote_not_found')
  // 从下一个 UTF-16 码元查第二处，不能漏掉 "aaa" 中的两个 "aa"。
  if (text.indexOf(quote, start + 1) >= 0) throw new Error('quote_ambiguous')
  return { start, end, quote }
}

async function readCurrent(ctx: CallContext, name: Name, ref: string, kind?: SourceRef['kind']) {
  const source = resolve(ctx, name, ref, kind)
  const row = await ctx.reader.read(source)
  resolve(ctx, name, ref, kind)
  if (!row || row.id !== source.id || row.version !== source.version) throw new Error('source_unavailable')
  return row
}

export async function requireRead(value: unknown, ctx: CallContext) {
  const call = parseRead(value)
  if (call.name === 'search_materials') {
    checkAccess(ctx, call.name)
    if (!ctx.reader.searchMaterials) throw new Error('tool_denied')
    const result = await ctx.reader.searchMaterials(call.args.query)
    checkAccess(ctx, call.name)
    return result
  }
  const row = await readCurrent(ctx, call.name, call.args.ref, call.name === 'read_source' ? 'source' : undefined)
  if (call.name === 'read_source') return { ref: call.args.ref, text: row.text }
  return { ref: call.args.ref, ...locateQuote(row.text, call.args.quote) }
}

// 返回服务器可存档的原话位置，保持与 op 序号对齐。不产生候选、不执行委派。
export async function requireAction(value: unknown, ctx: CallContext) {
  const call = parseAction(value)
  checkAccess(ctx, call.name)
  if (call.name === 'delegate') {
    for (const ref of call.args.inputs) resolve(ctx, call.name, ref, 'source')
  }
  if (call.name !== 'propose') return { call, quotes: [] }
  const inputs: (Quote | undefined)[] = call.args.ops.map(op => 'basis' in op ? op.basis : op.from)
  const quotes = []
  for (const input of inputs) {
    if (!input) {
      quotes.push(null)
      continue
    }
    const { id, version, text } = await readCurrent(ctx, 'propose', input.ref, 'user_message')
    quotes.push({ id, version, ...locateQuote(text, input.quote) })
  }
  checkAccess(ctx, 'propose')
  for (const input of inputs) if (input) resolve(ctx, 'propose', input.ref, 'user_message')
  return { call, quotes }
}
