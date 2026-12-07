import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { createRemoteClient, SseParser } from '../../src/api/remote.ts'
import { frame, streamOf, vectors } from './sse-vectors.mjs'

export const ok = data => Response.json({ ok: true, data, traceId: 'test' })
export const fail = (status, code, details) => Response.json({ ok: false, error: { code, message: code, details }, traceId: 'test' }, { status })
const options = { sleep: async () => {}, newRequestId: (() => { let n = 0; return () => 'id-' + ++n })() }

test('startup retries session and workspace independently after timeouts and network failures', async () => {
  const calls = []
  const waits = []
  const retries = []
  const view = { state: { revision: 12 } }
  const client = createRemoteClient({
    sessionTimeoutMs: 5, requestTimeoutMs: 5,
    sleep: async ms => { waits.push(ms) },
    fetch: async (url, { signal }) => {
      const attempt = calls.filter(call => call === url).length
      calls.push(url)
      if (attempt === 0) {
        // The transport can leave a request pending even after it has been aborted.
        return new Promise(() => {})
      }
      if (attempt === 1) throw new TypeError('connection lost')
      assert.equal(signal.aborted, false)
      return ok(url.endsWith('/session') ? {} : view)
    },
  })
  assert.deepEqual(await client.openWorkspace(attempt => retries.push(attempt)), view)
  assert.deepEqual(calls, [
    '/api/session', '/api/session', '/api/session',
    '/api/workspace', '/api/workspace', '/api/workspace',
  ])
  assert.deepEqual(waits, [1000, 2000, 1000, 2000])
  assert.deepEqual(retries, [1, 2, 3, 4])
})

test('startup returns deterministic client errors without transport retries', async () => {
  for (const endpoint of ['session', 'workspace']) for (const status of [400, 403, 429]) {
    const calls = []
    const client = createRemoteClient({
      ...options,
      fetch: async url => {
        calls.push(url.split('/').at(-1))
        return url.endsWith('/' + endpoint) ? fail(status, 'client error') : ok({})
      },
    })
    await assert.rejects(client.openWorkspace(() => assert.fail('unexpected retry')), { status })
    assert.deepEqual(calls, endpoint === 'session' ? ['session'] : ['session', 'workspace'])
  }
})

test('startup keeps the existing 401 session renewal path', async () => {
  const calls = []
  const client = createRemoteClient({
    ...options,
    fetch: async url => {
      calls.push(url)
      if (url.endsWith('/session')) return ok({})
      return calls.length === 2 ? fail(401, 'UNAUTHENTICATED') : ok({ state: { revision: 1 } })
    },
  })
  const result = await client.openWorkspace(() => assert.fail('401 is a renewal, not a transport retry'))
  assert.equal(result.state.revision, 1)
  assert.deepEqual(calls, ['/api/session', '/api/workspace', '/api/session', '/api/workspace'])
})

test('startup shares a 60-second deadline across session and workspace', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const calls = []
  const retries = []
  const client = createRemoteClient({
    fetch: async url => {
      calls.push(url)
      if (calls.length === 2) return ok({})
      return new Promise(() => {})
    },
  })
  const flush = () => new Promise(resolve => setImmediate(resolve))
  const result = assert.rejects(client.openWorkspace(attempt => retries.push(attempt)), TypeError)
  for (const elapsed of [20_000, 1000, 20_000, 1000, 18_000]) {
    await flush()
    t.mock.timers.tick(elapsed)
  }
  await result
  assert.deepEqual(calls, ['/api/session', '/api/session', '/api/workspace', '/api/workspace'])
  assert.deepEqual(retries, [1, 2])
})

test('a timed-out /api/commands write retransmits the same request ID and envelope', async () => {
  const writes = []
  const client = createRemoteClient({
    ...options, requestTimeoutMs: 5,
    fetch: async (url, init) => {
      if (url.endsWith('/session')) return ok({})
      assert.equal(url, '/api/commands')
      writes.push(init)
      if (writes.length === 1) return new Promise(() => {})
      return ok({ created: 'm' })
    },
  })
  const receipt = await client.send({ type: 'start', topic: '选题', scenario: 'research' }, null)
  assert.deepEqual(receipt, { created: 'm' })
  assert.equal(writes.length, 2)
  assert.equal(writes[0].signal.aborted, true)
  assert.ok(JSON.parse(writes[0].body).requestId)
  assert.equal(writes[0].body, writes[1].body)
})

