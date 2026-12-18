import type { IncomingMessage, ServerResponse } from 'node:http'
import { sql } from 'kysely'
import { uniqueKeys, type Scope } from '@prism/agent-core'
import { checkGate, DataError, type Db, type Session } from '@prism/db'
import { maxActiveChats } from '../config.ts'
import { decisionOptions } from '../decision/index.ts'
import { features, type ApiOptions, type ModelContext } from '../routes/types.ts'
import { access, allowedMember, issue, member, readControl, requireProxy, type BetaConfig, type Membership } from './access.ts'
import { Admission, deny, header } from './admission.ts'
import { ratePersistence } from './journal.ts'
import { rotateBackups } from './rotation.ts'
import { lifecycle } from './lifecycle.ts'
import { privacy, traces, type Snapshot } from './privacy.ts'

type Observer = {scope: Scope, stop(): void}
type Actor = Pick<Membership,'invite'|'version'|'ownerId'>
const cancellations = new Set(['chat_cancel','task_cancel','decision_cancel'])
const controlPath = /^\/api\/p1\/matters\/([\w-]{1,64})\/(privacy|export|delete|evaluation)$/
const tracePath = /^\/api\/p1\/internal\/(?:traces|inspection)\?matterId=([\w-]{1,64})$/

async function confirmation(req: IncomingMessage) {
  if (header(req,'content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') deny(400,'invalid')
  const buffers: Buffer[] = []
  let size = 0
  for await (const part of req.iterator({destroyOnReturn:false})) {
    size += part.length
    if (size > 1024) deny(413,'too_large')
    buffers.push(part)
  }
  try {
    const text = new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(buffers))
    uniqueKeys(text)
    const body = JSON.parse(text)
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error()
    return body as Record<string,unknown>
  } catch { deny(400,'invalid') }
}
function respond(res: ServerResponse, result: unknown) {
  res.writeHead(200,{'Content-Type':'application/json; charset=utf-8'}).end(JSON.stringify(result))
}

export type Boundary = Awaited<ReturnType<typeof isolate>>

