// 与 .github/workflows/p1.yml 一致。npm ci 后用 CHROMIUM_EXECUTABLE 指向 Chrome，或运行
// ./node_modules/.bin/playwright-core install --with-deps chromium。npm run db:p1 默认绑定 127.0.0.1:33084。
// FEATURE_MEMORY_CHAT=true FEATURE_RETRIEVAL_CHAT=true FEATURE_TASK_MODE=true npm run migrate:p1
// node scripts/build-pages.mjs && node web/tests/p1-pages.mjs
// Node 与 Pages 都使用随机环回端口。故障注入仅中断传输或切换离线模型脚本，权限、服务端响应与账本均走真实实现。
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { chromium } from 'playwright-core'
import { fakeModel } from '@prism/model/fake'
import { startApi } from '../../apps/api/src/start.ts'
import { pagesHandler } from './p1-preview.mjs'

const shots = process.env.RECALL_SHOTS
const env = { ...process.env, FEATURE_MEMORY_CHAT: 'true', FEATURE_RETRIEVAL_CHAT: 'true', FEATURE_TASK_MODE: 'true' }
let hold
async function visit(browser, origin, width, height) {
  const mobile = width < 500
  const ctx = await browser.newContext({ viewport: { width, height }, reducedMotion: 'reduce', hasTouch: mobile, isMobile: mobile })
  ctx.setDefaultTimeout(15_000)
  const page = await ctx.newPage()
  const errors = [], streams = [], requests = []
  await ctx.route('**/*', route => {
    const url = new URL(route.request().url())
    if (origin !== url.origin || url.pathname.startsWith('/api/') && !url.pathname.startsWith('/api/p1/')) {
      errors.push('非预期请求 ' + url.pathname)
      return route.abort()
    }
    return route.continue()
  })
  page.on('pageerror', e => errors.push(e.message))
  page.on('request', r => {
    if (r.url().endsWith('/commands')) requests.push(r.postDataJSON())
  })
  page.on('response', r => {
    if (r.url().endsWith('/events')) streams.push(r.status())
  })
  const snap = name => shots && page.screenshot({ path: shots + '/p1-' + width + '-' + name + '.png' })
  const button = (name, root = page) => root.getByRole('button', { name, exact: true })
  const open = name => button(name, page.locator('nav')).click()
  const input = page.getByRole('textbox', { name: '你的消息' })
  const send = async text => {
    const index = await page.locator('article').count()
    await input.fill(text)
    await button('发送').click()
    await input.and(page.locator(':enabled')).waitFor()
    await page.locator('article').nth(index).locator('.p1-reply').waitFor()
  }
  const fit = async () => assert.deepEqual(await page.locator('main, .p1-layout, .p1-thread, nav').evaluateAll(nodes =>
    nodes.filter(n => n.scrollWidth > n.clientWidth + 1).map(n => n.className || n.tagName)), [])
  const inView = async locator => assert.ok(await locator.evaluate(node => {
    const { left, right, top, bottom } = node.getBoundingClientRect()
    const pane = node.closest('.p1-thread, main').getBoundingClientRect()
    const header = document.querySelector('header').getBoundingClientRect()
    const hit = document.elementFromPoint((left + right) / 2, (top + bottom) / 2)
    return top >= Math.max(header.bottom, pane.top) && bottom <= Math.min(innerHeight, pane.bottom) && node.contains(hit)
  }), '焦点或标题被遮挡 ' + locator)
  try {
    await page.goto(origin + '/#/p1')
    await input.waitFor()
    assert.match(page.url(), /#\/p1\/[\w-]+\/chat$/)
    await fit()
    await snap('start')
    if (!mobile) {
      const paste = text => input.evaluate((node, value) => {
        const clipboardData = new DataTransfer()
        clipboardData.setData('text/plain', value)
        return node.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData }))
      }, text)
      const short = '示'.repeat(499) + '📆'
      assert.equal(await paste(short), true)
      assert.equal(await paste(short + '长'), false)
      assert.equal(await page.getByLabel('粘贴材料').inputValue(), short + '长')
      assert.equal(requests.length, 0)
      await button('允许读取并添加').click()
      await button('撤销读取').waitFor()
      assert.equal(requests[0].kind, 'material_add')
      assert.equal(requests[0].expectedVersion, 0)
      await button('撤销读取').click()
      await page.getByText(/已撤销读取/).waitFor()
      await button('删除材料').click()
      await button('确认删除').click()
      await page.getByText(/已撤销读取/).waitFor({ state: 'detached' })
      await open('对话')
    }
    await send('我喜欢清晨')
    assert.equal(requests.at(-1).expectedVersion, 0)
    await button(/引用 1，定位到原话/).click()
    assert.equal(await page.locator('mark:focus').textContent(), '我喜欢清晨')
    await inView(page.locator('mark:focus'))
    await fit()
    if (mobile) assert.deepEqual(await page.locator('nav button, .p1-tools button, .prism-cite').evaluateAll(nodes => nodes.filter(n =>
      n.offsetWidth < 44 || n.offsetHeight < 44).map(n => n.textContent)), [])
    await snap('cite')
    await button('回到引用处').click()
    await inView(page.locator('.prism-cite:focus'))
    await button('摘录到记忆').press('Enter')
    await inView(page.locator('h1:focus'))
    await page.keyboard.press('Tab')
    const rights = page.locator('fieldset input[type=checkbox]')
    assert.equal(await rights.count(), 4)
    await inView(page.locator('fieldset legend'))
    await inView(page.locator('fieldset input:focus'))
    assert.equal(await page.locator('input:checked').count(), 0)
    for (const grant of await rights.all()) await grant.check()
    await button('保存权限').click()
    await button('确认保存摘录').click()
    await page.getByText('仅此事项', { exact: false }).waitFor()
    await inView(page.locator('fieldset legend'))
    await inView(page.locator('h2:focus'))
    await fit()
    await snap('memory')
    await page.getByLabel('本轮引用', { exact: true }).check()
    await button('回到对话，使用所选记忆').click()
    await send('清晨开放吗')
    assert.equal(requests.at(-1).memoryIds.length, 1)
    assert.equal(requests.at(-1).expectedConsentVersion, 1)
    const second = page.locator('article').nth(1)
    await button(/引用 1，定位到原话/, second).press('Enter')
    assert.equal(await page.locator('mark:focus').textContent(), '我喜欢清晨')
    await inView(page.locator('mark:focus'))
    await page.keyboard.press('Escape')
    await inView(second.locator('.prism-cite:focus'))
    await page.getByLabel('本次忽略记忆').check()
    await open('我记住了什么')
    await open('对话')
    assert.equal(await page.getByLabel('本次忽略记忆').isChecked(), true)
    await send('今天的安排')
    assert.equal(requests.at(-1).ignoreMemory, true)
    assert.equal(requests.at(-1).memoryIds, undefined)
    await open('我记住了什么')
    await button('删除').click()
    await page.getByLabel('删除范围').selectOption('all')
    await button('确认删除').click()
    await page.getByText('目前没有可查看的记忆。').waitFor()
    await open('对话')
    assert.equal(await second.locator('.p1-reply').count(), 0)
    await open('材料')
    if (mobile) await page.getByLabel('粘贴材料').fill('开放时间为清晨。')
    else {
      await page.getByLabel('或选择文本附件').setInputFiles({ name: '时间.txt', mimeType: 'text/plain', buffer: Buffer.from('开放时间为清晨。') })
      await page.locator('textarea').filter({ visible: true }).waitFor()
    }
    await button('允许读取并添加').click()
    await button('撤销读取').waitFor()
    await open('对话')
    await send('清晨开放吗')
    await page.getByText(/材料「.*清晨/).waitFor()
    await open('任务')
    await page.getByLabel('执行计划').fill('核资料\n写报告')
    await button('确认计划与额度，开始任务').click()
    await button('确认继续').waitFor()
    await page.getByText(/模拟计费，不实际扣款/).waitFor()
    await fit()
    await snap('paused')
    await page.reload()
    await button('确认继续').click()
    await page.getByText('本地模拟任务已完成。').waitFor()
    await open('材料')
    await button('删除材料').click()
    await button('确认删除').click()
    await button('撤销读取').waitFor({ state: 'detached' })
    await open('对话')
    assert.equal(await page.getByText(/材料「/).count(), 0)
    await button('更正').first().click()
    await page.getByLabel('更正原话').fill('我改成喜欢傍晚了')
    await button('保存更正').click()
    await page.getByText('我改成喜欢傍晚了').waitFor()
    await open('任务')
    await page.getByText('事项、授权或可用版本已变化，旧任务内容不可读取。').waitFor()
    await open('对话')
    assert.doesNotMatch(await page.locator('main').innerText(), /我喜欢清晨/)
    const latch = Promise.withResolvers()
    hold = latch.resolve
    await input.fill('先停一下')
    await button('发送').click()
    const timer = setTimeout(() => latch.reject(Error('模型未进入待取消状态')), 10_000)
    try { await latch.promise } finally { clearTimeout(timer) }
    await button('停止').click()
    await input.and(page.locator(':enabled')).waitFor()
    assert.equal(requests.at(-1).kind, 'chat_cancel')
    assert.equal(requests.at(-1).targetRequestId, requests.at(-2).requestId)
    await fit()
    assert.ok(streams.length >= 2 && streams.every(status => status === 200))
    assert.deepEqual(await page.evaluate(() => [localStorage.length, sessionStorage.length, document.cookie]), [0, 0, ''])
    assert.deepEqual(errors, [])
    assert.equal(await page.getByRole('alert').count(), 0)
    console.log('PASS 发布页 + Node + MySQL', width, '原话、更正、记忆授权与忽略、材料、暂停刷新与继续、停止')
  } catch (error) {
    console.error('失败时的控件', width, errors, requests.map(r => r.kind), (await page.locator('body').innerText()).slice(0, 500))
    await snap('failed')
    throw error
  } finally { await ctx.close() }
}

