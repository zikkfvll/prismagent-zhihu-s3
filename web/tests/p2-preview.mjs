import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createServer as secureServer } from 'node:https'
import { connect as tunnel } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { chromium, webkit } from 'playwright-core'
import { connect } from '@prism/db'
import { sql } from 'kysely'
import { startApi } from '../../apps/api/src/start.ts'
import { migrateIsolation } from '../../apps/api/src/isolation/index.ts'
import { directory } from '../../apps/api/testing/isolation.ts'
import { seededUnderstandingModel } from '../../apps/api/testing/decisions.ts'
import { pagesHandler } from './p1-preview.mjs'

const root = join(import.meta.dirname, '../..')
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
function frozen(path) {
  const data = readFileSync(join(root, path))
  assert.equal(readFileSync(join(root, path.replace('.json', '.sha256')), 'utf8').trim(), hash(data) + '  ' + path)
  return JSON.parse(data)
}
export const matrix = frozen('web/tests/p2-t13.json')
export const { scenarios } = frozen(matrix.fixtures)
assert.deepEqual(matrix.paths.map(row => row.id), ['01', '02', '04', '07', '08'])
assert.deepEqual(scenarios.map(row => row.id), ['career', 'research'])
assert.deepEqual(matrix.viewports.map(row => row.width), [1280, 375])
assert.equal(matrix.paths.length * scenarios.length * matrix.viewports.length, 20)

async function listen(server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return server.address().port
}
const close = server => new Promise(resolve => server.close(resolve))
// 只清空本机测试库的限流滑窗快照（rate.windows），保留密钥和删除清单。
async function clearRate(journalDir) {
  const windows = join(journalDir, 'rate.windows')
  if (existsSync(windows)) await writeFile(windows, '[]', { mode: 0o600 })
}

