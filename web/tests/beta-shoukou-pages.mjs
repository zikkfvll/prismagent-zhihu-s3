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
    const errors = [], requests = [], commands = []
    page.on('pageerror', e => errors.push(e.message))
    page.on('console', msg => { if (/Content Security Policy/i.test(msg.text())) errors.push(msg.text().slice(0, 180)) })
    if (process.env.BETA_AXE) await page.addInitScript({ path: join(out, 'node_modules/axe-core/axe.min.js') })
    page.on('request', r => {
      const url = new URL(r.url())
      if (url.pathname.endsWith('/commands') && r.method() === 'POST') commands.push(r.postDataJSON().kind)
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

      // T5b 主张核查：每条回答只挂一个「核查 · N 句」小标签，默认收起；展开后逐句大白话标签，问句标「信息有待获取」。
      const claim = page.locator('details.prism-claim').first()
      await claim.waitFor()
      assert.equal(await claim.evaluate(el => el.open), false)
      assert.match(await claim.locator('summary').innerText(), /^核查 · \d+ 句/)
      assert.equal(await page.locator('.prism-claim-list li').filter({ hasText: '依据不足' }).filter({ hasText: /[？?]$/ }).count(), 0)
      await claim.locator('summary').click()
      await claim.locator('.prism-claim-tag').first().waitFor()
      for (const tag of await claim.locator('.prism-claim-tag').allInnerTexts()) assert.match(tag, /^(已核实|存疑|AI 建议|AI 建议（依据不足）|信息有待获取)$/)
      await shot('claim-open')
      await claim.locator('summary').click()

      // T5b 一次性提示：长期记忆在哪里；关掉后刷新不再出现。
      const hint = page.getByRole('note', { name: '长期记忆在哪里' })
      await hint.waitFor()
      await hint.getByRole('button', { name: '知道了' }).click()
      await hint.waitFor({ state: 'detached' })
      await page.reload()
      await input.and(page.locator(':enabled')).waitFor()
      assert.equal(await hint.count(), 0)

      // T5b 进度面板：没到 60% 时说明还可以补充什么，并给「去补充 / 先看看剖面页」入口。
      await trigger.click()
      const guide = panel.getByRole('region', { name: '理解进度与下一步' })
      await guide.waitFor()
      assert.match(await guide.innerText(), /60%/)
      await guide.getByRole('button', { name: '去补充' }).waitFor()
      await page.waitForTimeout(400)
      await shot('progress-guide')
      await trigger.click()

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
      // T5b：门槛还挡着时就地补齐倾向、每条路线一句理由和一个条件（前提可选），整理后能生成剖面。
      const prep = page.getByRole('region', { name: '生成前的准备' })
      assert.equal(await button('生成认知剖面').isDisabled(), true)
      await prep.getByRole('radio', { name: '读研' }).check()
      for (const box of await prep.locator('.prism-field input').all()) if (!await box.inputValue()) await box.fill('补一句：家里能支持两年')
      const bar = prep.getByRole('progressbar')
      const initialScore = Number(await bar.getAttribute('aria-valuenow'))
      assert.ok(initialScore < 60)
      await button('从对话整理路线与理由').click()
      await prep.getByText(/^已整理的路线：/).waitFor()
      assert.equal(Number(await bar.getAttribute('aria-valuenow')), initialScore)
      assert.ok(await button('生成认知剖面').isDisabled())
      await button('← 回认知勘探').click()
      for (const text of [
        '读研还是直接工作，预算只有三万元，我看重学习机会。我更倾向读研，前提是有奖学金，不确定能否录取。',
        '先就业还是继续读研，每月生活费两千元，我也在意独立生活。我还是想先读研，家里能支持两年，导师名额还没定。',
      ]) {
        await input.and(page.locator(':enabled')).waitFor()
        await input.fill(text)
        await send.click()
        await page.locator('.thread').getByText(text, { exact: true }).waitFor()
        await page.locator('.answer-submit:not([aria-busy="true"])').waitFor()
      }
      const milestone = page.getByRole('dialog', { name: '已具备初步认知勘探条件。' })
      await milestone.waitFor()
      const reached = Number(/认知完成度\s*(\d+)%/.exec(await milestone.innerText())?.[1])
      assert.ok(reached >= 60)
      await milestone.getByRole('button', { name: '继续深入对话' }).click()
      await milestone.waitFor({ state: 'hidden' })
      assert.ok((await trigger.getAttribute('aria-label')).includes(`${reached}%`))
      await trigger.click()
      await guide.getByRole('button', { name: '生成认知剖面' }).waitFor()
      assert.equal(await guide.locator('.prism-dimension-head').count(), 6)
      await guide.getByText(/已了解：.*导师名额还没定/).waitFor()
      assert.ok((await guide.locator('.prism-dimension-head small').allInnerTexts()).every(s => parseInt(s, 10) >= 60))
      await shot('progress-ready')
      await guide.getByRole('button', { name: '生成认知剖面' }).click()
      await prep.getByRole('button', { name: '生成认知剖面' }).and(page.locator(':enabled')).waitFor()
      assert.equal(Number(await bar.getAttribute('aria-valuenow')), reached)
      await shot('profile-prepared')
      const beforeRun = commands.length
      await button('生成认知剖面').click()
      await page.getByRole('navigation', { name: '剖面五层' }).waitFor({ timeout: 60000 })
      assert.deepEqual(commands.slice(beforeRun).filter(kind => kind.startsWith('decision_')), ['decision_configure', 'decision_run'])
      await shot('profile-board')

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

      // T5b 时间机器：两次存版后在 #/time 刷新仍能回看，列表里有两个版本，决策情景对比可用。
      await button('＋ 添加变量').click()
      await field('变量名称').fill('奖学金能否拿到')
      await field('变量类型').selectOption('binary')
      await field('选项一').fill('能拿到')
      await field('选项二').fill('拿不到')
      await page.getByRole('checkbox', { name: '读研', exact: true }).check()
      await button('添加到实验').click()
      await page.getByRole('dialog', { name: '添加变量' }).waitFor({ state: 'detached' })
      const judge = async (option, scenario, stance) => {
        await button(option).click()
        await button('保存实验情景').click()
        await field('情景名称').fill(scenario)
        await page.locator('.v2-lab-save-form').getByRole('button', { name: '保存情景', exact: true }).click()
        await page.locator('.v2-lab-save-form').waitFor({ state: 'detached' })
        await button(width < 760 ? '形成判断' : '形成我的判断').click()
        await field('我的判断').fill(stance)
        await button('保存我的判断').click()
        await button('我的认知历程').waitFor()
      }
      await judge('能拿到', '奖学金到手', '拿到奖学金就读研')
      await page.goto(p.origin + '/#/')
      await button('岔路实验室').click()
      await judge('拿不到', '奖学金落空', '拿不到奖学金就先工作')
      await page.goto(p.origin + '/#/')
      await button(width < 760 ? '时间机器' : '认知时间机器').click()
      await page.waitForURL(/#\/time/)
      await page.reload()
      // 刷新后直接回到时间机器（手机端标题在顶栏里，不是页面标题，按标签页判断）。
      await page.getByRole('button', { name: '决策情景对比' }).or(page.getByRole('tab', { name: '决策情景对比' })).first().waitFor({ timeout: 20000 })
      if (width >= 760) {
        await button('按列表查看记录').click()
        for (const stance of ['拿到奖学金就读研', '拿不到奖学金就先工作']) await page.getByText(stance).first().waitFor()
      }
      await shot('time-reload')
      await page.getByRole('button', { name: '决策情景对比' }).or(page.getByRole('tab', { name: '决策情景对比' })).first().click()
      for (const name of ['奖学金到手', '奖学金落空']) await page.getByText(name, { exact: true }).first().waitFor()
      await shot('time-compare')

      assert.deepEqual(errors, [])
    } catch (e) {
      console.log(errors, requests.slice(-30), await page.locator('body').ariaSnapshot().catch(() => ''))
      await page.screenshot({ path: join(out, `t5-fail-${width}.png`) }).catch(() => {})
      throw e
    } finally { await ctx.close() }
  }
})
