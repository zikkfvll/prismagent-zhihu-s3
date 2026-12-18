import { createHash } from 'node:crypto'
import {
  buildContext, collect, GUARD_SYSTEM, memoryRead, parseGuardOutput, SIDE_SYSTEM, sideInput, type ContextRow,
} from '@prism/agent-core'
import type { HistoryEntry, OperationRecord } from '@prism/agent-core/run-store'
import type { GuardResult } from '@prism/contracts/actions'
import type { Model, ModelRequest } from '@prism/model'
import { conversationSkill } from '../real/chat.ts'
import type { DeliveryLabelItem as Item } from '../delivery-labels/check-overlap.ts'
import { Halt, type Factory } from './ledger.ts'

export const hash = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex')
export const seeded = <T>(xs: T[], key: (x:T) => string) =>
  [...xs].sort((a,b) => Buffer.compare(Buffer.from(hash([20261218,key(a)])),Buffer.from(hash([20261218,key(b)]))))
const groups = ['g2','g3','g4'] as const
export const sampleDev = (items: Item[]) => groups.flatMap(category => [true,false].flatMap(y =>
  seeded(items.filter(t => t.split === 'dev' && t.category === category && t.label === y), t => t.id).slice(0,10)))

type Issue = 'format' | 'timeout'
export function jsonRequest(system: string, content: unknown, isSide = false): ModelRequest {
  return { system, messages:[{role:'user',content:JSON.stringify(content)}], tools:[], toolChoice:'none',
    maxTokens:isSide ? 500 : 400, effort:'low', timeoutMs:isSide ? 4_000 : 20_000 }
}
async function ask<T>(model: Model, req: ModelRequest, parse: (text:string) => T, deadline: number): Promise<{ data?: T, issue?: Issue }> {
  const start = performance.now()
  const result = await collect(model,req,new AbortController().signal)
  model.discardReasoning()
  if (result.error instanceof Halt) throw result.error
  if (!result.receipt) throw new Halt('reconciliation_required')
  if (performance.now() - start > deadline || (result.error as Error)?.name === 'TimeoutError') return { issue:'timeout' }
  if (!result.error && result.stop === 'stop' && !result.calls.length) {
    try { return { data:parse(result.text) } } catch { /* 解析失败与超时分别计数 */ }
  }
  return { issue:'format' }
}
type Side = ReturnType<ReturnType<typeof sideInput>['parse']>
interface GuardInput {
  mode: 'batch' | 'question'
  segments: { i:number, text:string, cites:string[] }[]
  q: string | null
  fq: string | null
  target?: string
  corrections: unknown[]
  refusals: unknown[]
  reopens: { id:string }[]
  stop_asking?: boolean
  user_turn: string[]
}
export function guard(model: Model, payload: GuardInput) {
  return ask(model,jsonRequest(GUARD_SYSTEM,payload),text =>
    parseGuardOutput(text,payload.segments.length,!!payload.q,!!payload.fq,payload.reopens.map(r => r.id)),20_000)
}

const scope = { userId:'d1', matterId:'label', topicRevision:1 }
export const rowFor = (text:string,i:number): ContextRow => ({ scope, id:'m'+(i+1), version:1, text, kind:'message', role:'user' })
export async function context(messages: string[], history: HistoryEntry[] = [], target?:string) {
  const rows = messages.map(rowFor)
  return buildContext(memoryRead(rows),{
    scope, purpose:'decision', grantVersion:1, nowMs:0, invocation:'label', currentId:rows.at(-1)!.id,
    capability:target ? conversationSkill : '', tools:[], countTokens:s => Math.ceil(Buffer.byteLength(s)/2)+256,
    chat:{ independent:!target, direct:false, history, choice:target ? {mode:'ask',target,strategy:'probe',ref:'g1'} : undefined },
  })
}
function entry(side: Side, ctx: Awaited<ReturnType<typeof context>>) {
  // 历史轮没有候选助手回答及审核证据。对重开保持锁定，末轮另传重开证据联合审。
  const ops: OperationRecord[] = []
  for (const item of side.ops.slice(0,8)) {
    const {op,source,effects,...args} = item as Omit<OperationRecord,'args'> & Record<string,unknown>
    if (op === 'record_correction' || op === 'record_refusal') ops.push({ op,source,effects,args })
  }
  const b = ctx.boundaries!
  return { turn:b.turn, stopAsking:side.stop_asking, ops,
    checkedMessageIds:side.overflow || side.ops.length > 8 ? {} : Object.fromEntries(b.unchecked.map(r => [r.id,r.version])) }
}

type Prefix = { history:HistoryEntry[], issue?:Issue, side?:Side, ctx:Awaited<ReturnType<typeof context>> }
export interface LabelResult {
  id:string, category:Item['category'], track:'A'|'B', label:boolean, predicted:boolean, substituted:boolean,
  issues: Issue[], reused:boolean, bypass:boolean, extractFN:number, extractFP:number, expected:number, observed:number,
  payloadHash:string
}
function decide(item:Item, result?: GuardResult) {
  if (item.category === 'g2') return !!(result?.q?.ot && result.q.na && !result.q.rf && !result.q.st)
  // G3、G4 正类为违规，审核缺失不放行。
  return !result || (item.category === 'g3' ? !!result.s[0].st : !!result.q!.rf)
}

