// v4 验收（合并版）：首页与顶栏为我方 v3，认知剖面、岔路实验室、个人中心为队友 v2。
// 两个场景 × 1280 / 375；研究场景 1280 另跑扩展路径（个人中心、实验存档、重置）。
// 运行：npm run test:acceptance（需本机 Chrome，或用 CHROMIUM_EXECUTABLE 指定）
// 只跑一组：PRISM_ONLY=career:1280 node tests/acceptance.mjs（需先 build）
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { chromium } from 'playwright-core'

const root = fileURLToPath(new URL('../', import.meta.url))
const dist = path.join(root, 'dist')
const output = process.env.PRISM_TEST_OUTPUT || path.join(root, 'test-results', 'acceptance')
const origin =
  process.env.PRISM_TEST_URL || pathToFileURL(path.join(dist, 'prismagent-demo.html')).href
const mac = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const executablePath = process.env.CHROMIUM_EXECUTABLE || (existsSync(mac) ? mac : undefined)
const only = process.env.PRISM_ONLY
const W3 = '演示数据 · 知乎材料为人工核对的样本，其余为样例，未联网检索'
const scenarios = [
  {
    id: 'research',
    label: '升学与科研方案选择',
    condition: '样本渠道',
    condition2: '数据字段',
    positive: '已有招募渠道',
    negative: '尚无招募渠道',
    weeks: { 采集数据: '3', 分析: '2', 写作: '2' },
    weeksResult: /合计 7 周，在 8 周期限内/,
    limitsAnsweredAtThreshold: true,
  },
  {
    id: 'career',
    label: '职业方向选择 · 年轻职场人',
    condition: '带教安排',
    condition2: '跨岗实践',
    positive: '已安排带教',
    negative: '尚无带教安排',
    weeks: { 带教能持续: '4' },
    weeksResult: /带教 4 周，上手约 8 周，缺口 4 周/,
    limitsAnsweredAtThreshold: false,
  },
]
async function verify(width, scenario) {
  const browser = await chromium.launch({ executablePath })
  const page = await browser.newPage({
    viewport: { width, height: width === 375 ? 812 : 880 },
    deviceScaleFactor: 1,
    reducedMotion: 'reduce',
  })
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  page.setDefaultTimeout(8000)
  const dir = path.join(output, scenario.id, String(width))
  await mkdir(dir, { recursive: true })
  const btn = (name, scope = page) => scope.getByRole('button', { name, exact: true })
  const click = (name, scope = page) => btn(name, scope).first().click()
  const heading = (name) => page.getByRole('heading', { name, exact: true }).first().waitFor()
  const dialog = (name) => page.getByRole('dialog', { name })
  const snap = async (name, full = false) => {
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      true,
      'horizontal page overflow at ' + name,
    )
    await page.screenshot({ path: path.join(dir, name + '.png'), fullPage: full, animations: 'disabled' })
  }
  async function start(lab) {
    await click(scenario.label)
    if (lab) {
      await btn('认知岔路：我已有几个选项，直接比较').evaluate(button => {
        button.click()
        button.click()
        document.querySelector('#topic').dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter', bubbles: true}))
      })
      await page.waitForURL(url => url.hash.endsWith('/lab'))
      assert.deepEqual(await page.evaluate(() => {
        const state = JSON.parse(localStorage.getItem('prismagent.demo.v2'))
        return [state.matters.length, state.demoFreeUsed]
      }), [1, 1])
    } else await click('认知勘探：先聊聊我的情况')
  }
  async function answerFirst() {
    const before = await page.locator('.thread .msg.user').count()
    await page.locator('.pills .pill').first().waitFor()
    if (await page.locator('.pills-note').count()) {
      await page.locator('.pills .pill').first().click()
      await click('发送')
    } else await page.locator('.pills .pill').first().click()
    await page.waitForFunction((n) => document.querySelectorAll('.thread .msg.user').length > n, before)
  }
  /** 岔路设置：两条路 × 两个条件（演示场景默认 2 个条件，C3 第 3 条） */
  async function configure() {
    const routes = page.locator('.config .choices').first().getByRole('button', { name: /^＋ / })
    await routes.first().click()
    await routes.first().click()
    await click('＋ ' + scenario.condition)
    await click('＋ ' + scenario.condition2)
    await click('开始比较')
    await btn('调整条件').waitFor()
  }
  try {
    await page.goto(origin)
    await page.locator('.greet').waitFor()
    // 首页与顶栏用我方 v3：W6 主标题、右上角个人中心与认知时间机器，没有队友的顶部导航
    assert.equal(await page.locator('.greet').innerText(), '做决定前，你可能漏看了什么？')
    assert.equal(await page.locator('.v2-nav').count(), 0, 'no teammate top nav')
    await btn('个人中心').waitFor()
    await btn('认知时间机器').waitFor()
    await snap('00-home')

    // 路径一：直接进岔路实验室
    await start(true)
    await page.getByText('1–8 个两值条件').first().waitFor()
    await configure()
    await heading('认知岔路实验室')
    await page.getByText('在可控条件下，检查每条路的理由是否成立').waitFor() // V15
    await page.getByText(/当前有利|当前不利|部分条件待核实|暂无法判断/).first().waitFor() // V1：理由逐条标状态
    await snap('01-lab')
    assert.equal(await page.locator('.v2-lab-controls').count(), 0)
    await page.locator('.lab-route-index button').nth(1).click()
    await click('查看依据')
    await dialog('路径依据').getByRole('heading', {name:'理由与条件'}).waitFor()
    await page.keyboard.press('Escape')
    assert.equal(await page.getByRole('button',{name:'查看依据'}).evaluate(el=>el===document.activeElement), true)
    await page.locator('.lab-route-index button').first().click()
    await click('调整条件')
    // V9：周数由程序计算
    const more = page.getByRole('button', { name: /^更多变量/ })
    if (await more.count()) await more.first().click()
    for (const [label, value] of Object.entries(scenario.weeks)) {
      const box = page.getByLabel(label + ' 数值', { exact: true })
      await box.fill(value)
      await box.blur()
    }
    await page.getByText(scenario.weeksResult).first().waitFor()
    await snap('01b-lab-weeks')
    // 保存情景、存入时间机器（队友 v2）
    await click('关闭', dialog('调整条件'))
    await page.locator('.lab-reading-result').getByText(scenario.weeksResult).waitFor()
    await click('查看情景对比')
    await dialog('查看情景对比').getByRole('button', {name:'情景对照', pressed:true}).waitFor()
    await click('存入时间机器', dialog('查看情景对比'))
    await dialog('存入认知时间机器').getByRole('textbox').fill('验收情景')
    await click('确认存入时间机器')
    await page.getByText('实验情景已存入认知时间机器').first().waitFor()

    await click('关闭', dialog('查看情景对比'))

    // 路径二：勘探助手——事实更正与撤销、问答入事项（C3 第 4 条）
    await click('打开勘探助手')
    await click('确认：' + scenario.negative)
    await click('关闭', dialog('勘探助手'))
    await click('调整条件')
    await dialog('调整条件').getByText('已核实', {exact:true}).first().waitFor()
    await click('关闭', dialog('调整条件'))
    await click('打开勘探助手')
    await click('问问题')
    await page.getByLabel('想了解哪一处已有结果？').fill('为什么这样算？')
    await click('解释已有结果')
    await dialog('勘探助手').getByText(/按你确认的条件计算/).waitFor()
    await snap('02-assistant')
    await click('纠正或补充事实')
    await click('撤销事实更正')
    await click('关闭', dialog('勘探助手'))

    // 路径三：时间机器——实验情景、引用历史判断再撤销
    await click('认知时间机器')
    await click('实验情景', dialog('认知时间机器'))
    await dialog('认知时间机器').getByText('验收情景').first().waitFor()
    await click('保存的判断', dialog('认知时间机器'))
    await click('引用到当前事项', page.locator('.record').first())
    await click('确认引用')
    await page.getByText(/已引用/).first().waitFor()
    await click('认知时间机器')
    await click('撤销引用', page.locator('.record').first())
    await snap('03-reference-revoked')
    await click('PrismAgent 首屏')

    // 路径四：对话 → 认知剖面 → 层详情 → 形成判断（不保存 / 保存）
    await start(false)
    await page.locator('.steps').waitFor() // W4：演示场景显示三步进度
    assert.equal(await btn('生成认知剖面').count(), 0)
    await answerFirst()
    await snap('04a-chat')
    for (let turn = 0; turn < 6 && !(await btn('生成认知剖面').count()); turn++) await answerFirst()
    assert.equal(await btn('生成认知剖面').count(), 1, 'a route and sufficient understanding unlock the board')
    const score = await page.locator('.meter .percent').innerText()
    assert.ok(Number.parseInt(score, 10) >= 60, 'board is available from 60%')
    await click('查看全部')
    const checklist = dialog('了解清单')
    for (const label of ['正在决定的事', '可选的路', '自己的理由'])
      await checklist.locator('.row-item:not(.pending)').getByText(label, { exact: true }).waitFor()
    const limits = checklist.locator('.row-item').filter({ has: page.getByText('自身限制', { exact: true }) })
    if (scenario.limitsAnsweredAtThreshold) {
      await limits.getByText(scenario.condition, { exact: true }).waitFor()
      await checklist.getByText('已能说明当前处境、备选方向、理由和限制。').waitFor()
    } else {
      await limits.getByText('还没聊到', { exact: true }).waitFor()
    }
    await click('关闭', checklist)
    await click('生成认知剖面')
    await heading('认知剖面') // M1
    await page.getByText(/勘探完成|没找到目标团队的可核对材料/).first().waitFor({ timeout: 16000 })
    assert.equal(await page.locator('.v2-layer-list li').count(), 5, 'five strata')
    await page.getByText(W3).first().waitFor() // W3
    await snap('05-board')
    // 开始勘探：地层逐层打开
    await page.getByRole('button', { name: '开始勘探' }).click()
    await snap('05b-board-started')
    // 证据层（M4 / V17）：T4 的知乎材料标“原文可核对”，带原文链接与核对位置
    await click('直接查看证据')
    await heading('证据')
    const verified = page.locator('.v2d-evidence', { hasText: '原文可核对' })
    assert.ok((await verified.locator('a.src[href*="zhihu.com"]').count()) >= 2, 'two verified Zhihu materials')
    await page.getByText(/已核对原文页面/).first().waitFor()
    await snap('06-evidence', true)
    // 盲点层：认可 / 补充 / 驳回
    await click('返回地层')
    await click('直接查看盲点')
    await heading('盲点')
    const first = page.locator('.v2d-entry').first()
    await click('认可', first)
    await first.getByText('我的标记 · 已认可').waitFor()
    await click('补充', first)
    await first.getByLabel('补充内容').fill('带教人可能在我转岗前就换组')
    await click('保存补充', first)
    await first.getByText('带教人可能在我转岗前就换组').waitFor()
    const before = await page.locator('.v2d-entry').count()
    await click('驳回', page.locator('.v2d-entry').nth(1))
    await click('确认驳回')
    await page.waitForFunction((n) => document.querySelectorAll('.v2d-entry').length < n, before)
    await snap('07-blind-layer', true)
    // 选入岔路（勾选即认可）
    await click('返回地层')
    await click('直接查看原始主张')
    const pick = page.locator('input[type=checkbox][aria-label^="选入岔路："]:not(:checked)').first()
    const pickName = await pick.getAttribute('aria-label')
    await pick.click()
    await page.waitForFunction(
      (n) => document.querySelector('input[aria-label="' + n + '"]')?.checked,
      pickName,
    )
    await click('返回地层')
    // 两项筛选
    await click('盲点')
    await click('有材料')
    await click('全部')
    // W4：可跳步、可关掉
    await page.locator('.step', { hasText: '认知时间机器' }).click()
    await heading('保存的判断')
    await click('关闭', dialog('认知时间机器'))
    await click('关闭演示步骤')
    assert.equal(await page.locator('.steps').count(), 0)
    await click('形成我的判断')
    await heading('形成我的判断')
    await snap('08-judgment')
    await click('不保存，结束')
    await heading('未保存的事项')
    assert.equal(await page.locator('.toast').count(), 0, 'toast stays on its own screen') // C3 第 10 条
    await click('继续事项', page.locator('.record').first())
    await heading('认知剖面')
    await click('形成我的判断')
    await click('存入时间机器')
    await heading('保存的判断')
    const record = page.locator('.record').first()
    await click('查看判断', record)
    await record.getByRole('heading', { name: '认知剖面缩略图' }).waitFor()
    await snap('09-time-machine')
    await click('关闭', dialog('认知时间机器'))

    // 路径五（仅 1280 研究场景）：个人中心——长期档案、开始时选择引用、外观、清除本地数据（W7）
    if (width === 1280 && scenario.id === 'research') {
      await click('个人中心')
      await heading('个人中心')
      await click('新增资料')
      await page.getByRole('dialog').getByLabel('资料类别').selectOption({ label: '长期现实限制' })
      await page.getByRole('dialog').getByLabel('资料内容').fill('每周只能投入两个晚上，八周后要交初稿')
      await click('保存资料')
      await page.getByText('每周只能投入两个晚上，八周后要交初稿').first().waitFor()
      await snap('10-profile')
      assert.deepEqual(await page.getByRole('navigation', {name:'个人中心导航'}).getByRole('button').allTextContents(),
        ['认知档案', '个性化设置'])
      await click('个性化设置')
      const motion = (name) => page.getByRole('radio', { name })
      assert.equal(await page.locator('.v2-theme-preset,input[type=color],input[type=file][accept*="image"]').count(), 0)
      assert.equal(await motion('沉浸模式').isChecked(), true)
      await motion('柔和模式').click()
      await page.waitForFunction(() => document.documentElement.dataset.v2Motion === 'soft')
      await motion('简洁模式').click()
      await page.waitForFunction(() => document.documentElement.dataset.v2Motion === 'off')
      await page.reload()
      await page.waitForFunction(() => document.documentElement.dataset.v2Motion === 'off')
      await click('个人中心')
      await click('个性化设置')
      assert.equal(await motion('简洁模式').isChecked(), true)
      await snap('12-motion')
      await click('PrismAgent 首屏')
      const blockedTopic = '我想在两个已有方向之间选择，八周后需要给出答复'
      await page.evaluate(() => localStorage.setItem('prismagent.demo.model-settings.v1', JSON.stringify({
        revision: 2, config: { protocol: 'chat', baseUrl: 'https://api.moonshot.cn/v1', model: 'legacy-model', lastFour: '1234' },
      })))
      await click('职业方向选择 · 年轻职场人')
      await page.getByLabel('此刻的问题').fill(blockedTopic)
      await click('认知勘探：先聊聊我的情况')
      await dialog('选择本次引用的资料').waitFor()
      await snap('13-profile-select')
      await click('确认引用并开始')
      await page.getByRole('heading', {name:'自定义 API',exact:true}).waitFor()
      assert.match(await page.locator('.model-balance').innerText(), /0 \/ 2/)
      await page.getByText('目前仅支持 DeepSeek 官方 API。', {exact:true}).waitFor()
      assert.deepEqual(await page.locator('.personal-model fieldset input').evaluateAll(inputs => inputs.map(input => input.type)), ['password'])
      await page.getByLabel('API Key', {exact:true}).fill('example-acceptance-key')
      await click('保存配置')
      await page.getByText('已配置个人 API', {exact:true}).waitFor()
      assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('prismagent.demo.model-settings.v1'))), {
        revision: 3, config: { protocol: 'chat', baseUrl: 'https://api.deepseek.com', model: 'deepseek-flash', lastFour: '-key' },
      })
      await click('返回刚才的事项')
      assert.equal(await page.getByLabel('此刻的问题').inputValue(), blockedTopic)
      await click('认知勘探：先聊聊我的情况')
      await click('确认引用并开始')
      await page.locator('.thread').waitFor()
      assert.deepEqual(await page.evaluate(() => {
        const state = JSON.parse(localStorage.getItem('prismagent.demo.v2'))
        return [state.matters.length, state.demoFreeUsed, state.matters[0].scenario]
      }), [3, 2, 'career'])
      await click('个人中心')
      await click('个性化设置')
      await click('清除本地数据')
      await snap('14-reset-confirm')
      await page.getByRole('button', { name: /^确认清除/ }).click()
      await page.waitForURL(url => url.hash === '#/profile/data')
      const clearedNotice = page.getByRole('status').filter({ hasText: '本地数据已清除' })
      await clearedNotice.waitFor()
      await click('PrismAgent 首屏')
      await page.locator('.greet').waitFor()
      await clearedNotice.waitFor({ state: 'hidden' })
      await click('认知时间机器')
      await click('未保存的事项')
      assert.equal(await page.locator('.record').count(), 0)
      console.log('PASS extended: profile, profile selection, motion, experiment archive, reset')
    }
    assert.deepEqual(errors, [])
    console.log('PASS', scenario.id, width)
  } catch (error) {
    await page.screenshot({ path: path.join(dir, 'FAIL.png') }).catch(() => {})
    console.error((await page.locator('body').innerText()).slice(0, 1500), errors)
    throw error
  } finally {
    await browser.close()
  }
}
for (const s of scenarios)
  for (const width of [1280, 375])
    if (!only || only === s.id + ':' + width) await verify(width, s)