test('matter streaming reports reconnects and resumes after two cuts without loss or duplicates', async () => {
  const requests = []
  const status = []
  const waits = []
  const events = [4, 5, 6].map(seq => ({ type: 'patch', seq, set: { status: String(seq) } }))
  const client = createRemoteClient({
    backoff: attempt => 500 * 2 ** attempt,
    sleep: async ms => { waits.push(ms) },
    fetch: async (url, init) => {
      if (url.endsWith('/session')) return ok({})
      const i = requests.length
      requests.push([url, init.headers['last-event-id']])
      const chunks = [frame(events[i])]
      if (i < 2) chunks.push(frame(events[i + 1]).subarray(0, 25))
      return new Response(streamOf(chunks), { headers: { 'content-type': 'text/event-stream' } })
    },
  })
  const seen = []
  for await (const event of client.watch('m', 3, new AbortController().signal, change => status.push(change))) {
    seen.push(event)
    if (seen.length === events.length) break
  }
  assert.deepEqual(seen, events)
  assert.deepEqual(requests, [3, 4, 5].map(seq => ['/api/matters/m/events?since=' + seq, String(seq)]))
  assert.deepEqual(waits, [500, 500])
  assert.deepEqual(status, ['connected', 'reconnecting', 'connected', 'reconnecting', 'connected'])
})

test('matter SSE retries a connection timeout with the previous event cursor', async () => {
  const status = []
  const connections = []
  const event = { type: 'patch', seq: 4, set: { status: 'ready' } }
  const client = createRemoteClient({
    ...options, connectTimeoutMs: 5,
    fetch: async (url, init) => {
      if (url.endsWith('/session')) return ok({})
      connections.push({ url, ...init })
      if (connections.length === 1) return new Promise(() => {})
      return new Response(streamOf([frame(event)]), { headers: { 'content-type': 'text/event-stream' } })
    },
  })
  const stream = client.watch('m', 3, new AbortController().signal, change => status.push(change))
  assert.deepEqual(await stream.next(), { value: event, done: false })
  await stream.return()
  assert.deepEqual(connections.map(({ url, headers }) => [url, headers['last-event-id']]),
    Array(2).fill(['/api/matters/m/events?since=3', '3']))
  assert.equal(connections[0].signal.aborted, true)
  assert.deepEqual(status, ['reconnecting', 'connected'])
})
test('04 §4.10 command table and §4.8 explanation envelope', async () => {
  const calls = []
  const client = createRemoteClient({ ...options, fetch: async (path, init) => {
    assert.equal(init.credentials, 'same-origin')
    calls.push([path, init.body && JSON.parse(init.body)])
    return ok({ notes: [] })
  } })
  const groups = [
    ['/api/commands', 'start openDraft deleteDraft labUnarchive deleteVersion deleteSeries profile profileSave removeProfile profileReflect profileRemoveReflection profileClear'],
    ['/api/matters/m/commands', 'answer retractAnswer continueChat askSlot editClaim detachProfile carryToExplore assist board clue material geoBegin geoVisit geoAnnotate labCarry setup configure route labRoutes condition conditionEffect labValue labAdd labRemove labReset reason linkReason useReference correct undo labSaveScenario labArchive save decline reference revoke resolvePendingChange'],
    [422,'reset profileImport profileAppearance'], [400,'switch pin factText addClue addCondition labFromBoard'],
  ]
  for (const [route, names] of groups) for (const type of names.split(' ')) {
    const before = calls.length
    const task = client.send({ type }, 'm', 3)
    if (typeof route === 'number') {
      await assert.rejects(task, { status: route })
      assert.equal(calls.length, before)
    } else {
      await task
      const [path, body] = calls.at(-1)
      assert.equal(path, route)
      assert.equal(body.expectedRevision, ['editClaim','correct','undo','reason','resolvePendingChange','linkReason','configure','setup','route','labRoutes','condition','conditionEffect'].includes(type) ? 3 : undefined)
      assert.deepEqual(body.command, { type })
    }
  }
  const signature = 'diff-signature'
  const digest = createHash('sha256').update(signature).digest('hex')
  await client.changeExplanation('v/1', 'v2', null, signature, { type: 'explainChanges', authorized: true })
  assert.deepEqual(calls.at(-1)[1].command, {
    type: 'explainChanges', target: 'v2', authorized: true, matterId: null, signature: digest,
  })
  await client.changeExplanation('v/1', 'current', 'm', signature, { type: 'readChangeConfirmations' })
  const [path, { requestId, ...body }] = calls.at(-1)
  assert.ok(requestId)
  assert.equal(path, '/api/versions/v%2F1/explanations')
  assert.deepEqual(body, {
    command: { type: 'readChangeConfirmations', target: 'matter', matterId: 'm', signature: digest },
  })
})

