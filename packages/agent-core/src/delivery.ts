import { uniqueKeys } from './check-actions.ts'
import type { Segment } from '@prism/contracts/actions'
import type { ContentKind } from '@prism/model'
import type { ChatChoice } from './chat-context.ts'
import type { UnboundReference } from './project.ts'

export type TextViolation = 'invalid_quote' | 'refused_topic' | 'stale_value'
export type Removal = TextViolation | 'off_topic' | 'invalid_citation' | 'invalid_tool' | 'unavailable_tool' |
  'duplicate_tool' | 'invalid_proposal' | 'truncated' | 'timeout' | 'budget' | 'empty' | 'missing_receipt' |
  'filtered' | 'transport' | 'tool_markup' | 'hidden_question' | 'guard_failed'
export interface DeliveryCut {
  call: number
  reason: Removal
  kind: 'body' | 'question' | 'marker' | 'operation' | 'tool' | 'citation'
  original: string
  detail?: string
  referenceIssue?: UnboundReference['issue']
}
export interface DeliveryStats {
  choice?: ChatChoice
  followed?: boolean
  afterFallback?: boolean
  standardQuestion?: boolean
  question?: string
  plannedAsk?: boolean
  cancelledAfterProjection?: boolean
  firstMs: number | null
  firstKind?: ContentKind
  firstVisibleMs?: number | null
  direct: boolean
  readSteps?: number // 只计已提交的读步，同步多工具仍为一步
  disposition: 'whole' | 'partial' | 'clean'
  reasons: Removal[]
  tier?: 'free' | 'guarded' | 'guarded_batch_fallback'
  citationMode?: 'structured' | 'unstructured_direct'
  retracted?: number
  replacedSegments?: { index: number, reason: Removal }[]
  sideMs?: number | null
  guardMs?: number
  hasOlderCorrection?: boolean
  hasOlderRefusal?: boolean
}

export function reasonFor(code: string): Removal {
  switch (code) {
    case 'timeout': case 'time': return 'timeout'
    case 'calls': case 'run': case 'user': case 'team': case 'actions': case 'input':
    case 'context_too_long': case 'price': case 'frozen': return 'budget'
    case 'content_filter': return 'filtered'
    case 'missing_receipt': case 'guard_failed': case 'invalid_tool': case 'unavailable_tool': return code
    case 'invalid_args_json': case 'duplicate_argument': return 'invalid_tool'
    case 'length': case 'stream_interrupted': return 'truncated'
    case 'invalid_output': case 'missing_end': return 'empty'
    default: return 'transport'
  }
}

// G5 唯一保留的确定性检查：归给用户的引号内文字须为本人某条消息的连续逐字子串，零领域词表。
const pairs: Record<string, string> = { '“': '”', '‘': '’', '「': '」', '『': '』', '"': '"', "'": "'" }
const endQuote = new Set(Object.values(pairs))
const apostrophe = (s: string, i: number) => s[i] === "'" && /[A-Za-z]/.test(s[i - 1] ?? '') && /[A-Za-z]/.test(s[i + 1] ?? '')

function attributed(before: string, after: string) {
  const left = before.slice(-64).replace(/[*_]/g, '').trimEnd().replace(/>\s*$/, '').trimEnd()
  const right = after.slice(0, 48).replace(/[*_]/g, '').trimStart()
  const clause = left.split(/[，,。！？；;\n]/).at(-1)!
  const hypo = /(?:不是|并非|没|没有|不用|不需要)(?:要|在)?(?:让|要求|请)(?:你|您).{0,8}(?:说|回答|问)|(?:你|您)(?:今后|以后|将来|未来|到时候|有一天).{0,8}(?:说|回答|问)(?!过|了)/.test(clause)
  const prop = hypo || /(?:建议|不妨|请|提醒)(?:你|您)|(?:你|您)(?:也|还|现在|到时|明天|今晚)?(?:可以|可|不妨|最好|应该|需要|要不要|准备|打算|记得|试着|直接|不如)/.test(clause)
  return !prop && /(?:你|您|用户|本人)[^，,。！？；;：“”「」\n]{0,16}?(?:说|提到|提及|写|讲|表示|回答|回复|问|谈到|强调|指出|告诉我|描述|称|原话|原文|原句|表述|用词|留言|发来|确认)(?:过|了|道|的是|的|是|为|如下|这句|一句|这么说){0,3}\s*[，,:：]?\s*$/.test(left) ||
    /(?:原话|原文|逐字引用|引用原句)(?:是|为|如下)?\s*[:：]?\s*$/.test(left) ||
    /^(?:这句(?:话)?|这段(?:话)?)?[，,。.!！?？]?\s*(?:这|那)?(?:就|正)?是(?:你|您|用户|本人).{0,8}(?:原话|原文|说过|写的|说的|提到的)/.test(right)
}

