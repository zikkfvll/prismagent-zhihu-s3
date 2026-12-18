import { env, exports } from 'cloudflare:workers'
import { runInDurableObject } from 'cloudflare:test'
import { expect, test } from 'vitest'
import { MIGRATIONS, ensureSchema, type Migration } from '../../../src/store/schema'
import { uuidv7 } from '../../../src/lib/ids'

const ORIGIN = 'https://prism.test'

function cookieFrom(response: Response): string {
  const header = response.headers.get('set-cookie')
  expect(header).toBeTruthy()
  return header!.split(';')[0]
}

async function call(path: string, init: RequestInit = {}, cookie?: string): Promise<Response> {
  const headers = new Headers(init.headers)
  headers.set('content-type', 'application/json')
  if (cookie) headers.set('cookie', cookie)
  return exports.default.fetch(new Request(`${ORIGIN}${path}`, { ...init, headers }))
}

async function session(): Promise<string> {
  const response = await call('/api/session', { method: 'POST', body: JSON.stringify({}) })
  expect(response.status).toBe(200)
  return cookieFrom(response)
}

async function readSse(response: Response): Promise<{ type: string; seq: number; data: Record<string, unknown> }> {
  const reader = response.body!.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  const timeout = new Promise<never>((_, reject) => setTimeout(() => reject(new Error('sse timeout')), 3000))
  while (true) {
    const result = await Promise.race([reader.read(), timeout])
    if (result.done) throw new Error('sse closed before event')
    buffer += decoder.decode(result.value, { stream: true })
    const boundary = buffer.indexOf('\n\n')
    if (boundary < 0) continue
    const block = buffer.slice(0, boundary)
    buffer = buffer.slice(boundary + 2)
    const lines = block.split('\n')
    const id = lines.find((line) => line.startsWith('id: '))
    const event = lines.find((line) => line.startsWith('event: '))
    const data = lines.find((line) => line.startsWith('data: '))
    if (!id || !event || !data) continue
    await reader.cancel()
    return { type: event.slice(7), seq: Number(id.slice(4)), data: JSON.parse(data.slice(6)) as Record<string, unknown> }
  }
}

test('T04a routes use the T05 admin token and persist the mode', async () => {
  const cookie = await session()
  const visitorOnly = await call('/api/admin/metrics', {}, cookie)
  expect(visitorOnly.status).toBe(401)
  expect(await visitorOnly.json()).toMatchObject({ ok: false, error: { code: 'UNAUTHENTICATED' } })

  const badToken = await call('/api/admin/mode', {
    method: 'POST',
    headers: { authorization: 'Bearer wrong-token' },
    body: JSON.stringify({ mode: 'replay' }),
  })
  expect(badToken.status).toBe(401)

  const headers = { authorization: 'Bearer test-admin-token' }
  const switched = await call('/api/admin/mode', {
    method: 'POST', headers, body: JSON.stringify({ mode: 'replay' }),
  })
  expect(switched.status).toBe(200)
  expect(switched.headers.get('cache-control')).toBe('no-store')
  expect(await switched.json()).toMatchObject({ ok: true, data: { mode: 'replay' } })

  const metrics = await call('/api/admin/metrics?days=1', { headers })
  expect(metrics.status).toBe(200)
  expect(metrics.headers.get('cache-control')).toBe('no-store')
  expect(await metrics.json()).toMatchObject({ ok: true, data: { mode: 'replay' } })
})