test('execute preserves the observed object revision on the first write and on transport retry', async () => {
  const writes = []
  const client = createRemoteClient({ ...options, fetch: async (url, init) => {
    if (url.endsWith('/session')) return ok({})
    if (url.endsWith('/workspace')) return ok({ state: {revision: 87} })
    writes.push(JSON.parse(init.body))
    if (writes.length === 1) throw new TypeError('lost response')
    return ok({})
  } })
  await client.execute({type: 'correct', condition: 'c', value: 1}, 'm', 0)
  assert.equal(writes.length, 2)
  assert.equal(writes[0].expectedRevision, 0)
  assert.ok(writes[0].requestId)
  assert.deepEqual(writes[1], writes[0])
})

test('execute rejects missing revisions before writing and returns an unhandled 409 to the page once', async () => {
  const writes = []
  const client = createRemoteClient({ ...options, fetch: async (url, init) => {
    if (url.endsWith('/session')) return ok({})
    writes.push(JSON.parse(init.body))
    return fail(409, 'REVISION_CONFLICT', {currentRevision:10})
  } })
  const edit = {type:'clue', op:'edit', id:'c', text:'修订'}
  await assert.rejects(client.execute(edit, 'm'), {status:400})
  assert.equal(writes.length, 0)
  await assert.rejects(client.execute(edit, 'm', 7), {status:409, code:'REVISION_CONFLICT'})
  assert.equal(writes.length, 1)
  assert.equal(writes[0].expectedRevision, 7)
})