// 先收齐并列的完整引号，再从整组两侧判断归因，兼顾前置说明和后置署名。
function scanQuotations(text: string) {
  type Span = {from:number, end:number, value:string}
  const groups: {from:number, end:number, spans:Span[]}[] = [], stack: { close: string, from: number }[] = []
  let broken = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (apostrophe(text, i)) continue
    if (c === stack.at(-1)?.close) {
      const q = stack.pop()!
      if (!stack.length) {
        const span = {from:q.from-1,end:i+1,value:text.slice(q.from,i)}, group = groups.at(-1)
        if (group && /^(?:[、，, \t]|和|及|还有|以及|并且|或)*$/.test(text.slice(group.end,span.from))) {
          group.spans.push(span)
          group.end = span.end
        } else groups.push({from:span.from,end:span.end,spans:[span]})
      }
    } else if (Object.hasOwn(pairs, c)) stack.push({ close: pairs[c], from: i + 1 })
    else if (endQuote.has(c) && attributed(text.slice(0, i), text.slice(i + 1))) broken = true
  }
  return { groups, broken: broken || stack.some(q => attributed(text.slice(0, q.from - 1), '')), unclosed: stack.length > 0 }
}

// 仅豁免明确给第三方拟写的完整引号。引号外的问号仍要拦截。
export function hasBodyQuestion(text:string) {
  if (!/[?？]/.test(text)) return false
  const {groups} = scanQuotations(text)
  let end = 0
  for (const group of groups) {
    const left = text.slice(end,group.from)
    if (/[?？]/.test(left)) return true
    if (/[?？]/.test(text.slice(group.from,group.end)) &&
      !/(?:可以|不妨|建议|试着|可)(?:这样|直接)?(?:问|发给|询问|回复)(?!你|您|我)[^，。！？；“”]{1,12}[:：]\s*$/.test(left)) return true
    end = group.end
  }
  return /[?？]/.test(text.slice(end))
}

export function quotations(text: string) {
  const {groups,broken,unclosed} = scanQuotations(text)
  const values = groups.flatMap(g => attributed(text.slice(0,g.from),text.slice(g.end)) ? g.spans.map(q => q.value) : [])
  return {values,broken,unclosed}
}

export function hasInvalidQuote(text: string, originals: readonly string[]) {
  const q = quotations(text)
  return q.broken || q.values.some(v => !v.trim() || !originals.some(o => o.includes(v)))
}

// 跨段引号闭合后才核对。每条引文须完整命中相交段的一条证据，每个署名来源也必须有对应引文。
// 不指定出处时仍走 G5 本人原话检查，不推测代号。无引号的转述只校验引用资格。
export function quotedSourcesMatch(segments: readonly Segment[], sources: ReadonlyMap<string,{quote:string,kind?:string}>,
  quoteParts: ReadonlyMap<Segment,Segment[]>) {
  const external = [...sources.values()].filter(s => s.kind)
  if (!external.length && !segments.some(s => s.cites.length)) return true
  const text = segments.map(s => s.text).join('')
  const parts = segments.flatMap(s => quoteParts.get(s) ?? [s])
  if (parts.map(p => p.text).join('') !== text) return false
  const quotes = scanQuotations(text).groups.flatMap(group => {
    const evidence = new Set<string>()
    return group.spans.map(q => ({...q,group,evidence,cited:false,matched:false}))
  })
  if (!quotes.length) return true
  let end = 0
  for (const part of parts) {
    const start = end
    end += part.text.length
    // 材料和记忆的引文须在原段明确列出命中窗口。不能借邻段或其它获准来源署名。
    if (external.length && quotes.some(q => q.from < end && q.end > start && q.value.trim() &&
      external.some(e => e.quote.includes(q.value)) && !part.cites.some(ref => sources.get(ref)?.quote.includes(q.value)))) return false
    if (!part.cites.length) continue
    const local = quotes.filter(q => {
      // “你说：”或“这是你的原话”也可独占一段。仅在该段参与归因时检查它的署名。
      if (q.group.from >= end) return attributed(text.slice(0,q.group.from),'') && !attributed(text.slice(end,q.group.from),'')
      if (q.group.end <= start) return attributed('',text.slice(q.group.end)) && !attributed('',text.slice(q.group.end,start))
      return q.from < end && q.end > start
    })
    if (!local.length) continue
    for (const q of local) q.cited = true
    for (const ref of part.cites) {
      const source = sources.get(ref)
      if (!source) return false
      const hits = local.filter(q => q.value.trim() && source.quote.includes(q.value))
      if (!hits.length) return false
      for (const q of hits) { q.matched = true; q.evidence.add(source.quote) }
    }
  }
  // 同一归因下的并列引文可分段列出处，未单列的引文仍受该组约束，已单列的不能借用同组其他段。
  return quotes.every(q => q.cited ? q.matched :
    !q.evidence.size || !!q.value.trim() && [...q.evidence].some(source => source.includes(q.value)))
}

