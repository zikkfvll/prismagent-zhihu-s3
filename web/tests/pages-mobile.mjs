import assert from 'node:assert/strict'
import { readdir } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium, devices, webkit } from 'playwright-core'
import { uid } from '@prism/shared/domain/id'
import { scenarioGuides } from '@prism/shared/domain/scenarios'
import { startLocalPreview as startMiniflarePreview } from '../../worker/test/e2e/local-preview.mjs'

// PRISM_PAGES_RUNTIME=selfhost 时改用自托管运行器（scripts/selfhost），其余步骤完全相同。
const startLocalPreview = process.env.PRISM_PAGES_RUNTIME === 'selfhost'
  ? (await import('../../scripts/selfhost/test/harness.mjs')).startSelfHostPreview
  : startMiniflarePreview

async function checkWorkspaceRetries(browser, settings, origin) {
  const page = await browser.newPage(settings)
  const calls = { session: 0, workspace: 0 }
  const error = page.getByRole('heading', { name: '无法读取访客工作区' })
  const status = attempt => page.getByText('网络较慢，正在重试…（第 ' + attempt + ' 次）', { exact: true })
  try {
    await page.clock.install()
    for (const endpoint of ['session', 'workspace']) {
      await page.route('**/api/' + endpoint, route => {
        const attempt = ++calls[endpoint]
        if (attempt === 1) return // Leave this request pending until the client aborts it.
        if (attempt === 2 || (endpoint === 'workspace' && attempt === 4)) return route.abort()
        return route.continue()
      })
    }
    let requested = page.waitForRequest('**/api/session')
    let workspacesLoaded = 0
    const refreshed = page.waitForResponse(response => response.url().endsWith('/api/workspace') &&
      response.ok() && ++workspacesLoaded === 2)
    await page.goto(origin + '/')
    await requested
    for (const firstRetry of [1, 3]) {
      await page.clock.fastForward(20_000)
      await status(firstRetry).waitFor()
      assert.equal(await error.count(), 0)
      await page.clock.fastForward(1000)
      await status(firstRetry + 1).waitFor()
      assert.equal(await error.count(), 0)
      requested = firstRetry === 1 ? page.waitForRequest('**/api/workspace') : null
      await page.clock.fastForward(2000)
      if (requested) await requested
    }
    await page.getByLabel('此刻的问题').waitFor()
    // The initial workspace SSE refresh fails once after startup. It must retry in the background.
    await refreshed
    assert.deepEqual(calls, { session: 3, workspace: 5 })
    assert.equal(await error.count(), 0)
  } finally {
    await page.close()
  }

  const failed = await browser.newPage(settings)
  try {
    await failed.clock.install()
    await failed.route('**/api/workspace', route => route.abort())
    await failed.goto(origin + '/')
    for (const [index, ms] of [1000, 2000, 4000, 8000].entries()) {
      await failed.getByText('网络较慢，正在重试…（第 ' + (index + 1) + ' 次）', { exact: true }).waitFor()
      await failed.clock.fastForward(ms)
    }
    await failed.getByRole('heading', { name: '无法读取访客工作区' }).waitFor()
    await failed.getByText('网络连接不稳定，请检查网络后重试。', { exact: true }).waitFor()
    const reopen = failed.getByRole('button', { name: '重新打开' })
    await failed.unroute('**/api/workspace')
    await reopen.click()
    await failed.getByLabel('此刻的问题').waitFor()
  } finally {
    await failed.close()
  }
  console.log('PASS ' + browser.browserType().name() + ' workspace startup retries, background refresh and re-open')
}

async function checkSlowMatterConnection(browser, settings, origin) {
  const page = await browser.newPage(settings)
  try {
    await page.addInitScript(() => {
      const originalFetch = window.fetch
      let disconnect
      window.addEventListener('test:disconnect-matter', () => disconnect?.())
      window.fetch = async (url, init) => {
        const response = await originalFetch(url, init)
        if (!/\/api\/matters\/[^/]+\/events(?:\?|$)/.test(String(url)) || !response.ok || !response.body) return response
        const body = response.body.pipeThrough(new TransformStream({
          start(controller) { disconnect = () => controller.terminate() },
        }))
        return new Response(body, { status: response.status, headers: response.headers })
      }
    })
    await page.clock.install()
    await page.goto(origin + '/')
    await page.getByRole('button', { name: '升学与科研方案选择', exact: true }).click()
    const held = Promise.withResolvers()
    const events = /\/api\/matters\/[^/]+\/events(?:\?|$)/
    const requests = []
    page.on('request', request => { if (events.test(request.url())) requests.push(request.url()) })
    await page.route(events, route => { held.resolve(route) }, { times: 1 })
    const firstRequest = page.waitForRequest(events)
    await page.getByRole('button', { name: '开始认知勘探', exact: true }).click()
    await firstRequest
    const first = await held.promise
    const connecting = page.getByText('正在连接事项…', { exact: true })
    await connecting.waitFor()
    await page.clock.fastForward(20_000)
    assert.equal(await connecting.isVisible(), true)
    assert.equal(requests.length, 1)
    const error = page.getByRole('heading', { name: '无法读取访客工作区' })
    assert.equal(await error.count(), 0)
    await first.continue()
    const prompt = page.locator('.answer-prompt')
    await prompt.waitFor()
    assert.equal(await connecting.count(), 0)
    assert.equal(await error.count(), 0)
    console.log('PASS WebKit iPhone 13 receives the first question after 20 seconds awaiting SSE headers')

    const input = page.getByRole('textbox', { name: '自己的回答' })
    const activeQuestion = '.thread .msg.ai.live[data-agent-phase="waiting"] .ai-text'
    const prompts = new Set([await page.locator(activeQuestion).innerText()])
    let cursor = -1
    for (let cut = 0; cut < 2; cut++) {
      const held = Promise.withResolvers()
      await page.route(events, route => { held.resolve(route) }, { times: 1 })
      const requested = page.waitForRequest(events)
      await page.evaluate(() => window.dispatchEvent(new Event('test:disconnect-matter')))
      const request = await requested
      const reconnect = await held.promise
      const since = new URL(request.url()).searchParams.get('since')
      assert.match(since, /^\d+$/)
      assert.equal(request.headers()['last-event-id'], since)
      assert.ok(Number(since) > cursor)
      cursor = Number(since)
      await page.getByText('事项连接中断，正在重连…', { exact: true }).waitFor()
      assert.equal(await error.count(), 0)

      // Commit a new answer while the stream is disconnected, then let the client catch up.
      const answer = page.waitForResponse(response => response.url().endsWith('/commands') &&
        response.request().postDataJSON()?.command?.type === 'answer')
      await input.fill(cut === 0 ? '我在比较问卷调查还是公开数据' : '我更倾向问卷调查')
      await page.getByRole('button', { name: /^(提交|发送)$/ }).click()
      assert.ok((await answer).ok())
      await reconnect.continue()
      await page.waitForFunction(({ selector, previous }) => {
        const text = document.querySelector(selector)?.textContent
        return text && !previous.includes(text)
      }, { selector: activeQuestion, previous: [...prompts] })
      prompts.add(await page.locator(activeQuestion).innerText())
    }
    assert.equal(prompts.size, 3)
    assert.equal(await error.count(), 0)
    console.log('PASS WebKit iPhone 13 resumes the matter and receives the next question after each of two cuts')
  } finally {
    await page.close()
  }
}

