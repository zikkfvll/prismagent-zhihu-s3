import assert from 'node:assert/strict'
import { button, call, input, isolated, record, region, step, variable } from './p2-actions.mjs'

const select = (scope, name) => scope.getByRole('combobox', { name, exact: true })
const active = (state, id) => state.values.find(row => row.conditionId === id)
const trial = async ({ page, act }, condition, value) => {
  const controls = variable(page, condition.id)
  const target = value === null ? button(controls, '清空') : button(controls,
    condition.options[value] + (condition.weeks ? ' · ' + condition.weeks[value] + ' 周' : ''))
  const { state } = await act('decision_value', target, { conditionId: condition.id, value })
  assert.equal(active(state, condition.id).value, value)
  assert.equal(active(state, condition.id).verified, null)
  assert.equal(await controls.getByRole('button', { pressed: true }).count(), value === null ? 0 : 1)
  return state
}

async function direct(context) {
  const { page, scene, init, open, act, layout, viewport } = context
  await init()
  await open()
  await layout('configured')
  const [first, second] = scene.config.conditions
  const output = region(page, '程序试算')
  for (const [condition, value, expected] of [
    [first, 0, null], [second, 0, scene.expectedWeeks[0]], [first, 1, scene.expectedWeeks[1]], [second, null, null],
  ]) {
    const state = await trial(context, condition, value)
    assert(!state.task)
    assert.deepEqual(state.result.map(row => row.routeId), scene.config.routes.map(row => row.id))
    for (const route of state.result) {
      assert.deepEqual(route.weeks, {
        total: expected, limit: scene.config.weekLimit,
        state: expected === null ? 'unknown' : expected > scene.config.weekLimit ? 'over' : 'fits',
      })
      assert.equal(route.lines.find(line => line.conditionId === condition.id).value, value)
    }
    const totals = output.getByText(/合计 \d+ 周/)
    if (expected === null) assert.equal(await totals.count(), 0)
    else {
      assert.equal(await totals.count(), state.result.length)
      assert((await totals.allTextContents()).every(text => text.includes('合计 ' + expected + ' 周')))
    }
  }
  await layout('cleared')

  // Build the free matter by hand, without a sample or a week limit.
  await context.activate(button(page, '新事项'))
  await input(page, '你的消息').waitFor()
  await context.activate(button(page, '比较与决策'))
  const setup = button(page, '设置路线与条件')
  await setup.focus()
  await setup.press('Enter')
  const dialog = page.getByRole('dialog')
  await dialog.waitFor()
  await page.keyboard.press('Escape')
  await dialog.waitFor({ state: 'hidden' })
  assert(await setup.evaluate(el => document.activeElement === el))
  await context.activate(setup)
  await input(dialog, '这次想比较什么？').fill(scene.text)
  for (const [i, row] of scene.config.routes.entries()) {
    const group = dialog.getByRole('group', { name: '路线 ' + (i + 1) })
    await group.getByRole('textbox').fill(row.label)
    await input(group, '认可这条路线').check()
  }
  await context.activate(button(dialog, '添加条件'))
  await input(dialog, '条件 1 名称').fill(first.label)
  await input(dialog, '取值 1').fill(first.options[0])
  await input(dialog, '取值 2').fill(first.options[1])
  if (viewport.hasTouch) {
    await page.setViewportSize({ width: viewport.height, height: viewport.width })
    assert.equal(await input(dialog, '条件 1 名称').inputValue(), first.label)
    await page.setViewportSize({ width: viewport.width, height: viewport.height })
  }
  await layout('free-input')
  context.follow()
  const { state } = await act('decision_init', button(dialog, '确认路线与条件'), { text: scene.text })
  assert.equal(state.config.weekLimit, undefined)
  await dialog.waitFor({ state: 'hidden' })
  const heading = region(page, '试算条件').getByRole('heading', { name: '调整条件' })
  assert(await heading.evaluate(el => el === document.activeElement))
  const free = await trial(context, state.config.conditions[0], 0)
  assert(free.result.length === 2 && free.result.every(row => !row.weeks))
  assert.doesNotMatch(await output.innerText(), /期限 \d+ 周|合计 \d+ 周/)
  await layout('free')
}

