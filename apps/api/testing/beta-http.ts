import { randomUUID } from 'node:crypto'
import { request, type IncomingMessage } from 'node:http'
import { origin } from './isolation.ts'

type Options = {
  body?: unknown, cookie?: string, token?: string, method?: 'POST'|'GET',
  headers?: Record<string,string>, ip?: string,
}
export function stream(host: string,path: string,options: Options = {}) {
  const { body,cookie,token,headers,ip } = options
  const payload = body === undefined ? undefined : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))
  return new Promise<IncomingMessage>((resolve,reject) => {
    const req = request(host+path,{
      method: options.method ?? (token || payload ? 'POST' : 'GET'),
      headers: {
        Host:new URL(origin).host,Origin:origin,'X-Forwarded-Proto':'https','X-Forwarded-For':ip ?? '192.0.2.1',
        ...(cookie && {Cookie:cookie}),...(token && {'X-Prism-Invite':token}),
        ...(payload && {'Content-Type':'application/json','Content-Length':payload.byteLength}),
        ...headers,
      },
    },resolve)
    req.on('error',reject)
    req.end(payload)
  })
}
export async function http(host: string,path: string,options: Options = {}) {
  const res = await stream(host,path,options)
  const buffers: Buffer[] = []
  for await (const part of res) buffers.push(part)
  const text = Buffer.concat(buffers).toString('utf8')
  return { status:res.statusCode!,headers:res.headers,body:text ? JSON.parse(text) : undefined }
}
export const base = '/api/p1'
export const pathFor = (matter:string) => base + '/matters/' + matter
export const command = (kind: string,expectedVersion: number,fields: Record<string,unknown> = {}) =>
  ({ kind,expectedVersion,topic:1,requestId:randomUUID(),...fields })
export const task = (version = 1) => command('task_start',version,{
  tier:'quick', funding:'team', plan:['核对事项','汇总结果'], approvedCostLimit:300_000,
})
export async function enter(host: string,token: string,ip: string) {
  const { status,headers } = await http(host,base+'/session',{token,ip})
  const cookie = headers['set-cookie']?.[0]?.split(';')[0]
  if (status!==204 || !cookie) throw new Error('session_not_issued')
  return { cookie,ip }
}