test('T04a session, workspace, start, watch, idempotency and revision conflicts', async () => {
  const unauthenticated = await call('/api/workspace')
  expect(unauthenticated.status).toBe(401)
  expect(await unauthenticated.json()).toMatchObject({ ok: false, error: { code: 'UNAUTHENTICATED' } })

  const cookie = await session()
  const workspace = await call('/api/workspace', {}, cookie)
  expect(workspace.status).toBe(200)
  expect(workspace.headers.get('set-cookie')).toContain('prism_session=')
  const workspaceBody = await workspace.json() as any
  expect(workspaceBody.data.state.matters).toEqual([])
  expect(workspaceBody.data.state.revision).toBe(0)
  expect(Object.keys(workspaceBody.data.scenarios).sort()).toEqual(['career', 'research'])

  const start = {
    requestId: uuidv7(),
    command: { type: 'start', topic: '我想比较两个研究方向', scenario: 'research', entry: 'explore' },
  }
  const started = await call('/api/commands', { method: 'POST', body: JSON.stringify(start) }, cookie)
  expect(started.status).toBe(200)
  const startedBody = await started.json() as any
  const matterId = startedBody.data.created as string
  expect(matterId).toMatch(/^[0-9a-f-]{36}$/)

  const replay = await call('/api/commands', { method: 'POST', body: JSON.stringify(start) }, cookie)
  expect(replay.status).toBe(200)
  expect((await replay.json() as any).data.created).toBe(matterId)
  const conflict = await call('/api/commands', { method: 'POST', body: JSON.stringify({ ...start, command: { ...start.command, topic: '换一个题目' } }) }, cookie)
  expect(conflict.status).toBe(409)
  expect((await conflict.json() as any).error.code).toBe('IDEMPOTENCY_CONFLICT')

  const watch = await call(`/api/matters/${matterId}/events`, {}, cookie)
  expect(watch.status).toBe(200)
  const snapshot = await readSse(watch)
  expect(snapshot.type).toBe('snapshot')
  expect((snapshot.data.matter as any).id).toBe(matterId)
  expect((snapshot.data.matter as any).topicRevision).toBe(1)
  expect((snapshot.data.matter as any).known.topic).toBe('我想比较两个研究方向')
  expect((snapshot.data.matter as any).messages[0].slot).toBe('topic')

  const edit = {
    requestId: uuidv7(),
    expectedRevision: 1,
    command: { type: 'editClaim', changeType: 'wording', text: '改成比较可核对的材料' },
  }
  const stale = await call(`/api/matters/${matterId}/commands`, { method: 'POST', body: JSON.stringify({ ...edit, expectedRevision: 999 }) }, cookie)
  expect(stale.status).toBe(409)
  expect((await stale.json() as any).error).toMatchObject({ code: 'REVISION_CONFLICT', details: { currentRevision: 1 } })

  const namespace = (env as any).MATTERS as DurableObjectNamespace
  const matterState = async () => {
    let value: Record<string, unknown> | undefined
    await runInDurableObject(namespace.get(namespace.idFromName(matterId)), (_instance, state) => {
      value = state.storage.sql.exec('SELECT last_user_commit_at, seq_high FROM matter_state WHERE matter_id = ?', matterId).one()
    })
    return value!
  }
  expect((await matterState()).last_user_commit_at).toBeNull()

  const edited = await call(`/api/matters/${matterId}/commands`, { method: 'POST', body: JSON.stringify(edit) }, cookie)
  expect(edited.status).toBe(200)
  expect((await edited.json() as any).data.revision).toBe(2)
  const committed = await matterState()
  expect(committed.last_user_commit_at).toEqual(expect.any(Number))

  const replayEdit = await call(`/api/matters/${matterId}/commands`, { method: 'POST', body: JSON.stringify(edit) }, cookie)
  expect(replayEdit.status).toBe(200)
  expect((await replayEdit.json() as any).data.revision).toBe(2)
  expect((await matterState()).last_user_commit_at).toBe(committed.last_user_commit_at)

  const patched = await call(`/api/matters/${matterId}/events?since=${snapshot.seq}`, {}, cookie)
  const patch = await readSse(patched)
  expect(patch.type).toBe('patch')
  expect(patch.data).toMatchObject({ type: 'patch', set: { topic: '改成比较可核对的材料', topicRevision: 2 } })

  const workspaceEvents = await call('/api/workspace/events?since=0', {}, cookie)
  const workspaceEvent = await readSse(workspaceEvents)
  expect(workspaceEvent.type).toBe('workspace')
  expect(workspaceEvent.data).toMatchObject({ type: 'workspace', changed: ['matters'] })

  const otherCookie = await session()
  const cross = await call(`/api/matters/${matterId}/events`, {}, otherCookie)
  expect(cross.status).toBe(404)

  await runInDurableObject(namespace.get(namespace.idFromName(matterId)), (_instance, state) => {
    const row = state.storage.sql.exec('SELECT last_user_commit_at, seq_high FROM matter_state WHERE matter_id = ?', matterId).one()
    expect(row.last_user_commit_at).toEqual(expect.any(Number))
    expect(row.seq_high).toBeGreaterThanOrEqual(2)
    expect(state.storage.sql.exec('SELECT version, name FROM schema_migration').toArray()).toEqual(MIGRATIONS.map(({version,name})=>({version,name})))
    expect(state.storage.sql.exec('PRAGMA foreign_keys').one().foreign_keys).toBe(1)
    expect(ensureSchema(state.storage.sql)).toBe(11)
    expect(state.storage.sql.exec('SELECT COUNT(*) AS count FROM schema_migration').one().count).toBe(MIGRATIONS.length)
    expect(() => state.storage.sql.exec(`INSERT INTO message (message_id, matter_id, role, kind, text, is_done, place, created_at, updated_at)
      VALUES ('bad', 'missing-matter', 'user', 'answer', 'x', 1, 'chat', 0, 0)`)).toThrow()
  })
})

