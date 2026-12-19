// 本地隔离 API、模拟模型和模拟搜索。可用 F3_ORIGINAL 指定改动前已构建的同一版页面作对照。
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdir, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { resolve, join } from 'node:path'
import { chromium } from 'playwright-core'
import { fakeProvider } from '@prism/search-mcp'
import { scripted, paragraph, barrier } from '../../apps/api/testing/wiring.ts'
import { startBetaPreview } from './beta-wire-preview.mjs'
import { buildBetaPages } from '../../scripts/beta/build-pages.mjs'

const shots = process.env.F3_SHOTS ?? join(homedir(), '.prismagent/shoukou-1219/F3-shots')
const dist = resolve('output/playwright/dist-f3')
const flags = { FEATURE_MEMORY_CHAT: 'true', FEATURE_RETRIEVAL_CHAT: 'true', FEATURE_TASK_MODE: 'true', FEATURE_CLAIM_CHECK: 'true', FEATURE_WEB_SEARCH: 'true', FEATURE_DECISIONS: 'true' }
const query = '周末班上课时间'
const records = [
  { sourceId: 'a', url: 'https://college.example.com/a', title: '周末班上课时间与报到须知', snippet: '周末班在周六上课。' },
  { sourceId: 'b', url: 'https://school.example.com/b', title: '周末班上课时间与校历安排', snippet: '具体时间以校历为准。' },
]
const topic = '要不要边工作边读研？'
const followup = '我每两周要值一次晚班，周末很难固定休息。'
const search = '帮我联网查一下周末班的上课时间。'
const material = '排班记录显示，调班需要提前十天申请并由主管确认。每月固定有四天休息，其中周末平均两天。临时调班还要等同组同事确认。'
const sent = [topic, followup, search]

function optionsFor(state) {
  return {
    modelFor({ lane }) {
      if (lane !== 'body') return
      if (state.step === 'fail') return scripted(() => ({ name: 'answer', args: {} }))
      if (state.step === 'permission') return scripted(() => ({ name: 'request_permission', args: { request: {
        purpose: 'search', reason: '需要核对公开的开课安排。', search: { queries: [query], platforms: ['web'] },
      } } }))
      if (state.step === 'search' || state.step === 'material') {
        const reading = state.step === 'material'
        let looked = false
        return scripted(req => {
          if (!looked && req.tools.some(t => t.function.name === 'search_materials')) {
            looked = true
            return { name: 'search_materials', args: { query: reading ? '排班' : query } }
          }
          const end = req.tools.find(t => ['answer', 'ask_user'].includes(t.function.name))
          const refs = end.function.parameters.properties.segments.items.properties.cites.items.enum ?? []
          return paragraph(req, reading ? '调班要提前十天申请，周末平均休息两天。' : '周末班安排在周六，具体时间还要看校历。', refs.filter(r => r.startsWith('s')).slice(0, 2))
        })
      }
      return scripted(req => paragraph(req, state.step === 'retry' ? '可以先把值班表和上课日期放在一起，看看哪些周末需要调班。' : '先看看一周里能留出多少时间学习。'))
    },
    async beforeModel({ lane }) {
      if (lane === 'body' && state.step === 'retry') await state.release.wait
    },
    webSearch: { providers: () => [fakeProvider({ provider: 'deepseek', records, respond: async () => {
      state.searched++
      await state.release.wait
      return 'ok'
    } })] },
  }
}

