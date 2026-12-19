import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { fakeModel } from '@prism/model/fake'
import { connect, migrate } from '@prism/db'
import { migrateMemory } from '@prism/memory/mysql'
import { migrateRetrieval } from '@prism/retrieval'
import { checkAnswerClaims, checkBoardClaims } from '../src/adapters/claim-check.ts'
import { decodeMaterialInput, MAX_MATERIAL_FILE_BYTES } from '../src/adapters/material-file.ts'
import { startApi } from '../src/start.ts'
import { fixture, quick, scenarios } from '../testing/decisions.ts'
import { fixture as chatFixture } from '../testing/wiring.ts'

test('material-file: 支持 UTF-8/BOM/UTF-16/GB18030 的 .txt/.md，拒绝二进制、超限与非法扩展名', () => {
  const utf8 = decodeMaterialInput({
    filename: 'notes.md',
    contentBase64: Buffer.from('# 标题\n这是中文测试材料。', 'utf8').toString('base64'),
  })
  assert.equal(utf8.encoding, 'utf-8')
  assert.equal(utf8.text, '# 标题\n这是中文测试材料。')

  const utf8Bom = decodeMaterialInput({
    filename: 'bom.txt',
    contentBase64: Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('带 BOM 的文本', 'utf8')]).toString('base64'),
  })
  assert.equal(utf8Bom.encoding, 'utf-8-bom')
  assert.equal(utf8Bom.text, '带 BOM 的文本')

  const utf16 = decodeMaterialInput({
    filename: 'u16.txt',
    contentBase64: Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('UTF16中文', 'utf16le')]).toString('base64'),
  })
  assert.equal(utf16.encoding, 'utf-16le')
  assert.equal(utf16.text, 'UTF16中文')

  // GB18030 编码的“你好世界”
  const gbk = decodeMaterialInput({
    filename: 'gbk.txt',
    contentBase64: Buffer.from([0xc4, 0xe3, 0xba, 0xc3, 0xca, 0xc0, 0xbd, 0xe7]).toString('base64'),
  })
  assert.equal(gbk.encoding, 'gb18030')
  assert.equal(gbk.text, '你好世界')

  assert.throws(
    () => decodeMaterialInput({ filename: 'doc.pdf', contentBase64: Buffer.from('hello').toString('base64') }),
    (e: unknown) => e instanceof Error && e.message === 'unsupported_file_type',
  )
  assert.throws(
    () => decodeMaterialInput({ filename: 'fake.txt', contentBase64: Buffer.from('%PDF-1.7\n...').toString('base64') }),
    (e: unknown) => e instanceof Error && e.message === 'binary_file',
  )
  assert.throws(
    () => decodeMaterialInput({ filename: 'png.md', contentBase64: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString('base64') }),
    (e: unknown) => e instanceof Error && e.message === 'binary_file',
  )
  assert.throws(
    () => decodeMaterialInput({ filename: 'nul.txt', contentBase64: Buffer.from([0x61, 0x00, 0x62]).toString('base64') }),
    (e: unknown) => e instanceof Error && e.message === 'binary_file',
  )
  assert.throws(
    () => decodeMaterialInput({ filename: 'big.txt', contentBase64: Buffer.alloc(MAX_MATERIAL_FILE_BYTES + 1, 0x61).toString('base64') }),
    (e: unknown) => e instanceof Error && e.message === 'too_large' && (e as { statusCode?: number }).statusCode === 413,
  )
})

