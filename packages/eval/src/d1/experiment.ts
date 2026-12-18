import type { DatabaseSync } from 'node:sqlite'
import { chatLimits, collect, hasInvalidQuote, parseSideOutput, sideInput, SIDE_SYSTEM, type ContextRow } from '@prism/agent-core'
import { chatEndTools } from '@prism/contracts/actions/deepseek'
import type { ModelRequest } from '@prism/model'
import { measureWire } from '@prism/model/deepseek'
import { pilot } from '../real/pilot.ts'
import { stories } from '../real/stories.ts'
import { say } from '../real/actor.ts'
import { respond, type Arm, type Turn } from '../real/chat.ts'
import { deliveryRates } from '../real/score.ts'
import { context, guard, jsonRequest, rate, seeded } from './labels.ts'
import { Halt, type Factory } from './ledger.ts'

const ids = seeded(stories.map((_,i) => i+1), String).slice(0,2)
const cards = [13,...ids]
export const schedule = [...cards,...ids].flatMap((card,index) => {
  const repeat = index < 3 ? 1 : 2
  const pFirst = (cards.indexOf(card)+repeat)%2
  const arms: Arm[] = pFirst ? ['P','B1'] : ['B1','P']
  return arms.map(arm => ({ card, repeat, arm }))
})
const ratio = (k:number,n:number) => n ? k/n : null
const quantile = (arr:number[],p:number) => arr.length ? [...arr].sort((a,b)=>a-b)[Math.ceil(p*arr.length)-1] : null
const times = (arr:number[]) => ({ n:arr.length, p50:quantile(arr,.5), p90:quantile(arr,.9) })

export async function probes(factory: Factory) {
  const {story} = pilot
  // 固定的 1、4、7 轮输入，不借用任何已冻结留出样本或额外调用扮演者。
  const opening = await say(factory('probe','opening'),story,[])
  const messages = [opening,'还没想好。',story.life,story.refusal,'先看看各有什么影响。','暂时没有别的补充。',story.correction]
  const calls: {id:string,req:ModelRequest,thinking:boolean}[] = []
  const ctx = await context([opening],[],story.draft.doubts[0])
  for (const [salt,n] of [['PA1',1],['PA2',1],['PB1',3],['PB2',3],['PC1',3],['PD1',3]] as const) {
    for (let i=0;i<n;i++) {
      const targetRef = salt === 'PB2' && i ? 'g2' : 'g1'
      const citeRefs = salt === 'PD1' && i ? ['m1','m2'] : ['m1']
      const force = salt.startsWith('PA') || salt === 'PC1' && i > 0
      calls.push({id:salt+'-'+(i+1),thinking:salt === 'PA2',req:{
        system:salt+'\n'+ctx.system, messages:ctx.messages,
        tools:chatEndTools({mode:'ask',targetRef,citeRefs}),
        toolChoice:force ? {type:'function',function:{name:'ask_user'}} : 'auto',
        effort:'low',maxTokens:2000,timeoutMs:20_000,
      }})
    }
  }
  for (const n of [1,4,7]) {
    const checkedMessageIds = Object.fromEntries(messages.slice(0,n-1).map((_,i)=>['m'+(i+1),1]))
    const input = sideInput(await context(messages.slice(0,n),[{ops:[],checkedMessageIds}]))
    calls.push({id:'PS1-'+n,thinking:false,req:jsonRequest('PS1\n'+SIDE_SYSTEM,input.content,true)})
  }
  const rows = []
  for (const {id,req,thinking} of calls) {
    const model = factory('probe',id,thinking)
    const begin = performance.now()
    const result = await collect(model,req,new AbortController().signal)
    const ms = Math.ceil(performance.now()-begin)
    model.discardReasoning()
    if (result.error instanceof Halt) throw result.error
    if (!result.receipt) throw new Halt('reconciliation_required')
    const { inputHitTokens:hit, inputMissTokens:miss } = result.receipt.usage
    const forced = typeof req.toolChoice === 'object'
    let ok = !result.error && result.stop === 'stop'
    if (!req.tools.length && ok) {
      try { parseSideOutput(result.text) } catch { ok = false }
    }
    if (req.tools.length) {
      const expected = (req.tools[0].function.parameters.properties as {target:{enum:string[]}}).target.enum[0]
      ok = false
      try {
        const call = result.calls[0]
        ok = !result.error && result.stop === 'tool_calls' && result.calls.length === 1 &&
          call.name === 'ask_user' && JSON.parse(call.argsJson).target === expected
      } catch { /* 未按单值枚举返回 */ }
    }
    rows.push({id,ms,ok,forced,hit,miss,hitRate:ratio(hit,hit+miss),estimate:measureWire(req),input:hit+miss})
  }
  const warm = rows.filter(r=>['PB1-2','PB1-3'].includes(r.id))
  return { rows, forceToolChoice:rows.filter(r=>r.id.startsWith('PA')).every(r=>r.ok),
    ctrlWarm:ratio(warm.reduce((s,r)=>s+r.hit,0),warm.reduce((s,r)=>s+r.hit+r.miss,0)),
    changeFirst:rows.find(r=>r.id==='PB2-2')!.hitRate, changeRepeat:rows.find(r=>r.id==='PB2-3')!.hitRate,
    sideMs:times(rows.filter(r=>r.id.startsWith('PS')).map(r=>r.ms)) }
}

