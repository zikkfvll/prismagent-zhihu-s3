// 内测构建（backend=p1）的本机预览：apps/api 隔离模式 + 模拟模型 + 本线 MySQL，HTTPS 静态页与 /api/p1 同源。
// 与线上 Caddy 一致：只有 /api/p1/* 转给 API，其余路径是构建产物；FEATURE_* 默认全关，准入 1 个对话并发。
// 只监听环回地址，浏览器经本机 CONNECT 隧道把 beta.prism.test 指到这里，不解析任何外部域名。
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { createReadStream, existsSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { createServer, request } from 'node:http'
import { createServer as secureServer } from 'node:https'
import { connect as tunnel } from 'node:net'
import { homedir } from 'node:os'
import { join, normalize } from 'node:path'
import { connect } from '@prism/db'
import { sql } from 'kysely'
import { startApi } from '../../apps/api/src/start.ts'
import { migrateIsolation } from '../../apps/api/src/isolation/index.ts'
import { directory } from '../../apps/api/testing/isolation.ts'

const hash = value => createHash('sha256').update(value).digest('hex')
const mime = { html: 'text/html; charset=utf-8', js: 'text/javascript', css: 'text/css', webp: 'image/webp',
  svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', woff2: 'font/woff2', ttf: 'font/ttf', bin: 'application/octet-stream' }

async function listen(server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return server.address().port
}
const closeServer = server => new Promise(resolve => server.close(resolve))

const policy = readFileSync(new URL('../../scripts/beta/Caddyfile.beta', import.meta.url), 'utf8')
  .match(/Content-Security-Policy "([^"]+)"/)[1]

/** 与 scripts/beta/Caddyfile.beta 同口径：/api/p1/* 反代，其余只读静态文件。 */
export function betaPagesHandler({ dist, apiPort, host }) {
  return (req, res) => {
    const { pathname } = new URL(req.url, 'http://127.0.0.1')
    if (pathname.startsWith('/api/p1/') || pathname === '/api/health') {
      const upstream = request({ hostname: '127.0.0.1', port: apiPort(), method: req.method, path: req.url,
        headers: { ...req.headers, host, 'x-forwarded-proto': 'https', 'x-forwarded-for': req.socket.remoteAddress } }, stream => {
        res.writeHead(stream.statusCode, stream.headers)
        res.flushHeaders()
        stream.pipe(res)
        stream.on('error', () => res.destroy())
      })
      res.once('close', () => upstream.destroy())
      upstream.on('error', () => res.headersSent ? res.destroy() : res.writeHead(502).end())
      req.pipe(upstream)
      return
    }
    const file = pathname === '/' ? '/index.html' : normalize(pathname)
    const type = mime[file.split('.').at(-1)]
    if (req.method !== 'GET' || !type || file !== '/index.html' && !/^\/v21\/[a-f0-9]{20}\.[a-z0-9]+$/.test(file)) {
      return res.writeHead(404).end()
    }
    res.setHeader('Content-Security-Policy', policy)
    res.setHeader('Content-Type', type)
    res.setHeader('Cache-Control', file === '/index.html' ? 'no-store' : 'public, max-age=31536000, immutable')
    createReadStream(join(dist, file)).on('error', () => res.writeHead(404).end()).pipe(res)
  }
}

async function localProxy(host, port) {
  const sockets = new Set()
  const proxy = createServer((_, response) => response.writeHead(403).end())
  proxy.on('connect', (req, client, head) => {
    if (req.url !== host) return client.destroy()
    const peer = tunnel({ host: '127.0.0.1', port }, () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length) peer.write(head)
      client.pipe(peer).pipe(client)
    })
    for (const socket of [client, peer]) {
      sockets.add(socket)
      socket.on('error', () => socket.destroy())
      socket.on('close', () => { sockets.delete(socket); peer.destroy(); client.destroy() })
    }
  })
  return {
    server: 'http://127.0.0.1:' + await listen(proxy),
    async close() { for (const socket of sockets) socket.destroy(); await closeServer(proxy) },
  }
}

/**
 * 起一套内测预览。env 覆盖项只用于本机验收（例如临时打开 FEATURE_DECISIONS 对照）。
 * 默认：MODEL_MODE=fake，FEATURE_* 全部不设（即关闭），P2_MAX_ACTIVE_CHATS=1，库 prism_p1_beta_ci。
 */
export async function startBetaPreview({ dist, invites = 4, env: extra = {}, options = {} } = {}) {
  assert(dist && existsSync(join(dist, 'index.html')), '先构建内测页面：node scripts/beta/build-pages.mjs --out <dir>')
  // 每条线用自己的 MySQL 容器与记录目录：必须显式给出端口，避免误连别的线的库。
  const dir = join(homedir(), '.prismagent', process.env.BETA_VERIFY_DIR ?? 'web-wire-verify')
  assert.ok(process.env.COMPOSE_PROJECT_NAME && /^\d+$/.test(process.env.P1_DB_PORT ?? ''), '需要 COMPOSE_PROJECT_NAME 与 P1_DB_PORT')
  assert.ok(!Object.keys(extra).some(key => !/^FEATURE_/.test(key)))
  await mkdir(dir, { mode: 0o700, recursive: true })
  const run = await mkdtemp(join(dir, 'run-'))
  const codes = Array.from({ length: invites }, () => randomBytes(32).toString('base64url'))
  const control = join(run, 'control.json')
  await writeFile(control, JSON.stringify({ enabled: true, version: 'v1', stage: invites === 0 ? 'public' : 'team', invites: codes.map(hash) }), { mode: 0o600 })
  const env = {
    MODEL_MODE: 'fake', ZHIHU_MODE: 'fake', P2_ISOLATED: 'true', P1_DB_NAME: 'prism_p1_beta_ci',
    P1_DB_PORT: process.env.P1_DB_PORT ?? '33134', P2_CONTROL_FILE: control, P2_TRUSTED_PROXY: '127.0.0.1',
    P2_LEGACY_ORIGIN: 'https://legacy.prism.test', P2_MAX_ACTIVE_CHATS: '1', ...extra,
  }
  for (const key of Object.keys(env)) if (env[key] === undefined) delete env[key]
  const db = connect(env)
  try {
    const { rows: [mysql] } = await sql`select version() as version`.execute(db)
    assert.match(mysql.version, /^8\.4\./)
    await migrateIsolation(db)
    env.P2_JOURNAL_DIR = await directory(db)
    const windows = join(env.P2_JOURNAL_DIR, 'rate.windows')
    if (existsSync(windows)) await writeFile(windows, '[]', { mode: 0o600 })
  } finally { await db.destroy() }

  const tls = execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-nodes', '-days', '1', '-subj', '/CN=beta.prism.test', '-addext', 'subjectAltName=DNS:beta.prism.test',
    '-keyout', '-', '-out', '-'], { stdio: ['ignore', 'pipe', 'ignore'] })
  let api
  let handler
  const pages = secureServer({ key: tls, cert: tls }, (req, res) => handler(req, res))
  const port = await listen(pages)
  const host = 'beta.prism.test:' + port
  const origin = env.P2_ORIGIN = 'https://' + host
  handler = betaPagesHandler({ dist, host, apiPort: () => Number(new URL(api.origin).port) })
  const start = async () => { api = await startApi(env, 0, options) }
  try { await start() } catch (error) { await closeServer(pages); throw error }
  const proxy = await localProxy(host, port)
  return {
    origin, run, invites: codes, env, proxy: proxy.server,
    api: () => api,
    async restart() { await api.close(); await start() },
    async close() { await proxy.close(); await closeServer(pages); await api.close() },
  }
}
