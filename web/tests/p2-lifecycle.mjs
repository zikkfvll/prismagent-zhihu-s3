// Additional release-level regressions, intentionally separate from the frozen T13 matrix.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { actions, button, call, input, isolated, region, step } from './p2-actions.mjs'
import { engine, launchPreview, matrix, scenarios } from './p2-preview.mjs'

let preview
before(async () => {
  preview = await launchPreview()
})
after(async () => {
  await preview?.close()
})

function run(index, name, check) {
  const viewport = matrix.viewports[index % matrix.viewports.length]
  const caseId = [engine, 'lifecycle', index, viewport.width].join('-')
  test(caseId + ' · ' + name, { timeout: 100_000 }, async () => {
    // 每条用例都从空的限流滑窗开始：换新访客后旧滑窗不应影响下一条独立用例，
    // 本机所有访客共用一个回环地址时也不会因同址每分钟 5 次进站而被 429 拒绝。
    await preview.resetRate()
    const guest = await preview.guest(index, viewport)
    const ctx = actions({ page: guest.page, preview, viewport, scene: scenarios[index % scenarios.length], caseId })
    try {
      await check(ctx)
      assert.deepEqual(guest.errors, [])
    } catch (error) {
      if (process.env.P2_CAPTURE === '1') {
        await guest.page.screenshot({ path: join(preview.run, caseId + '-failed.png') }).catch(() => {})
      }
      throw error
    } finally {
      preview.faults.reset()
      await guest.finish()
    }
  })
}

async function download(ctx) {
  const [file] = await Promise.all([
    ctx.page.waitForEvent('download'), ctx.activate(button(ctx.page, '导出本事项')),
  ])
  const chunks = []
  for await (const part of await file.createReadStream()) chunks.push(part)
  await file.delete()
  return JSON.parse(Buffer.concat(chunks).toString())
}

run(0, '仅有材料的事项在撤权后仍可核对、导出与清除', async ctx => {
  const { page, open, activate, scene, read, act, matter, id } = ctx
  await open('privacy')
  await region(page, '数据管理').waitFor()
  assert.equal(await button(page, '清除本事项').count(), 0)
  assert.equal(await button(page, '导出本事项').count(), 0)
  await activate(button(page, '材料'))
  await input(page, '粘贴材料').fill(scene.material)
  const initial = await act('material_add', button(page, '允许读取并添加'))
  assert.equal(initial.snapshot.version, 0)
  assert.equal(initial.snapshot.messages.length, 0)
  await activate(button(page, '数据管理'))
  const original = await download(ctx)
  assert.equal(original.materials[0].text, scene.material)
  assert(original.scopeRevision > 0 && original.version === 0)
  await activate(button(page, '清除本事项'))
  const dialog = page.getByRole('dialog')
  await dialog.waitFor()

  // A different browser tab writes a second item, without changing the text revision.
  const peer = await page.context().newPage()
  try {
    await peer.goto(preview.origin + '/#/p1/' + id() + '/materials')
    await input(peer, '粘贴材料').fill(scene.revision)
    const [added] = await Promise.all([
      peer.waitForResponse(res => res.url().endsWith(matter() + '/commands') && res.request().method() === 'POST'),
      activate(button(peer, '允许读取并添加')),
    ])
    assert.equal(added.status(), 200)
  } finally { await peer.close() }
  await page.bringToFront()
  const changed = await read()
  assert.equal(changed.version, 0)
  assert.equal(changed.materials.length, 2)
  await dialog.getByRole('alert').waitFor()
  assert(await button(dialog, '确认永久清除').isDisabled())
  await ctx.layout('range-changed')
  await activate(button(dialog, '保留数据'))

  // Even a stale client posting the previously confirmed range cannot delete the extra item.
  const rejected = await call(page, matter() + '/delete', {
    requestId: randomUUID(), confirm: true, expectedVersion: 0, expectedScopeRevision: original.scopeRevision,
  })
  assert.equal(rejected.status, 409)
  assert.equal((await read()).materials.length, 2)
  await activate(button(page, '材料'))
  for (const remaining of [1, 0]) {
    const result = await act('material_revoke', button(page, '撤销读取').first())
    assert.equal(result.snapshot.materials.length, remaining)
    await button(page, '撤销读取').nth(remaining).waitFor({ state: 'hidden' })
  }
  await page.reload()
  await activate(button(page, '数据管理'))
  const exported = await download(ctx)
  assert.equal(exported.version, 0)
  assert(exported.scopeRevision > original.scopeRevision)
  assert.equal(exported.materials.length, 0)
  for (const text of [scene.material, scene.revision]) assert(!JSON.stringify(exported).includes(text))
  await activate(button(page, '清除本事项'))
  const [removed] = await Promise.all([
    page.waitForResponse(res => res.url().endsWith(matter() + '/delete') && res.request().method() === 'POST'),
    activate(button(dialog, '确认永久清除')),
  ])
  assert.equal(removed.status(), 204)
  assert.equal(removed.request().postDataJSON().expectedScopeRevision, exported.scopeRevision)
  assert.equal(removed.request().postDataJSON().expectedVersion, 0)
  await input(page, '你的消息').waitFor()
  await isolated(page, id(), scene)
})