async function checkWebKitStartup(origin) {
  const browser = await webkit.launch()
  try {
    // Match the HTTPS origin that WebKit needs to accept the Secure visitor cookie.
    const phone = { ...devices['iPhone 13'], ignoreHTTPSErrors: true }
    const entry = origin + '/?source=wechat'
    const page = await browser.newPage(phone)
    await page.addInitScript(() => { delete AbortSignal.any })
    const scripts = new Set()
    page.on('request', request => {
      if (request.resourceType() === 'script') scripts.add(request.url())
    })

    // Share roughly 1.5 Mbps across the static responses. The local API stays real and uses fake upstreams.
    let transferEnds = 0
    await page.route(url => url.origin === origin && (url.pathname === '/' || url.pathname.startsWith('/v21/')), async route => {
      const response = await route.fetch()
      const body = await response.body()
      transferEnds = Math.max(transferEnds, performance.now()) + body.length * 8 / 1500
      await delay(transferEnds - performance.now(), undefined, { ref: false })
      if (!page.isClosed()) await route.fulfill({ response, body })
    })
    const start = performance.now()
    await page.goto(entry, { waitUntil: 'commit' })
    await page.getByText('正在加载 PrismAgent…', { exact: true }).waitFor({ timeout: 1000 })
    const loadingMs = Math.round(performance.now() - start)
    assert.ok(loadingMs < 1000, 'Loading message appeared after ' + loadingMs + ' ms')
    const question = page.getByLabel('此刻的问题')
    await question.waitFor({ timeout: 30_000 })
    const readyMs = Math.round(performance.now() - start)
    assert.equal(await page.getByText('正在加载 PrismAgent…', { exact: true }).count(), 0)
    assert.equal(await page.evaluate(() => typeof AbortSignal.any), 'undefined')
    await question.fill('我该选科研还是先工作？')
    const created = page.waitForResponse(response => response.url() === origin + '/api/commands' &&
      response.request().postDataJSON()?.command?.type === 'start')
    await page.getByRole('button', { name: '开始认知勘探', exact: true }).click()
    const result = await (await created).json()
    assert.ok(result.ok && result.data.created)
    await page.locator('.mobile-chat-bar').waitFor()
    const module = await page.evaluate(() => {
      const head = document.getElementById('mobile-head').content
      return new URL(head.querySelector('script[type="module"]').getAttribute('src'), document.baseURI).href
    })
    const [loader, classic] = scripts
    assert.ok(loader && classic && classic !== module)
    await page.unrouteAll({ behavior: 'ignoreErrors' })
    await page.close()

    for (const [asset, stalled] of [[loader, false], [classic, false], [module, false], [classic, true], [module, true]]) {
      const retryPage = await browser.newPage(phone)
      if (stalled) await retryPage.clock.install()
      await retryPage.route(asset, route => stalled ? undefined : route.abort(), { times: 1 })
      const requested = retryPage.waitForRequest(asset)
      await retryPage.goto(entry, { waitUntil: 'commit' })
      await requested
      if (stalled) await retryPage.clock.fastForward(20_000)
      const retry = retryPage.getByRole('button', { name: '加载失败，点此重试', exact: true })
      await retry.waitFor({ timeout: 3000 })
      await retry.click()
      await retryPage.getByLabel('此刻的问题').waitFor()
      assert.equal(retryPage.url(), entry)
      await retryPage.close()
    }
    console.log('PASS WebKit iPhone 13 at 1.5 Mbps: loading in ' + loadingMs + ' ms, input in ' + readyMs + ' ms, legacy abort signals and startup recovery')
    await checkWorkspaceRetries(browser, phone, origin)
    await checkSlowMatterConnection(browser, phone, origin)
  } finally {
    await browser.close()
  }
}