// No DNS or external upstream. Give each guest its own loopback source address.
// The tunnel accepts CONNECT to this one TLS preview and cannot reach other hosts.
async function localProxy(host, port, guest) {
  const sockets = new Set()
  const proxy = createServer((_, response) => response.writeHead(403).end())
  proxy.on('connect', (request, client, head) => {
    if (request.url !== host) return client.destroy()
    const peer = tunnel({ host: '127.0.0.1', port, localAddress: '127.0.0.' + (guest + 2) }, () => {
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
    async close() { for (const socket of sockets) socket.destroy(); await close(proxy) },
  }
}

// Delays and timeouts are injected at the offline expert boundary, never on the HTTP path.
function faultControl() {
  let next
  return {
    beforeExpert: async (name, signal) => {
      if (name !== next?.name) return
      const fault = next
      next = undefined
      fault.entered.resolve()
      if (fault.timeout) throw new DOMException('timeout', 'TimeoutError')
      if (signal.aborted) return
      signal.addEventListener('abort', fault.release.resolve, { once: true })
      await fault.release.promise
    },
    arm(name, timeout = false) {
      assert(!next)
      const fault = next = { name, timeout, entered: Promise.withResolvers(), release: Promise.withResolvers() }
      return { entered: fault.entered.promise, release: fault.release.resolve }
    },
    reset() { next?.release.resolve(); next = undefined },
  }
}

export const engine = process.env.P2_BROWSER || 'chromium'

export async function launchPreview() {
  assert(['chromium', 'webkit'].includes(engine))
  const downloadsPath = join(homedir(), '.prismagent', 'p2web', 'downloads')
  await mkdir(downloadsPath, { recursive: true, mode: 0o700 })
  const browser = await (engine === 'webkit' ? webkit : chromium).launch({
    downloadsPath, executablePath: engine === 'chromium' ? process.env.CHROMIUM_EXECUTABLE : undefined,
  })
  try {
    const preview = await startPreview(browser)
    console.log([engine, browser.version(), 'MySQL', preview.mysqlVersion, 'Node', process.version].join(' '))
    return {
      ...preview,
      async close() {
        try { await browser.close() } finally { await preview.close() }
      },
    }
  } catch (error) {
    await browser.close()
    throw error
  }
}

async function startPreview(browser) {
  const dir = join(homedir(), '.prismagent', 'p2web')
  await mkdir(dir, { mode: 0o700, recursive: true })
  const run = await mkdtemp(join(dir, 't13-'))
  const invites = Array.from({ length: matrix.cases + 1 }, () => randomBytes(32).toString('base64url'))
  const control = join(run, 'control.json')
  await writeFile(control, JSON.stringify({ enabled: true, version: 'v1', stage: 'pilot', invites: invites.map(hash) }),
    { mode: 0o600 })
  const env = {
    MODEL_MODE: 'fake', ZHIHU_MODE: 'fake', FEATURE_MEMORY_CHAT: 'true', FEATURE_RETRIEVAL_CHAT: 'true',
    FEATURE_TASK_MODE: 'true', FEATURE_DECISIONS: 'true', FEATURE_CLAIM_CHECK: 'true', P2_ISOLATED: 'true',
    P1_DB_NAME: 'prism_p1_beta', P1_DB_PORT: process.env.P1_DB_PORT ?? '33084', P2_CONTROL_FILE: control,
    P2_TRUSTED_PROXY: '127.0.0.1', P2_LEGACY_ORIGIN: 'https://legacy.prism.test',
  }
  let mysqlVersion, journalDir
  const db = connect(env)
  try {
    const { rows: [mysql] } = await sql`select version() as version`.execute(db)
    assert.match(mysql.version, /^8\.4\./)
    await migrateIsolation(db)
    mysqlVersion = mysql.version
    env.P2_JOURNAL_DIR = journalDir = await directory(db)
    // 每个浏览器套件是独立场景。上一套件留下的全站派发滑窗（每分钟 60 次）会让紧接着的套件被真实限流拒绝。
    // 只清空本机测试库的滑窗快照，保留密钥和删除清单。
    await clearRate(journalDir)
  } finally { await db.destroy() }

  const tls = execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-nodes', '-days', '1', '-subj', '/CN=beta.prism.test', '-addext', 'subjectAltName=DNS:beta.prism.test',
    '-keyout', '-', '-out', '-'], { stdio: ['ignore', 'pipe', 'ignore'] })
  let api, serve
  const pages = secureServer({ key: tls, cert: tls }, (req, res) => serve(req, res))
  const port = await listen(pages)
  const host = 'beta.prism.test:' + port
  const origin = env.P2_ORIGIN = 'https://' + host
  const faults = faultControl()
  const records = (name, site) => scenarios.map(row => ({
    title: row.query, sourceId: row.id, url: 'https://' + name + '.example/' + row.id,
    text: row.web[site], robots: 'allow', addresses: ['1.1.1.1'],
  }))
  const providers = {
    alpha: { records: records('alpha', 0) },
    beta: { records: records('beta', 1), respond: async () => 'unknown' },
  }

  async function start() {
    api = await startApi(env, 0, {
      decision: { beforeExpert: faults.beforeExpert, providers },
      // 剖面按理解度放行。旁路模型只为本人原话产出覆盖证据，账本照常逐字核验与计分。
      modelFor: ({ lane }) => lane === 'side' ? seededUnderstandingModel() : undefined,
    })
    serve = pagesHandler({
      port: Number(new URL(api.origin).port),
      proxyHeaders: request => ({
        host, 'x-forwarded-proto': 'https', 'x-forwarded-for': request.socket.remoteAddress,
      }),
    })
  }
  try { await start() } catch (error) { await close(pages); throw error }

  return {
    origin, run, faults, mysqlVersion,
    async guest(index, { width, height, hasTouch }) {
      const proxy = await localProxy(host, port, index)
      const context = await browser.newContext({ viewport: { width, height }, hasTouch, isMobile: hasTouch,
        locale: 'zh-CN', ignoreHTTPSErrors: true, proxy: { server: proxy.server }, serviceWorkers: 'block' })
      const page = await context.newPage()
      const errors = []
      page.setDefaultTimeout(10_000)
      page.on('pageerror', error => errors.push(error.name))
      page.on('request', request => {
        if (request.url().startsWith('http') && !request.url().startsWith(origin + '/')) errors.push('非本机请求')
      })
      const finish = async () => { await context.close(); await proxy.close() }
      try {
        await page.goto(origin + '/#/p1')
        const invitation = page.getByLabel('邀请凭证')
        await invitation.waitFor()
        await invitation.fill(invites[index]).catch(() => { throw new Error('无法填写本机临时邀请凭证') })
        // WebKit on Linux can report zero maxTouchPoints in a touch context.
        // Observe the trusted touch event delivered by the engine itself.
        const contact = hasTouch && await page.evaluateHandle(() => {
          const result = { pressed: false }
          addEventListener('touchstart', event => {
            result.pressed = event.isTrusted && event.touches.length > 0
          }, { once: true, capture: true, passive: true })
          return result
        })
        const enter = page.getByRole('button', { name: '进入内测' })
        const [session] = await Promise.all([
          page.waitForResponse(response => response.url() === origin + '/api/p1/session'),
          hasTouch ? enter.tap() : enter.click(),
        ])
        assert.equal(session.status(), 204)
        if (contact) {
          assert((await contact.jsonValue()).pressed)
          await contact.dispose()
        }
        await page.getByRole('navigation', { name: '事项导航' }).waitFor()
        return { page, errors, finish }
      } catch (error) { await finish(); throw error }
    },
    async restart() { await api.close(); await start() },
    // 每条独立用例从空的限流滑窗开始：先停本机测试服务，再清本机测试库的滑窗快照，最后重新启动。
    // 全站每分钟 60 次派发、同址每分钟 5 次进站等真实限额都不变，用例内的请求照常受限。
    async resetRate() {
      await api.close()
      await clearRate(journalDir)
      await start()
    },
    async close() { await close(pages); await api.close() },
  }
}