async function corrections(browser, origin) {
  const context = await browser.newContext({ viewport: { width: 375, height: 812 }, hasTouch: true, isMobile: true })
  context.setDefaultTimeout(15_000)
  const page = await context.newPage()
  const button = name => page.getByRole('button', { name, exact: true })
  const send = async text => {
    const index = await page.locator('article').count()
    await page.getByLabel('你的消息').fill(text)
    await button('发送').click()
    await page.locator('article').nth(index).locator('.p1-reply').waitFor()
    await page.getByLabel('你的消息').and(page.locator(':enabled')).waitFor()
  }
  try {
    await page.goto(origin + '/#/p1')
    await send('我喜欢清晨')
    await button('摘录到记忆').click()
    const excerpt = page.getByLabel('本轮允许摘录我选中的原话')
    const retain = page.getByLabel('允许保留我确认的记忆')
    await excerpt.check()
    await retain.check()
    await button('保存权限').click()
    await button('确认保存摘录').click()
    await button('从原话更正').waitFor()
    assert.equal(await page.getByLabel('本轮引用', { exact: true }).count(), 0)
    await button('对话').click()
    await send('我喜欢傍晚')
    await button('我记住了什么').click()
    assert.equal(await excerpt.isChecked(), false)
    assert.equal(await retain.isChecked(), true)
    await excerpt.check()
    await button('保存权限').click()
    await page.getByText('请先允许本轮摘录和保留。').waitFor({ state: 'detached' })
    await button('从原话更正').click()
    assert.equal(await page.getByLabel('要摘录的原话').inputValue(), '我喜欢傍晚')
    assert.equal(await button('确认更正').isDisabled(), true)
    await page.getByRole('group', { name: '勾选需要替换的说法' }).getByRole('checkbox').check()
    await button('确认更正').click()
    await page.locator('section q', { hasText: '我喜欢傍晚' }).first().waitFor()
    await retain.uncheck()
    await button('确认撤回并更新').click()
    await page.getByText('目前没有可查看的记忆。').waitFor()
    console.log('PASS 未授引用仍可管理、过期临时权限不清除旧记忆、勾选更正及撤权')
  } catch (error) {
    console.error('记忆管理', (await page.locator('body').innerText()).slice(0, 500))
    throw error
  } finally { await context.close() }
}