const legacyOptions = ['其他（我自己说）', '我来说说自己的情况', '我想自己写', '以上都不是']
// Simulate messages already persisted before the server-side option filter existed.
function injectLegacyOptions({ legacyOptions }) {
  const originalFetch = window.fetch
  window.fetch = async (url, init) => {
    const response = await originalFetch(url, init)
    if (!/\/api\/matters\/[^/]+\/events(?:\?|$)/.test(String(url)) || !response.ok || !response.body) return response
    let buffered = ''
    const stream = response.body.pipeThrough(new TextDecoderStream()).pipeThrough(new TransformStream({
      async transform(chunk, output) {
        const lines = (buffered + chunk).split('\n')
        buffered = lines.pop()
        for (const line of lines) {
          if (!line.startsWith('data: ')) { output.enqueue(line + '\n'); continue }
          const frame = JSON.parse(line.slice(6))
          const held = window.testThinking
          if (held && frame.type === 'message' && frame.message.kind === 'question') {
            if (!frame.message.done) held.messageId = frame.message.id
            if (frame.message.done && frame.message.id === held.messageId) await held.gate
          }
          const assessment = sessionStorage.getItem('test-assessment')
          if (assessment && (frame.matter || frame.set)) Object.assign(frame.matter ?? frame.set, JSON.parse(assessment))
          const messages = frame.matter?.messages ?? [frame.message]
          for (const message of messages) {
            if (sessionStorage.getItem('test-limit') && message?.kind === 'question') {
              message.kind = 'limit'
              message.text = '已到本轮问答上限。可以继续补充，也可以停止问答，先生成剖面。'
              delete message.options
              continue
            }
            if (message?.kind !== 'question' || !message.options) continue
            message.options.items.push(...legacyOptions.map(text => ({ text, alone: true })))
            if (message.options.items.some(item => item.text === '先工作')) {
              message.options.multi = false
              message.options.items.find(item => item.text === '先工作').alone = true
            }
          }
          output.enqueue('data: ' + JSON.stringify(frame) + '\n')
        }
      },
    })).pipeThrough(new TextEncoderStream())
    return new Response(stream, { status: response.status, headers: response.headers })
  }
}

async function checkBoardEligibility(page) {
  const facts = { topic: '选择课题', routes: '问卷或访谈', reason: '有访谈经验', limit: '不确定' }
  const generate = page.getByRole('button', { name: '生成认知剖面', exact: true })
  const cases = [
    { missing: 'routes', understanding: 97, eligible: false },
    { missing: null, understanding: 59, eligible: false },
    { missing: null, understanding: 75, oldRoute: true, eligible: false },
    { missing: null, understanding: 75, needsReframe: true, eligible: false },
    { missing: 'reason', understanding: 60, eligible: true },
    { missing: 'limit', understanding: 75, eligible: true },
    { missing: 'topic', understanding: 85, eligible: true },
  ]
  for (const { missing, understanding, eligible, oldRoute, needsReframe } of cases) {
    const known = { ...facts }
    delete known[missing]
    const understandingReason = eligible ? '已说明可选方案。' : '还需澄清本轮回答。'
    await page.evaluate(state => sessionStorage.setItem('test-assessment', JSON.stringify(state)), {
      known, understanding, understandingReason, understandingEnough: !eligible,
      ...(needsReframe && { topicBasis: { revision: 2, needsReframe: true, boardBasedOnOldTopic: false, labBasedOnOldTopic: false } }),
      routeLedger: [{
        id: 'acceptance-route', label: '问卷', status: missing === 'routes' ? 'candidate' : 'accepted',
        origin: missing === 'routes' ? 'ai' : 'user', lean: false, inLab: false, revision: 1,
        ...(oldRoute && { basedOnOldTopic: true }),
      }],
    })
    await page.reload()
    await page.getByRole('textbox', { name: '自己的回答' }).and(page.locator(':enabled')).waitFor()
    const coverage = page.locator('.coverage-trigger')
    assert.match(await coverage.getAttribute('aria-label'), new RegExp(understanding + '%'))
    if (!eligible) {
      assert.equal(await generate.count(), 0)
      assert.equal(await page.locator('.prism-chat-milestone[open]').count(), 0)
    } else {
      const milestone = page.getByRole('dialog').getByRole('button', { name: '生成认知剖面' })
      if (understanding === 60) {
        await milestone.waitFor()
        await page.getByRole('button', { name: '继续深入对话' }).click()
      }
      await generate.waitFor()
    }
    await coverage.click()
    await page.getByText(understandingReason, { exact: true }).waitFor()
    const panel = page.locator('.prism-chat-coverage-panel')
    const bounds = await panel.boundingBox()
    const viewport = page.viewportSize()
    assert.ok(bounds && bounds.x >= 0 && bounds.x + bounds.width <= viewport.width,
      'The progress panel must fit inside the viewport: ' + JSON.stringify(bounds))
    assert.equal(await page.locator('.prism-chat-coverage-panel .pending').count(), Number(Object.hasOwn(facts, missing)))
    if (viewport.width === 375 && missing === 'topic') {
      await page.setViewportSize({ width: 812, height: 375 })
      const landscape = await panel.boundingBox()
      assert.ok(landscape && landscape.x >= 0 && landscape.x + landscape.width <= 812,
        'The progress panel must fit in landscape: ' + JSON.stringify(landscape))
      await page.setViewportSize(viewport)
    }
  }
  const chatUrl = page.url()
  await page.evaluate(() => {
    sessionStorage.removeItem('test-assessment')
    sessionStorage.setItem('test-limit', '1')
  })
  for (const understanding of [59, 60]) {
    await page.evaluate(({ facts, understanding }) => sessionStorage.setItem('test-assessment', JSON.stringify({
      known: facts, understanding,
      routeLedger: [{ id: 'limit-route', label: '问卷', status: 'accepted', origin: 'user', lean: false, inLab: false, revision: 1 }],
    })), { facts, understanding })
    await page.reload()
    const group = page.getByRole('group', { name: '可选回答' })
    await group.getByRole('radio', { name: '继续补充' }).waitFor()
    assert.equal(await group.getByRole('radio', { name: '停止问答，生成认知剖面' }).count(), Number(understanding === 60))
    assert.match(await page.locator('.answer-prompt').innerText(), understanding === 60 ? /先生成剖面/ : /是否继续补充/)
  }
  await page.evaluate(() => {
    sessionStorage.removeItem('test-assessment')
    sessionStorage.removeItem('test-limit')
  })
  await page.goto(chatUrl.replace(/\/chat$/, '/board'))
  await page.getByRole('heading', { name: '认知勘探', exact: true }).waitFor()
  assert.equal(await page.locator('.v2-board-topic').count(), 0)
}

