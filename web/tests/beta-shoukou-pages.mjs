// 收口批次（T5）：FEATURE_* 全开时，原站版式内的材料、长期记忆、任务模式、五层剖面、失败标记与实验室三路线。
// 模拟模型（¥0）只验证界面接线与权限流程，不代表真实模型质量。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { mkdir, writeFile } from 'node:fs/promises'
import { chromium } from 'playwright-core'
import { startBetaPreview } from './beta-wire-preview.mjs'
import { ledgerModelFor } from './beta-wire-model.mjs'
import { buildBetaPages } from '../../scripts/beta/build-pages.mjs'

const out = resolve('output/playwright')
const dist = join(out, 'dist-shoukou')
const shots = process.env.T5_SHOTS ?? join(homedir(), '.prismagent/shoukou-1219/T5-shots')
const widths = (process.env.T5_WIDTHS ?? '1280,375').split(',').map(Number)
const flags = { FEATURE_DECISIONS: 'true', FEATURE_MEMORY_CHAT: 'true', FEATURE_RETRIEVAL_CHAT: 'true', FEATURE_TASK_MODE: 'true', FEATURE_CLAIM_CHECK: 'true' }

test('收口功能全开：材料、记忆、任务、剖面、三路线实验室与可访问性', async t => {
  await buildBetaPages(dist)
  await mkdir(shots, { recursive: true })
  const p = await startBetaPreview({ dist, invites: 4, env: flags, options: { modelFor: ledgerModelFor } })
  t.after(() => p.close())
  const browser = await chromium.launch()
  t.after(() => browser.close())
  for (const [i, width] of widths.entries()) {
    const ctx = await browser.newContext({ viewport: { width, height: 812 }, locale: 'zh-CN', reducedMotion: 'reduce',
      ignoreHTTPSErrors: true, proxy: { server: p.proxy } })
    const page = await ctx.newPage()
    page.setDefaultTimeout(12000)
    const errors = [], requests = []
    page.on('pageerror', e => errors.push(e.message))
    page.on('console', msg => { if (/Content Security Policy/i.test(msg.text())) errors.push(msg.text().slice(0, 180)) })
    if (process.env.BETA_AXE) await page.addInitScript({ path: join(out, 'node_modules/axe-core/axe.min.js') })
    page.on('request', r => {
      const url = new URL(r.url())
      if (url.pathname.startsWith('/api/p1/')) requests.push(r.method() + ' ' + url.pathname + (url.pathname.endsWith('/commands') ? ' ' + JSON.stringify(r.postDataJSON()).slice(0, 160) : ''))
    })
    page.on('response', r => { if (r.status() >= 400) errors.push([r.status(), new URL(r.url()).pathname]) })
    const shot = async name => {
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${width} ${name} 横向溢出`)
      await page.screenshot({ path: join(shots, `${width}-${name}.png`), animations: 'disabled' })
      if (process.env.BETA_AXE) {
        const violations = await page.evaluate(async () => (await window.axe.run()).violations
          .filter(v => v.impact === 'serious' || v.impact === 'critical')
          .map(({ id, impact, nodes }) => ({ id, impact, targets: nodes.map(n => n.target) })))
        assert.deepEqual(violations, [], `${width} ${name}: ${JSON.stringify(violations)}`)
      }
    }
    const button = name => page.getByRole('button', { name, exact: true })
    const input = page.getByRole('textbox', { name: '自己的回答' })
    const send = page.locator('.answer-submit')
    const trigger = page.locator('.coverage-trigger')
    const panel = page.locator('.prism-chat-coverage-panel')
    try {
      await page.goto(p.origin)
      await page.getByLabel('邀请凭证').fill(p.invites[i])
      await button('进入内测').click()
      await page.getByLabel('此刻的问题').fill('毕业后读研还是直接工作？')
      await button('开始认知勘探').click()
      await input.and(page.locator(':enabled')).waitFor()
      // UX-08：创建事项前不请求 GET /matters/:id，不重复请求 /access。
      // 领凭证前后各查一次 /access（session 回 204 不带状态），之后不再重复；事项建好前不读 /matters/:id。
      assert.equal(requests.filter(r => r === 'GET /api/p1/access').length, 2, requests.join('\n'))
      const created = requests.findIndex(r => r.includes('/commands'))
      assert.ok(!requests.slice(0, created).some(r => /^GET \/api\/p1\/matters\/[^/]+$/.test(r)), requests.join('\n'))

      // UX-06：发送键 ≥40×40 且有可读名称（含改答状态）。
      const sizeOk = async () => {
        const box = await send.boundingBox()
        assert.ok(box.width >= 40 && box.height >= 40, `${width} 发送键 ${box.width}×${box.height}`)
        assert.match(await send.getAttribute('aria-label'), /^(提交|发送|发送中)$/)
      }
      await sizeOk()
      await input.fill('手上存款大概 2 万')
      await send.click()
      await page.locator('.prism-recall-receipt').filter({ hasText: '存款' }).first().waitFor()
      await input.fill('因为想先积累实习经历')
      await send.click()
      await page.locator('.thread').getByText('因为想先积累实习经历', { exact: true }).waitFor()
      await input.and(page.locator(':enabled')).waitFor()
      await page.locator('.answer-submit:not([aria-busy="true"])').waitFor()
      await button('修改回答').first().click()
      await sizeOk()
      await input.fill('手上存款大概 3 万')
      await send.click()
      await page.locator('.thread').getByText('手上存款大概 3 万', { exact: true }).waitFor()
      await shot('chat')

      // 材料：粘贴 → 加入 → 面板列出 → 查看原文。
      await page.getByRole('button', { name: '添加材料或开始任务' }).click()
      const sheet = page.getByRole('dialog', { name: '补充材料与任务' })
      await sheet.getByLabel('把要读的材料粘贴在这里').fill('读研每年学费约一万元。奖学金通常能覆盖一半学费。')
      await shot('compose')
      await sheet.getByRole('button', { name: '加入材料' }).click()
      await sheet.getByText(/材料已加入本事项/).waitFor()
      await sheet.getByRole('tab', { name: '上传 .txt / .md' }).click()
      await sheet.locator('input[type=file]').setInputFiles({ name: '实习.md', mimeType: 'text/markdown', buffer: Buffer.from('# 实习\n暑期实习每月补贴三千元。') })
      await sheet.getByText(/材料已加入本事项/).waitFor()
      await sheet.getByRole('tab', { name: '任务模式' }).click()
      await sheet.getByLabel('执行计划（每行一步）').fill('整理两条路线各自的风险\n列出还需要核实的信息')
      await sheet.getByRole('list', { name: '计划预览' }).getByRole('listitem').nth(1).waitFor()
      await shot('task-plan')
      await sheet.getByRole('button', { name: '关闭' }).click()

      await trigger.click()
      await panel.getByRole('heading', { name: '长期记忆' }).waitFor()
      const materials = panel.getByRole('list', { name: '本事项材料' }).getByRole('listitem')
      await materials.nth(1).waitFor()
      await shot('memory-panel')
      await materials.first().getByRole('button', { name: '查看原文' }).click()
      const viewer = page.getByRole('dialog', { name: '材料原文' })
      await viewer.getByText(/学费/).first().waitFor()
      await shot('material-viewer')
      await viewer.getByRole('button', { name: '关闭' }).click()
      // 长期记忆：打开授权 → 记住一句原话。
      // 撤权一份材料：转入「已撤权材料」，原文不可再读。
      await materials.nth(1).getByRole('button', { name: '撤权' }).click()
      await panel.getByRole('list', { name: '已撤权材料' }).getByRole('listitem').first().waitFor()
      const grant = panel.getByRole('switch', { name: '允许记住我说过的话，并在之后的回答里引用' })
      await grant.click()
      await page.waitForFunction(el => el.checked, await grant.elementHandle())
      await panel.getByText('从本事项记住一句原话').click()
      await panel.getByRole('button', { name: '记住这句' }).first().click()
      await panel.getByRole('list', { name: '已记下的原话' }).getByRole('listitem').first().waitFor()
      await shot('memory-saved')
      await trigger.click()

      // 任务模式：计划预览 → 确认 → 进度卡（模拟模型下很快结束）。
      await page.getByRole('button', { name: '添加材料或开始任务' }).click()
      await sheet.getByRole('tab', { name: '任务模式' }).click()
      await sheet.getByLabel('执行计划（每行一步）').fill('整理两条路线各自的风险\n列出还需要核实的信息')
      await sheet.getByRole('button', { name: '确认计划，开始任务' }).click()
      await sheet.waitFor({ state: 'detached', timeout: 60000 })
      const task = page.locator('section.prism-task-card')
      await task.waitFor()
      await shot('task-card')

      // 五层认知剖面：未达门槛时给出准备卡，说清还缺什么。
      const matterId = /#\/m\/([^/]+)/.exec(page.url())[1]
      await page.goto(p.origin + '/#/m/' + matterId + '/board')
      await page.getByRole('heading', { name: '五层认知剖面' }).waitFor()
      await page.getByText('生成前的准备').waitFor()
      await shot('profile-prepare')

      // 实验室：三条路线全部进入比较，长路线名不截断；只填变量名 + 选方案即可添加。
      await page.goto(p.origin + '/#/')
      await page.getByLabel('此刻的问题').fill('下一步怎么安排？')
      await page.locator('.mode-fork').click()
      const field = name => page.getByLabel(name, { exact: true })
      await page.getByText('请先补充两条路线。').waitFor()
      await shot('lab-empty')
      const long = '先在本地找一份与专业相关的全职工作再看机会'
      for (const name of ['读研', '直接工作', long]) {
        await button('添加路线').click()
        await field('路线短名').fill(name)
        assert.equal(await field('路线短名').inputValue(), name)
        await button('加入路线').click()
      }
      await button('开始比较').and(page.locator(':enabled')).click()
      await button('＋ 添加变量').waitFor()
      const paths = page.getByRole('group', { name: '选择实验路径' }).getByRole('button')
      assert.deepEqual(await paths.evaluateAll(list => list.map(b => b.textContent.replace(/\s+/g, ''))),
        ['A读研', 'B直接工作', 'C' + long])
      await shot('lab-three')
      await button('＋ 添加变量').click()
      await field('变量名称').fill('每周可投入小时')
      await page.getByRole('checkbox', { name: '读研', exact: true }).check()
      await shot('lab-variable')
      await button('添加到实验').click()
      await page.getByRole('dialog', { name: '添加变量' }).waitFor({ state: 'detached' })
      await page.locator('[data-variable-id]').filter({ hasText: '每周可投入小时' }).first().waitFor()

      assert.deepEqual(errors, [])
    } catch (e) {
      console.log(errors, requests.slice(-30), await page.locator('body').ariaSnapshot().catch(() => ''))
      await page.screenshot({ path: join(out, `t5-fail-${width}.png`) }).catch(() => {})
      throw e
    } finally { await ctx.close() }
  }
})