async function walk(browser, p, state, width, folder, invite) {
  const out = join(shots, folder, 'w' + width)
  await mkdir(out, { recursive: true })
  const ctx = await browser.newContext({ viewport: { width, height: 812 }, locale: 'zh-CN', reducedMotion: 'reduce',
    ignoreHTTPSErrors: true, proxy: { server: p.proxy } })
  const page = await ctx.newPage()
  page.setDefaultTimeout(14000)
  const errors = [], log = [], checks = {}
  page.on('pageerror', e => errors.push(e.message))
  page.on('response', r => { if (r.status() >= 400) errors.push([r.status(), new URL(r.url()).pathname]) })
  const button = name => page.getByRole('button', { name, exact: true })
  const input = page.getByRole('textbox', { name: '自己的回答' })
  const ready = () => input.and(page.locator(':enabled')).waitFor()
  const trigger = page.locator('.coverage-trigger')
  const grant = page.locator('.prism-memory-panel').getByRole('switch').first()
  const failure = page.locator('.prism-turn-retry')
  const chat = async (step, submit) => {
    state.step = step
    const response = page.waitForResponse(r => r.url().endsWith('/commands') && r.request().postDataJSON().kind === 'chat')
    await submit()
    const result = await (await response).json()
    log.push([step, result.source, result.reply?.name, result.search?.state, result.citations?.length])
    await ready()
    await page.locator('.answer-submit:not([aria-busy="true"])').waitFor()
  }
  const send = (step, text) => chat(step, async () => { await input.fill(text); await page.locator('.answer-submit').click() })
  const shot = async name => {
    await page.evaluate(() => document.fonts.ready)
    await page.waitForTimeout(360)
    await page.screenshot({ path: join(out, name + '.png'), animations: 'disabled' })
    const metrics = await page.evaluate(() => {
      const all = selector => [...document.querySelectorAll(selector)]
      const overflow = all('.thread,.msg,.prism-source-list,.prism-source-cite,.prism-source-cite q,.prism-web-card,.prism-answer-extras').filter(el => {
        const box = el.getBoundingClientRect()
        return box.width && (box.left < -1 || box.right > innerWidth + 1 || el.scrollWidth > el.clientWidth + 1)
      })
      const order = all('.prism-answer-extras').every(el => {
        const body = el.closest('.msg.ai').querySelector(':scope > .ai-text')
        return body && body.getBoundingClientRect().bottom <= el.getBoundingClientRect().top + 1
      })
      return { users: all('.msg.user .bubble > span:first-child').map(el => el.textContent), cards: all('.prism-recall-fallback').length,
        order, pageWidth: document.documentElement.scrollWidth, overflow: overflow.map(el => el.className || el.tagName) }
    })
    checks[name] = metrics
  }
  try {
    await page.goto(p.origin)
    await page.getByLabel('邀请凭证').fill(invite)
    await button('进入内测').click()
    await page.getByLabel('此刻的问题').fill(topic)
    await chat('start', () => button('开始认知勘探').click())
    const hint = page.getByRole('note', { name: '长期记忆在哪里' })
    await hint.getByRole('button', { name: '知道了' }).click()
    await shot('01-question')
    const style = await page.evaluate(() => ['.msg.user .bubble', '.msg.ai > .ai-text', '.answer-submit', '.answer-paper'].map(selector => {
      const e = document.querySelector(selector), css = getComputedStyle(e)
      return [selector, css.fontFamily, css.fontSize, css.lineHeight, css.padding, css.margin, css.gap, css.borderRadius, css.width, css.height]
    }))
    await send('fail', followup)
    await failure.waitFor()
    await shot('02-failed')
    const before = await page.locator('.prism-recall-fallback').innerText()
    await page.reload()
    await failure.waitFor()
    await shot('03-failed-reload')
    const after = await page.locator('.prism-recall-fallback').innerText()
    state.release = barrier()
    let disabled
    await chat('retry', async () => {
      await failure.click()
      await page.locator('.answer-submit[aria-busy=true]').waitFor()
      await shot('04-retrying')
      await trigger.click()
      await grant.waitFor()
      await grant.scrollIntoViewIfNeeded()
      disabled = await grant.isDisabled()
      await shot('05-memory-locked')
      await trigger.click()
      state.release.open()
    })
    await page.locator('.thread').getByText(/可以先把值班表/).first().waitFor()
    await shot('06-retried')
    await send('permission', search)
    const approve = button('同意并搜索')
    await approve.waitFor()
    await shot('07-permission')
    assert.equal(state.searched, 0)
    state.release = barrier()
    await chat('search', async () => {
      await approve.click()
      await button('停止').waitFor()
      await shot('08-searching')
      state.release.open()
    })
    await page.locator('.prism-web-card').first().waitFor()
    await shot('09-search-answer')
    await page.reload()
    await ready()
    await page.locator('.prism-web-card').first().waitFor()
    await shot('10-reload')
    await trigger.click()
    await grant.click()
    await page.locator('.prism-remember summary').click()
    const choices = page.locator('.prism-remember li > span:first-child')
    const candidates = await choices.allTextContents()
    await page.locator('.prism-remember').evaluate(el => el.scrollIntoView({ block: 'center' }))
    await shot('11-choices')
    await trigger.click()
    state.step = 'add-material'
    await button('添加材料或开始任务').click()
    const sheet = page.getByRole('dialog', { name: '补充材料与任务' })
    await sheet.getByLabel('把要读的材料粘贴在这里').fill(material)
    await sheet.getByRole('button', { name: '加入材料' }).click()
    await sheet.getByText(/材料已加入本事项/).waitFor()
    await sheet.getByRole('button', { name: '关闭' }).click()
    await send('material', '请根据排班记录核对调班要提前多久。')
    const cite = page.locator('.prism-source-cite').last()
    await cite.waitFor()
    assert.equal(await cite.locator('q').innerText(), material)
    await shot('12-material')
    await cite.click()
    const viewer = page.getByRole('dialog', { name: '材料原文' })
    await viewer.locator('mark').waitFor()
    await shot('13-original')
    assert.deepEqual(errors, [])
    return { before, after, disabled, candidates, style, checks, log }
  } catch (error) {
    console.error(width, state.step, log, errors, (await page.locator('body').innerText()).slice(-800))
    await page.screenshot({ path: join(out, 'FAIL-' + state.step + '.png') }).catch(() => {})
    throw error
  } finally {
    state.release?.open()
    await writeFile(join(out, 'checks.json'), JSON.stringify({ checks, log, errors }, null, 2))
    await ctx.close()
  }
}