async function checkLimitContinuation(page, origin) {
  await page.goto(origin + '/')
  await page.getByLabel('此刻的问题').fill('我想梳理下一步怎么做')
  await page.getByRole('button', { name: '开始认知勘探', exact: true }).click()
  const skip = page.getByRole('button', { name: '暂时跳过', exact: true })
  for (let turn = 0; turn < 20; turn++) {
    const answered = page.waitForResponse(response => response.url().endsWith('/commands') &&
      response.request().postDataJSON()?.command?.type === 'answer')
    await skip.click()
    assert.ok((await answered).ok())
  }
  const group = page.getByRole('group', { name: '可选回答' })
  await group.getByRole('radio', { name: '继续补充' }).check()
  assert.equal(await group.getByRole('radio', { name: '停止问答，生成认知剖面' }).count(), 0)
  const continued = page.waitForResponse(response => response.url().endsWith('/commands') &&
    response.request().postDataJSON()?.command?.type === 'continueChat')
  await page.getByRole('button', { name: /^(提交|发送)$/ }).click()
  assert.ok((await continued).ok())
  await skip.waitFor()
  assert.equal(await group.getByRole('radio', { name: '继续补充' }).count(), 0)
}

async function checkEarlyBoard(page, origin) {
  await page.goto(origin + '/')
  await page.getByLabel('此刻的问题').fill('我想比较两种毕业设计方向')
  const started = page.waitForResponse(response => response.url().endsWith('/commands') &&
    response.request().postDataJSON()?.command?.type === 'start')
  await page.getByRole('button', { name: '开始认知勘探', exact: true }).click()
  const response = await started
  assert.ok(response.ok(), await response.text())
  const input = page.getByRole('textbox', { name: '自己的回答' })
  const submit = page.getByRole('button', { name: /^(提交|发送)$/ })
  const nextQuestion = page.getByRole('button', { name: '暂时跳过', exact: true })
  const milestone = page.getByRole('dialog').getByRole('button', { name: '生成认知剖面', exact: true })
  for (const text of ['做访谈还是分析公开数据', '我有访谈经验，想理解同学做决定时的具体顾虑',
    '我每周只能投入两天，手头没有现成的样本渠道', '导师希望我用六周交出可核对的初稿']) {
    await nextQuestion.or(milestone).filter({ visible: true }).first().waitFor()
    if (await milestone.isVisible()) break
    const answered = page.waitForResponse(response => response.url().endsWith('/commands') &&
      response.request().postDataJSON()?.command?.type === 'answer')
    await input.fill(text)
    await submit.click()
    assert.ok((await answered).ok())
  }
  await milestone.waitFor()
  await milestone.click()
  await page.waitForURL('**/m/*/board')
  await page.locator('.v2-board-topic').waitFor()
}

