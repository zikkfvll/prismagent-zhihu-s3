import { traceServer } from './internal/server.ts'
import { once } from 'node:events'
import { healthy } from '@prism/contracts/health'
import { checkSchema, connect, DataError } from '@prism/db'
import { dbHelp, maxActiveChats, providerConfig } from './config.ts'
import { decisionOptions } from './decision/index.ts'
import { betaConfig } from './isolation/access.ts'
import { isolate, type Boundary } from './isolation/server.ts'
import { withWebSearch } from './adapters/search-wiring.ts'
import { routes } from './routes/http.ts'
import type { ApiOptions } from './routes/types.ts'

export async function startApi(env = process.env, port = 8790, options:ApiOptions = {}) {
  const { modelMode } = providerConfig(env)
  maxActiveChats(env)
  const config = betaConfig(env)
  const db = connect(env,options.metrics?.acquire)
  let boundary: Boundary | undefined
  try {
    await checkSchema(db)
  } catch {
    await db.destroy()
    throw new Error(dbHelp)
  }
  try {
    if (config) boundary = await isolate(db,env,config,options)
  } catch (error) {
    await db.destroy()
    throw error
  }
  const effective = boundary?.options ?? (env.FEATURE_DECISIONS === 'true' && !options.command
    ? { ...decisionOptions(env, options.decision), ...options }
    : options)
  const api = routes(db,env,withWebSearch(db,env,effective),boundary)
  const server = traceServer(db,env,async (req, res) => {
    if (req.url?.startsWith('/api/p1/')) return api.handle(req,res)
    if (!boundary && req.method === 'POST' && req.url === '/api/session') {
      res.setHeader('Cache-Control', 'no-store')
      if (req.headers['sec-fetch-site'] === 'cross-site') return res.writeHead(403).end()
      if (req.headers['transfer-encoding'] || Number(req.headers['content-length'] ?? 0) !== 0) {
        req.resume()
        return res.writeHead(400).end()
      }
      try {
        const { setCookie } = await api.session(req)
        if (setCookie) res.setHeader('Set-Cookie', setCookie)
        res.writeHead(204).end()
      } catch (error) {
        if (error instanceof Error && error.message === 'rate_limited') {
          res.setHeader('Retry-After',String((error as Error & {retryAfter:number}).retryAfter))
          return res.writeHead(429).end()
        }
        res.writeHead(error instanceof DataError && error.code === 'unauthenticated' ? 401 : 503).end()
      }
      return
    }
    if (req.method === 'GET' && req.url === '/api/internal/drain') {
      if (req.headers['x-forwarded-for'] || req.headers['x-forwarded-proto']) {
        res.writeHead(404).end()
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(api.status()))
      return
    }
    if (req.method !== 'GET' || req.url !== '/api/health') {
      res.writeHead(404).end()
      return
    }
    const headers = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
    try {
      await checkSchema(db)
      res.writeHead(200, headers).end(JSON.stringify({ ...healthy, providers: modelMode }))
    } catch {
      res.writeHead(503, headers).end(JSON.stringify({ status: 'unavailable' }))
    }
  })
  try {
    await api.sweep(true,true)
    server.listen(port, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('API 端口不可用')
    return {
      origin: `http://127.0.0.1:${address.port}`, db, sweep:api.sweep, status:api.status,
      async close() {
        await api.close()
        await new Promise<void>((resolve) => server.close(() => resolve()))
        await db.destroy()
      },
    }
  } catch (error) {
    await api.close()
    await db.destroy()
    throw error
  }
}
