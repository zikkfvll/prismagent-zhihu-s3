// 引用定位、「我记住了什么」和一次更正的浏览器验收：本地 Pages 构建 + 假模型，1280 与 375 两种宽度。
// 先运行 node scripts/build-pages.mjs。设置 RECALL_SHOTS=<目录> 时在关键状态截图（目录应在仓库外）。
import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
import { startLocalPreview } from '../../worker/test/e2e/local-preview.mjs'

const shots = process.env.RECALL_SHOTS
const topic = '毕业后读研还是直接工作？家里不太支持读研。'
const replies = [
  [/比较/, '读研 / 直接工作'],
  [/倾向/, '可能更想先工作'],
  [/考虑/, '想先攒点钱再说'],
  [/现实条件/, '手上存款大概 2 万'],
  [/什么时候/, '年底前要决定'],
  [/经验/, '实习过一次'],
]

// 问句只能在这一轮的审查结束（思考状态变为 done）之后出现；运行中露出问句或回答卡就记一次泄漏。
function watchQuestions() {
  window.recallLeaks = []
  const check = () => {
    for (const group of document.querySelectorAll('.prism-thinking-group')) {
      if (!group.querySelector('.prism-thinking[data-state="running"]')) continue
      const text = [...group.querySelectorAll('.msg.ai .ai-text:not(.reflection):not([role="status"])')]
        .map(node => node.textContent.trim()).filter(Boolean)
      if (text.length || group.querySelector('.answer-prompt')) window.recallLeaks.push(text.join(' | ') || 'answer-prompt')
    }
  }
  new MutationObserver(check).observe(document, { subtree: true, childList: true, characterData: true, attributes: true })
}