async function checkFollowup(page) {
  const answers = []
  page.on('request', request => {
    if (request.method() !== 'POST' || !request.url().endsWith('/commands')) return
    const envelope = request.postDataJSON()
    if (envelope?.command?.type === 'answer') answers.push(envelope)
  })
  const group = page.getByRole('group', { name: '可选回答' })
  const prompt = page.locator('.answer-prompt')
  const rows = group.locator('.answer-row')
  const submit = page.getByRole('button', { name: /^(提交|发送)$/ })
  const input = page.getByRole('textbox', { name: '自己的回答' })
  const waitForAnswer = () => page.waitForResponse(response => response.request().method() === 'POST' &&
    response.url().endsWith('/commands') && response.request().postDataJSON()?.command?.type === 'answer')

  const first = group.getByRole('checkbox').first()
  await first.waitFor()
  await page.getByText('可多选；选项不贴切也可以直接写你的情况', { exact: true }).waitFor()
  for (const label of legacyOptions) assert.equal(await group.getByText(label, { exact: true }).count(), 0)
  assert.deepEqual(await rows.locator('span').allTextContents(), ['科研', '先工作'])
  assert.equal(await input.getAttribute('placeholder'), '也可以写下你的回答或补充')
  const firstQuestion = await prompt.innerText()
  await first.check()
  await group.getByRole('checkbox', { name: '先工作' }).check()
  assert.equal(await first.isChecked(), true)
  assert.equal(answers.length, 0)
  await input.fill('我还想补充一点')
  await page.evaluate(() => { window.testThinking = Promise.withResolvers(); window.testThinking.gate = window.testThinking.promise })
  const [multiResponse] = await Promise.all([waitForAnswer(), submit.click()])
  assert.ok(multiResponse.ok())
  const open = input.and(page.locator(':enabled'))
  const currentTurn = page.locator('.thread .prism-thinking-group').last()
  const thinking = currentTurn.locator('.prism-thinking-label, .ai-text[role="status"]')
  await thinking.filter({ hasText: '正在想' }).waitFor()
  const originalLine = await thinking.elementHandle()
  await page.evaluate(() => {
    window.dispatchEvent(new CustomEvent('prism:thinking', { detail: {
      matterId: location.hash.split('/')[2],
      event: { type: 'thinking', message: window.testThinking.messageId, offset: 0, chunk: '先梳理可比较的方向。' },
    } }))
  })
  await currentTurn.getByText('先梳理可比较的方向。', { exact: true }).waitFor()
  assert.equal(await thinking.count(), 1, 'A pending turn has a single thinking line')
  assert.ok(await thinking.evaluate((element, original) => element === original, originalLine))
  assert.equal(await currentTurn.locator('.msg.ai').count(), 0)
  await page.evaluate(() => window.testThinking.resolve())
  const latestReply = page.locator('.thread .ai-text').last()
  const followup = latestReply.filter({ hasNotText: firstQuestion })
  await followup.waitFor()
  await open.waitFor()
  assert.equal(await thinking.count(), 1)
  assert.ok(await thinking.evaluate((element, original) => element === original, originalLine))
  assert.ok(await currentTurn.locator('.prism-thinking + .msg.ai').isVisible())
  await originalLine.dispose()
  const secondQuestion = await followup.innerText()
  assert.equal(await open.inputValue(), '')
  assert.equal(answers.length, 1)
  assert.equal(answers[0].command.text, '科研 / 先工作 / 我还想补充一点')
  assert.equal(answers[0].command.question, firstQuestion)
  assert.equal(answers[0].command.slot, undefined)
  const coverage = page.locator('.coverage-trigger')
  await coverage.click()
  const panel = page.locator('.prism-chat-coverage-panel')
  await panel.getByRole('heading', { name:'了解清单' }).waitFor()
  await page.locator('.thread').getByText(answers[0].command.text, { exact: true }).waitFor()
  await coverage.click()
  await open.fill('我想多积累实践经验')
  const [secondResponse] = await Promise.all([waitForAnswer(), submit.click()])
  assert.ok(secondResponse.ok())
  await latestReply.filter({ hasNotText: secondQuestion }).waitFor()
  await open.waitFor()
  assert.equal(await open.inputValue(), '')
  assert.equal(answers.length, 2)
  assert.equal(answers[1].command.text, '我想多积累实践经验')
  assert.equal(answers[1].command.question, secondQuestion)
  assert.ok(answers.every(answer => answer.requestId) && answers[0].requestId !== answers[1].requestId)
}

const published = await readdir('pages/dist')
assert.ok(!published.includes('prismagent-demo.html'), 'Desktop demo must stay out of the Pages bundle')
assert.ok(!published.includes('mobile'), 'Mobile artwork must stay out of the Pages bundle')
{
  // V2.1 has its own matter hook: after a stopped watch it must back off instead of reconnecting every second.
  const { readFile } = await import('node:fs/promises')
  const bundles = await Promise.all((await readdir('pages/dist/v21')).filter(name => name.endsWith('.js')).map(name => readFile('pages/dist/v21/' + name, 'utf8')))
  const hooks = bundles.filter(code => code.includes('for await(let s of e.watch('))
  assert.equal(hooks.length, 2, 'desktop and mobile matter hooks')
  for (const code of hooks) {
    assert.match(code, /restart=Math\.min\(6e4,restart\?restart\*2:1e3\)/)
    assert.doesNotMatch(code, /catch\{if\(r\.aborted\)return;await new Promise\(e=>setTimeout\(e,1e3\)\)\}/)
  }
}