test('F3 模拟模型走查', async t => {
  await buildBetaPages(dist)
  const browser = await chromium.launch()
  t.after(() => browser.close())
  const original = new Map()
  const builds = [...(process.env.F3_ORIGINAL ? [['original', process.env.F3_ORIGINAL]] : []), ['fixed', dist]]
  for (const [folder, root] of builds) {
    const state = {}
    const p = await startBetaPreview({ dist: root, env: flags, options: optionsFor(state) })
    try {
      for (const [i, width] of [1280, 375].entries()) {
        await t.test(folder + ' ' + width, async () => {
          state.searched = 0
          const result = await walk(browser, p, state, width, folder, p.invites[i])
          const { before, after, disabled, candidates, style, checks, log } = result
          await writeFile(join(shots, folder, 'w' + width, 'result.json'), JSON.stringify(result, null, 2))
          if (folder === 'original') return void original.set(width, style)
          if (process.env.F3_ORIGINAL) assert.deepEqual(style, original.get(width))
          assert.equal(log.find(([step]) => step === 'fail')[1], 'program')
          assert.deepEqual(log.find(([step]) => step === 'search').slice(1), ['model', 'answer', 'done', 2])
          assert.ok(state.searched > 0)
          assert.equal(before, after)
          assert.equal(disabled, true)
          assert.deepEqual(candidates, [...sent].reverse())
          for (const [name, m] of Object.entries(checks)) {
            const n = parseInt(name)
            assert.equal(m.pageWidth, width, name)
            assert.deepEqual(m.overflow, [], name)
            assert.equal(m.order, true, name)
            if (n < 12) assert.deepEqual(m.users, sent.slice(0, n === 1 ? 1 : n < 7 ? 2 : 3), name)
            if (n >= 6) assert.equal(m.cards, 0, name)
          }
        })
      }
    } finally { await p.close() }
  }
})