// One process serves this database. The session, dispatch and retention gates
// are installed together before the first socket can accept a visitor.
export async function isolate(db: Db, env: NodeJS.ProcessEnv, config: BetaConfig, options: ApiOptions) {
  const { database, controlFile, journalDir } = config
  await sql`select scope_revision from isolation_activity limit 0`.execute(db)
  await sql`select pending_micros,frozen_exposure_micros from isolation_closeout limit 0`.execute(db)
  const { rows } = await sql<Actor>`select owner_id ownerId,invite,release_id version from isolation_member`.execute(db)
  const actors = new Map(rows.map(a => [a.ownerId,a]))
  const observers = new Set<Observer>()
  let stopped = false
  function permitted(owner: string, write: boolean) {
    if (stopped) return false
    const actor = actors.get(owner)
    if (!actor) return false
    try {
      const control = readControl(controlFile)
      return allowedMember(control,actor) && (!write || control.enabled && control.version === actor.version)
    } catch { return false }
  }
  const life = await lifecycle(db,database,journalDir,{
    writable: owner => permitted(owner,true),
    invalidate(owner,matter,linked) {
      const targets = new Set([matter,...linked])
      for (const item of observers) if (item.scope.userId === owner && targets.has(item.scope.matterId)) item.stop()
    },
  })
  function ready(ctx: Pick<ModelContext,'scope'|'signal'>) {
    ctx.signal.throwIfAborted()
    checkGate(life.gate,ctx.scope.userId,ctx.scope.matterId,true)
  }
  const admission = new Admission({
    check:ready,maxActiveChats:maxActiveChats(env),
    persistence:ratePersistence(journalDir,actors.size!==0),sample:options.metrics?.slot,
  })
  const canRead = (owner: string,matter: string) => permitted(owner,false) && !life.pending(owner) && !life.gate.sealed(owner,matter)
  const canPublish = (scope: Scope) =>
    permitted(scope.userId,true) && !life.pending(scope.userId) && !life.gate.sealed(scope.userId,scope.matterId)

  async function open(req: IncomingMessage, res: ServerResponse, snapshot: Snapshot): Promise<Session | 'handled'> {
    res.setHeader('Referrer-Policy','no-referrer')
    const ip = requireProxy(req,config)
    const current = await member(db,req)
    const control = readControl(controlFile)
    const mode = access(control,current)
    if (current) actors.set(current.ownerId,{ownerId:current.ownerId,invite:current.invite,version:current.version})
    if (req.method === 'GET' && req.url === '/api/p1/access') {
      respond(res,{mode,legacyOrigin:config.legacy,version:current?.version ?? control.version,
        features:{...features(env),decisions:env.FEATURE_DECISIONS==='true'}})
      return 'handled'
    }
    if (req.method === 'POST' && req.url === '/api/p1/session') {
      if (req.headers['transfer-encoding'] || Number(req.headers['content-length'] ?? 0) !== 0) deny(400,'invalid')
      if (!current) await issue(db,req,res,config,ip,admission)
      res.writeHead(204).end()
      return 'handled'
    }
    if (!current) deny(401,'unauthenticated')
    const owner = current.ownerId
    const path = req.url ?? '', audit = tracePath.exec(path), match = controlPath.exec(path)
    if (!match && !audit) return current.session

    const matter = (audit ?? match)![1], key = {owner,matter}
    const action = audit ? 'traces' : match![2]
    if (req.method === 'POST' && (action === 'evaluation' || action === 'delete')) {
      const body = await confirmation(req)
      if (!permitted(owner,false)) deny(403,'access_revoked')
      if (action === 'evaluation') {
        if (Object.keys(body).length !== 1 || body.approved !== true) deny(400,'invalid')
        await life.recordReview(key,true)
        res.writeHead(204).end()
        return 'handled'
      }
      const {requestId,expectedVersion,expectedScopeRevision,confirm} = body
      if (Object.keys(body).length !== 4 || confirm !== true || typeof expectedScopeRevision !== 'number' ||
          !Number.isSafeInteger(expectedScopeRevision) || expectedScopeRevision < 1 || typeof requestId !== 'string' ||
          !/^(?!__prism_)[\w-]{1,64}$/.test(requestId) || typeof expectedVersion !== 'number' ||
          !Number.isSafeInteger(expectedVersion) || expectedVersion < 0) deny(400,'invalid')
      const done = await life.erase(key,{requestId,expectedVersion,expectedScopeRevision,confirm})
      res.writeHead(done ? 204 : 202).end()
      return 'handled'
    }
    if (req.method !== 'GET' || !['traces','privacy','export'].includes(action)) deny(404,'not_found')
    if (audit && !control.operators?.includes(current.invite)) deny(403,'permission')
    const data = audit ? await traces(db,database,key,life) : await privacy(db,key,life,action === 'export',
      (tx,topic) => snapshot({db:tx,session:current.session,scope:{userId:owner,matterId:matter,topicRevision:topic}}))
    if (!canRead(owner,matter)) throw new DataError('not_found')
    if (audit && !readControl(controlFile).operators?.includes(current.invite)) deny(403,'permission')
    if (action === 'export') res.setHeader('Content-Disposition','attachment; filename="prism-export.json"')
    if (audit && path.startsWith('/api/p1/internal/inspection?') && 'traces' in data) {
      res.setHeader('Content-Security-Policy',"default-src 'none'; frame-ancestors 'none'; base-uri 'none'")
      res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'}).end(
        '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>访问复核</title><main>'+
        '<h1>本人事项访问复核</h1><p>近期调用记录 '+data.traces.length+' 条，获准评测副本 '+
        data.reviews.length+' 条。</p></main></html>')
    } else respond(res,data)
    return 'handled'
  }

  async function modelAccessAllowed(owner:string,write:boolean) {
    if (!permitted(owner,write)) deny(403,write?'access_revoked':'permission')
  }

  async function observeDirectory(owner:string) {
    // 先确认此前的局部删除已经提交，避免旧的 pending 在读目录期间被其他请求清掉。
    const revision = await life.directoryRevision(owner)
    return (matters: readonly {matterId:string}[]) => {
      if (!permitted(owner,false)) deny(403,'access_revoked')
      if (life.revision(owner) !== revision || life.pending(owner) ||
          matters.some(m => life.gate.sealed(owner,m.matterId))) throw new DataError('not_found')
    }
  }

  function observe(scope: Scope,res: ServerResponse,events: boolean,abort: (scope: Scope) => void) {
    let invalid = false
    const observer = {scope,stop() {
      invalid = true
      abort(scope)
      if (events && !res.writableEnded) res.end()
    }}
    observers.add(observer)
    res.once('close',()=>observers.delete(observer))
    return () => !invalid && canRead(scope.userId,scope.matterId)
  }

  // Hooks for a deterministic model or offline sources still go through the
  // same accounting, queue, current-session and hot-switch checks.
  const beta: ApiOptions = {
    ...options,
    ...decisionOptions(env,{...options.decision,assertReadable:life.readable,assertWritable:life.writable}),
    origin:config.origin,
    beforeModel:options.beforeModel && (async ctx=>{
      await options.beforeModel!(ctx)
      ready(ctx)
    }),
    safety:{
      async check(tx,scope) { await life.readable(tx,scope.userId,scope.matterId) },
      async beforeCommand({scope,request,command}) {
        if (cancellations.has(command.kind)) {
          if (!permitted(scope.userId,false)) deny(403,'access_revoked')
          return
        }
        checkGate(life.gate,scope.userId,scope.matterId,true)
        return admission.command(scope.userId,requireProxy(request,config),command.kind)
      },
      reserve: input => admission.reserve(input),
      async sweep() {
        admission.sweep()
        for (const item of observers) if (!canRead(item.scope.userId,item.scope.matterId)) item.stop()
        await life.sweep()
        if (env.P2_BACKUP_DIR) rotateBackups(env.P2_BACKUP_DIR,journalDir)
      },
    },
  }
  return { options:beta,open,observe,observeDirectory,modelAccessAllowed,canPublish,context:life.context,
    status: () => ({ activeChats: admission.activeChats, ...admission.occupancy }),
    close() {
    stopped = true
    admission.close()
    observers.clear()
    actors.clear()
  } }
}