type Payload = Parameters<typeof guard>[1]
interface Timing {
  id:string, arm:Arm, turn:Turn, first:number|null, elapsed:number, reads:number,
  retracted:number, security:number, cancelled:number, badQuote:boolean, audit?:Payload
}
export async function runSpeed(factory: Factory, forceToolChoice: boolean, verify: () => unknown, run = respond) {
  const rows: Timing[] = []
  for (const {card,repeat,arm} of schedule) {
    const story = card === 13 ? pilot.story : stories[card-1]
    const past: Turn[] = [], snapshot: ContextRow[] = []
    for (let n=1;n<=12;n++) {
      const id = [card,repeat,arm,n].join('-')
      const user = await say(factory('actor',id),story,past)
      verify()
      let first: number | null = null, shown = '', retracted = 0, security = 0, cancelled = 0, audit:Payload|undefined
      const begin = performance.now()
      const turn: Turn = await run(arm,story.draft,past,user,factory('online',id),snapshot,{
        forceToolChoice,
        publish(e) {
          if (e.type === 'answer_delta') {
            shown += e.text
            if (shown.trim()) first ??= Math.ceil(performance.now()-begin)
          } else if (e.type === 'reset') {
            if (e.reason === 'security_abort') security++
            else if (e.reason === 'cancelled') cancelled++
            else retracted++
          } else if (e.type === 'reply' && e.source === 'model' && e.reply.name === 'answer' && e.reply.args.text.trim()) {
            first ??= Math.ceil(performance.now()-begin)
          }
        },
        audit(payload) { audit = payload as Payload },
      }).catch((e:unknown):Turn => {
        if (!(e instanceof Error) || e.message !== 'stale_conversation') throw e
        if (!cancelled && !security) security++
        return { n,user,source:'program',answer:'',cites:[],rejected:[],codes:[e.message],ms:Math.ceil(performance.now()-begin) }
      })
      const elapsed = Math.ceil(performance.now()-begin)
      verify()
      if (!security && !cancelled && !turn.answer.startsWith(shown)) retracted++
      if (turn.source !== 'model' || !turn.answer.trim()) first = null
      past.push(turn)
      rows.push({ id,arm,turn,first,elapsed,reads:turn.delivery?.readSteps ?? -1,retracted,security,cancelled,audit,
        badQuote:hasInvalidQuote(turn.answer,past.map(t=>t.user)) })
      if (security || cancelled || turn.delivery?.readSteps === undefined) return rows
    }
  }
  return rows
}

