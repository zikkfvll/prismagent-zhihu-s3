import assert from 'node:assert/strict'
import { test } from 'node:test'
import { join, resolve } from 'node:path'
import { writeFile } from 'node:fs/promises'
import { chromium } from 'playwright-core'
import { startBetaPreview } from './beta-wire-preview.mjs'
import { ledgerModelFor } from './beta-wire-model.mjs'
import { buildBetaPages } from '../../scripts/beta/build-pages.mjs'

const out = resolve('output/playwright')
const dist = join(out, 'dist')
const topic = '毕业后读研还是直接工作？'
const direct = process.env.PUBLIC_ENTRY === '1'
test('隔离入口 → 勘探 → 引用 → 修改回答 → 本人确认路线与判断 → 刷新回看', async t => {
  await buildBetaPages(dist)
  const p = await startBetaPreview({ dist, invites: direct ? 0 : 4, env: { FEATURE_DECISIONS: 'true' }, options: { modelFor: ledgerModelFor } })
  t.after(() => p.close())
  const browser = await chromium.launch()
  t.after(() => browser.close())
  for (const [i, width] of [375,1280].entries()) {
    const ctx = await browser.newContext({ viewport: { width, height: 812 }, locale: 'zh-CN', reducedMotion: 'reduce',
      ignoreHTTPSErrors: true, proxy: { server: p.proxy } })
    const page = await ctx.newPage()
    page.setDefaultTimeout(10000)
    const errors = [], commands = []
    page.on('pageerror', e => errors.push(e.message))
    page.on('request', r => {
      const url = new URL(r.url())
      if (url.pathname.startsWith('/api/') && !url.pathname.startsWith('/api/p1/')) errors.push(url.pathname)
      if (direct && r.headers()['x-prism-invite']) errors.push('unexpected invite header')
      if (url.pathname.endsWith('/commands')) commands.push(r.postDataJSON())
    })
    page.on('response', r => { if (r.status() >= 400) errors.push([r.status(), new URL(r.url()).pathname]) })
    const shot = async name => {
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
      await page.screenshot({ path: join(out, `${width}-${name}.png`), animations:'disabled' })
      if (process.env.BETA_AXE) {
        if (!await page.evaluate(() => !!window.axe)) await page.addScriptTag({ path: join(out,'node_modules/axe-core/axe.min.js') })
        const violations = await page.evaluate(async () => (await window.axe.run()).violations.map(({id,impact,nodes}) => ({id,impact,targets:nodes.map(n=>n.target)})))
        await writeFile(join(out,`${width}-${name}.json`), JSON.stringify(violations,null,2))
        assert.deepEqual(violations, [], `${width} ${name}: ${JSON.stringify(violations)}`)
      }
    }
    const button = name => page.getByRole('button', { name, exact:true })
    const input = page.getByRole('textbox', { name:'自己的回答' })
    const trigger = page.locator('.coverage-trigger')
    const panel = page.locator('.prism-chat-coverage-panel')
    try {
      await page.goto(p.origin)
      if (!direct) {
        await page.getByLabel('邀请凭证').waitFor()
        await shot('gate')
        await page.getByLabel('邀请凭证').fill(p.invites[i])
        await button('进入内测').click()
      }
      await page.getByLabel('此刻的问题').waitFor()
      if (direct) assert.doesNotMatch(await page.locator('body').innerText(), /内测|邀请码|邀请凭证/)
      assert.equal(await button('岔路实验室').count(), 0)
      const landscape = page.locator(width === 375 ? '.mobile-home-landscape img' : '.pdf-home .plate-img').first()
      await landscape.evaluate(img => img.decode())
      await page.evaluate(() => document.fonts.ready)
      await shot('home')
      await page.getByLabel('此刻的问题').fill(topic)
      await button('开始认知勘探').click()
      await input.and(page.locator(':enabled')).waitFor()
      await input.fill('手上存款大概 2 万')
      await button(/^(提交|发送)$/).click()
      await page.locator('.prism-recall-receipt').filter({ hasText:'存款' }).first().waitFor()
      await shot('chat')
      await page.getByRole('button',{ name:/引用.*存款/ }).first().click()
      await page.locator('.thread mark').first().waitFor()
      await button('修改回答').first().click()
      await input.fill('手上存款大概 3 万')
      await shot('edit')
      await button(/^(提交|发送)$/).click()
      await page.locator('.thread').getByText('手上存款大概 3 万',{exact:true}).waitFor()
      await trigger.click()
      await panel.getByText('确认路线与保存判断').click()
      await panel.getByLabel('路线一').fill('读研')
      await panel.getByLabel('路线二').fill('直接工作')
      await shot('confirm')
      await button('确认路线').click()
      await panel.getByLabel('我的判断').fill('先申请实习')
      await button('保存判断草稿').click()
      await button('确认存版').click()
      await panel.getByText(/判断第 1 版.*先申请实习/).waitFor()
      await shot('decision')
      await p.restart()
      await page.reload()
      await trigger.click()
      await panel.getByText('确认路线与保存判断').click()
      await panel.getByText(/判断第 1 版.*先申请实习/).waitFor()
      await panel.getByText('确认路线与保存判断').click()
      await shot('memory')
      assert.deepEqual(commands.map(c=>c.kind),['chat','chat','edit','decision_configure','decision_draft','decision_save'])
      // chat 写原话和完成答复各推进一次，其余手动命令各推进一次。
      assert.deepEqual(commands.map(c=>c.expectedVersion),[0,2,4,5,6,7])
      assert.deepEqual(errors,[])
    } catch (e) { console.log(errors, await page.locator('body').ariaSnapshot()); throw e }
    finally { await ctx.close() }
  }
})