async function run(browser, origin, width, height, mobile) {
  const context = await browser.newContext({ viewport: { width, height }, hasTouch: mobile, isMobile: mobile, reducedMotion: 'reduce' })
  context.setDefaultTimeout(15_000)
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  const commands = []
  page.on('request', request => {
    if (request.method() === 'POST' && request.url().endsWith('/commands')) commands.push(request.postDataJSON()?.command?.type)
  })
  await page.addInitScript(watchQuestions)
  const snap = name => shots && page.screenshot({ path: `${shots}/recall-${width}-${name}.png` })
  const input = page.getByRole('textbox', { name: '自己的回答' })
  const submit = page.getByRole('button', { name: /^(提交|发送)$/ })
  const receipts = page.locator('.prism-recall-receipt')
  const trigger = page.locator('.coverage-trigger')
  const panel = page.locator('.prism-chat-coverage-panel')
  const answered = () => page.waitForResponse(response => response.url().endsWith('/commands') &&
    response.request().postDataJSON()?.command?.type === 'answer')

  // 当前问句：最后一条已完成的 AI 提问（有选项时也显示在回答卡里）。
  const latest = () => page.evaluate(() => [...document.querySelectorAll('.thread .msg.ai:not(.note) p.ai-text:not(.reflection):not([role="status"])')]
    .at(-1)?.innerText ?? '')

  /** 按当前问句回答一轮，等下一问出现。返回本轮的问句。 */
  async function answer(text) {
    await input.and(page.locator(':enabled')).waitFor()
    const question = await latest()
    const reply = text ?? replies.find(([pattern]) => pattern.test(question))?.[1] ?? '暂时没有了'
    await input.fill(reply)
    await Promise.all([answered(), submit.click()]).catch(async error => {
      if (process.env.RECALL_DEBUG) {
        await page.screenshot({ path: process.env.RECALL_DEBUG + '/stuck.png' })
        console.log('STUCK', question)
      }
      throw error
    })
    await page.locator('.thread').getByText(reply, { exact: true }).last().waitFor()
    await page.waitForFunction(previous => {
      const nodes = document.querySelectorAll('.thread .msg.ai:not(.note) p.ai-text:not(.reflection):not([role="status"])')
      return nodes.length && nodes[nodes.length - 1].innerText !== previous &&
        !document.querySelector('.prism-thinking[data-state="running"]')
    }, question)
    // 了解度过线后会弹出「已具备初步认知勘探条件」，选择继续对话。
    await page.waitForTimeout(300)
    const more = page.getByRole('button', { name: '继续深入对话' })
    if (await more.isVisible()) await more.click()
    await input.and(page.locator(':enabled')).waitFor()
    if (process.env.RECALL_DEBUG) console.log('Q', question, '→', reply, '|', await receipts.allInnerTexts())
    return question
  }

  await page.goto(origin + '/?source=team')
  await page.getByLabel('此刻的问题').fill(topic)
  await page.getByRole('button', { name: '开始认知勘探', exact: true }).click()
  await page.waitForURL('**/chat')
  await input.and(page.locator(':enabled')).waitFor()

  // 1. 回答到「现实条件」，下一问之前出现带角标的「已记下」回执。
  for (let turn = 0; turn < 8; turn++) if (/现实条件/.test(await answer())) break
  const limitReceipt = receipts.filter({ hasText: '限制「手上存款大概 2 万」' })
  await limitReceipt.waitFor()
  await snap('1-receipt')

  // 2. 点角标：滚到原话、只标出被引用的那一段、焦点落在标记上；「回到引用处」把焦点还回角标。
  const chip = limitReceipt.locator('.prism-cite').last()
  assert.equal(await chip.getAttribute('data-state'), 'current')
  await chip.click()
  const mark = page.locator('mark.prism-recall-mark')
  await mark.waitFor()
  assert.equal(await mark.innerText(), '手上存款大概 2 万')
  assert.equal(await page.locator('mark.prism-recall-mark').count(), 1)
  assert.ok(await mark.evaluate(node => node === document.activeElement), 'the quoted span takes focus')
  const box = await mark.boundingBox()
  assert.ok(box && box.y >= 0 && box.y + box.height <= height, 'the quoted span is in view')
  // 触屏点过角标后不留引用气泡，原话下面的「修改回答」不被压住。
  if (mobile) {
    assert.equal(await chip.evaluate(node => getComputedStyle(node, '::after').opacity), '0')
    const target = await chip.boundingBox()
    assert.ok(target.width >= 24 && target.height >= 24, 'the touch target is large enough')
  }
  await page.locator('.thread .msg.user', { has: mark }).getByRole('button', { name: '修改回答' }).waitFor()
  await snap('2-cite')
  await page.getByRole('button', { name: '回到引用处' }).click()
  assert.ok(await chip.evaluate(node => node === document.activeElement), 'focus returns to the chip')
  assert.equal(await mark.count(), 0)

  // 3. 只用键盘：Enter 打开引用，Esc 回到角标。
  await chip.focus()
  await page.keyboard.press('Enter')
  await mark.waitFor()
  assert.ok(await mark.evaluate(node => node === document.activeElement))
  await page.keyboard.press('Escape')
  assert.ok(await chip.evaluate(node => node === document.activeElement), 'Escape returns to the chip')

  // 4. 快速连点不同角标：始终只有一处高亮，不报错。
  const chips = page.locator('.prism-cite:not([disabled])')
  const total = await chips.count()
  for (let i = 0; i < 12; i++) await chips.nth(i % total).click({ noWaitAfter: true })
  await mark.waitFor()
  assert.equal(await page.locator('mark.prism-recall-mark, .prism-recall-whole').count(), 1)
  await page.getByRole('button', { name: '回到引用处' }).click()

  // 5. 「我记住了什么」：每条有类型、状态和出处；AI 整理的条件待确认，可以确认。
  await trigger.click()
  await panel.getByRole('heading', { name: '我记住了什么' }).waitFor()
  const limit = panel.locator('div:has(> .prism-recall-value)').filter({ hasText: '手上存款大概 2 万' })
  await limit.getByText('条件 · 待确认').waitFor()
  await panel.getByText('事实 · 已确认').first().waitFor()
  await limit.getByRole('button', { name: '定位到原话「手上存款大概 2 万」' }).waitFor()
  await snap('3-panel')
  await limit.getByRole('button', { name: '确认' }).click()
  await limit.getByText('条件 · 已确认').waitFor()

  // 6. 更正一次就生效：连点保存只发一条 reviseAnswer；旧值标为已更正，新值替上。
  await limit.getByRole('button', { name: '更正「手上存款大概 2 万」' }).click()
  const field = panel.getByRole('textbox', { name: '把回答「手上存款大概 2 万」更正为' })
  await field.fill('手上存款大概 5 万')
  const save = panel.getByRole('button', { name: '保存' })
  const revised = page.waitForResponse(response => response.url().endsWith('/commands') &&
    response.request().postDataJSON()?.command?.type === 'reviseAnswer')
  await save.click()
  await save.click({ noWaitAfter: true, timeout: 500 }).catch(() => {})
  await field.press('Enter', { timeout: 500 }).catch(() => {})
  assert.ok((await revised).ok())
  await panel.locator('.prism-recall-old', { hasText: '手上存款大概 2 万' }).getByText('条件 · 已更正').waitFor()
  // 更正一次就生效：现值只剩新值，旧值不再混在里面。
  assert.equal(await limit.locator('.prism-recall-value > span').first().innerText(), '手上存款大概 5 万')
  await page.waitForTimeout(300)
  assert.equal(commands.filter(type => type === 'reviseAnswer').length, 1, 'a correction is sent once')
  await snap('4-corrected')
  await trigger.click()

  // 7. 旧回执的引用改为「已被更正」，并指向新值；新值点开定位到改写后的原话。
  const stale = receipts.filter({ hasText: '限制「手上存款大概 2 万」' }).locator('.prism-cite[data-state="corrected"]')
  await stale.first().waitFor()
  await page.locator('.prism-recall-stale').getByRole('button', { name: '，现为「手上存款大概 5 万」' }).waitFor()
  await stale.first().click()
  await page.locator('.prism-recall-whole, mark.prism-recall-mark[data-stale]').waitFor()
  await snap('5-stale')
  await page.getByRole('button', { name: '回到引用处' }).click()

  // 8. 再问一轮：新的回执只引用当前有效的原话。
  const count = await receipts.count()
  await answer()
  const fresh = receipts.nth(count).locator('.prism-cite')
  assert.ok(await fresh.count() > 0)
  for (const state of await fresh.evaluateAll(nodes => nodes.map(node => node.dataset.state))) assert.equal(state, 'current')

  // 9. 断网后恢复：继续对话不受影响。
  await context.setOffline(true)
  await page.waitForTimeout(500)
  await context.setOffline(false)
  await answer()

  // 10. 刷新后回执、更正记录仍在。新条目不能沿用旧值的确认。
  const receiptText = await receipts.allInnerTexts()
  await page.reload()
  await input.and(page.locator(':enabled')).waitFor()
  await page.waitForFunction(n => document.querySelectorAll('.prism-recall-receipt').length >= n, receiptText.length)
  assert.deepEqual(await receipts.allInnerTexts(), receiptText)
  assert.ok(await page.locator('.prism-cite[data-state="corrected"]').count() > 0)
  await trigger.click()
  await panel.locator('.prism-recall-old', { hasText: '手上存款大概 2 万' }).waitFor()
  await limit.getByText('条件 · 待确认').waitFor()
  await snap('6-reload')
  await trigger.click()

  // 11. 从气泡再改一次，同一条回答的两个旧版本都能回看，第一版引用不能误指第二版。
  const bubble = page.locator('.thread .msg.user', { hasText: '手上存款大概 5 万' }).first()
  await bubble.getByRole('button', { name: '修改回答' }).click()
  assert.equal(await input.inputValue(), '手上存款大概 5 万')
  await input.fill('手上存款大概 12 万')
  const [again] = await Promise.all([
    page.waitForResponse(response => response.url().endsWith('/commands') &&
      response.request().postDataJSON()?.command?.type === 'reviseAnswer'),
    submit.click(),
  ])
  assert.ok(again.ok())
  await page.locator('.thread').getByText('手上存款大概 12 万', { exact: true }).waitFor()
  await page.locator('.prism-recall-stale').getByRole('button', { name: '，现为「手上存款大概 12 万」' }).first().waitFor()
  assert.equal(await stale.first().getAttribute('data-quote'), '手上存款大概 2 万')
  await trigger.click()
  await panel.locator('.prism-recall-value').getByText('手上存款大概 12 万', { exact: true }).waitFor()
  await panel.locator('.prism-recall-value').getByText('实习过一次', { exact: true }).waitFor()
  for (const value of ['手上存款大概 2 万', '手上存款大概 5 万'])
    await panel.locator('.prism-recall-old').getByRole('button', { name: '定位到原话「' + value + '」' }).waitFor()
  assert.deepEqual(await page.evaluate(() => window.recallLeaks), [], 'no question shows before the review finishes')

  // 12. 只在本地假上游新建的访客中删除，旧聊天标签页不能再写回更正和原话。
  const profile = await context.newPage()
  console.log(`Checking workspace cleanup ${width}`)
  await profile.goto(origin + '/#/profile/data', { waitUntil: 'domcontentloaded' })
  await profile.getByRole('button', { name: '删除在线数据', exact: true }).click()
  const stored = () => Object.keys(localStorage).filter(key => key.startsWith('prism.recall.'))
  assert.ok((await profile.evaluate(stored)).length > 0)
  await Promise.all([
    page.waitForEvent('load'),
    profile.getByRole('button', { name: '确认删除', exact: true }).click(),
  ])
  assert.deepEqual(await page.evaluate(stored), [])
  assert.deepEqual(errors, [])
  await context.close()
  console.log(`PASS recall ${width}`)
}

const browser = await chromium.launch({ channel: 'chrome', executablePath: process.env.CHROMIUM_EXECUTABLE })
const runtime = startLocalPreview('fake', () => new Response(null, { status: 403 }), { competition: true })
try {
  const { origin } = await runtime.ready
  await run(browser, origin, 1280, 800, false)
  await run(browser, origin, 375, 812, true)
} finally {
  await runtime.dispose?.()
  await browser.close()
}