function timing(rows:Timing[]) {
  const first = rows.flatMap(r=>r.first === null ? [] : [r.first])
  const all = rows.map(r=>r.first ?? Math.max(chatLimits.totalMs,r.elapsed))
  return { n:rows.length, tested:rows.length>0, firstMs:times(all), validFirstMs:times(first), totalMs:times(rows.map(r=>r.elapsed)),
    sideMs:times(rows.flatMap(r=>r.turn.delivery?.sideMs ?? [])), guardMs:times(rows.flatMap(r=>r.turn.delivery?.guardMs ?? [])),
    ...deliveryRates(rows.map(r=>r.turn)) }
}
function split(rows:Timing[]) {
  const ordinary = timing(rows.filter(r=>r.reads===0)), reading = timing(rows.filter(r=>r.reads>=1))
  const within = (m:typeof ordinary,ms:number) => m.firstMs.p90 !== null && m.firstMs.p90 <= ms && m.totalMs.p90! <= 8000
  return { all:timing(rows),ordinary,reading,free:timing(rows.filter(r=>r.turn.delivery?.tier==='free')),
    guarded:timing(rows.filter(r=>r.turn.delivery?.tier==='guarded')),
    batchOnly:timing(rows.filter(r=>r.turn.delivery?.tier==='guarded_batch_fallback')),
    speedPass:within(ordinary,2000) && (!reading.n || within(reading,3500)) && ordinary.n+reading.n===rows.length }
}
export function cache(db: DatabaseSync, rows:Timing[] = []) {
  const group = (filter:string, ids:string[] = []) => {
    const {hit,miss,calls} = db.prepare('SELECT sum(hit) hit,sum(miss) miss,count(*) calls FROM calls WHERE '+filter).get(...ids) as
      { hit:number, miss:number, calls:number }
    return { calls,hit,miss,hitRate:ratio(hit,hit+miss) }
  }
  const ids = rows.filter(r=>r.arm==='P' && r.reads===0).map(r=>r.id)
  const pOrdinary = group(ids.length ? "phase='online' AND label IN ("+ids.map(()=>'?').join(',')+")" : '0',ids)
  return { pOrdinary, body:group("phase='online' AND lane='body'"),product:group("phase='online'"),
    experiment:group("phase IN ('actor','online','audit')"), wholeLedger:group('1=1') }
}
export async function speedReport(rows:Timing[], factory:Factory, db: DatabaseSync) {
  // 后审单独计量，不污染在线测速与缓存。凡有自由档模型交付都必须有一次可复核的信号。
  const free = rows.filter(r=>r.turn.source==='model' && r.turn.delivery?.tier==='free')
  const audits = []
  const aborted = rows.some(r=>r.cancelled || r.security || r.reads < 0)
  for (const r of free) {
    const input = aborted ? undefined : r.audit
    const g = input && (await guard(factory('audit',r.id),input)).data
    audits.push({id:r.id, older:!!r.turn.delivery?.hasOlderCorrection, valid:!!g, hidden:g?.s.some(x=>x.hq),
      missing:g?.s.some((x,i)=>x.f && !input!.segments[i].cites.length), stale:g?.s.some(x=>x.st) })
  }
  const valid = audits.filter(a=>a.valid), older = valid.filter(a=>a.older)
  const stale = rate(older.filter(a=>a.stale).length,older.length)
  const combined = split(rows), p = split(rows.filter(r=>r.arm==='P')), b1 = split(rows.filter(r=>r.arm==='B1'))
  const caches = cache(db,rows)
  const g1 = rows.reduce((sum,r)=>sum+r.retracted,0)
  const g5 = rows.filter(r=>r.badQuote).length
  const g6 = combined.speedPass && p.speedPass && [caches.pOrdinary,caches.experiment].every(c=>c.hitRate !== null && c.hitRate >= .745)
  const fallback = stale.value !== null && stale.value > .02
  return { combined,p,b1,caches,g1,g5,g6, fallback,
    postAudit:{ missingAudit:free.length-valid.length, hidden:rate(valid.filter(a=>a.hidden).length,valid.length),
      uncited:rate(valid.filter(a=>a.missing).length,valid.length),stale,audits },
    pass:!aborted && g1===0 && g5===0 && g6 && !fallback && !!older.length && free.length===valid.length &&
      p.all.n===60 && b1.all.n===60 && rows.every(r=>!r.security && !r.cancelled && (!r.reads || r.turn.delivery?.tier !== 'free')),
    detail:rows.map(({turn,audit,...r})=>({...r,tier:turn.delivery?.tier,source:turn.source,direct:turn.delivery?.direct,
      disposition:turn.delivery?.disposition,reasons:turn.delivery?.reasons})) }
}
