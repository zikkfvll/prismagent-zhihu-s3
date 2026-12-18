import assert from 'node:assert/strict'
import { beforeEach, test } from 'node:test'
import { createP1AdapterClient } from '../src/api/p1Adapter.ts'
import { resetBetaFlags, getBetaFlags } from '../src/api/p1Flags.ts'

beforeEach(() => resetBetaFlags('p1'))
const json = (data, status = 200) => Response.json(data, { status })
const change = key => ({ revision: 0, requestId: 'unused', config: key ? { key } : null })
function clientFor(handle, mode = 'open') {
  return createP1AdapterClient({ chatFastFailMs: 1, newRequestId: () => 'new-id', fetch: async (url, init) => {
    if (url === '/api/p1/access') return mode ? json({ mode }) : json({}, 404)
    if (url === '/api/p1/session') return new Response(null, { status: 204 })
    return handle(url, init)
  } })
}

test('isolated live reads actual balance, saves, replaces and deletes only via key POST', async () => {
  const writes = []
  const client = clientFor((url, init) => {
    assert.equal(url, '/api/p1/model-access')
    assert.equal(init.cache, 'no-store')
    assert.equal(init.redirect, 'error')
    assert.equal(init.credentials, 'same-origin')
    if (init.method === 'POST') writes.push(JSON.parse(init.body))
    else assert.equal(init.method, 'GET')
    const key = writes.at(-1)?.key
    return json({ remaining: 1, configured: !!key, lastFour: key?.slice(-4) ?? null, extra: key })
  })
  assert.equal((await client.modelSettings()).remaining, 1)
  assert.equal(getBetaFlags().personalApi, true)
  for (const key of ['example-1111', 'example-2222', null]) {
    const result = await client.modelSettings(change(key))
    assert.equal(result.remaining, 1)
    assert.equal(result.config?.lastFour ?? null, key?.slice(-4) ?? null)
    assert.ok(!JSON.stringify(result).includes('example-'))
  }
  assert.deepEqual(writes, [{ key: 'example-1111' }, { key: 'example-2222' }, { key: null }])
})

test('404, non-isolated and readonly keep beta controls hidden and block key writes', async () => {
  for (const mode of ['open', null, 'readonly']) {
    resetBetaFlags('p1')
    const methods = []
    const client = clientFor((url, init) => { methods.push(init.method); return json({}, 404) }, mode)
    await assert.rejects(client.modelSettings())
    await assert.rejects(client.modelSettings(change('example-1111')))
    assert.deepEqual(methods, mode === 'open' ? ['GET'] : [])
    assert.equal(getBetaFlags().personalApi, false)
  }
})

test('does not surface an echoed key in errors or invalid lastFour', async () => {
  const client = clientFor((url, init) => init.method === 'GET' ? json({ remaining: 0, configured: false, lastFour: null }) :
    JSON.parse(init.body).key ? json({ error: 'example-1111' }, 422) : json({ remaining: 0, configured: true, lastFour: 'example-1111' }))
  await client.modelSettings()
  for (const key of ['example-1111', null]) await assert.rejects(client.modelSettings(change(key)), e => !String(e).includes('example-'))
})

test('late 422 rejects start before the caller clears the draft and leaves old matters available', async () => {
  const client = clientFor(async url => {
    if (url.endsWith('/commands')) {
      await new Promise(resolve => setTimeout(resolve, 20))
      return json({ error: 'personal_api_required' }, 422)
    }
    if (url.endsWith('/matters')) return json({ matters: [{ matterId: 'old', title: '已有事项', updatedAt: 123 }] })
    return json({}, 404)
  })
  await assert.rejects(client.execute({ type: 'start', topic: '保留问题', scenario: 'general' }, null),
    err => err.status === 422 && err.details.reason === 'personal_api_required' && /DeepSeek/.test(err.message))
  assert.deepEqual((await client.read()).state.matters.map(m => m.id), ['old'])
})
