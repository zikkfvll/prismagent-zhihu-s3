// From the repository root, use a dedicated MySQL 8.4 from apps/compose.yaml
// with all init SQL and point P1_DB_PORT at its loopback port. Use the pinned
// playwright-core browser, or CHROMIUM_EXECUTABLE for the local Chromium.
//   node scripts/build-pages.mjs
//   npm run test:p2:pages && npm run test:p2:lifecycle
// Repeat with P2_BROWSER=webkit. Only one preview may use this database at once.
// The fake providers and temporary access list are local. P2_CAPTURE=1 retains
// screenshots under ~/.prismagent/p2web. No browser artifacts are uploaded.
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { actions, isolated } from './p2-actions.mjs'
import { engine, launchPreview, matrix, scenarios } from './p2-preview.mjs'
import { paths } from './p2-paths.mjs'

let preview, observer
before(async () => {
  preview = await launchPreview()
  observer = await preview.guest(matrix.cases, matrix.viewports[0])
  await observer.page.goto(preview.origin + '/api/p1/access')
})

after(async () => {
  try { await observer?.finish() } finally { await preview?.close() }
})

let index = 0
for (const path of matrix.paths) for (const scene of scenarios) for (const viewport of matrix.viewports) {
  const guestIndex = index++
  const caseId = [engine, path.id, scene.id, viewport.width].join('-')
  test(caseId + ' · ' + path.scenario, { timeout: 120_000 }, async t => {
    // 二十条用例在约一分钟内会超过全站每分钟 60 次的真实派发限额。每条独立用例前清空本机测试库的
    // 滑窗快照并重启本机测试服务，让限额只约束单条用例内的请求，而不是跨用例累加。
    await preview.resetRate()
    const guest = await preview.guest(guestIndex, viewport)
    const context = actions({ page: guest.page, preview, viewport, scene, caseId })
    try {
      await paths[path.id](context)
      assert(context.writes() > 0)
      for (const id of context.resources) await isolated(observer.page, id, scene)
      const leaked = await guest.page.evaluate(texts => {
        const saved = JSON.stringify([localStorage, sessionStorage]) + location.href
        return texts.some(text => saved.includes(text))
      }, [scene.text, scene.refusal, scene.revision, scene.material, scene.draft.stance, ...scene.web])
      assert(!leaked)
      assert.deepEqual(guest.errors, [])
      t.diagnostic('已核对页面写入与服务端重读 ' + context.writes() + ' 笔')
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
assert.equal(index, matrix.cases)