test('claim-check: 四类结论 supported/contradicted/insufficient/preference 正确归类', () => {
  const src = [{ id: 's1', version: 1, quote: '该项目预算为200万元，计划于2026年5月上线。', start: 0, end: 23 }]
  const ok = checkAnswerClaims('该项目预算为200万元。', src)
  assert.equal(ok.verdict, 'supported')

  const contra = checkAnswerClaims('该项目预算为500万元。', src)
  assert.equal(contra.verdict, 'contradicted')

  const pref = checkAnswerClaims('我更倾向于选择低风险方案。', [])
  assert.equal(pref.verdict, 'preference')

  const insuff = checkAnswerClaims('火星基地将于明年建成。', [])
  assert.equal(insuff.verdict, 'insufficient')

  const board = checkBoardClaims(
    {
      id: 'b1',
      runId: 'r1',
      missing: [],
      layers: [
        { kind: 'claim', nodes: [{ id: 'n1', text: '我打算先读研再工作', basisKind: 'message', basis: ['m1'], selectable: false }] },
        { kind: 'evidence', nodes: [{ id: 'n2', text: '研究生学历能提高起薪', basisKind: 'reason', basis: ['reason1'], selectable: false }] },
      ],
    },
    {
      claimMessage: { id: 'm1', version: 1, text: '我打算先读研再工作' },
      reasons: [{ id: 'reason1', text: '研究生学历能提高起薪' }],
    },
  )
  assert.ok(board.layers[0].nodes[0].claimCheck)
  assert.ok(board.layers[1].nodes[0].claimCheck)
  assert.equal(board.layers[1].nodes[0].claimCheck?.verdict, 'supported')
})