test('T04a openDraft 延期，目录到期后事项命令与订阅都返回 404', async () => {
  const cookie = await session()
  const userId = cookie.slice('prism_session='.length).split('.')[0]
  const start = await call('/api/commands', { method: 'POST', body: JSON.stringify({
    requestId: uuidv7(),
    command: { type: 'start', topic: '草稿到期测试', scenario: 'career', entry: 'explore' },
  }) }, cookie)
  const matterId = (await start.json() as any).data.created as string

  const opened = await call('/api/commands', { method: 'POST', body: JSON.stringify({
    requestId: uuidv7(), command: { type: 'openDraft', id: matterId },
  }) }, cookie)
  expect(opened.status).toBe(200)
  expect((await opened.json() as any).data.expiresAt).toBeGreaterThan(Date.now())

  const visitors = (env as any).VISITORS as DurableObjectNamespace
  await runInDurableObject(visitors.get(visitors.idFromName(userId)), (_instance, state) => {
    state.storage.sql.exec('UPDATE matter SET expires_at = ? WHERE matter_id = ?', Date.now() - 1000, matterId)
  })

  const expiredEvents = await call(`/api/matters/${matterId}/events`, {}, cookie)
  expect(expiredEvents.status).toBe(404)
  const expiredCommand = await call(`/api/matters/${matterId}/commands`, { method: 'POST', body: JSON.stringify({
    requestId: uuidv7(), expectedRevision: 1, command: { type: 'editClaim', changeType: 'wording', text: '到期后不能写' },
  }) }, cookie)
  expect(expiredCommand.status).toBe(404)
  const expiredOpen = await call('/api/commands', { method: 'POST', body: JSON.stringify({
    requestId: uuidv7(), command: { type: 'openDraft', id: matterId },
  }) }, cookie)
  expect(expiredOpen.status).toBe(404)
})

test('T04a 唯一 alarm 取最早期限，较晚期限不覆盖较早期限', async () => {
  const namespace = (env as any).MATTERS as DurableObjectNamespace
  const stub = namespace.get(namespace.idFromName('scheduler-' + uuidv7()))
  const schedule = async (at: number) => stub.fetch(new Request('https://matter/alarm', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ at }),
  }))
  const early = Date.now() + 60_000
  const late = early + 60_000
  const first = await (await schedule(late)).json() as any
  expect(first.data.at).toBe(late)
  const second = await (await schedule(early)).json() as any
  expect(second.data.at).toBe(early)
  expect((await (await schedule(late)).json() as any).data.at).toBe(early)
})

test('T04a 旧库按版本补迁移，执行与版本行同事务，重复调用不重复执行', async () => {
  const namespace = (env as any).VISITORS as DurableObjectNamespace
  const id = namespace.idFromName(`upgrade-${crypto.randomUUID()}`)
  await runInDurableObject(namespace.get(id), (_instance, state) => {
    const transaction = <T>(work: () => T): T => state.storage.transactionSync(work)
    expect(ensureSchema(state.storage.sql, Date.now(), transaction)).toBe(11)
    const migrations = MIGRATIONS as unknown as Migration[]
    migrations.push({
      version: 12,
      name: '0012_test_only',
      sql: 'CREATE TABLE t04a_upgrade_probe (id INTEGER PRIMARY KEY) STRICT;',
    })
    try {
      expect(ensureSchema(state.storage.sql, Date.now(), transaction)).toBe(12)
      expect(state.storage.sql.exec('SELECT version, name FROM schema_migration ORDER BY version').toArray()).toEqual([
        { version: 1, name: '0001_init' },
        { version: 3, name: '0003_strata_review' },
        { version: 4, name: '0004_model_understanding' },
        { version: 5, name: '0005_chat_notes' },
        { version: 6, name: '0006_evidence_headline' },
        { version: 7, name: '0007_claim_revision' },
        { version: 8, name: '0008_matter_ledger' },
        { version: 9, name: '0009_ledger_dialogue' },
        { version: 10, name: '0010_explanations' },
        { version: 11, name: '0011_background_sources' },
        { version: 12, name: '0012_test_only' },
      ])
      expect(state.storage.sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 't04a_upgrade_probe'").toArray()).toHaveLength(1)
      expect(ensureSchema(state.storage.sql, Date.now(), transaction)).toBe(12)
      migrations.push({ version: 13, name: '0013_broken', sql: 'CREATE TABLE t04a_broken (id INTEGER); THIS IS NOT SQL;' })
      expect(() => ensureSchema(state.storage.sql, Date.now(), transaction)).toThrow()
      migrations.pop()
      expect(state.storage.sql.exec('SELECT MAX(version) AS version FROM schema_migration').one().version).toBe(12)
      expect(state.storage.sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 't04a_broken'").toArray()).toHaveLength(0)
    } finally {
      migrations.pop()
    }
  })
})

test('T04a session cookie cannot be forged and unknown commands are rejected', async () => {
  const forged = await call('/api/workspace', {}, 'prism_session=00000000-0000-7000-8000-000000000000.1.forged')
  expect(forged.status).toBe(401)

  const cookie = await session()
  const unknown = await call('/api/commands', { method: 'POST', body: JSON.stringify({ requestId: uuidv7(), command: { type: 'nope' } }) }, cookie)
  expect(unknown.status).toBe(400)
  expect((await unknown.json() as any).error).toMatchObject({ code: 'INVALID_ARGUMENT', details: { reason: 'unknown_command' } })

  const bogus = await call('/api/commands', { method: 'POST', body: JSON.stringify({
    requestId: uuidv7(), command: { type: 'start', topic: '字段测试', scenario: 'career', bogusField: true },
  }) }, cookie)
  expect(bogus.status).toBe(400)
  expect((await bogus.json() as any).error).toMatchObject({ code: 'INVALID_ARGUMENT', details: { field: 'bogusField' } })
})

