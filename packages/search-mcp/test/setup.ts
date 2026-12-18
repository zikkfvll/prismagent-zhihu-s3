import { strict as assert } from 'node:assert'
import {
  createOfflineSearch, fakeProvider, SearchError, type Scope, type HostMeta, type Grant,
  type FakeOptions, type Source, type ErrorCode, type Limits, type SearchService,
} from '../src/index.ts'

export const scope:Scope = {
  userId:'scope.user',matterId:'scope.matter',topicRevision:1,teamId:'scope.team',
  runId:'scope.run',grantVersion:1,purpose:'scope.purpose',
}
export const source:Source = {
  provider:'a',site:'evidence.test',platform:'web',priceVersion:'v1',termsVersion:'v1',
  original:{start_index:0,max_length:200},
}
export const args = {site:source.site,query:'本周',count:10}
export const doc = {
  sourceId:'xa-1',version:2,url:'https://evidence.test/x',title:'本周通知',
  text:'周二有🌧️，请备好雨伞。',snippet:'天气可能变化',robots:'allow',addresses:['93.184.216.34'],
} as const
export const now = Date.parse('2026-12-18T15:59:30Z')
export const limits = { team:1_000_000,user:1_000_000,run:1_000_000 }
export const grant:Grant = {
  scope,sources:[source],queries:[args.query],expiresAtMs:now+300_000,maxCalls:20,maxCostMicros:500_000,
}
export function credentials(service:SearchService,g:Grant=grant) {
  const token = service.issue(g)
  let seq = 0
  return (extra:Partial<HostMeta> = {}):HostMeta => ({
    token,request_id:'req-'+String(++seq).padStart(4,'0'),max_cost_micros:50_000,deadline_ms:g.expiresAtMs,...extra,
  })
}
export function rig(provider:Partial<FakeOptions> = {}, g:Partial<Grant> = {}, budget:Partial<Limits> = {}) {
  let at = now, current = true
  const calls:Parameters<NonNullable<FakeOptions['respond']>>[0][] = []
  const details = {...grant,...g}
  const service = createOfflineSearch({
    providers:[fakeProvider({
      provider:'a',records:[{...doc,addresses:[...doc.addresses]}],...provider,
      respond(out) { calls.push(out); return provider.respond?.(out) ?? 'ok' },
    })],
    limits:{...limits,...budget},current:() => current,now:() => at,
  })
  const client = service.session(details.scope)
  return {
    service,client,meta:credentials(service,details),calls,
    tick:(ms:number) => {at += ms},invalidate:() => {current=false},
  }
}
export const errorIs = (code: ErrorCode) => (e: unknown) => {
  assert(e instanceof SearchError)
  assert.equal(e.code,code)
  return true
}