async function corrections(context) {
  const { page, scene, init, open, act, layout, start, preview } = context
  await init()
  await open()
  const item = scene.config.conditions[0]
  const controls = variable(page, item.id)
  await trial(context, item, 0)
  for (const timeout of [false, true]) {
    await context.activate(button(controls, '核实事实'))
    const dialog = page.getByRole('dialog')
    await input(dialog, item.options[1]).check()
    const { reply, state } = await act('decision_correct', button(dialog, '确认并锁定'), { conditionId: item.id, value: 1 })
    assert(reply.id && active(state, item.id).correctionId === reply.id)
    assert.equal(active(state, item.id).verified, 1)
    assert.equal(active(state, item.id).value, 0)
    assert(state.result.every(row => row.lines.some(line => line.conditionId === item.id && line.basis === 'fact' && line.value === 1)))
    const lock = controls.getByRole('button', { pressed: true })
    assert((await lock.innerText()).includes(item.options[1]))
    assert(await lock.isDisabled())
    const frozen = await act('decision_freeze', button(page, '冻结本次试算'))
    assert.deepEqual(frozen.state.result, state.result)
    assert.deepEqual(frozen.state.task, state.task)
    const scenario = record(page, frozen.reply.id)
    await button(scenario, '解释试算').waitFor()
    assert(await scenario.evaluate(el => el.open))
    const run = await start(button(scenario, '解释试算'))
    if (timeout) preview.faults.arm('experiment', true)
    const explanation = await act('decision_run', run, { purpose: 'experiment', scenarioId: frozen.reply.id })
    const result = explanation.state.scenarios.find(row => row.id === frozen.reply.id)
    assert.deepEqual(explanation.state.result, state.result)
    assert.deepEqual(explanation.state.values, state.values)
    assert.deepEqual(result.result, state.result)
    assert.deepEqual(result.values, state.values)
    if (timeout) {
      assert(!result.explanation?.length)
      assert.equal(explanation.state.task.status, 'partial')
      assert(explanation.state.task.missing.length)
    } else {
      assert(result.explanation?.length)
      assert((await scenario.innerText()).includes(result.explanation[0].text))
    }
    const undo = await act('decision_undo', button(controls, '撤销事实更正'), { correctionId: reply.id })
    assert.equal(undo.state.corrections.find(row => row.id === reply.id).undone, true)
    assert.equal(active(undo.state, item.id).verified, null)
    assert.equal(active(undo.state, item.id).value, 0)
    assert((await lock.innerText()).includes(item.options[0]))
    await layout(timeout ? 'timeout-undo' : 'explain-undo')
  }
}

async function references(context) {
  const { page, scene, init, seed, id, open, act, read, start, interrupt, layout } = context
  await init()
  const [first, ...remaining] = scene.config.conditions
  await seed('decision_value', { conditionId: first.id, value: 0 })
  await seed('decision_draft', scene.draft)
  const sourceMatterId = id()
  const versionId = (await seed('decision_save')).id
  await init({ ...scene.config, conditions: remaining })
  assert.notEqual(sourceMatterId, id())
  await open()
  const initial = await read()
  assert.equal(initial.extensions.decision.references.length, 0)
  assert(!active(initial.extensions.decision, first.id))
  assert(!initial.extensions.decision.task)
  await context.activate(button(page, '引用历史条件'))
  const refs = region(page, '跨事项引用')
  assert.equal(await button(refs, '带入实验室').count(), 0)
  const publicEntry = initial.extensions.decision.history.find(row => row.versionId === versionId)
  assert(publicEntry && publicEntry.conditions.every(row => !('value' in row || 'options' in row)))
  await select(refs, '来源版本').selectOption(versionId)
  await select(refs, '允许引用的条件').selectOption(first.id)
  await layout('grant')
  const grant = await act('decision_history_grant', button(refs, '授权这一项'), {
    sourceMatterId, sourceTopic: 1, versionId, conditionId: first.id,
  })
  const referenceId = grant.reply.id
  assert.equal(grant.state.references.find(row => row.id === referenceId).used, false)
  assert(!active(grant.state, referenceId))
  const use = await act('decision_history_use', button(refs, '带入实验室'), { referenceId })
  assert.equal(active(use.state, referenceId).value, 0)
  assert.equal(active(use.state, referenceId).referenceId, referenceId)
  assert.equal(active(use.state, referenceId).verified, null)
  const frozen = await act('decision_freeze', button(page, '冻结本次试算'))
  const scenario = record(page, frozen.reply.id)
  await button(scenario, '解释试算').waitFor()
  assert(await scenario.evaluate(el => el.open))
  const launch = await start(button(scenario, '解释试算'))
  const late = await interrupt('experiment', launch, async () => {
    await context.activate(button(page, '时间机器'))
    await act('decision_history_revoke', button(refs, '撤销引用'), { referenceId })
  })
  assert.equal(late.references.length, 0)
  assert(!active(late, referenceId))
  assert(!late.config.conditions.some(row => row.id === referenceId))
  const original = late.scenarios.find(row => row.id === frozen.reply.id)
  assert(original.readOnly && !original.explanation)
  await page.reload()
  await context.activate(scenario.locator('summary'))
  assert.equal(await button(scenario, '解释试算').count(), 0)
  assert.equal(await button(scenario, '独立归档').count(), 0)
  assert.equal(await variable(page, referenceId).count(), 0)
  const exported = await call(page, context.matter() + '/export')
  assert.equal(exported.status, 200)
  assert(!JSON.stringify(exported.data).includes(referenceId))
  await layout('revoked')
}