run(1, '前台限时原文自动清除，切页后的迟到结果不可见', async ctx => {
  const { page, scene, read, init, open, activate, start, act } = ctx
  await init()
  await open()
  await activate(button(page, '地质勘探'))
  await page.clock.install()
  const approval = () => start(button(page, '核对材料'), async dialog => {
    await input(dialog, '检索词').fill(scene.query)
    await input(dialog, 'alpha.example').check()
    const grant = input(dialog, '仅允许本次使用以上检索词和选中的来源')
    await grant.check()
    await input(dialog, '检索词').clear()
    await input(dialog, '检索词').fill(scene.query)
    assert(!await grant.isChecked())
    assert(await button(dialog, '确认并开始').isDisabled())
    await grant.check()
  })
  const first = await act('decision_run', await approval(), { purpose: 'research' })
  const source = first.reply.sources.find(row => row.status === 'original')
  assert(source?.quote && scene.web[0].includes(source.quote))
  const { sourceTtlMs } = first.reply
  assert(sourceTtlMs > 0 && sourceTtlMs <= 60_000)
  const evidence = region(page, '调研依据')
  await activate(evidence.getByText('查看原文', { exact: true }))
  assert((await evidence.innerText()).includes(source.quote))
  const stored = (await read()).extensions.decision.research
  assert(stored.every(row => !row.quote))
  await page.clock.fastForward(sourceTtlMs + 1)
  await evidence.getByText(/已过期/).first().waitFor()
  const verifyHidden = async () => {
    assert(!(await page.locator('body').textContent()).includes(source.quote))
    assert(!await page.evaluate(quote => JSON.stringify([localStorage, sessionStorage]).includes(quote), source.quote))
    assert.equal(await evidence.getByText('查看原文', { exact: true }).count(), 0)
  }
  await verifyHidden()
  await ctx.layout('foreground-expired')

  const launch = await approval()
  const fault = preview.faults.arm('research')
  const operation = act('decision_run', launch)
  try {
    assert.equal(await Promise.race([operation, fault.entered]), undefined)
    await activate(button(page, '时间机器'))
    await activate(button(page, '地质勘探'))
  } finally { fault.release() }
  const late = await operation
  assert.notEqual(late.reply.runId, first.reply.runId)
  assert(late.reply.sources.some(row => row.quote === source.quote))
  await verifyHidden()
  await page.reload()
  await activate(button(page, '地质勘探'))
  await evidence.waitFor()
  await verifyHidden()
})

run(2, '一个步骤的模拟额度保留已核对的剖面和尚未完成的审查', async ctx => {
  const { page, converse, open, start, act, activate } = ctx
  await converse()
  await open()
  await activate(button(page, '地质勘探'))
  const run = await start(button(page, '生成认知剖面'), async dialog => {
    await dialog.getByRole('spinbutton', { name: '本次模拟费用上限（元）' }).fill('0.016')
  })
  const { state } = await act('decision_run', run, { purpose: 'profile', approvedCostLimit: 16_000 })
  const { task, board } = state
  assert.equal(task.status, 'partial')
  assert.equal(task.steps, 1)
  assert.equal(task.budget.limit, 16_000)
  assert(task.budget.settled > 0 && task.budget.settled + task.budget.pending <= task.budget.limit)
  assert.equal(task.budget.reserved, 0)
  assert(task.missing.some(item => item.includes('额度不足')))
  const candidates = board.layers.find(layer => layer.kind === 'variable').nodes
  assert(candidates.length && candidates.every(item => !item.selectable))
  await page.reload()
  await region(page, '决策任务').getByText(/额度不足/).waitFor()
  await activate(button(page, '候选变量'))
  assert.equal(await button(page, '带入实验室').count(), candidates.length)
  for (const control of await button(page, '带入实验室').all()) assert(await control.isDisabled())
  assert(await button(page, '写下判断').isEnabled())
  assert.deepEqual((await ctx.read()).extensions.decision.board, board)
  await ctx.layout('partial-budget')
})

