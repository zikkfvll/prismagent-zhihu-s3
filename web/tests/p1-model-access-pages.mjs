import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { buildCompetitionPages } from '../../scripts/competition-pages.mjs'

test('P1 server artwork: rejected draft, masked API settings and fake fallback', async t => {
  const root = fileURLToPath(new URL('../../', import.meta.url))
  const out = await mkdtemp(root + 'web/.model-test-')
  t.after(() => rm(out, { recursive: true, force: true }))
  await buildCompetitionPages(root, out, { backend: 'p1' })
  const browser = await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage({ serviceWorkers: 'block', reducedMotion: 'reduce' })
  page.setDefaultTimeout(4500)
  let lastFour = null, fake = false, reads = 0
  await page.route('**/*', route => {
    const req = route.request()
    const { origin, pathname } = new URL(req.url())
    if (origin !== 'https://offline.invalid') return route.abort()
    if (pathname === '/') return route.fulfill({ path: out + '/index.html', headers: { 'Content-Security-Policy': "script-src 'self'" } })
    if (/^\/v21\/[a-zA-Z0-9_.-]+$/.test(pathname)) return route.fulfill({ path: out + pathname })
    const reply = (json, status = 200) => route.fulfill({ status, json })
    if (pathname === '/api/p1/access') return reply({ mode: 'open', features: {} })
    if (pathname === '/api/p1/session') return route.fulfill({ status: 204 })
    if (pathname === '/api/p1/matters') return reply({ matters: [] })
    if (pathname.endsWith('/commands')) return reply({ error: 'personal_api_required' }, 422)
    if (pathname === '/api/p1/model-access') {
      reads++
      if (fake) return reply({}, 404)
      if (reads === 1) return reply({}, 503)
      if (req.method() === 'POST') lastFour = req.postDataJSON().key?.slice(-4) ?? null
      return reply({ remaining: 0, configured: !!lastFour, lastFour })
    }
    return reply({}, 404)
  })
  await page.goto('https://offline.invalid/')
  const question = page.getByLabel('此刻的问题')
  await question.fill('毕业后读研还是直接工作？')
  const click = name => page.getByRole('button', { name, exact: true }).click()
  await click('开始认知勘探')
  const model = page.locator('.personal-model')
  await click('重新载入')
  await model.getByText('0 / 2').waitFor()
  for (const suffix of ['1234', '5678']) {
    if (lastFour) await click('更换配置')
    await model.locator('input[type=password]').fill('offline-example-' + suffix)
    await click('保存配置')
    await model.getByText('•••• ' + suffix, { exact: false }).waitFor()
    assert.equal(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage, document.body.innerText]).includes('offline-example-')), false)
  }
  await click('移除配置')
  await model.locator('input[type=password]').waitFor()
  assert.equal(lastFour, null)
  await click('返回刚才的问题')
  assert.equal(await question.inputValue(), '毕业后读研还是直接工作？')
  fake = true
  const before = reads
  const response = page.waitForResponse(r => r.url().endsWith('/model-access'))
  await page.goto('https://offline.invalid/#/profile/data')
  await response
  await page.getByText('导出数据', { exact: true }).waitFor()
  assert.ok(reads > before)
  assert.equal(await model.isVisible(), false)
})