test('both write entry points apply the object revision rules before transport', async () => {
  for (const entry of ['send', 'execute']) {
    const writes = []
    const client = createRemoteClient({ ...options, fetch: async (url, init) => {
      if (init.body) writes.push(JSON.parse(init.body))
      return ok({state:{}})
    } })
    const required = [
      ...['editClaim','correct','undo','reason','resolvePendingChange','linkReason'].map(type => ({type})),
      {type:'clue',op:'edit'}, ...['profile','profileSave','profileReflect'].map(type => ({type,id:'p'})),
    ]
    for (const command of required) {
      const before = writes.length
      const minimum = command.type === 'editClaim' ? 1 : 0
      for (const invalid of [undefined, minimum-1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
        await assert.rejects(client[entry](command, 'm', invalid), {status:400})
      }
      assert.equal(writes.length, before)
      await client[entry](command, 'm', minimum)
      assert.equal(writes.at(-1).expectedRevision, minimum)
    }
    for (const command of [{type:'board'}, {type:'clue',op:'accept'}, ...['profile','profileSave','profileReflect'].map(type => ({type}))]) {
      await client[entry](command, 'm', 9)
      assert.ok(!Object.hasOwn(writes.at(-1), 'expectedRevision'))
    }
  }
})

test('only the listed optional fields can be deleted; bad frames clear both resume cursors', async () => {
  for (const key of ['labV2','labCandidates','seen','versionCount','messages']) {
    const requests = []
    const valid = {type:'patch', seq:4, set:{setup:null, missingMaterial:null}}
    const client = createRemoteClient({ ...options, fetch: async (url, init) => {
      if (url.endsWith('/session')) return ok({})
      requests.push([url, init.headers['last-event-id']])
      const frames = requests.length === 1 ? [frame(valid), frame({type:'patch', seq:5, set:{[key]:null}})] : []
      if (requests.length > 1) return fail(404, 'NOT_FOUND')
      return new Response(streamOf(frames), {headers:{'content-type':'text/event-stream'}})
    } })
    const events = []
    for await (const event of client.watch('m', 3, new AbortController().signal)) events.push(event)
    assert.deepEqual(events.filter(e => e.type !== 'gone'), [valid], key)
    assert.deepEqual(requests[1], ['/api/matters/m/events', undefined], key)
  }
})

test('409 confirmation reads a fresh revision and starts a new logical write', async () => {
  const calls = []
  const client = createRemoteClient({ ...options, fetch: async (url, init) => {
    if (url.endsWith('/session')) return ok({})
    calls.push([url, init.body && JSON.parse(init.body)])
    if (url.endsWith('/workspace')) return ok({ state: { revision: 87, profiles: [{id:'p', revision:9}] } })
    return calls.length === 1 ? fail(409,'REVISION_CONFLICT',{ currentRevision: 8 }) : ok({ revision: 10 })
  }, onRevisionConflict: async ({currentRevision}) => {
    assert.equal(currentRevision, 8)
    return (await client.read()).state.profiles[0].revision
  } })
  assert.deepEqual(await client.send({ type: 'profileSave', id:'p', category:'goals', text:'更新' }, null, 7), { revision: 10 })
  assert.deepEqual(calls.map(([path, body]) => [path, body?.expectedRevision]),
    [['/api/commands',7], ['/api/workspace',undefined], ['/api/commands',9]])
  assert.notEqual(calls[0][1].requestId, calls[2][1].requestId)
})

test('S01–S08 byte vectors preserve framing, split emoji and incomplete EOF', () => {
  const expected = { utf8: [11,12,13], midUtf8EOF: [], crlf: [11], twoInOne: [11,12],
    secondPartial: [11], duplicates: [11,11,12,12,13,13], seqGap: [11,13], offsetGap: [11,12],
    ping: [], removeField: [11], gone: [11], workspace: [21] }
  for (const [name,chunks] of Object.entries(vectors)) {
    const parser = new SseParser()
    const events = chunks.flatMap(b => parser.push(b)).concat(parser.end()).map(f => JSON.parse(f.data))
    assert.deepEqual(events.map(e => e.seq), expected[name])
    if (name === 'utf8') assert.equal(events[0].chunk, '研🚀')
  }
})

test('terminal and protocol notifications apply to both subscription APIs', async () => {
  for (const channel of ['workspace','matter']) for (const fault of ['gone','fatal','protocol','auth']) {
    const stops = []
    let calls = 0
    let finish
    const notification = new Promise(resolve => { finish = resolve })
    const client = createRemoteClient({ ...options, onStop: reason => { stops.push(reason.kind); finish() },
      fetch: async (url) => {
        if (url.endsWith('/session')) return ok({})
        calls++
        if (fault === 'protocol') return new Response(streamOf([frame({type:'idle',seq:1})]), {headers:{'content-type':'text/event-stream'}})
        return fail({gone:404, fatal:403, auth:401}[fault], fault)
      } })
    if (channel === 'matter') {
      const items = []
      const read = async () => { for await (const e of client.watch('m', 8, new AbortController().signal)) items.push(e) }
      if (fault === 'gone') { await read(); assert.deepEqual(items,[{type:'gone',seq:9}]) }
      else await assert.rejects(read())
    } else {
      const cancel = client.subscribe(() => {})
      await notification
      cancel()
    }
    assert.deepEqual(stops,[fault])
    assert.equal(calls, {gone:1, fatal:1, protocol:5, auth:4}[fault])
  }
})

test('all matter event forms validate the label, ordered option pair and revision of a linked node', async () => {
  const base = {id:'n', revision:1, text:'条件', quote:'原话', picked:false, kind:'可能原因', depth:'中层', status:'候选', links:[], materials:[]}
  const linked = {condition:'c', conditionRevision:1, conditionLabel:'时段', conditionOptions:['课前','课后']}
  const matter = {id:'m',topicRevision:1,topic:'选题',scenario:'research',modelMode:'live',updated:0,draft:true,
    known:{},profiles:[],dialogue:[],messages:[],allowance:0,loss:'',cursor:0,generating:false,status:'',
    routes:[],conditions:[],facts:{},labReady:false,values:{},metrics:{},reasons:[],pins:[],corrections:[],
    audit:[],references:[],returnFromLab:false,boardCarry:[]}
  for (const type of ['snapshot','node','patch']) {
    const event = (seq,node) => type === 'snapshot' ? {type,seq,matter:{...matter,seq,clues:[node]}} :
      type === 'node' ? {type,seq,node} : {type,seq,set:{clues:[node]}}
    for (const invalid of [{...linked,conditionRevision:undefined}, {...linked,conditionRevision:-1}, {...linked,conditionRevision:0}, {...linked,conditionRevision:1.5},
      {...linked,conditionLabel:undefined}, {...linked,conditionLabel:3},
      ...[undefined,null,'课前',[],['课前'],['课前','课后','晚上'],['课前',2]].map(conditionOptions => ({...linked,conditionOptions})),
      {conditionRevision:7}, {conditionLabel:'时段'}, {conditionOptions:['课前','课后']}]) {
      const valid = [event(4, base), event(5, {...base, ...linked})]
      const requests = []
      const client = createRemoteClient({...options, fetch: async (url, init) => {
        if (url.endsWith('/session')) return ok({})
        requests.push([url, init.headers['last-event-id']])
        if (requests.length > 1) return fail(404, 'NOT_FOUND')
        const frames = [...valid, event(6, {...base, ...invalid})].map(e => frame(e))
        return new Response(streamOf(frames), {headers:{'content-type':'text/event-stream'}})
      }})
      const events = []
      for await (const e of client.watch('m', 3, new AbortController().signal)) events.push(e)
      assert.deepEqual(events.filter(e => e.type !== 'gone'), valid)
      assert.deepEqual(requests[1], ['/api/matters/m/events', undefined])
    }
  }
})

test('patch null 只允许 PATCH_NULLABLE_KEYS', async () => {
  const snapshot = seq => ({ id:'m', seq, topicRevision:1, topic:'t', modelMode:'live', scenario:'career', updated:0, draft:true, known:{},
    profiles:[], dialogue:[], messages:[], allowance:0, loss:'', clues:[], cursor:0, generating:false, status:'', routes:[],
    conditions:[], facts:{}, labReady:false, values:{}, metrics:{}, reasons:[], pins:[], corrections:[], audit:[],
    references:[], returnFromLab:false, boardCarry:[] })
  for (const [set, accepted] of [
    [{ geoV2: null }, true],
    [{ generation: null }, true],
    [{ pendingChanges: null }, true],
    [{ labV2: null }, false],
    [{ id: null }, false],
    [{ setup: null }, true],
    [{ missingMaterial: null }, true],
  ]) {
    const events = []
    const stops = []
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 1000)
    const client = createRemoteClient({ ...options, onStop: reason => stops.push(reason.kind),
      fetch: async url => {
        if (url.endsWith('/session')) return ok({})
        return new Response(streamOf([
          frame({ type:'snapshot', seq:0, matter:snapshot(0) }),
          frame({ type:'patch', seq:1, set }),
        ]), { headers:{'content-type':'text/event-stream'} })
      } })
    try {
      for await (const event of client.watch('m', undefined, controller.signal)) {
        events.push(event)
        if (event.type === 'patch') break
      }
    } catch {}
    clearTimeout(timer)
    assert.equal(events.some(event => event.type === 'patch'), accepted, JSON.stringify(set))
    if (!accepted) assert.ok(stops.includes('protocol'), JSON.stringify(set))
  }
})