test('HTTP 贯通: .md 文件上传、原文回跳、跨人隔离、删除失效与跨事项记忆出处', async t => {
  const db = connect()
  t.after(() => db.destroy())
  await migrate(db)
  await migrateMemory(db)
  await migrateRetrieval(db)
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    MODEL_MODE: 'fake',
    ZHIHU_MODE: 'fake',
    FEATURE_MEMORY_CHAT: 'true',
    FEATURE_RETRIEVAL_CHAT: 'true',
    FEATURE_TASK_MODE: 'true',
    FEATURE_CLAIM_CHECK: 'true',
  }
  const api = await startApi(env, 0, { sweepMs: 0 })
  t.after(() => api.close())
  const base = api.origin + '/api/p1'
  const newSession = async () => {
    const r = await fetch(base + '/session', { method: 'POST' })
    assert.equal(r.status, 204)
    return r.headers.get('set-cookie')!.split(';')[0]
  }
  const post = (path: string, body: unknown, cookie: string) =>
    fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: JSON.stringify(body) })
  const get = (path: string, cookie: string) =>
    fetch(base + path, { headers: { Cookie: cookie } })

  const owner = await newSession()
  const other = await newSession()
  const m1 = randomUUID()
  const m2 = randomUUID()

  // 1. 上传 .md 文件并回跳读取原文
  const mdText = '# 调研记录\n项目预算上限为300万元，工期为6个月。'
  const addId = randomUUID()
  const upload = await post(`/matters/${m1}/commands`, {
    kind: 'material_add',
    requestId: addId,
    topic: 1,
    expectedVersion: 0,
    filename: 'research.md',
    contentBase64: Buffer.from(mdText, 'utf8').toString('base64'),
  }, owner)
  assert.equal(upload.status, 200)
  const uploaded = await upload.json()
  assert.equal(uploaded.id, addId)
  assert.equal(uploaded.filename, 'research.md')
  assert.equal(uploaded.encoding, 'utf-8')

  const jump = await get(`/matters/${m1}/materials/${addId}`, owner)
  assert.equal(jump.status, 200)
  assert.deepEqual(await jump.json(), { id: addId, version: 1, text: mdText })

  // 另一用户读取返回 404
  const foreign = await get(`/matters/${m1}/materials/${addId}`, other)
  assert.equal(foreign.status, 404)

  // 删除材料后立即 404
  const del = await post(`/matters/${m1}/commands`, {
    kind: 'material_delete',
    requestId: randomUUID(),
    topic: 1,
    expectedVersion: 0,
    id: addId,
  }, owner)
  assert.equal(del.status, 200)
  assert.equal((await get(`/matters/${m1}/materials/${addId}`, owner)).status, 404)

  // 2. 跨事项记忆引用包含 sourceMatterId 与 sourceTopic，且响应含 claimCheck
  const firstId = randomUUID()
  const firstTurn = await post(`/matters/${m1}/commands`, {
    kind: 'chat',
    requestId: firstId,
    topic: 1,
    expectedVersion: 0,
    text: '我更看重工作与生活平衡',
  }, owner)
  assert.equal(firstTurn.status, 200)
  const firstBody = await firstTurn.json()
  assert.ok(firstBody.claimCheck, '开启 FEATURE_CLAIM_CHECK 时应返回 claimCheck')
  assert.ok(['supported', 'contradicted', 'insufficient', 'preference'].includes(firstBody.claimCheck.verdict))

  const rights = { excerpt: true, retain: true, recommend: true, cite: true, crossDomain: false }
  assert.equal((await post(`/matters/${m1}/commands`, {
    kind: 'memory_grant', requestId: randomUUID(), topic: 1, expectedVersion: 1, expectedConsentVersion: 0, rights,
  }, owner)).status, 200)

  const saveRes = await post(`/matters/${m1}/commands`, {
    kind: 'memory_save', requestId: randomUUID(), topic: 1, expectedVersion: 1, expectedConsentVersion: 1,
    messageId: firstId, sourceVersion: 1, quote: '我更看重工作与生活平衡', shared: true,
    label: { subject: '职业选择', slot: '工作偏好', value: '看重工作与生活平衡', polarity: 'positive' },
  }, owner)
  assert.equal(saveRes.status, 200)
  const savedMem = await saveRes.json()
  assert.equal(savedMem.ids.length, 1)

  // 在事项 m2 授权推荐并提问，验证跨事项记忆引用携带 sourceMatterId=m1
  const m2First = await post(`/matters/${m2}/commands`, {
    kind: 'chat', requestId: randomUUID(), topic: 1, expectedVersion: 0, text: '先聊聊换工作',
  }, owner)
  assert.equal(m2First.status, 200)
  assert.equal((await post(`/matters/${m2}/commands`, {
    kind: 'memory_grant', requestId: randomUUID(), topic: 1, expectedVersion: 1, expectedConsentVersion: 1, rights,
  }, owner)).status, 200)

  const m2Second = await post(`/matters/${m2}/commands`, {
    kind: 'chat', requestId: randomUUID(), topic: 1, expectedVersion: 1, text: '我更看重工作与生活平衡，怎么选？',
  }, owner)
  assert.equal(m2Second.status, 200)
  const m2Reply = await m2Second.json()
  const memCite = m2Reply.citations?.find((c: { kind: string }) => c.kind === 'memory')
  assert.ok(memCite, `应引用跨事项共享记忆: ${JSON.stringify(m2Reply)}`)
  assert.equal(memCite.local, false)
  assert.equal(memCite.sourceMatterId, m1)
  assert.equal(memCite.sourceTopic, 1)

  const snap = await (await get(`/matters/${m2}`, owner)).json()
  const snapMemCite = snap.answers.at(-1).citations.find((c: { kind: string }) => c.kind === 'memory')
  assert.equal(snapMemCite.sourceMatterId, m1)
  assert.ok(snap.answers.at(-1).claimCheck)
})

test('五层认知剖面在开启 FEATURE_CLAIM_CHECK 时为节点附带 claimCheck', async t => {
  const f = await fixture(t)
  const m = f.matter()
  await m.initProfile(scenarios[0])
  const run = await m.send({ ...quick, purpose: 'profile' })
  assert.equal(run.status, 'done')
  const snap = await m.snapshot()
  const board = snap.extensions.decision.board
  assert.equal(board.layers.length, 5)
  for (const layer of board.layers) {
    for (const node of layer.nodes) {
      assert.ok(node.claimCheck, `层 ${layer.kind} 节点缺少 claimCheck`)
      assert.ok(['supported', 'contradicted', 'insufficient', 'preference'].includes(node.claimCheck.verdict))
    }
  }
})