async function checkPersonalCenter(browser, origin, mobile) {
  const viewport = mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 }
  const page = await browser.newPage({ viewport, reducedMotion: 'reduce' })
  page.setDefaultTimeout(12_000)
  try {
    await page.addInitScript(injectLegacyOptions, { legacyOptions: [] })
    await page.goto(origin + '/#/profile')
    await page.getByRole('heading', { name: '个人中心', exact: true }).waitFor()
    const profileNav = page.getByRole('navigation', { name: '个人中心导航' })
    const panel = page.locator('.v2-profile-panel')
    assert.equal(await profileNav.getByRole('button', { name: '实验记录', exact: true }).count(), 0)

    const guide = scenarioGuides.research
    const seed = await page.evaluate(async ({ requestIds, topic, conditionLabel }) => {
      async function send(command, matterId, expectedRevision) {
        const path = matterId ? '/api/matters/' + matterId + '/commands' : '/api/commands'
        const response = await fetch(path, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ requestId: requestIds.shift(), matterId, expectedRevision, command }),
        })
        const reply = await response.json()
        if (!response.ok || !reply.ok) throw Error(command.type + ': ' + JSON.stringify(reply.error))
        return reply.data
      }
      const { created: id } = await send({ type: 'start', entry: 'lab', scenario: 'research', topic })
      const matter = await new Promise((resolve, reject) => {
        const source = new EventSource('/api/matters/' + encodeURIComponent(id) + '/events')
        const stop = () => { clearTimeout(timer); source.close() }
        const timer = setTimeout(() => { stop(); reject(Error('等待岔路台账超时')) }, 10_000)
        function receive(state) {
          if (state.generating !== false) return
          stop()
          resolve(state)
        }
        let current
        source.addEventListener('snapshot', event => {
          current = JSON.parse(event.data).matter
          receive(current)
        })
        source.addEventListener('patch', event => {
          const { set, seq } = JSON.parse(event.data)
          if (!current) return
          current = { ...current, ...set, seq }
          receive(current)
        })
        source.onerror = () => { stop(); reject(Error('读取岔路台账失败')) }
      })
      const routes = matter.routeLedger.filter(route => route.status !== 'withdrawn')
      const condition = matter.labCandidates.find(candidate => candidate.kind === 'condition' && candidate.text === conditionLabel)
      if (routes.length !== 2 || !condition) throw Error('预置事项缺少两条路线或样本条件')
      let expectedRevision = matter.seq
      for (const route of routes) {
        if (route.status === 'candidate') {
          const { seq } = await send({ type: 'route', op: 'accept', id: route.id }, id, route.revision)
          expectedRevision = seq
        }
      }
      await send({ type: 'configure', routeIds: routes.map(route => route.id), conditionIds: [condition.id] }, id, expectedRevision)
      const saved = await send({ type: 'labSaveScenario', name: '待核对样本渠道' }, id)
      const archived = await send({ type: 'labArchive', name: '已归档的样本方案' }, id)
      await send({ type: 'labAdd', spec: { label: '等待另一条路线答复的天数', kind: 'number', hint: '',
        min: 0, max: 30, step: 1, unit: '天', initial: 7,
        rule: { routeIds: [routes[1].id], operator: 'min', target: 21 },
      } }, id)
      return { id, taskId: saved.taskId, archiveId: archived.archiveId }
    }, { requestIds: Array.from({ length: 7 }, () => uid()), topic: guide.prompt, conditionLabel: guide.conditions[0].label })
    assert.ok(seed.taskId && seed.archiveId, JSON.stringify(seed))
    await page.goto(origin + '/#/profile/assets')
    await page.waitForURL('**/#/time/experiments')
    const scenarioList = page.getByRole('region', { name: '存入时间机器的实验情景' })
    for (const name of ['待核对样本渠道', '已归档的样本方案']) {
      const card = scenarioList.locator('article').filter({ has: page.getByRole('heading', { name, exact: true }) })
      await card.getByRole('button', { name: '查看情景', exact: true }).click()
      const detail = page.getByRole('region', { name: '决策情景对比', exact: true })
      await detail.getByText('当时的变量', { exact: true }).click()
      await detail.getByRole('listitem').filter({ hasText: guide.conditions[0].label }).first().waitFor()
      await detail.getByRole('button', { name: '← 返回决策情景对比', exact: true }).click()
    }
    await page.goto(origin + '/#/profile')
    assert.deepEqual(await profileNav.getByRole('button').allTextContents(), ['认知档案', '个性化设置'])

    await profileNav.getByRole('button', { name: '个性化设置', exact: true }).click()
    await panel.getByRole('heading', { name: '数据管理', exact: true }).waitFor()
    await panel.getByRole('heading', { name: '自定义 API', exact: true }).waitFor()
    assert.equal(await profileNav.getByRole('button', { name: '自定义 API', exact: true }).count(), 0)
    assert.equal(await panel.getByText('动效强度', { exact: true }).count(), 0)
    const model = panel.getByRole('region', { name: '自定义 API' })
    await model.getByText('目前仅支持 DeepSeek 官方 API。', { exact: true }).waitFor()
    assert.equal(await model.getByRole('combobox').count(), 0)
    await model.getByLabel('API Key', { exact: true }).fill('test-deepseek-key')
    const savedModel = page.waitForRequest(request => request.method() === 'POST' &&
      request.postDataJSON()?.config?.model === 'deepseek-flash')
    await model.getByRole('button', { name: '保存配置', exact: true }).click()
    const { config } = (await savedModel).postDataJSON()
    assert.deepEqual(config, { protocol: 'chat', baseUrl: 'https://api.deepseek.com', model: 'deepseek-flash', key: 'test-deepseek-key' })
    await model.getByRole('heading', { name: '已配置个人 API' }).waitFor()
    await model.getByRole('button', { name: '移除配置' }).click()
    await model.getByLabel('API Key', { exact: true }).waitFor()
    await page.goto(origin + '/#/profile/api')
    await panel.getByRole('heading', { name: '自定义 API', exact: true }).waitFor()
    console.log('PASS ' + viewport.width + 'px profile navigation, DeepSeek settings and experiment records')

    await page.goto(origin + '/#/m/' + seed.id + '/lab')
    const adjust = page.locator('button.lab-adjust')
    await adjust.waitFor()
    const compare = page.getByRole('button', { name: '查看情景对比', exact: true })
    const actions = page.locator('.lab-reading-tools').getByRole('button')
    assert.equal(await actions.count(), 2)
    const main = await adjust.boundingBox()
    const secondary = await compare.boundingBox()
    assert.ok(Math.abs(main.y + main.height / 2 - (secondary.y + secondary.height / 2)) < 1)
    const label = await adjust.getAttribute('aria-label')
    const suggestionCount = label?.match(/^.+，([1-9]\d*) 条 AI 建议$/)
    assert.ok(suggestionCount, 'The adjust button announces the number of AI suggestions')
    const count = Number(suggestionCount[1])
    assert.match(await adjust.innerText(), new RegExp('· ' + count + ' 条 AI 建议'))
    await adjust.click()
    const ledger = page.getByRole('dialog').getByRole('region', { name: '条件和影响表' })
    const confirmations = ledger.getByRole('button', { name:'确认并加入实验', exact:true })
    await confirmations.first().waitFor()
    assert.equal(await confirmations.count(), count)
    const approved = page.waitForResponse(res => res.url().endsWith('/commands') &&
      res.request().method()==='POST' && res.request().postDataJSON()?.command?.type==='condition')
    await confirmations.first().click()
    const confirmation = await approved
    assert.equal(confirmation.url(), origin+'/api/matters/'+seed.id+'/commands')
    assert.ok(confirmation.ok())
    assert.ok(confirmation.request().postDataJSON().expectedRevision > 0)
    const number = page.getByLabel('等待另一条路线答复的天数 数值', { exact:true })
    await number.waitFor()
    const updated = page.waitForResponse(res => res.url().endsWith('/commands') &&
      res.request().method()==='POST' && res.request().postDataJSON()?.command?.type==='labValue')
    await number.fill('23')
    await number.press('Tab')
    assert.ok((await updated).ok())
    await page.reload()
    await adjust.waitFor()
    if (count === 1) {
      assert.equal(await adjust.locator('small').count(), 0)
      assert.equal(await adjust.getAttribute('aria-label'), null)
    } else {
      assert.match(await adjust.innerText(), new RegExp('· ' + (count - 1) + ' 条 AI 建议'))
    }
    await adjust.click()
    await number.waitFor()
    assert.equal(await number.inputValue(), '23')
    const summary = page.getByRole('region', { name:'实验变化', exact:true })
    assert.match(await summary.innerText(), /等待另一条路线答复的天数\s*7 天\s*→\s*23 天/)
    assert.ok(await summary.locator('.phase4-status-tick span').first().evaluate(element =>
      element.scrollWidth <= element.clientWidth + 1 && getComputedStyle(element).textOverflow !== 'ellipsis'))
    console.log('PASS ' + viewport.width + 'px condition confirmation, custom variable and complete change summary after reload')

    // The lab can have an active assistant task without a board chain.
    await page.evaluate(() => sessionStorage.setItem('test-assessment', JSON.stringify({ generating: true, understanding: 59 })))
    await page.reload()
    const carry = page.waitForResponse(response => response.url().endsWith('/commands') &&
      response.request().postDataJSON()?.command?.type === 'carryToExplore')
    await page.getByRole('button', { name: /勘探补充线索/ }).first().click()
    assert.ok((await carry).ok())
    await page.waitForURL('**/m/' + seed.id + '/chat')
    await page.getByRole('heading', { name: '认知勘探', exact: true }).waitFor()
    assert.equal(await page.getByRole('button', { name: '生成认知剖面', exact: true }).count(), 0)
  } finally {
    await page.close()
  }
}

