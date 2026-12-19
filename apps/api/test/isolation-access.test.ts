import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import type { IncomingMessage } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { access, betaConfig, betaCookie, hash, readControl, requireProxy, type Control } from '../src/isolation/access.ts'
import { Admission } from '../src/isolation/admission.ts'
import { DeletionJournal, ratePersistence, targetKey } from '../src/isolation/journal.ts'

function temp(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'beta-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}
const file = (path: string, value: string) => writeFileSync(path, value, { mode: 0o600 })
const token = randomBytes(32).toString('base64url')
const release: Control = { enabled: true, invites: [hash(token)], version: 'v1', stage: 'team' }
const current = { invite: hash(token), version: 'v1', ownerId: 'a', session: { tokenHash: hash('a') } }

test('isolated database and secure config are inseparable and the old site cannot issue beta cookies', t => {
  const dir = temp(t)
  const controlFile = join(dir, 'control')
  file(controlFile, JSON.stringify(release))
  const env = {
    P2_ISOLATED: 'true', P1_DB_NAME: 'prism_p1_beta', P2_CONTROL_FILE: controlFile,
    P2_ORIGIN: 'https://beta.example.test', P2_LEGACY_ORIGIN: 'https://example.test',
    P2_TRUSTED_PROXY: '127.0.0.1', P2_JOURNAL_DIR: dir,
  }
  const config = betaConfig(env)!
  assert.equal(betaConfig({}), undefined)
  const ip = { ...env, P2_ORIGIN:'https://192.0.2.10:9443' }
  assert.throws(() => betaConfig(ip))
  assert.equal(betaConfig({ ...ip, P2_TEMPORARY_IP:'true' })?.origin, ip.P2_ORIGIN)
  for (const P2_ORIGIN of ['https://192.0.2.10','https://192.0.2.10:443','http://192.0.2.10:9443','https://192.0.2.10:9443/path',env.P2_ORIGIN]) {
    assert.throws(() => betaConfig({ ...env, P2_TEMPORARY_IP:'true', P2_ORIGIN }))
  }
  for (const override of [{ P2_ISOLATED: 'false' }, { P1_DB_NAME: 'prism_p1' }, { P1_DB_NAME: 'prism_p1_beta_evaluation' },
    { P2_ORIGIN: env.P2_LEGACY_ORIGIN }, { P2_ORIGIN: 'http://beta.example.test' }, { P2_ORIGIN: 'https://beta.example.test/path' },
    { P2_ORIGIN:'https://127.0.0.1' }, { P2_ORIGIN:'https://-invalid.example.test' },
    { P2_TRUSTED_PROXY: '*' }]) assert.throws(() => betaConfig({ ...env, ...override }))
  const request = (headers: Record<string,string[]> = {}) => ({
    method: 'POST', socket: { remoteAddress: '127.0.0.1' }, headersDistinct: {
      host: ['beta.example.test'], origin: [env.P2_ORIGIN], 'x-forwarded-proto': ['https'], 'x-forwarded-for': ['192.0.2.1'],
      ...headers,
    },
  }) as unknown as IncomingMessage
  assert.equal(requireProxy(request(), config), '192.0.2.1')
  for (const name of ['host','origin','x-forwarded-proto','sec-fetch-site']) {
    assert.throws(() => requireProxy(request({ [name]: ['bad'] }), config), { statusCode: 403 })
  }
  assert.equal(betaCookie(request({ cookie: ['prism_visitor=' + token] })), undefined)
  const cookie = '__Host-prism_beta=' + token
  assert.deepEqual(betaCookie(request({ cookie: [cookie] })), { tokenHash: hash(token) })
  assert.throws(() => betaCookie(request({ cookie: [cookie + '; ' + cookie] })), { statusCode: 401 })
  chmodSync(controlFile, 0o644)
  assert.throws(() => readControl(controlFile), { statusCode: 503 })
})

test('atomic rollout control refuses invalid cohorts, pins versions and hot-closes new access', t => {
  const path = join(temp(t), 'control')
  for (const [stage,n,ok] of [['team',1,true], ['five',4,false], ['five',5,true],
    ['pilot',19,false], ['pilot',20,true], ['pilot',50,true], ['pilot',51,false]] as const) {
    file(path, JSON.stringify({ ...release, stage, invites: Array.from({ length: n }, (_, i) => hash(String(i))) }))
    if (ok) assert.equal(readControl(path).stage, stage)
    else assert.throws(() => readControl(path))
  }
  assert.equal(access(release), 'invite')
  assert.equal(access(release, current), 'open')
  assert.equal(access({ ...release, version: 'v2' }, current), 'readonly')
  assert.equal(access({ ...release, enabled: false }, current), 'readonly')
  assert.equal(access({ ...release, enabled: false }), 'legacy')
  assert.throws(() => access({ ...release, invites: [hash('other')] }, current), { statusCode: 403 })
})

test('private short-window snapshots survive restart, expire and contain no source addresses or ids', t => {
  const dir = temp(t)
  const ip = '192.0.2.33', user = 'new-visitor'
  let now = 0
  const open = () => new Admission({ persistence: ratePersistence(dir), now: () => now })
  const gate = open()
  for (let i = 0; i < 5; i++) gate.session(ip)
  for (let i = 0; i < 6; i++) gate.command(user, ip, 'decision_run')
  gate.close()
  assert.throws(() => gate.session(ip), { statusCode: 503 })
  assert.throws(() => gate.command(user, ip, 'chat'), { statusCode: 503 })
  const contents = () => readFileSync(join(dir, 'rate.windows'), 'utf8')
  assert.ok(!contents().includes(ip) && !contents().includes(user))
  const resumed = open()
  assert.throws(() => resumed.session(ip), { retryAfter: 60 })
  assert.throws(() => resumed.command(user, ip, 'task_start'), { retryAfter: 3600 })
  now += 60_000
  resumed.sweep()
  assert.equal(JSON.parse(contents()).length, 1)
  now += 3_600_000
  resumed.sweep()
  assert.equal(contents(), '[]')
})

test('external deletion log rejects identity mismatch, truncation and an altered record', t => {
  const dir = temp(t), seed = hash('genesis')
  const log = join(dir, 'deletions.log')
  file(log, seed + '\n')
  file(join(dir, 'deletions.head'), seed)
  const item = { target: targetKey('owner', 'new-matter'), requestHash: hash('intent'), createdAt: 1 }
  const journal = new DeletionJournal(dir, seed)
  journal.append(item)
  journal.append(item)
  assert.deepEqual([...new DeletionJournal(dir, seed).values()], [item])
  assert.throws(() => new DeletionJournal(dir, hash('other')))
  const saved = readFileSync(log, 'utf8')
  assert.ok(!saved.includes('owner') && !saved.includes('new-matter'))
  for (const bad of [saved.slice(0, -4), seed + '\n', saved.replace(item.target, hash('bad'))]) {
    file(log, bad)
    assert.throws(() => new DeletionJournal(dir, seed))
  }
})

test('an established cohort never resets its windows when only part of the private state is restored',t=>{
  const dir=temp(t)
  const gate=new Admission({persistence:ratePersistence(dir)})
  gate.session('192.0.2.1')
  gate.close()
  rmSync(join(dir,'rate.key'))
  assert.throws(()=>ratePersistence(dir,true),/missing_rate_snapshot/)
  rmSync(join(dir,'rate.windows'))
  assert.throws(()=>ratePersistence(dir,true),/missing_rate_snapshot/)
})