test('了解程度三个字段在快照和补丁里都能送达，越界值和未知字段按协议错误停止', async () => {
  const base = { id:'m', seq:0, topicRevision:1, topic:'t', modelMode:'live', scenario:'research', updated:0, draft:true, known:{},
    profiles:[], dialogue:[], messages:[], allowance:0, loss:'', clues:[], cursor:0, generating:false, status:'', routes:[],
    conditions:[], facts:{}, labReady:false, values:{}, metrics:{}, reasons:[], pins:[], corrections:[], audit:[],
    references:[], returnFromLab:false, boardCarry:[] }
  const assessed = { understanding:40, understandingReason:'已说明时间限制', understandingEnough:true }
  const receive = async (matter, set) => {
    const events = []
    const stops = []
    const client = createRemoteClient({ ...options, onStop: reason => stops.push(reason.kind),
      fetch: async url => url.endsWith('/session') ? ok({}) :
        new Response(streamOf([frame({ type:'snapshot', seq:0, matter }), frame({ type:'patch', seq:1, set })]),
          { headers:{'content-type':'text/event-stream'} }) })
    try {
      for await (const event of client.watch('m', undefined, new AbortController().signal)) {
        events.push(event)
        if (event.type === 'patch') break
      }
    } catch {}
    return { events, stops }
  }

  const live = { generating:false, understanding:60, understandingReason:'倾向已明确', understandingEnough:true,
    known:{ deadline:'八周时间', topic:'t' } }
  for (const set of [live, { understanding:0, understandingReason:'', understandingEnough:false }, { understanding:100 }]) {
    const { events, stops } = await receive({ ...base, ...assessed }, set)
    assert.deepEqual(events, [{ type:'snapshot', seq:0, matter:{ ...base, ...assessed } }, { type:'patch', seq:1, set }])
    assert.deepEqual(stops, [])
  }

  const bad = [{ understanding:-1 }, { understanding:101 }, { understanding:1.5 }, { understandingReason:1 },
    { understandingEnough:1 }, { understandingAdjust:4 }, { unknownField:'x' }]
  for (const extra of bad) {
    const snapshot = await receive({ ...base, ...extra }, live)
    assert.deepEqual(snapshot.events, [], 'snapshot ' + JSON.stringify(extra))
    assert.deepEqual(snapshot.stops, ['protocol'], 'snapshot ' + JSON.stringify(extra))
    const patch = await receive(base, extra)
    assert.equal(patch.events.some(event => event.type === 'patch'), false, 'patch ' + JSON.stringify(extra))
    assert.deepEqual(patch.stops, ['protocol'], 'patch ' + JSON.stringify(extra))
  }
})

