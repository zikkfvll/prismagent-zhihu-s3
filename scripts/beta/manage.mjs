import { randomBytes, createHash, createPublicKey } from 'node:crypto'
import { readFileSync, writeFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { betaConfig, readControl } from '../../apps/api/src/isolation/access.ts'
import { rotateBackups } from '../../apps/api/src/isolation/rotation.ts'
import { providerConfig } from '../../apps/api/src/config.ts'

const domain = 'https://beta.prism.dayjufen.top'
const file = process.env.P2_CONTROL_FILE
const privateFile = { mode: 0o600, flag: 'wx' }
export function invite(dir, count) {
  if (!Number.isInteger(count) || count < 1 || count > 5) throw Error('expected 1–5 team invites')
  const codes = Array.from({ length: count }, () => randomBytes(32).toString('base64url'))
  const invites = codes.map(code => createHash('sha256').update(code).digest('hex'))
  writeFileSync(join(dir, 'invites.txt'), codes.join('\n')+'\n', privateFile)
  writeFileSync(join(dir, 'control.json'), JSON.stringify({ enabled:false, version:'v1', stage:'team', invites }), privateFile)
}
export function toggle(path, enabled) {
  const control = readControl(path)
  const temp = path + '.' + randomBytes(8).toString('hex')
  writeFileSync(temp, JSON.stringify({ ...control, enabled }), privateFile)
  renameSync(temp, path)
}
export function site(env) {
  const origin = betaConfig(env)?.origin
  const temporary = env.P2_TEMPORARY_IP === 'true'
  if (!origin || !temporary && origin !== domain && origin !== 'https://next.dayjufen.top') throw Error('unexpected beta origin')
  return readFileSync(new URL('./Caddyfile.beta', import.meta.url),'utf8').replace(domain,origin)
    .replace('# TEMPORARY_IP_TLS',temporary ? 'tls internal' : '')
}
async function get(path) {
  const res = await fetch('http://127.0.0.1:8790' + path, {signal:AbortSignal.timeout(1500), redirect:'error'})
  if (!res.ok) throw Error('unavailable')
  return res.json()
}
async function ready(drain) {
  const deadline = Date.now()+30000
  do {
    try {
      if (drain) {
        const s = await get('/api/internal/drain')
        if (s.activeChats === 0 && s.inflight === 0 && s.activeRuns === 0) return
      } else {
        const s = await get('/api/health')
        if (s.status === 'ok' && s.database === 'ready' && s.providers === process.env.MODEL_MODE) return
      }
    } catch { /* starting */ }
    await wait(500)
  } while (Date.now() < deadline)
  throw Error(drain ? 'drain timed out, entrance remains closed' : 'health check failed')
}
if (import.meta.main) {
  const [op, arg, count] = process.argv.slice(2)
  switch (op) {
    case 'invite': invite(arg, Number(count ?? 1)); break
    case 'state': console.log(readControl(file).enabled ? 'open' : 'close'); break
    case 'open': case 'close': toggle(file,op === 'open'); break
    case 'site': process.stdout.write(site(process.env)); break
    case 'check': {
      const env = process.env
      site(env)
      providerConfig(env)
      if (!env.P1_DB_PASSWORD || env.P1_DB_NAME !== 'prism_p1_beta' || env.P1_DB_PORT !== '33306' ||
          env.P1_API_PORT !== '8790' || !/^[1-4]$/.test(env.P2_MAX_ACTIVE_CHATS ?? '') || env.P2_TRUSTED_PROXY !== '127.0.0.1') {
        throw Error('missing password or invalid production settings')
      }
      createPublicKey(env.P1_DB_PUBLIC_KEY)
      break
    }
    case 'rotate': rotateBackups('/var/backups/prismagent-api', process.env.P2_JOURNAL_DIR); break
    case 'health': case 'drain': await ready(op === 'drain'); break
    default: throw Error('unknown maintenance operation')
  }
}