// 只有可以补上外层 ]} 得到唯一合法根对象的前缀才闭段。字符串中的 } 和嵌套对象不能伪造段尾。
export function closedSegments(raw: string, offset: number, target?: string) {
  if (raw.trimEnd().endsWith('}')) {
    try { uniqueKeys(raw) } catch (e) { if ((e as Error).message === 'duplicate_argument') throw e }
  }
  for (let i = raw.lastIndexOf('}'); i >= Math.max(offset,1); i = raw.lastIndexOf('}',i-1)) {
    const prefix = raw.slice(0,i+1) + ']}'
    try {
      const value = JSON.parse(prefix)
      if (!Array.isArray(value.segments) || value.target !== target || value.segments.length > 4 ||
        Object.keys(value).some(k => k !== 'target' && k !== 'segments')) continue
      uniqueKeys(prefix)
      return value.segments as unknown[]
    } catch (e) { if ((e as Error).message === 'duplicate_argument') throw e }
  }
  return []
}

export function stripMessageRefs(text: string, refs: ReadonlySet<string>): string {
  // 模型偶尔把工具参数名写进正文，如 [cites:m3]。
  text = text.replace(/[ \t]*[\[【(（]cites?\s*[:：][^\]】)）\n]{0,40}[\]】)）]/gi,'')
  if (!refs.size) return text
  return text.replace(/（([mus]\d+)）/g,(match,ref:string) => refs.has(ref) ? '' : match)
    .replace(/([ \t]*)\[([mus]\d+)\]([ \t]*)/g, (match, before: string, ref: string, after: string, offset: number, whole: string) => {
    if (!refs.has(ref)) return match
    const atStart = offset === 0 || whole[offset - 1] === '\n'
    const atEnd = offset + match.length === whole.length || whole[offset + match.length] === '\n'
    return atStart || atEnd ? '' : before && after ? ' ' : ''
  })
}

export function nativeBody(name: string, args: unknown): string {
  if (!args || typeof args !== 'object') return ''
  if ('segments' in args && Array.isArray(args.segments)) {
    const body = args.segments.map((s: { text?: unknown }) => typeof s?.text === 'string' ? s.text : '').filter(Boolean).join('')
    if (name === 'ask_user' && 'question' in args && typeof args.question === 'string') return body ? body + '\n' + args.question : args.question
    return body
  }
  if (name === 'answer' && 'text' in args && typeof args.text === 'string') return args.text
  if (name !== 'ask_user' || !('question' in args) || typeof args.question !== 'string') return ''
  const opts = 'options' in args && Array.isArray(args.options) ? args.options.flatMap((o: { text?: unknown }) => typeof o?.text === 'string' ? [o.text] : []) : []
  return [args.question, 'why' in args && typeof args.why === 'string' ? args.why : '', ...opts].filter(Boolean).join('\n')
}

// 只给核查器本段获准的证据片段。不得传整轮材料、模型轨迹或本人标识。
export type ClaimChecker = (input:{
  segment:{ text:string, cites:readonly string[] }
  evidences:readonly {ref:string, sourceId:string, version:number, text:string, quote?:string}[]
  signal:AbortSignal
}) => Promise<{verdict:'supported'|'preference'|'contradicted'|'insufficient'}>

export async function checkClaims(checker: ClaimChecker, segment:{text:string,cites:string[]},
  citations:ReadonlyMap<string,import('./ports.ts').ResolvedSource>, signal:AbortSignal) {
  const evidences = segment.cites.map(ref => {
    const source = citations.get(ref)
    if (!source) throw new Error('invalid_citation')
    return {ref,sourceId:ref,version:source.version,text:source.quote}
  })
  const parts = segment.text.split(/(?<=[。！？；\n])|(?<=，)(?!\d)/u).map(s => s.trim()).filter(Boolean)
  for (const text of parts) {
    signal.throwIfAborted()
    const result = await checker({segment:{text,cites:[...segment.cites]},evidences:structuredClone(evidences),signal})
    if (result.verdict !== 'supported' && result.verdict !== 'preference') throw new Error('guard_failed')
  }
}