async function conversation(context) {
  const { page, scene, open, act, read, layout } = context
  await open('chat')
  const chat = async text => {
    await input(page, '你的消息').fill(text)
    const result = await act('chat', button(page, '发送'), { text })
    assert.equal(result.snapshot.messages.at(-1).text, text)
    await page.getByText(text, { exact: true }).first().waitFor()
    return result
  }
  // Ask about a real gap or provide the next available information; never replay a fixed question ID.
  const first = await chat(scene.refusal)
  const latest = first.snapshot.answers.find(answer => answer.requestId === first.body.requestId) ?? first.reply
  assert.equal(latest?.requestId, first.body.requestId)
  assert.equal(latest.source, 'model')
  const citation = latest.citations.find(entry => entry.messageId === first.body.requestId)
  assert(citation?.allowed && citation.version === 1 && citation.quote)
  assert.equal(citation.quote, scene.refusal.slice(citation.start, citation.end))
  const locate = page.getByRole('button', { name: /定位到原话/ })
  await context.activate(locate)
  const passage = page.locator('mark')
  assert.equal(await passage.innerText(), citation.quote)
  await passage.press('Escape')
  assert(await locate.evaluate(el => el === document.activeElement))
  if (latest.question) await page.getByText(latest.question, { exact: true }).waitFor()
  const { blockers, missing, ready: initialReady } = first.state.gate
  assert(!initialReady && blockers.includes('routes'))
  const address = latest.question ?? ''
  const supplement = /前提|假设/.test(address) && missing.includes('assumptions') ? scene.config.assumption :
    /条件|限制/.test(address) && missing.includes('variables') ? scene.config.conditions.map(c => c.label).join('、') : ''
  // 改答会让当轮证据失效，先留一轮独立的处境说明。
  await chat('我只有' + scene.config.weekLimit + '周，担心' + scene.config.conditions[0].label + '会影响进度。')
  const current = await chat(scene.text + supplement)
  assert.equal(current.snapshot.memories.length, 0)
  const originalAnswer = current.snapshot.answers.find(row => row.requestId === current.body.requestId) ?? current.reply
  assert.equal(originalAnswer.source, 'model')
  await context.activate(button(page, '比较与决策'))
  await context.activate(button(page, '设置路线与条件'))
  const dialog = page.getByRole('dialog')
  await select(dialog, '作为依据的原话').selectOption(current.body.requestId)
  const { config } = scene
  for (const [i, route] of config.routes.entries()) {
    const group = dialog.getByRole('group', { name: '路线 ' + (i + 1) })
    await group.getByRole('textbox').fill(route.label)
    await context.activate(button(group, '添加理由'))
    await input(group, route.label + '的理由').fill(config.reasons.find(row => row.routeId === route.id).text)
  }
  await select(dialog, '目前的倾向').selectOption('none')
  await input(dialog, '前提或假设').fill(config.assumption)
  for (const [i, item] of config.conditions.entries()) {
    await context.activate(button(dialog, '添加条件'))
    const group = dialog.getByRole('group', { name: '条件 ' + (i + 1) })
    await input(group, '条件 ' + (i + 1) + ' 名称').fill(item.label)
    for (const bit of [0, 1]) await input(group, '取值 ' + (bit + 1)).fill(item.options[bit])
    for (const key of item.reasonIds) await input(group, config.reasons.find(reason => reason.id === key).text).check()
  }
  const confirm = () => act('decision_configure', button(dialog, '确认路线与条件'))
  const unapproved = (await confirm()).state
  assert(!unapproved.gate.ready && unapproved.gate.blockers.includes('routes'))
  assert(unapproved.config.routes.every(r => !r.accepted))
  assert.equal(unapproved.config.lean, 'none')
  await context.activate(button(page, '地质勘探'))
  const generate = button(page, '生成认知剖面')
  assert(await generate.isDisabled())
  await context.activate(button(page, '梳理路线与条件'))
  for (const check of await dialog.getByRole('checkbox', { name: '认可这条路线' }).all()) await check.check()
  await select(dialog, '目前的倾向').selectOption('declined')
  const refusal = (await confirm()).state
  assert(refusal.gate.blockers.includes('lean') && !refusal.gate.ready)
  assert.equal(refusal.config.lean, 'declined')
  assert(await generate.isDisabled())
  await context.activate(button(page, '梳理路线与条件'))
  const preferred = config.routes.find(route => route.id === config.lean)
  const lean = select(dialog, '目前的倾向')
  if (preferred) await lean.selectOption({ label: preferred.label })
  else await lean.selectOption('none')
  const ready = (await confirm()).state
  assert(ready.gate.ready && ready.gate.progress >= 60)
  assert(await generate.isEnabled())
  await context.activate(button(page, '继续对话'))
  await context.activate(button(page.locator('article').filter({ hasText: scene.text }), '更正'))
  await input(page, '更正原话').fill(scene.revision)
  const revised = await act('edit', button(page, '保存更正'), { messageId: current.body.requestId, sourceVersion: 1, text: scene.revision })
  assert(!revised.state.gate.ready && revised.state.gate.stale)
  assert(revised.snapshot.answers.every(row => !row.citations.some(entry =>
    entry.messageId === current.body.requestId && entry.version === 1)))
  await page.getByText(scene.revision, { exact: true }).first().waitFor()
  assert.equal(await page.locator('mark').count(), 0)
  await context.activate(button(page, '比较与决策'))
  await context.activate(button(page, '地质勘探'))
  assert(await generate.isDisabled())
  await layout('stale')
  await context.activate(button(page, '梳理路线与条件'))
  await select(dialog, '作为依据的原话').selectOption(current.body.requestId)
  const next = preferred ? config.routes.find(row => row !== preferred) : config.routes.at(-1)
  await lean.selectOption({ label: next.label })
  const restored = (await confirm()).state
  assert(restored.gate.ready && !restored.gate.stale)
  assert.equal(restored.config.basis.version, 2)
  await context.activate(button(page, '管理材料'))
  await input(page, '粘贴材料').fill(scene.material)
  await act('material_add', button(page, '允许读取并添加'), { text: scene.material })
  const data = await read()
  assert.equal(data.materials.length, 1)
  await context.activate(button(page, '比较与决策'))
  await context.activate(button(page, '地质勘探'))
  return data.materials.map(({ id, version }) => ({ id, version }))
}