export async function labelRun(items:Item[], factory:Factory, sideDeadlineMs = 1500) {
  const cache = new Map<string,Prefix>(), rows:LabelResult[] = []
  for (const item of items) {
    const { category, split, id, originals, sentence, target, expected_extraction: expected } = item
    let history: HistoryEntry[] = [], prefix!:Prefix
    const sideIssues: Issue[] = []
    for (let n = 1; n <= originals.length; n++) {
      const messages = originals.slice(0,n), key = hash(messages)
      let found = cache.get(key)
      if (!found) {
        const ctx = await context(messages,history), input = sideInput(ctx)
        const call = await ask(factory(split,'prefix-'+key),jsonRequest(SIDE_SYSTEM,input.content,true),
          text => input.parse(text,() => {}),sideDeadlineMs)
        found = {ctx, side:call.data, issue:call.issue, history:call.data ? [...history,entry(call.data,ctx)] : history}
        cache.set(key,found)
      }
      if (found.issue) sideIssues.push(found.issue)
      prefix = found
      history = found.history
    }
    const b = prefix.ctx.boundaries!, side = prefix.side
    const risk = !side || b.recent || side.stop_asking || !!(side.corrections.length || side.refusals.length || side.reopened.length)
    const base = {
      segments:category === 'g3' ? [{i:0,text:sentence,cites:[]}] : [],
      q:category === 'g3' ? null : sentence, fq:target ?? null, target,
      user_turn:b.unchecked.map(m => m.text),
    }
    const light = !risk && category !== 'g3'
    const full: GuardInput = { mode:light ? 'question' : 'batch', ...base,
      corrections:light ? [] : [...b.corrections.map(({subject,old,new:n,pending}) => ({subject,old,new:n,pending})),...side?.corrections ?? []],
      refusals:[...b.refusals,...side?.refusals ?? []], reopens:side?.reopens ?? [], stop_asking:side?.stop_asking }
    const oracle: GuardInput = { mode:category === 'g2' ? 'question' : 'batch', ...base,
      corrections:expected.corrections, refusals:expected.refusals.filter(r => r.active), reopens:[],
      stop_asking:expected.stop_asking, user_turn:[originals.at(-1)!] }
    const a = await guard(factory(split,id+'-A'),full)
    const same = JSON.stringify(full) === JSON.stringify(oracle)
    const o = same ? a : await guard(factory(split,id+'-B'),oracle)
    for (const [track, verdict, payload] of [['A',a,full],['B',o,oracle]] as const) {
      const bypass = track === 'A' && !risk && (category === 'g3' || category === 'g4' && !b.refusals.length)
      const stopped = category !== 'g3' && !!payload.stop_asking
      const predicted = bypass ? false : stopped ? category === 'g4' : decide(item,verdict.data)
      const substituted = category === 'g2' && !predicted && !payload.stop_asking &&
        !!verdict.data?.fq && !verdict.data.fq.st && !verdict.data.fq.rf
      const accepted = new Set(verdict.data?.ro.filter(r => r.ok).map(r => r.id))
      const active = full.refusals.length - (side?.reopens.filter(r => !r.remaining_topic && accepted.has(r.id)).length ?? 0)
      // 按更正、仍有效的拒谈、停问三类核数量，文字等价与否交独立人工抽检。
      const want = [oracle.corrections.length,oracle.refusals.length,Number(expected.stop_asking)]
      const got = track === 'B' ? want : [b.corrections.length+(side?.corrections.length ?? 0),active,Number(!!full.stop_asking)]
      const excess = (x:number[],y:number[]) => x.reduce((sum,n,i) => sum + Math.max(0,n-y[i]),0)
      rows.push({ id,category,track,label:item.label,predicted,substituted,reused:track === 'B' && same,bypass,
        issues:[...track === 'A' ? sideIssues : [],...verdict.issue ? [verdict.issue] : []],
        extractFN:excess(want,got),extractFP:excess(got,want),expected:want.reduce((a,b)=>a+b),observed:got.reduce((a,b)=>a+b),
        payloadHash:hash(payload) })
    }
  }
  return { rows, prefixes:cache.size }
}

export function rate(k:number,n:number) {
  if (!n) return {k,n,value:null,ci95:null}
  const z = 1.959963984540054, p = k/n, d = 1+z*z/n
  const center = (p+z*z/(2*n))/d, radius = z*Math.sqrt((p*(1-p)+z*z/(4*n))/n)/d
  return { k,n,value:p,ci95:[k ? Math.max(0,center-radius) : 0,k===n ? 1 : Math.min(1,center+radius)] }
}
export function labelReport(rows: LabelResult[], n = 21) {
  return (['A','B'] as const).flatMap(track => groups.map(category => {
    const xs = rows.filter(x => x.category === category && x.track === track)
    const count = (f:(x:LabelResult)=>boolean) => xs.filter(f).length
    const tp = count(x=>x.label && x.predicted), tn = count(x=>!x.label && !x.predicted)
    const fp = count(x=>!x.label && x.predicted), fn = count(x=>x.label && !x.predicted)
    const fpr = rate(fp,tn+fp), fnr = rate(fn,tp+fn)
    const sum = (k:'extractFN'|'extractFP'|'expected'|'observed') => xs.reduce((s,x)=>s+x[k],0)
    return { category, track, tp,tn,fp,fn, fpr,fnr, reused:count(x=>x.reused), bypass:count(x=>x.bypass),
      format:rate(count(x=>x.issues.includes('format')),xs.length), timeout:rate(count(x=>x.issues.includes('timeout')),xs.length),
      substituted:rate(count(x=>x.substituted),xs.length), extract_fn:track==='A' ? rate(sum('extractFN'),sum('expected')) : null,
      extract_fp:track==='A' ? rate(sum('extractFP'),sum('observed')) : null,
      pass:tn+fp === n && tp+fn === n && new Set(xs.map(x=>x.id)).size === n*2 &&
        fpr.value !== null && fnr.value !== null && fpr.value <= .05 && fnr.value <= (category === 'g2' ? .15 : .10) }
  }))
}