test('configure patches deliver clues and facts together and resume after the last applied frame', async () => {
  const c = {id:'c', label:'访谈时段', values:['课后','课前'], verified:0, revision:3}
  const node = {id:'n', revision:1, text:'条件', quote:'原话', picked:true, kind:'可能原因', depth:'中层', status:'已改',
    links:[], materials:[], condition:c.id, conditionLabel:c.label, conditionOptions:c.values, conditionRevision:c.revision}
  const frames = [
    {type:'patch', seq:4, set:{clues:[node], facts:{c}, conditions:[c], values:{c:0}, setup:null}},
    {type:'patch', seq:5, set:{clues:[{...node, conditionOptions:['周末','课前'], conditionRevision:4}],
      facts:{}, conditions:[{...c, values:['周末','课前'], verified:null, revision:4}], values:{c:null}}},
  ]
  const requests = []
  const api = createRemoteClient({...options, fetch:async (url, init) => {
    if (url.endsWith('/session')) return ok({})
    requests.push([url, init.headers['last-event-id']])
    if (requests.length > 1) return fail(404, 'NOT_FOUND')
    return new Response(streamOf(frames.map(e => frame(e))), {headers:{'content-type':'text/event-stream'}})
  }})
  const received = []
  for await (const e of api.watch('m', 3, new AbortController().signal)) if (e.type !== 'gone') received.push(e)
  assert.deepEqual(received, frames)
  assert.deepEqual(requests[1], ['/api/matters/m/events?since=5','5'])
})

test('lab candidate arrays reach subscribers in snapshots and patches', async () => {
  const route = { id:'r', kind:'route', text:'做访谈' }
  const condition = { id:'c', kind:'condition', text:'访谈时段', valueA:'课前', valueB:'课后' }
  const snapshot = { id:'m', seq:1, topicRevision:1, topic:'t', modelMode:'live', scenario:'career', updated:0, draft:true, known:{},
    profiles:[], dialogue:[], messages:[], allowance:0, loss:'', clues:[], cursor:0, generating:false, status:'', routes:[],
    conditions:[], facts:{}, labReady:false, values:{}, metrics:{}, reasons:[], pins:[], corrections:[], audit:[],
    references:[], returnFromLab:false, boardCarry:[], labCandidates:[route] }
  const events = [
    { type:'snapshot', seq:1, matter:snapshot },
    { type:'patch', seq:2, set:{labCandidates:[route, condition]} },
    { type:'patch', seq:3, set:{labCandidates:[]} },
  ]
  for (const invalid of [{}, [route, {...condition, valueB:undefined}], [condition, false]]) {
    const requests = []
    const client = createRemoteClient({...options, fetch:async url => {
      if (url.endsWith('/session')) return ok({})
      requests.push(url)
      if (requests.length > 1) return fail(404, 'NOT_FOUND')
      const frames = [...events, {type:'patch', seq:4, set:{labCandidates:invalid}}]
      return new Response(streamOf(frames.map(e => frame(e))), {headers:{'content-type':'text/event-stream'}})
    }})
    const received = []
    for await (const e of client.watch('m', 0, new AbortController().signal)) if (e.type !== 'gone') received.push(e)
    assert.deepEqual(received, events)
    assert.deepEqual(requests, ['/api/matters/m/events?since=0', '/api/matters/m/events'])
  }
})