// 真实提交成功后中断回程，再从浏览器原样重试。尾部损坏用假模型注入，不伪造服务响应。
let broken
function modelFor({ lane }) {
  if (lane !== 'body' || !broken) return
  const tail = broken === 'tail'
  return {
    async *generate(req, ...args) {
      const ask = req.tools.find(tool => tool.function.name === 'ask_user')
      const name = ask ? 'ask_user' : 'answer'
      const target = ask?.function.parameters.properties.target?.enum[0]
      const start = target ? '{"target":' + JSON.stringify(target) + ',' : '{'
      const delta = argsDelta => ({ type: 'tool_call_delta', index: 0, callId: 'failure', name, argsDelta })
      const script = [
        ...(tail ? [delta(start + '"segments":[{"cites":[],"text":"先确认这一段。"}')] : []),
        delta(tail ? '],"next":[],"segments":[{"cites":[],"text":"不可显示"}]}' : '{}'),
        { type: 'usage', providerRequestId: crypto.randomUUID(), usage: { inputMissTokens: 100, inputHitTokens: 0, outputTokens: 10 } },
        { type: 'done', stopReason: 'tool_calls' },
      ]
      yield* fakeModel([{ events: script, intervalMs: tail ? 250 : 0 }]).generate(req, ...args)
    },
    discardReasoning() {},
  }
}
async function failures(browser, origin) {
  const context = await browser.newContext()
  context.setDefaultTimeout(15_000)
  const page = await context.newPage()
  const copies = []
  let offline = false
  await page.route('**/api/p1/matters/**', async route => {
    const r = route.request()
    if (r.url().endsWith('/commands')) {
      copies.push(r.postData())
      if (copies.length === 1) {
        assert.equal((await route.fetch()).status(), 200)
        offline = true
        return route.abort('connectionreset')
      }
      offline = false
    }
    return offline && !r.url().endsWith('/events') ? route.abort('internetdisconnected') : route.continue()
  })
  const button = name => page.getByRole('button', { name, exact: true })
  const start = async text => {
    await page.getByLabel('你的消息').fill(text)
    await button('发送').click()
  }
  try {
    await page.goto(origin + '/#/p1')
    await start('断线后核对')
    await button('按原请求重试').click()
    await page.locator('article .p1-reply').waitFor()
    assert.equal(copies.length, 2)
    assert.equal(copies[0], copies[1])
    assert.equal(await page.locator('article').count(), 1)
    await page.evaluate(() => {
      window.tail = { seen: false, lost: false }
      new MutationObserver(() => {
        if (document.querySelector('[data-preview]')?.textContent.includes('先确认这一段')) window.tail.seen = true
        if (window.tail.seen && !document.body.textContent.includes('先确认这一段')) window.tail.lost = true
      }).observe(document.body, { childList: true, subtree: true, characterData: true })
    })
    broken = 'tail'
    await start('尾部损坏测试')
    const temporary = page.getByText(/本轮临时回复/)
    await temporary.waitFor()
    assert.match(await page.locator('main').innerText(), /先确认这一段/)
    assert.doesNotMatch(await page.locator('main').innerText(), /不可显示/)
    assert.deepEqual(await page.evaluate(() => window.tail), { seen: true, lost: false })
    await page.reload()
    await page.getByText('尾部损坏测试').waitFor()
    assert.equal(await temporary.count(), 0)
    broken = 'empty'
    await start('本轮无效')
    await temporary.waitFor()
    assert.match(await page.locator('main').innerText(), /程序提示/)
    const other = await context.newPage()
    await other.goto(page.url())
    await other.getByRole('button', { name: '更正' }).first().click()
    await other.getByLabel('更正原话').fill('改为明天')
    await other.getByRole('button', { name: '保存更正' }).click()
    await page.getByText('改为明天').waitFor()
    assert.equal(await temporary.count(), 0)
    await context.clearCookies()
    await page.evaluate(() => window.dispatchEvent(new Event('online')))
    await page.getByRole('alert').waitFor()
    assert.equal(await page.locator('main').count(), 0)
    assert.doesNotMatch(await page.locator('body').innerText(), /改为明天|本轮无效/)
    console.log('PASS 回程中断同号重试、尾段失败和程序提示仅本页显示、跨页更正及会话丢失清除')
  } catch (error) {
    console.error('断线或尾段测试', (await page.locator('body').innerText()).slice(0, 600))
    throw error
  } finally { broken = undefined; await context.close() }
}

const api = await startApi(env, 0, { sweepMs: 0, modelFor, async beforeModel({ lane, signal }) {
  if (!hold || lane !== 'body') return
  hold()
  hold = undefined
  await once(signal, 'abort', { signal: AbortSignal.timeout(10_000) })
} })
const server = createServer(pagesHandler({ port: new URL(api.origin).port }))
let browser
try {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = 'http://127.0.0.1:' + server.address().port
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE })
  await visit(browser, origin, 1280, 820)
  await visit(browser, origin, 375, 812)
  await failures(browser, origin)
  await corrections(browser, origin)
} finally {
  await browser?.close()
  server.closeAllConnections()
  server.close()
  await api.close()
}