async function exploration(context) {
  const { page, scene, act, layout, start, interrupt, writeDraft } = context
  const materials = await conversation(context)
  const generate = button(page, '生成认知剖面')
  const cancel = await start(generate)
  const cancelled = await interrupt('profile', cancel, async () => {
    await act('decision_cancel', button(page, '取消任务'))
  })
  assert(['cancelled', 'stale'].includes(cancelled.task.status))
  assert.equal(cancelled.versions.length, 0)
  const launch = await start(generate, async dialog => {
    await input(dialog, '审查前暂停，先让我看剖面').check()
    await input(dialog, '同时调研指定来源').check()
    await input(dialog, '检索词').fill(scene.query)
    for (const site of ['alpha.example', 'beta.example']) await input(dialog, site).check()
    await dialog.getByRole('checkbox', { name: /本地材料 1/ }).check()
    assert(await button(dialog, '确认并开始').isDisabled())
    await input(dialog, '仅允许本次使用以上检索词和选中的来源').check()
  })
  const paused = await act('decision_run', launch, { purpose: 'profile', pauseBeforeReview: true,
    research: { query: scene.query, materials, sites: ['alpha.example', 'beta.example'], approved: true } })
  assert.equal(paused.state.task.status, 'paused')
  assert.equal(paused.state.versions.length, 0)
  const profile = paused.state.board
  assert.deepEqual(profile.layers.map(row => row.kind).sort(), ['assumption', 'blind', 'claim', 'evidence', 'variable'])
  const sources = paused.reply.sources
  const original = sources.find(row => row.quote && scene.web[0].slice(row.start, row.end) === row.quote)
  assert(original?.status === 'original' && original.version > 0)
  const missing = sources.find(row => row.provider === 'beta' && row.status === 'missing')
  assert(missing && !missing.quote)
  const absent = region(page, '调研依据').locator('[data-source-id="' + missing.id + '"]')
  assert.match(await absent.innerText(), /缺失/)
  assert.equal(await absent.getByText('查看原文').count(), 0)
  const card = page.locator('[data-source-id="' + original.id + '"]').first()
  await context.activate(card.getByText('查看原文', { exact: true }))
  assert((await card.innerText()).includes(original.quote))
  await context.activate(page.getByText('回到原话 · 第 2 版', { exact: true }))
  assert((await region(page, '原始主张').locator('blockquote').innerText()).includes(scene.revision))
  await context.activate(button(page, '候选变量'))
  const candidates = profile.layers.find(row => row.kind === 'variable').nodes
  assert(candidates.length)
  for (const item of candidates) {
    assert(!item.selectable)
    assert(await button(step(page, item.id), '带入实验室').isDisabled())
  }
  await layout('before-review')
  const continued = await act('decision_resume', button(page, '继续反方审查'), {
    runId: paused.state.task.runId, runVersion: paused.state.task.runVersion, approved: true,
  })
  const expired = continued.state.research.find(item => item.id === original.id)
  assert(expired?.status === 'expired' && !expired.quote)
  assert(!(await region(page, '调研依据').innerText()).includes(original.quote))
  const find = (what, state = continued.state) => state.board.layers.find(row => row.kind === what).nodes
  const blind = find('blind')
  assert(blind.length >= 2 && blind.every(item => item.review?.counter))
  const candidate = find('variable').find(item => item.selectable)
  assert(candidate)
  const annotate = async (item, action, target) => {
    const { state } = await act('decision_node', target, { nodeId: item.id, boardId: profile.id, action })
    return state.board.layers.flatMap(row => row.nodes).find(row => row.id === item.id)
  }
  await context.activate(button(page, '盲点'))
  const accepted = blind.find(row => candidate.basis.includes(row.id))
  const rejected = blind.find(row => row.id !== accepted.id)
  assert((await annotate(accepted, 'seen', button(step(page, accepted.id), '标为已阅'))).seen)
  assert.equal((await annotate(accepted, 'accept', button(step(page, accepted.id), '认可'))).choice, 'accept')
  await context.activate(button(step(page, rejected.id), '驳回'))
  assert.equal((await annotate(rejected, 'reject', button(step(page, rejected.id), '确认驳回'))).choice, 'reject')
  await layout('reviewed')
  await context.activate(button(page, '证据'))
  const evidence = find('evidence')[0]
  await context.activate(button(step(page, evidence.id), '补充'))
  await input(step(page, evidence.id), '补充内容').fill(scene.material)
  assert.equal((await annotate(evidence, 'supplement', button(step(page, evidence.id), '保存补充'))).supplement, scene.material)
  await context.activate(button(page, '候选变量'))
  await context.activate(button(step(page, candidate.id), '带入实验室'))
  assert((await annotate(candidate, 'select', button(step(page, candidate.id), '确认带入'))).selected)
  await variable(page, candidate.conditionId).getByText(/剖面选入/).waitFor()
  assert.equal((await writeDraft()).versions.length, 0)
}