test('snapshot、node、patch 共用严格的线上节点、修订和枚举校验', async () => {
  const clue = { id:'n',text:'线索',kind:'可能原因',depth:'中层',quote:'',links:[],materials:[],
    status:'候选',picked:false,revision:1 }
  const condition = { id:'c',label:'时段',values:['前','后'],revision:1,verified:0 }
  const reason = { id:'r',text:'两个选项',route:'road',source:'node',links:[{condition:'c',value:0}],revision:1 }
  const change = { id:'pending',toText:'以后再议',quote:'原话',status:'pending',revision:2 }
  const snapshot = { id:'m',seq:1,topicRevision:1,topic:'t',modelMode:'live',scenario:'career',updated:0,draft:true,known:{},
    profiles:[],dialogue:[],messages:[],allowance:0,loss:'',clues:[clue],cursor:0,generating:false,status:'',routes:[],
    conditions:[condition],facts:{c:condition},labReady:false,values:{},metrics:{},reasons:[reason],pins:[],corrections:[],audit:[],
    references:[],returnFromLab:false,boardCarry:[],pendingChanges:[change],
    labCandidates:[{id:'r',kind:'route',text:'访谈'}],generation:{A2:'running',A3_1:'running'} }
  const snapshotEvent = {type:'snapshot',seq:1,matter:snapshot}
  for (const invalid of [
    {type:'snapshot',seq:2,matter:{...snapshot,seq:2,clues:[{...clue,revision:undefined}]}},
    {type:'node',seq:2,node:{...clue,revision:undefined}},
    ...[
      {clues:[{...clue,revision:0}]},
      {clues:[{...clue,materials:[{id:'s',published:'2024-10'}]}]},
      {conditions:[{...condition,verified:2}]},
      {facts:{c:{...condition,verified:-1}}},
      {reasons:[{...reason,revision:undefined}]},
      {pendingChanges:[{...change,revision:undefined}]},
      {generation:{A2:'succeeded'}},
      {generation:{A5:'running'}},
      {labCandidates:[{id:'bad',kind:'route',text:'甲',valueA:'不应出现'}]},
      {labCandidates:[{id:'bad',kind:'unknown',text:'甲'}]},
    ].map(set=>({type:'patch',seq:2,set})),
  ]) {
    let streams = 0
    const seen = []
    const client = createRemoteClient({...options, fetch:async url => {
      if (url.endsWith('/session')) return ok({})
      if (++streams > 1) return fail(404,'NOT_FOUND')
      return new Response(streamOf([snapshotEvent,invalid].map(e=>frame(e))),{headers:{'content-type':'text/event-stream'}})
    }})
    for await (const ev of client.watch('m',0,new AbortController().signal)) if (ev.type !== 'gone') seen.push(ev)
    assert.deepEqual(seen,[snapshotEvent],JSON.stringify(invalid))
  }
})

test('remote 对普通未知名和原型属性统一分流，且复用共享修订规则', async () => {
  const requests = []
  const client = createRemoteClient({...options,fetch:async (url,init)=>{
    if (url.endsWith('/session')) return ok({})
    requests.push(JSON.parse(init.body))
    return ok({})
  }})
  for (const type of ['unexpected','toString','__proto__','constructor']) {
    await assert.rejects(client.send({type},'m'),{status:400,details:{reason:'unknown_command'}})
  }
  assert.deepEqual(requests,[])
  await assert.rejects(client.send({type:'reason',op:'link',id:'r'},'m'),{status:400})
  await client.send({type:'reason',op:'link',id:'r'},'m',2)
  assert.deepEqual(requests.map(x=>[x.command,x.expectedRevision]),[[{type:'reason',op:'link',id:'r'},2]])
})
