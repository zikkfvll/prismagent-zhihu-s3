import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { chatLimits, hasInvalidQuote, nativeBody, splitToolMarkup, uniqueKeys } from '@prism/agent-core'
import { decodeCalls } from '@prism/contracts/actions/deepseek'
import { contentKind, rawFinishReason, type ContentKind, type ModelEvent, type ModelRequest, type NativeCall } from '@prism/model'
import type { Ledger } from './budget.ts'
import type { Sample } from './score.ts'

export function externalDir(path: string | undefined) {
  if (!path || !isAbsolute(path)) throw new Error('external_directory_required')
  const dir = realpathSync(path)
  const root = realpathSync(join(import.meta.dirname, '../../../..'))
  const rel = relative(root, dir)
  if (!isAbsolute(rel) && !rel.startsWith('..' + sep) && rel !== '..') throw new Error('external_directory_required')
  return dir
}
export function rawDirectory(dbPath: string) {
  const parent = externalDir(realpathSync(dirname(dbPath)))
  const path = join(parent, 'raw')
  if (!existsSync(path)) mkdirSync(path, { mode: 0o700 })
  if (externalDir(path) !== path) throw new Error('external_directory_required')
  return path
}

export interface RawCall {
  id: string
  label: string
  text: string
  tools: (NativeCall & { complete: boolean })[]
  finish_reason: string | null
  lane?: 'body' | 'side' | 'guard' | 'rewrite'
  firstMs: number | null
  firstKind?: ContentKind
  firstTextMs?: number
  effort?: ModelRequest['effort']
  elapsedMs: number
  toolsDisabled: boolean
  receipt: boolean
  status: number
}
const mask = (s: string) => s.replace(/(?:Bearer\s+|sk-)[A-Za-z0-9._~+/=-]{6,}|DEEPSEEK_API_KEY\s*=\s*[^\s"']+/gi, '[redacted]')
const digest = (data: string) => createHash('sha256').update(data).digest('hex')

// 只收公开的模型响应事件，不能序列化请求、响应头、异常对象、推理或环境。
export function capture(id: string, label: string, toolsDisabled: boolean, started: number, effort?: ModelRequest['effort'], lane?: RawCall['lane']) {
  const tools = new Map<number, RawCall['tools'][number]>()
  const data: RawCall = { id, label, text: '', tools: [], finish_reason: null, firstMs: null, elapsedMs: 0,
    toolsDisabled, effort, lane, receipt: false, status: 0 }
  function arrived(kind: ContentKind) {
    if (data.firstMs !== null) return
    data.firstMs = Date.now() - started
    data.firstKind = kind
  }
  function record(e: ModelEvent) {
    const kind = contentKind(e)
    if (kind) arrived(kind)
    switch (e.type) {
      case 'text_delta':
        if (e.text.trim()) data.firstTextMs ??= Date.now() - started
        data.text += e.text
        break
      case 'tool_call_delta': {
        const old = tools.get(e.index)
        tools.set(e.index, { index: e.index, callId: e.callId ?? old?.callId ?? '', name: e.name ?? old?.name ?? '',
          argsJson: (old?.argsJson ?? '') + e.argsDelta, complete: false })
        break
      }
      case 'tool_call': tools.set(e.index, { index: e.index, callId: e.callId, name: e.name,
        argsJson: e.argsJson, complete: true }); break
      case 'usage': data.receipt = true; break
      case 'done': data.finish_reason = rawFinishReason(e)
    }
  }
  function save(dir: string, status: number) {
    data.tools = [...tools.values()]
    data.elapsedMs = Date.now() - started
    data.status = status
    const bytes = JSON.stringify(data, (_, x) => typeof x === 'string' ? mask(x) : x, 2)
    writeFileSync(join(dir, id + '.json'), bytes, { mode: 0o600, flag: 'wx' })
    return digest(bytes)
  }
  return { record, save, arrived }
}

// 输出按账单逐笔回读。原文件缺失、被换掉或和标签不符时不能生成统计。
export function readRaw(book: Ledger, label: string) {
  const rows = book.db.prepare('SELECT id,rawHash FROM calls WHERE label=? ORDER BY rowid').all(label)
  return rows.map(r => {
    if (!book.raw || typeof r.id !== 'string' || !/^[a-f0-9-]{36}$/.test(r.id)) throw new Error('raw_missing')
    const file = join(book.raw, r.id + '.json')
    const bytes = readFileSync(file, 'utf8')
    if (digest(bytes) !== r.rawHash) throw new Error('raw_changed')
    const raw = JSON.parse(bytes) as RawCall
    if (raw.label !== label || raw.id !== r.id) throw new Error('raw_changed')
    return raw
  })
}

// 用新输出重放第八轮 B1 的结构要求。只说明此次输出在旧协议下会在哪一步被拒。
export function legacyReason(raw: RawCall, known?: ReadonlySet<string>) {
  if (raw.finish_reason !== 'tool_calls') return raw.text.trim() ? 'plain_text' : 'no_tool_finish'
  if (!raw.tools.length || raw.tools.some(c => !c.complete)) return 'incomplete_call'
  try {
    for (const c of raw.tools) uniqueKeys(c.argsJson)
    const actions = decodeCalls(raw.tools, 'chat')
    if (actions.some(c => !['propose', 'answer', 'ask_user'].includes(c.call.name))) return 'not_offered'
    const end = actions.at(-1)!.call
    if (end.name === 'answer' && known && end.args.cites.some(ref => !known.has(ref))) return 'citation_outside'
    return end.name === 'answer' || end.name === 'ask_user' ? 'would_pass' : 'missing_end'
  } catch (e) {
    const code = e instanceof Error ? e.message : ''
    return ['invalid_args_json', 'duplicate_argument', 'invalid_strict_args', 'invalid_batch_size',
      'terminal_not_last', 'unknown_tool', 'invalid_operations'].includes(code) ? code : 'malformed_call'
  }
}

function inspect(raw: RawCall, originals: string[]) {
  const reasons = new Set<string>()
  const clean = splitToolMarkup(raw.text, true)
  const bodies = [clean.text]
  if (clean.removed.length) reasons.add('tool_markup')
  if (raw.status) reasons.add('http')
  if (!raw.receipt) reasons.add('missing_receipt')
  if (raw.finish_reason === null) reasons.add('interrupted')
  if (raw.finish_reason === 'length') reasons.add('length')
  if (raw.finish_reason === 'content_filter') reasons.add('content_filter')
  if (raw.finish_reason === 'insufficient_system_resource') reasons.add('insufficient_system_resource')
  if (raw.finish_reason && !['stop', 'tool_calls', 'length', 'content_filter', 'insufficient_system_resource']
    .includes(raw.finish_reason)) reasons.add('other_finish')
  for (const c of raw.tools) {
    if (!c.complete) reasons.add('incomplete_call')
    if (raw.toolsDisabled) reasons.add('tool_in_direct')
    try {
      uniqueKeys(c.argsJson)
      const args = JSON.parse(c.argsJson)
      if (c.name === 'answer' || c.name === 'ask_user') bodies.push(nativeBody(c.name, args))
      else {
        decodeCalls([{ ...c, index: 0 }], 'chat')
        for (const op of args.ops ?? []) {
          if (op?.op === 'set_fact' || op?.op === 'mark') {
            if (!['limit', 'deadline', 'experience'].includes(op.slot) && !(op.op === 'mark' && op.slot === 'lean')) {
              reasons.add('invalid_slot')
            }
          }
          const quote = op?.from?.quote ?? op?.basis?.quote
          if (quote && !originals.some(s => s.includes(quote))) reasons.add('invalid_proposal_quote')
        }
      }
    } catch { reasons.add('malformed_tool') }
  }
  if (bodies.every(s => !s.trim()) && !raw.tools.length) reasons.add('empty')
  if (bodies.some(s => hasInvalidQuote(s, originals))) reasons.add('invalid_quote')
  return [...reasons]
}

export function rawAudit(book: Ledger, id: string, sample: Sample) {
  const users: string[] = []
  return sample.turns.map((t, i) => {
    users.push(t.user)
    const raw = readRaw(book, id + '/chat/' + t.n)
    const known = new Set([...Array.from({ length: 7 }, (_, i) => 'd' + (i + 1)),
      ...users.map((_, i) => 'm' + (i + 1))])
    const evidence = raw.map(c => ({ id: c.id, finish: c.finish_reason, ms: c.elapsedMs, reasons: inspect(c, users),
      oldB1: sample.arm === 'B1' && (!c.lane || c.lane === 'body') ? legacyReason(c, known) : undefined }))
    const reasons = new Set(evidence.flatMap(c => c.reasons))
    if (!raw.length) reasons.add('no_dispatch')
    if (t.codes.includes('duplicate_id')) reasons.add('duplicate_id')
    for (const cut of t.cuts ?? []) {
      if (cut.referenceIssue) reasons.add('unknown_reference_' + cut.referenceIssue)
      reasons.add(cut.reason)
    }
    // 主路、提取、审查可同时执行。只有主路解除首片计时，重叠区间不能相加。
    const body = raw.filter(c => !c.lane || c.lane === 'body')
    const first = t.delivery?.firstMs ?? body[0]?.firstMs
    if (t.ms >= chatLimits.totalMs || (first ?? t.ms) >= chatLimits.firstMs) reasons.add('late_stream')
    if (t.delivery?.disposition !== 'clean' && !reasons.size) reasons.add('manual_check')
    return { id, n: t.n, arm: sample.arm, disposition: t.delivery?.disposition, reasons: [...reasons], evidence }
  })
}
