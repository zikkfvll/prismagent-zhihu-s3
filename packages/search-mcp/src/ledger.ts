import { z } from 'zod'
import { deny, hash, randomId, type Scope, type Capability } from './contract.ts'

export interface Limits { team: number, user: number, run: number }
export interface Price {
  version: string
  basis: Capability['billing_basis']
  search: number
  read: number
  emptyBilled: boolean
  // 输入、输出上限按 token，单价按百分之一微元。命中按未命中价预留。
  tokens?: { maxInput:number, maxOutput:number, hit:number, miss:number, output:number }
}
const int = z.int().nonnegative()
const usageSchema = z.strictObject({
  providerReceiptId:z.string().min(1).max(128), billed:z.boolean(),
  inputHit:int, inputMiss:int, output:int,
})
export type Usage = z.infer<typeof usageSchema>
type Operation = 'search' | 'read'
export const dayOf = (ms: number) => new Date(ms + 28_800_000).toISOString().slice(0,10)
export const balance = (limit: number) => ({ limit:int.parse(limit), settled:0, reserved:0, pending:0 })
type Balance = ReturnType<typeof balance>
const available = (b: Balance) => b.limit - b.settled - b.reserved - b.pending

function cost(price: Price, op: Operation, usage?: Usage) {
  const base = int.parse(price[op])
  const t = price.tokens
  if ((price.basis === 'per_token_plus_call') !== !!t) throw new Error('invalid_price')
  if (!t) {
    if (usage && (usage.inputHit || usage.inputMiss || usage.output)) throw new Error('invalid_usage')
    return usage?.billed === false ? 0 : base
  }
  for (const n of Object.values(t)) int.parse(n)
  const hit = usage?.inputHit ?? 0, miss = usage?.inputMiss ?? t.maxInput, out = usage?.output ?? t.maxOutput
  if (t.hit > t.miss || hit + miss > t.maxInput || out > t.maxOutput) throw new Error('invalid_usage')
  if (usage?.billed === false) return 0
  const units = BigInt(hit)*BigInt(t.hit) + BigInt(miss)*BigInt(t.miss) + BigInt(out)*BigInt(t.output)
  return int.parse(base + Number((units + 99n) / 100n))
}
export const worst = (p: Price, op: Operation) => cost(p,op)

interface RecordEntry {
  day:string
  provider:string
  account:string
  requestHash:string
  scopeHash:string
  op:Operation
  price:Price
  held:number
  state:'reserved' | 'pending' | 'settled'
  accounts:Balance[]
  receipt?:Usage
  amount?:number
  local?:boolean
  frozen:boolean
}

// 单进程 fake 的原子区内不能 await。真实供应商接入前必须改由宿主持久事务认领。
export function createLedger(limits: Limits) {
  const balances = new Map<string,Balance>()
  const entries = new Map<string,RecordEntry>()
  const receipts = new Map<string,string>()
  const frozen = new Set<string>()

  function account(key: string[], limit: number) {
    const id = hash(key)
    if (!balances.has(id)) balances.set(id,balance(limit))
    return balances.get(id)!
  }
  function accounts(scope: Scope, day: string) {
    return {
      team:account(['team',scope.teamId,day],limits.team),
      user:account(['user',scope.userId,day],limits.user),
      run:account(['run',scope.userId,scope.runId],limits.run),
    }
  }
  function capacity(scope:Scope, day:string, grant:Balance, cap:number, account:string, amount:number) {
    if (frozen.has(account)) deny('FROZEN')
    const funds = [...Object.values(accounts(scope,day)),grant]
    if (amount > cap || funds.some(b => available(b) < amount)) deny('BUDGET_EXCEEDED')
    return funds
  }
  function reserve(scope: Scope, now: number, grant: Balance, cap: number,
    provider: string, account: string, hostRequest: string, op: Operation, price: Price) {
    const day = dayOf(now), held = worst(price,op)
    const funds = capacity(scope,day,grant,cap,account,held)
    const requestId = randomId()
    entries.set(requestId,{ day,provider,account,scopeHash:hash(scope),requestHash:hash(hostRequest),op,price:structuredClone(price),held,state:'reserved',accounts:funds,frozen:false })
    for (const b of funds) b.reserved += held
    return requestId
  }
  function entry(scope: Scope, provider: string, requestId: string) {
    const e = entries.get(requestId)
    if (!e || e.provider !== provider || hash(scope) !== e.scopeHash) deny('NO_GRANT')
    return e
  }
  function receipt(scope: Scope, provider: string, requestId: string) {
    const e = entry(scope,provider,requestId)
    return {
      requestId, provider, day:e.day, operation:e.op, calls:1, unit:'micro_cny' as const,
      priceVersion:e.price.version, status:e.state === 'settled' && !e.local ? 'reconciled' : 'estimated',
      state:e.state, amount:e.amount ?? null, held:e.state === 'settled' ? 0 : e.held,
      usage:e.receipt ? {...e.receipt} : null, frozen:e.frozen,
    }
  }
  function settle(scope: Scope, provider: string, requestId: string, proof?: Usage, local = false) {
    const e = entry(scope,provider,requestId)
    if (e.state === 'reserved') {
      for (const b of e.accounts) { b.reserved -= e.held; b.pending += e.held }
      e.state = 'pending'
    }
    if (e.frozen) deny('FROZEN')
    if (proof !== undefined) {
      const usage = usageSchema.safeParse(proof).data
      const key = hash([e.account,usage?.providerReceiptId])
      let amount
      try { if (usage) amount = cost(e.price,e.op,usage) } catch { /* 不可信用量冻结 */ }
      // 本地推算的账可由供应商回执确认；金额不同则冻结。
      const confirms = !!e.receipt && e.local && !local && amount === e.amount
      if (!usage || amount === undefined || amount > e.held || (receipts.has(key) && receipts.get(key) !== requestId) ||
        (e.receipt && !confirms && hash(e.receipt) !== hash(usage))) {
        frozen.add(e.account)
        e.frozen = true
        deny('FROZEN')
      }
      if (confirms) {
        receipts.set(key,requestId)
        e.receipt = usage
        e.local = false
      } else if (!e.receipt) {
        e.local = local
        receipts.set(key,requestId)
        for (const b of e.accounts) { b.pending -= e.held; b.settled += amount }
        e.state = 'settled'
        e.receipt = usage
        e.amount = amount
      }
    }
    return receipt(scope,provider,requestId)
  }
  function attempts(scope: Scope, hostRequest: string) {
    const owner = hash(scope), request = hash(hostRequest)
    return [...entries].filter(([,e]) => e.scopeHash === owner && e.requestHash === request)
      .map(([id,e]) => receipt(scope,e.provider,id))
  }
  function reconcile(scope:Scope,provider:string,id:string,proof:Usage) {
    if (entry(scope,provider,id).state === 'reserved') deny('REQUEST_CONFLICT')
    return settle(scope,provider,id,proof)
  }
  return { capacity,reserve,settle,reconcile,receipt,attempts,totals:(scope:Scope,atMs:number) => structuredClone(accounts(scope,dayOf(atMs))) }
}