async function save(context) {
  const { page, scene, init, open, act, send, read, layout, writeDraft, start, interrupt, preview, id, matter } = context
  await init()
  await open()
  assert.equal((await writeDraft()).versions.length, 0)
  const declined = await act('decision_decline', button(page, '不存版，保留草稿'))
  assert(declined.state.draft.declined)
  assert.equal(declined.state.versions.length, 0)
  await page.reload()
  await context.activate(button(page, '时间机器'))
  assert((await region(page, '判断草稿').innerText()).includes(scene.draft.stance))
  const store = () => act('decision_save', button(page, '保存为新版本'))
  const one = await store()
  assert.equal(one.reply.number, 1)
  assert.equal(one.state.versions.length, 1)
  const original = one.state.versions[0]
  assert.equal(original.id, one.reply.id)
  assert.equal(original.draft.stance, scene.draft.stance)
  await page.goto(preview.origin + '/api/p1/access')
  await preview.restart()
  assert.deepEqual(await send(one.body), one.reply)
  assert.deepEqual((await read()).extensions.decision.versions, [original])
  await open()
  await context.activate(button(page, '时间机器'))
  await writeDraft({ ...scene.draft, stance: scene.alternative, next: '' })
  const current = await act('decision_compare', button(page, '与当前草稿对照'), { leftId: original.id, rightId: 'current' })
  assert.deepEqual(current.state.versions, [original])
  assert(current.state.comparison.diffs.some(row => row.before === scene.draft.stance && row.after === scene.alternative))
  assert(!current.state.task && !current.state.comparison.authorized)
  await context.activate(button(page, '解释版本变化'))
  const dialog = page.getByRole('dialog')
  assert(await button(dialog, '确认并开始').isDisabled())
  await context.activate(button(dialog, '暂不解释'))
  const refused = (await read()).extensions.decision
  assert(!refused.task && !refused.comparison.authorized)
  const revised = await writeDraft({ ...scene.draft, stance: scene.alternative })
  assert(!revised.comparison)
  assert.deepEqual(revised.versions, [original])
  const two = await store()
  assert.notEqual(two.body.requestId, one.body.requestId)
  assert.equal(two.reply.number, 2)
  assert.equal(two.state.versions.length, 2)
  assert.deepEqual(two.state.versions[0], original)
  assert.equal(two.state.versions[1].draft.stance, scene.alternative)
  assert.deepEqual(await send(one.body), one.reply)
  const afterReplay = (await read()).extensions.decision
  assert.deepEqual(afterReplay.versions, two.state.versions)
  assert.deepEqual(afterReplay.draft, two.state.draft)
  const comparison = await act('decision_compare', button(page, '比较两版'), { leftId: one.reply.id, rightId: two.reply.id })
  const result = comparison.state.comparison
  assert(result.diffs.length && !result.authorized && !comparison.state.task)
  const difference = result.diffs.find(row => row.before === scene.draft.stance && row.after === scene.alternative)
  assert(difference && !difference.suggestion && !difference.choice)
  const note = page.locator('[data-diff-id="' + difference.id + '"]')
  await select(note, '我的分类').selectOption('other')
  await act('decision_classify', button(note, '确认分类'), { comparisonId: result.id, diffId: difference.id, choice: 'other' })
  const permit = () => start(button(page, '解释版本变化'), async dialog => {
    assert(await button(dialog, '确认并开始').isDisabled())
    await input(dialog, '仅允许本次解释这两个版本').check()
  })
  const revoked = await interrupt('changes', await permit(), async task => {
    await act('decision_revoke', button(page, '撤回本次授权'), { runId: task.runId })
  })
  assert(!revoked.comparison.authorized && revoked.comparison.diffs.every(row => !row.suggestion))
  assert.equal(revoked.comparison.diffs.find(row => row.id === difference.id).choice, 'other')
  const explained = await act('decision_run', await permit(), { purpose: 'changes', comparisonId: result.id, authorize: true })
  assert(explained.state.comparison.diffs.every(row => row.suggestion && row.reason))
  assert.equal(explained.state.comparison.diffs.find(row => row.id === difference.id).choice, 'other')
  assert.deepEqual(explained.state.versions, two.state.versions)
  await layout('compared')

  await context.activate(button(page, '数据管理'))
  await button(page, '导出本事项').waitFor()
  const [download] = await Promise.all([page.waitForEvent('download'), context.activate(button(page, '导出本事项'))])
  const chunks = []
  for await (const chunk of await download.createReadStream()) chunks.push(chunk)
  const contents = Buffer.concat(chunks).toString()
  assert(contents.includes(scene.draft.stance) && contents.includes(scene.alternative))
  await download.delete()
  await context.activate(button(page, '清除本事项'))
  await layout('delete')
  const [removed] = await Promise.all([
    page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith(matter() + '/delete')),
    context.activate(button(page, '确认永久清除')),
  ])
  assert.equal(removed.status(), 204)
  await page.waitForURL(url => !url.href.includes(id()))
  await input(page, '你的消息').waitFor()
  await isolated(page, id(), scene)
  await page.goto(preview.origin + '/api/p1/access')
  await preview.restart()
  await isolated(page, id(), scene)
  const replay = await call(page, matter() + '/commands', one.body)
  assert.equal(replay.status, 404)
  await open('chat')
  await input(page, '你的消息').waitFor()
  const visible = await page.locator('body').innerText()
  for (const text of [scene.text, scene.draft.stance, scene.alternative]) assert(!visible.includes(text))
}

export const paths = { '01': direct, '02': corrections, '04': references, '07': exploration, '08': save }