async function assertOnlineCopy(page) {
  assert.doesNotMatch(await page.locator('body').innerText(), /演示|模拟对话|本地数据|固定回放/)
}

const browser = await chromium.launch({ channel: 'chrome', executablePath: process.env.CHROMIUM_EXECUTABLE })
const runtime = startLocalPreview('fake', () => new Response(null, { status: 403 }), { competition: true })
try {
  const { origin } = await runtime.ready
  await checkPersonalCenter(browser, origin, false)
  await checkPersonalCenter(browser, origin, true)
  await checkWorkspaceRetries(browser, { viewport: { width: 1280, height: 800 } }, origin)
  assert.equal((await fetch(origin, { method: 'HEAD' })).headers.get('cache-control'), 'no-cache')
  for (const [width, height, hasTouch, mobile] of [[1280, 800, false, false], [375, 812, true, true], [320, 720, true, true], [844, 390, true, true]]) {
    const settings = { viewport: { width, height }, hasTouch, isMobile: hasTouch, reducedMotion: 'reduce' }
    const page = await browser.newPage(settings)
    page.setDefaultTimeout(10_000)
    const requested = new Set()
    page.on('request', request => requested.add(request.url()))
    if ([1280, 375].includes(width)) await page.addInitScript(injectLegacyOptions, { legacyOptions })
    const entry = origin + '/?source=team'
    await page.goto(entry)
    await page.getByLabel('此刻的问题').waitFor()
    assert.equal(page.url(), entry)
    assert.equal(await page.title(), mobile ? 'PrismAgent · 手机版' : 'PrismAgent · 认知勘探')
    assert.equal(await page.locator('.mobile-wordmark').first().isVisible(), mobile)
    assert.equal(await page.locator('link#prism-mobile').count(), Number(mobile))
    assert.equal(await page.getByRole('link', { name: /离线演示/ }).count(), 0)
    assert.equal(await page.getByRole('link', { name: '打开手机版演示' }).count(), 0)
    await assertOnlineCopy(page)
    const modules = await page.evaluate(() => ['desktop', 'mobile'].map(layout => {
      const head = document.getElementById(layout + '-head').content
      return new URL(head.querySelector('script[type="module"]').getAttribute('src'), document.baseURI).href
    }))
    const selected = modules[Number(mobile)]
    assert.ok(requested.has(selected), 'Selected application was loaded')
    assert.equal((await fetch(selected, { method: 'HEAD' })).headers.get('cache-control'),
      'public, max-age=31536000, immutable')
    assert.ok(!requested.has(modules[Number(!mobile)]), 'Other application was not downloaded')
    if (mobile) {
      for (const id of ['prism-danqing-dialogue', 'prism-danqing-type']) {
        assert.ok(await page.locator('link#' + id).evaluate(link => link.sheet?.cssRules.length > 0), id)
      }
    }
    if ([1280, 375].includes(width)) {
      await page.getByLabel('此刻的问题').press('Enter')
      await page.getByRole('alert').filter({ hasText: '示例场景' }).waitFor()
      await assertOnlineCopy(page)
      await page.getByLabel('此刻的问题').fill('我该选科研还是先工作？')
      if (width === 375) {
        await page.setViewportSize({ width: 812, height: 375 })
        assert.equal(await page.getByLabel('此刻的问题').inputValue(), '我该选科研还是先工作？')
        await page.setViewportSize({ width, height })
      }
      const created = page.waitForResponse(response => response.url() === origin + '/api/commands' &&
        response.request().postDataJSON()?.command?.type === 'start')
      await page.getByRole('button', { name: '开始认知勘探', exact: true }).click()
      const result = await (await created).json()
      assert.ok(result.ok && result.data.created)
      await page.waitForURL('**/m/' + result.data.created + '/chat')
      await page.locator('.answer-prompt').waitFor()
      await assertOnlineCopy(page)
      if (width === 375) {
        const url = page.url()
        await page.reload()
        await page.locator('.mobile-chat-bar').waitFor()
        assert.equal(page.url(), url)
        const workspace = await page.evaluate(async () => (await (await fetch('/api/workspace')).json()).data)
        assert.ok(workspace.state.matters.some(item => item.id === result.data.created))

        // The online bundle must use the same full-page river when opened from an active matter.
        await page.locator('.mobile-chat-bar .mobile-menu summary').click()
        await page.getByRole('button', { name: '认知时间机器', exact: true }).click()
        await page.waitForURL(/#\/time$/)
        await page.locator('main.phase5-time-page .mobile-timeline .mobile-river-boat').waitFor()
        assert.equal(await page.locator('dialog[open].history').count(), 0)
        await page.goBack()
        await page.waitForURL(url)
        await page.locator('.answer-prompt').waitFor()
      }
      await checkFollowup(page)
      await checkBoardEligibility(page)
      console.log('PASS ' + width + 'px model score, rationale and board entry at 60% with routes')
      await checkLimitContinuation(page, origin)
      console.log('PASS ' + width + 'px can continue after the 20th answer below 60%')
      const freshVisitor = await browser.newPage(settings)
      try {
        await checkEarlyBoard(freshVisitor, origin)
      } finally {
        await freshVisitor.close()
      }
      console.log('PASS ' + width + 'px concrete answers unlock and open the board within four rounds with fake upstream')
      console.log('PASS ' + width + 'px follow-up options, multiple choices and free text in one submission')
    }
    await page.close()
  }
  const replay = await fetch(origin + '/api/admin/mode', {
    method: 'POST', headers: { authorization: 'Bearer local-test-admin', 'content-type': 'application/json' },
    body: JSON.stringify({ mode: 'replay' }),
  })
  assert.equal(replay.status, 200)
  for (const viewport of [{ width: 1280, height: 800 }, { width: 375, height: 812 }]) {
    const page = await browser.newPage({ viewport, reducedMotion: 'reduce' })
    await page.goto(origin + '/')
    const sample = page.getByRole('button', { name: '升学与科研方案选择', exact: true })
    await sample.click()
    await page.getByRole('button', { name: '开始认知勘探', exact: true }).click()
    await page.waitForURL('**/m/*/chat')
    const badge = page.getByText('示例 · 预先生成', { exact: true })
    await badge.waitFor()
    assert.equal(await badge.getAttribute('title'), '本事项使用预先生成的示例回答')
    await assertOnlineCopy(page)
    await page.goto(origin + '/')
    await sample.click()
    const topic = page.getByLabel('此刻的问题')
    await topic.fill((await topic.inputValue()) + '我还想比较先工作。')
    const created = page.waitForResponse(response => response.url() === origin + '/api/commands' &&
      response.request().postDataJSON()?.command?.type === 'start')
    await page.getByRole('button', { name: '开始认知勘探', exact: true }).click()
    const response = await created
    assert.ok(response.ok())
    assert.equal(response.request().postDataJSON().command.sampleId, undefined)
    const { data: { created: id } } = await response.json()
    await page.waitForURL('**/m/' + id + '/chat')
    await page.getByRole('button', { name: '重试本轮', exact: true }).waitFor()
    const question = await page.evaluate(id => new Promise((resolve, reject) => {
      // The public matter read endpoint returns the snapshot via SSE.
      const source = new EventSource('/api/matters/' + encodeURIComponent(id) + '/events')
      const stop = () => { clearTimeout(timer); source.close() }
      const timer = setTimeout(() => { stop(); reject(Error('读取完成的追问超时')) }, 10_000)
      source.addEventListener('snapshot', event => {
        const last = JSON.parse(event.data).matter.messages.at(-1)
        if (last?.done) { stop(); resolve(last) }
      })
      source.addEventListener('message', event => {
        const { message } = JSON.parse(event.data)
        if (message.done) { stop(); resolve(message) }
      })
      source.onerror = () => { stop(); reject(Error('读取事项快照失败')) }
    }), id)
    assert.equal(question.role, 'ai')
    assert.equal(question.kind, 'note')
    assert.equal(question.done, true)
    assert.equal(question.retry, true)
    assert.equal(question.text, '这一轮没想好，请重试。')
    assert.deepEqual(question.options?.items ?? [], [])
    await page.getByText(question.text, { exact: true }).waitFor()
    assert.equal(await page.locator('.answer-row').count(), 0)
    assert.equal(await badge.count(), 0)
    await assertOnlineCopy(page)
    console.log('PASS ' + viewport.width + 'px edited replay topic keeps the live failure and offers retry')
    await page.close()
  }
  const secureRuntime = startLocalPreview('fake', () => new Response(null, { status: 403 }), { competition: true, https: true })
  try {
    await checkWebKitStartup((await secureRuntime.ready).origin)
  } finally {
    await secureRuntime.dispose()
  }
  console.log('PASS online home, dialogue and replay copy, mobile styles and matter reload')
} finally {
  await browser.close()
  await runtime.dispose()
}