run(3, '先提供材料再直接进入试算保留已有授权和首条原话', async ctx => {
  const { page, open, activate, scene, act } = ctx
  await open('materials')
  await input(page, '粘贴材料').fill(scene.material)
  const added = await act('material_add', button(page, '允许读取并添加'))
  assert.equal(added.snapshot.version, 0)
  await activate(button(page, '比较与决策'))
  await activate(button(page, '设置路线与条件'))
  const dialog = page.getByRole('dialog')
  await input(dialog, '这次想比较什么？').fill(scene.text)
  for (const [index, route] of scene.config.routes.entries()) {
    const group = dialog.getByRole('group', { name: '路线 ' + (index + 1) })
    await group.getByRole('textbox').fill(route.label)
    await input(group, '认可这条路线').check()
  }
  const { snapshot, body } = await act('decision_init', button(dialog, '确认路线与条件'), {
    text: scene.text, expectedVersion: 0,
  })
  assert.equal(snapshot.version, 1)
  assert.equal(snapshot.messages.length, 1)
  assert.equal(snapshot.messages[0].id, body.requestId)
  assert.equal(snapshot.messages[0].text, scene.text)
  assert.deepEqual(snapshot.materials, added.snapshot.materials)
  await ctx.layout('material-first')
})

run(4, '同名标识仍回到对应依据，标为已阅不打断暂停中的审查', async ctx => {
  const { page, scene, converse, open, activate, start, act } = ctx
  // Use the same frozen text and routes, with overlapping identifiers in different domains.
  const config = structuredClone(scene.config)
  const requestId = randomUUID()
  const aliases = new Map(config.reasons.map(({ id }, i) => [id, i ? 'assumption' : requestId]))
  for (const reason of config.reasons) reason.id = aliases.get(reason.id)
  for (const item of config.conditions) item.reasonIds = item.reasonIds.map(id => aliases.get(id))
  await converse(config, requestId)
  await open()
  await activate(button(page, '地质勘探'))
  const launch = await start(button(page, '生成认知剖面'), async dialog => {
    await input(dialog, '审查前暂停，先让我看剖面').check()
  })
  const { state } = await act('decision_run', launch)
  assert.equal(state.task.status, 'paused')
  const layer = (board, kind) => board.layers.find(row => row.kind === kind).nodes
  const [claim] = layer(state.board, 'claim')
  assert.equal(claim.basisKind, 'message')
  assert.deepEqual(claim.basis, [requestId])
  const main = step(page, claim.id)
  assert(await button(main, '认可').isDisabled())
  assert(await button(main, '驳回').isDisabled())
  await activate(main.getByText(/回到原话/))
  assert.equal(await main.locator('blockquote').innerText(), scene.text)
  const seen = await act('decision_node', button(main, '标为已阅'), { action: 'seen', nodeId: claim.id })
  await main.getByText('已阅', { exact: true }).waitFor()
  assert.equal(seen.state.task.runId, state.task.runId)
  assert.equal(seen.state.task.status, 'paused')
  assert.equal(layer(seen.state.board, 'claim')[0].seen, true)
  await activate(button(page, '隐含假设'))
  const [premise] = layer(state.board, 'assumption')
  assert.equal(premise.basisKind, 'assumption')
  const assumption = step(page, premise.id)
  await activate(assumption.getByText('查看已确认的前提'))
  assert.equal(await assumption.locator('blockquote').innerText(), config.assumption)
  await activate(button(page, '证据'))
  const proofs = layer(state.board, 'evidence')
  assert.equal(proofs.length, config.reasons.length)
  for (const row of proofs) {
    assert.equal(row.basisKind, 'reason')
    const proof = step(page, row.id)
    await activate(proof.getByText('查看已确认的理由'))
    const reason = config.reasons.find(item => row.basis.includes(item.id))
    assert.equal(await proof.locator('blockquote').innerText(), reason.text)
  }
  await ctx.layout('typed-evidence')
  const continued = await act('decision_resume', button(page, '继续反方审查'), { runId: state.task.runId })
  assert.equal(layer(continued.state.board, 'claim')[0].seen, true)
  assert(layer(continued.state.board, 'variable').some(row => row.selectable))
  await activate(button(page, '盲点'))
  const [blind] = layer(continued.state.board, 'blind')
  assert.equal(blind.basisKind, 'node')
  assert(blind.basis.includes(claim.id))
  const linked = step(page, blind.id)
  await activate(linked.getByText('核对原始主张'))
  assert((await linked.innerText()).includes(claim.text))
  await activate(button(page, '原始主张'))
  await activate(button(main, '驳回'))
  const changed = await act('decision_node', button(main, '确认驳回'), { nodeId: claim.id, action: 'reject' })
  assert(layer(changed.state.board, 'variable').every(row => !row.selectable && !row.selected))
  await activate(button(page, '候选变量'))
  const candidates = await button(page, '带入实验室').all()
  assert.equal(candidates.length, config.conditions.length)
  for (const control of candidates) assert(await control.isDisabled())
})

