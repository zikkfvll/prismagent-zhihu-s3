// 浏览器验收只在环回地址运行。复用正式 Pages 文件，/api/p1 原样交给同机 Node 服务。
import { createReadStream } from 'node:fs'
import { createServer, request } from 'node:http'
import { once } from 'node:events'

const mime = { html: 'text/html; charset=utf-8', js: 'text/javascript', css: 'text/css', webp: 'image/webp',
  svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', woff2: 'font/woff2', ttf: 'font/ttf', bin: 'application/octet-stream' }
export function pagesHandler({ port, proxyHeaders = () => ({}) }) {
  return (req, res) => {
    const { pathname } = new URL(req.url, 'http://127.0.0.1')
    if (pathname.startsWith('/api/p1/')) {
      const upstream = request({ hostname: '127.0.0.1', port, method: req.method, path: req.url,
        headers: { ...req.headers, ...proxyHeaders(req) } }, stream => {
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
    const file = pathname === '/' ? '/index.html' : pathname
    const type = mime[file.split('.').at(-1)]
    if (req.method !== 'GET' || !type || file !== '/index.html' && !/^\/v21\/[a-f0-9]{20}\.[a-z0-9]+$/.test(file)) {
      return res.writeHead(404).end()
    }
    res.setHeader('Content-Type', type)
    createReadStream(new URL('../../pages/dist' + file, import.meta.url)).on('error', () => res.writeHead(404).end()).pipe(res)
  }
}

// 仅供开发者在本机复核，不是隔离内测入口。根目录 npm ci 后，使用已启动的本机演示库。
// export MODEL_MODE=fake ZHIHU_MODE=fake
// export FEATURE_MEMORY_CHAT=true FEATURE_RETRIEVAL_CHAT=true FEATURE_TASK_MODE=true
// npm run migrate:p1  # 首次准备演示库时手动执行，默认 127.0.0.1:33084
// node scripts/build-pages.mjs
// node web/tests/p1-preview.mjs  # 复制终端中的本机地址，Ctrl+C 关闭，不删除库
async function preview() {
  const { assertFakeOnly } = await import('../../apps/api/src/config.ts')
  assertFakeOnly()
  const { P1_DB_NAME = '', P2_ISOLATED, P2_CONTROL_FILE, P2_ORIGIN, P2_JOURNAL_DIR } = process.env
  if (/^prism_p1_beta(?:_|$)/.test(P1_DB_NAME) || P2_ISOLATED === 'true' || P2_CONTROL_FILE || P2_ORIGIN || P2_JOURNAL_DIR)
    throw Error('仅支持本机演示库，不能使用隔离内测配置')
  const flags = ['FEATURE_MEMORY_CHAT', 'FEATURE_RETRIEVAL_CHAT', 'FEATURE_TASK_MODE']
  if (flags.some(key => process.env[key] !== 'true')) throw Error('请显式设置 ' + flags.map(k => k + '=true').join(' '))
  const { readFile } = await import('node:fs/promises')
  const { createHash } = await import('node:crypto')
  const html = await readFile(new URL('../../pages/dist/index.html', import.meta.url), 'utf8').catch(() => '')
  const loader = html.match(/<script>([\s\S]+?)<\/script>/)?.[1]
  if (!loader) throw Error('请先运行 node scripts/build-pages.mjs')
  const hash = createHash('sha256').update(loader).digest('base64')
  const { startApi } = await import('../../apps/api/src/start.ts')
  const api = await startApi({
    MODEL_MODE: 'fake', ZHIHU_MODE: 'fake', PRISM_UPSTREAM_MODE: 'fake',
    ...Object.fromEntries([...flags, 'P1_DB_PORT', 'P1_DB_NAME'].map(key => [key, process.env[key]])),
  }, 0)
  const serve = pagesHandler({ port: new URL(api.origin).port })
  const server = createServer((req, res) => {
    if (req.headers.host !== '127.0.0.1:' + req.socket.localPort || !/^\/(?![\\/])/.test(req.url))
      return res.writeHead(403).end()
    res.setHeader('Content-Security-Policy', `default-src 'self'; script-src 'self' 'sha256-${hash}'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; frame-ancestors 'none'; base-uri 'none'`)
    res.setHeader('Cache-Control', 'no-store')
    serve(req, res)
  })
  const stop = Promise.withResolvers()
  process.once('SIGINT', stop.resolve)
  process.once('SIGTERM', stop.resolve)
  try {
    for (const table of ['memory_profile', 'retrieval_chunk']) {
      await api.db.selectFrom(table).selectAll().limit(0).execute().catch(() => {
        throw Error('请先在三个开关启用时对本机演示库运行 npm run migrate:p1')
      })
    }
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    console.log('仅本机模拟，非隔离内测。Ctrl+C 关闭。')
    console.log('http://127.0.0.1:' + server.address().port + '/#/p1')
    await stop.promise
  } finally {
    process.off('SIGINT', stop.resolve)
    process.off('SIGTERM', stop.resolve)
    server.close()
    server.closeAllConnections()
    await api.close()
  }
}
if (import.meta.main) {
  try { await preview() }
  catch (error) { console.error(error.message); process.exitCode = 1 }
}