test('任务模式在 MODEL_MODE=live 下 task-pin 型号与价表一致，restoreTask 可读不报 stale', async t => {
  const db = connect()
  t.after(() => db.destroy())
  await migrate(db)
  await migrateMemory(db)
  await migrateRetrieval(db)
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    MODEL_MODE: 'live',
    DEEPSEEK_API_KEY: 'test-key-never-sent',
    ZHIHU_MODE: 'fake',
    FEATURE_TASK_MODE: 'true',
    FEATURE_MEMORY_CHAT: 'true',
    FEATURE_RETRIEVAL_CHAT: 'true',
  }
  const usage = () => ({ type: 'usage' as const, providerRequestId: randomUUID(), usage: { inputMissTokens: 100, inputHitTokens: 0, outputTokens: 40 } })
  const api = await startApi(env, 0, {
    sweepMs: 0,
    modelFor(ctx) {
      if (ctx.lane === 'task') {
        return fakeModel([{
          events: [
            { type: 'tool_call', index: 0, callId: randomUUID(), name: 'report', argsJson: JSON.stringify({ summary: '已完成阶段分析', findings: [{ text: '建议先做小步验证。', cites: ['m1'], confidence: 'partial' }], open_questions: [] }) },
            usage(),
            { type: 'done', stopReason: 'tool_calls' },
          ],
        }])
      }
      if (ctx.lane === 'side') {
        return fakeModel([{ events: [{ type: 'text_delta', text: JSON.stringify({ boundaries: { corrections: [], refusals: [], reopened: [], stop_asking: false }, ops: [] }) }, usage(), { type: 'done', stopReason: 'stop' }] }])
      }
      if (ctx.lane === 'guard') {
        return fakeModel([{ events: [{ type: 'text_delta', text: JSON.stringify({ s: [{ i: 0, f: 0, st: 0, sr: 'ok', rf: 0, rr: 'ok', hq: 0, hr: 'ok' }], q: null, fq: null, ro: [] }) }, usage(), { type: 'done', stopReason: 'stop' }] }])
      }
      return fakeModel([{ events: [{ type: 'tool_call', index: 0, callId: randomUUID(), name: 'answer', argsJson: JSON.stringify({ segments: [{ text: '好的，我们先把问题理清。', cites: [] }], next: [] }) }, usage(), { type: 'done', stopReason: 'tool_calls' }] }])
    },
  })
  t.after(() => api.close())
  const s = await fetch(api.origin + '/api/p1/session', { method: 'POST' })
  const cookie = s.headers.get('set-cookie')!.split(';')[0]
  const matterId = randomUUID()
  const headers = { 'Content-Type': 'application/json', Cookie: cookie }

  const chat = await fetch(`${api.origin}/api/p1/matters/${matterId}/commands`, {
    method: 'POST', headers,
    body: JSON.stringify({ kind: 'chat', requestId: randomUUID(), topic: 1, expectedVersion: 0, text: '帮我规划一个两周的调研任务' }),
  })
  assert.equal(chat.status, 200)

  const start = await fetch(`${api.origin}/api/p1/matters/${matterId}/commands`, {
    method: 'POST', headers,
    body: JSON.stringify({
      kind: 'task_start', requestId: randomUUID(), topic: 1, expectedVersion: 1,
      tier: 'quick', funding: 'team', approvedCostLimit: 200_000, plan: ['整理核心问题并给出结论'],
    }),
  })
  assert.equal(start.status, 200)
  const task = await start.json()
  assert.equal(task.status, 'done')

  const inspect = await fetch(`${api.origin}/api/p1/matters/${matterId}/task/${task.runId}`, { headers: { Cookie: cookie } })
  assert.equal(inspect.status, 200)
  const restored = await inspect.json()
  assert.equal(restored.status, 'done')
  assert.equal(restored.report?.summary, '已完成阶段分析')
})
