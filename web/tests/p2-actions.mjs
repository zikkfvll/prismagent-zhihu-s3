import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'

export const button = (scope, name) => scope.getByRole('button', { name, exact: true })
export const region = (scope, name) => scope.getByRole('region', { name, exact: true })
export const input = (scope, name) => scope.getByLabel(name, { exact: true }).or(scope.getByRole('textbox', { name, exact: true }))
export const variable = (page, id) => page.locator('[data-condition-id="' + id + '"]')
export const record = (page, id) => page.locator('[data-scenario-id="' + id + '"]')
export const step = (page, id) => page.locator('[data-node-id="' + id + '"]')
const endpoint = id => '/api/p1/matters/' + id

// Read and write through the browser's own origin and real session only.
export function call(page, path, body) {
  return page.evaluate(async ({ path, body }) => {
    const response = await fetch(path, {
      cache: 'no-store', redirect: 'error',
      ...(body && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
    })
    return { status: response.status, data: response.status === 204 ? undefined : await response.json() }
  }, { path, body })
}

export async function isolated(page, matterId, scene) {
  for (const suffix of ['', '/privacy', '/export']) {
    const response = await call(page, endpoint(matterId) + suffix)
    assert.equal(response.status, 404)
    const visible = JSON.stringify(response.data)
    for (const value of [scene.text, scene.revision, scene.material, scene.draft.stance, scene.alternative]) {
      assert(!visible.includes(value))
    }
  }
}

export function actions({ page, preview, viewport, scene, caseId }) {
  let matterId = randomUUID()
  const resources = new Set()
  let writes = 0
  const activate = target => viewport.hasTouch ? target.tap() : target.click()
  const matter = () => endpoint(matterId)
  const open = async (panel = 'decision') => {
    await page.goto(preview.origin + '/#/p1/' + matterId + '/' + panel)
    resources.add(matterId)
    await page.locator('[data-matter-id="' + matterId + '"] nav[aria-label="事项导航"] button[aria-current=page]').waitFor()
    if (panel === 'decision') await page.getByRole('navigation', { name: '个人决策' }).waitFor()
  }
  const read = async () => {
    const { data, status } = await call(page, matter())
    assert.equal(status, 200)
    assert.equal(data.matterId, matterId)
    return data
  }
  const send = async body => {
    const reply = await call(page, matter() + '/commands', body)
    assert.equal(reply.status, 200, body.kind + ' · ' + reply.status + ' · ' + reply.data?.error)
    return reply.data
  }
  const seed = async (kind, fields = {}) => {
    const { topic, version } = kind === 'decision_init' ? { topic: 1, version: 0 } : await read()
    const body = { kind, topic, expectedVersion: version, requestId: randomUUID(), ...fields }
    const reply = await send(body)
    assert.equal(reply.requestId, body.requestId)
    assert.equal(reply.version, (await read()).version)
    return reply
  }
  // 剖面须先有对话形成的理解度。两轮原话后再确认配置，配置以第二轮为依据。
  const converse = async (config = scene.config, requestId = randomUUID()) => {
    matterId = randomUUID()
    resources.add(matterId)
    const text = '我只有' + scene.config.weekLimit + '周，担心' + scene.config.conditions[0].label + '会影响进度。'
    await send({ kind: 'chat', topic: 1, expectedVersion: 0, requestId: randomUUID(), text })
    const { topic, version } = await read()
    await send({ kind: 'chat', topic, expectedVersion: version, requestId, text: scene.text })
    assert((await read()).progress.understanding >= 60)
    await seed('decision_configure', { config: { ...config, basis: { messageId: requestId, version: 1 } } })
  }
  const init = async (config = scene.config) => {
    matterId = randomUUID()
    resources.add(matterId)
    await seed('decision_init', { text: scene.text, config })
    const actual = (await read()).extensions.decision.config
    assert.deepEqual(actual.routes, config.routes)
    assert.deepEqual(actual.conditions, config.conditions)
  }
  const layout = async label => {
    const dimensions = await page.evaluate(() => ({
      viewport: document.documentElement.clientWidth, document: document.documentElement.scrollWidth,
      centered: [...document.querySelectorAll('.p2 dialog[open]')].every(dialog => {
        const rect = dialog.getBoundingClientRect()
        return Math.abs(rect.left + rect.right - innerWidth) <= 2
      }),
      spill: [...document.querySelectorAll('main, .p2, .p2 dialog[open], .p2 .p2-card')].filter(el => el.scrollWidth > el.clientWidth + 1)
        .map(el => [el.tagName, el.className, el.scrollWidth, el.clientWidth]),
    }))
    assert(dimensions.viewport <= viewport.width && dimensions.document <= dimensions.viewport + 1 &&
      dimensions.centered && !dimensions.spill.length,
      '页面横向溢出 · ' + label + ' · ' + JSON.stringify(dimensions))
    if (process.env.P2_CAPTURE === '1') await page.screenshot({
      path: join(preview.run, caseId + '-' + label + '.png'), fullPage: true, animations: 'disabled',
    })
  }
  const shown = async (version, task) => {
    await page.locator('[data-matter-version="' + version + '"]').waitFor()
    if (task) await page.locator('[data-run-id="' + task.runId + '"][data-run-status="' + task.status + '"]').waitFor()
  }
  const trigger = async (kind, target) => {
    const [response] = await Promise.all([
      page.waitForResponse(reply => {
        const request = reply.request()
        return request.method() === 'POST' && reply.url().endsWith(matter() + '/commands') && request.postDataJSON()?.kind === kind
      }),
      typeof target === 'function' ? target() : activate(target),
    ])
    return { body: response.request().postDataJSON(), reply: response.status() === 204 ? undefined : await response.json(), status: response.status() }
  }
  const act = async (kind, target, fields = {}) => {
    const { body, reply, status } = await trigger(kind, target)
    assert.equal(status, 200, kind + ' · ' + status + ' · ' + reply?.error)
    for (const [key, expected] of Object.entries(fields)) assert.deepEqual(body[key], expected, kind + '.' + key)
    const snapshot = await read()
    if (kind === 'chat' || kind === 'edit') assert.equal(reply.requestId, body.requestId)
    if (kind === 'material_add') {
      assert.equal(reply.id, body.requestId)
      assert(snapshot.materials.some(row => row.id === reply.id && row.version === reply.version))
    }
    if (kind.startsWith('decision_')) {
      assert.equal(reply.requestId, body.requestId)
      assert.equal(reply.kind, kind)
      assert.equal(reply.version, snapshot.version, kind + ' 回执与重读版本')
      await shown(snapshot.version, snapshot.extensions.decision.task)
    }
    writes++
    return { body, reply, snapshot, state: snapshot.extensions?.decision }
  }
  const start = async (target, configure) => {
    await activate(target)
    const dialog = page.getByRole('dialog')
    if (configure) await configure(dialog)
    await layout('approval-' + writes)
    return button(dialog, '确认并开始')
  }
  const interrupt = async (role, startButton, stop) => {
    const fault = preview.faults.arm(role)
    const operation = trigger('decision_run', startButton)
    try {
      const first = await Promise.race([operation, fault.entered])
      assert.equal(first, undefined, '任务应先进入真实派发点')
      const running = await read()
      assert.equal(running.extensions.decision.task.status, 'running')
      await shown(running.version, running.extensions.decision.task)
      await stop(running.extensions.decision.task)
    } finally { fault.release() }
    const { status, reply, body } = await operation
    assert([200, 409].includes(status))
    if (status === 200) {
      assert.equal(reply.requestId, body.requestId)
      assert(['stale', 'cancelled'].includes(reply.status))
    }
    return (await read()).extensions.decision
  }
  const writeDraft = async (draft = scene.draft) => {
    await activate(button(page, '写下判断'))
    const dialog = page.getByRole('dialog')
    await input(dialog, '我的判断').fill(draft.stance)
    await input(dialog, '理由（选填）').fill(draft.reason)
    await input(dialog, '下一步（选填）').fill(draft.next)
    await layout('draft-' + writes)
    const { state } = await act('decision_draft', button(dialog, '保留判断草稿'), draft)
    assert.deepEqual(state.draft, { ...draft, declined: false })
    await region(page, '判断草稿').waitFor()
    return state
  }
  return {
    page, scene, viewport, preview, open, layout, init, converse, read, seed, send, trigger, act, start, shown, interrupt, writeDraft,
    matter, resources, activate, id: () => matterId, writes: () => writes,
    follow() { matterId = new URL(page.url()).hash.split('/')[2]; assert(matterId); resources.add(matterId) },
  }
}