run(5, '撤下路线认可后，草稿仍能与原判断对照且解释须另行授权', async ctx => {
  const { page, scene, init, seed, open, activate, start, act } = ctx
  await init()
  await seed('decision_draft', scene.draft)
  const saved = await seed('decision_save')
  await open()
  await activate(button(page, '编辑配置'))
  const dialog = page.getByRole('dialog')
  await input(dialog.getByRole('group', { name: '路线 1' }), '认可这条路线').uncheck()
  const edit = await act('decision_configure', button(dialog, '确认路线与条件'))
  assert.equal(edit.state.result.length, 0)
  assert.equal(edit.state.versions.length, 1)
  await activate(button(page, '时间机器'))
  const { state } = await act('decision_compare', button(page, '与当前草稿对照'), { leftId: saved.id, rightId: 'current' })
  assert(state.comparison.diffs.some(row => row.after?.includes('待认可')))
  assert(!state.comparison.authorized && !state.task)
  const submit = await start(button(page, '解释版本变化'), async scope => {
    assert(await button(scope, '确认并开始').isDisabled())
    await input(scope, '仅允许本次解释所选版本和当前草稿').check()
  })
  const explain = await act('decision_run', submit, {
    purpose: 'changes', comparisonId: state.comparison.id, authorize: true,
  })
  assert(explain.state.comparison.diffs.every(row => row.suggestion && row.reason && !row.choice))
  assert.deepEqual(explain.state.versions, edit.state.versions)
  assert.deepEqual(explain.state.draft, edit.state.draft)
  await ctx.layout('draft-review')
})

run(6, '仅授权后可核对历史条件有无周数，不兼容时可以调整当前配置', async ctx => {
  const { page, scene, init, seed, open, activate, act, id } = ctx
  const source = structuredClone(scene.config)
  delete source.weekLimit
  for (const condition of source.conditions) delete condition.weeks
  await init(source)
  await seed('decision_draft', scene.draft)
  const sourceMatterId = id()
  const { id: versionId } = await seed('decision_save')
  const [first, ...conditions] = scene.config.conditions
  await init({ ...scene.config, conditions })
  await open()
  const { history } = (await ctx.read()).extensions.decision
  const offer = history.find(row => row.versionId === versionId)
  assert(offer.conditions.every(item => !('hasWeeks' in item || 'weeks' in item)))
  await activate(button(page, '引用历史条件'))
  const refs = region(page, '跨事项引用')
  await refs.getByRole('combobox', { name: '来源版本' }).selectOption(versionId)
  await refs.getByRole('combobox', { name: '允许引用的条件' }).selectOption(first.id)
  const grant = await act('decision_history_grant', button(refs, '授权这一项'), {
    conditionId: first.id, sourceMatterId, versionId,
  })
  const referenceId = grant.reply.id
  assert.equal(grant.state.references.find(row => row.id === referenceId).hasWeeks, false)
  await refs.getByText(/没有周数/).waitFor()
  assert(await button(refs, '带入实验室').isDisabled())
  await ctx.layout('unit-mismatch')
  await activate(button(page, '岔路实验室'))
  await activate(button(page, '编辑配置'))
  const dialog = page.getByRole('dialog')
  await input(dialog, '按周核对总时长').uncheck()
  await act('decision_configure', button(dialog, '确认路线与条件'))
  await activate(button(page, '时间机器'))
  const used = await act('decision_history_use', button(refs, '带入实验室'), { referenceId })
  assert.equal(used.state.config.weekLimit, undefined)
  assert.equal(used.state.config.conditions.find(row => row.id === referenceId).weeks, undefined)
  assert.equal(used.state.references.find(row => row.id === referenceId).used, true)
  assert(!used.state.task)
})
