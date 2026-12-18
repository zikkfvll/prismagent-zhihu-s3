import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { lstatSync, readFileSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { isIP } from 'node:net'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { sql } from 'kysely'
import type { Db, Session } from '@prism/db'
import { isolationName } from '../../../../packages/db/migrations/isolation_001.ts'
import { Admission, canonicalIp, clientIp, deny, header } from './admission.ts'

const tokenPattern = /^[A-Za-z0-9_-]{43}$/
const cookieName = '__Host-prism_beta'
export function hash(input: string) {
  return createHash('sha256').update(input).digest('hex')
}
export type Control = {
  enabled: boolean, version: string, stage: 'team' | 'five' | 'pilot' | 'public', invites: string[], operators?: string[]
}
export type Membership = { session: Session, ownerId: string, invite: string, version: string }
export type BetaConfig = {
  origin: string, legacy: string, proxy: string, database: string, controlFile: string, journalDir: string
}

function https(origin?: string, temporaryIp = false) {
  if (!origin) throw new Error('missing_origin')
  const value = new URL(origin)
  if (temporaryIp) {
    if (value.origin !== origin || value.protocol !== 'https:' || isIP(value.hostname) !== 4 || Number(value.port || 0) < 1024) {
      throw new Error('invalid_beta_ip_origin')
    }
    return value
  }
  if (value.origin !== origin || value.protocol !== 'https:' || isIP(value.hostname) || value.hostname.length>253 ||
      value.hostname.split('.').some(label=>!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) {
    throw new Error('invalid_origin')
  }
  return value
}

export function betaConfig(env: NodeJS.ProcessEnv): BetaConfig | undefined {
  const name = env.P1_DB_NAME ?? ''
  if (env.P2_ISOLATED !== 'true') {
    if (/^prism_p1_beta(?:_|$)/.test(name) || env.P2_CONTROL_FILE || env.P2_ORIGIN || env.P2_JOURNAL_DIR) {
      throw new Error('isolated_mode_required')
    }
    return
  }
  const database = isolationName(name)
  const current = https(env.P2_ORIGIN, env.P2_TEMPORARY_IP === 'true'), legacy = https(env.P2_LEGACY_ORIGIN)
  if (legacy.hostname === current.hostname || current.hostname.split('.').length < 3) throw new Error('need_subdomain')
  const proxy = canonicalIp(env.P2_TRUSTED_PROXY)
  const controlFile = env.P2_CONTROL_FILE, journalDir = env.P2_JOURNAL_DIR
  if (!journalDir || !controlFile || !isAbsolute(journalDir) || !isAbsolute(controlFile)) throw new Error('missing_private_path')
  const directory = lstatSync(journalDir)
  if (!directory.isDirectory() || (directory.mode & 0o077)) throw new Error('unsafe_journal_directory')
  readControl(controlFile)
  return { origin: current.origin, legacy: legacy.origin, proxy, controlFile, journalDir, database }
}

// A complete replacement is the only supported edit. Missing, malformed or
// permissive controls cannot silently fall back to the development routes.
export function readControl(file: string): Control {
  try {
    const stat = lstatSync(file)
    if (!stat.isFile() || stat.mode & 0o077 || stat.size > 16_384) throw new Error()
    const item: Control = JSON.parse(readFileSync(file, 'utf8'))
    const { invites, stage, version, operators = [] } = item
    if (typeof item.enabled !== 'boolean' || typeof version !== 'string' || !/^[\w-]{1,64}$/.test(version) ||
        !['team','five','pilot','public'].includes(stage) || !Array.isArray(invites) ||
        invites.some(v => typeof v !== 'string' || !/^[0-9a-f]{64}$/.test(v)) ||
        (stage !== 'public' && !invites.length) || invites.length > 50 || new Set(invites).size !== invites.length ||
        stage === 'five' && invites.length !== 5 || stage === 'pilot' && invites.length < 20 ||
        !Array.isArray(operators) || operators.some(v => !invites.includes(v))) throw new Error()
    return item
  } catch { deny(503, 'isolation_unavailable') }
}

export function requireProxy(req: IncomingMessage, config: BetaConfig) {
  if (canonicalIp(req.socket.remoteAddress) !== config.proxy ||
      header(req, 'host') !== new URL(config.origin).host || header(req, 'x-forwarded-proto') !== 'https') {
    deny(403, 'invalid_proxy')
  }
  const origin = header(req, 'origin')
  const site = header(req, 'sec-fetch-site')
  if ((site && site !== 'same-origin' && site !== 'none') ||
      (origin || req.method !== 'GET') && origin !== config.origin) deny(403, 'invalid_origin')
  return clientIp(req, config.proxy)
}

export function betaCookie(req: IncomingMessage): Session | undefined {
  const matches = (header(req, 'cookie') ?? '').split(';').map(s => s.trim())
    .filter(s => s.startsWith(cookieName + '='))
  if (!matches.length) return
  const token = matches[0].slice(cookieName.length + 1)
  if (matches.length !== 1 || !tokenPattern.test(token)) deny(401, 'unauthenticated')
  return { tokenHash: hash(token) }
}

export async function member(db: Db, req: IncomingMessage): Promise<Membership | undefined> {
  const session = betaCookie(req)
  if (!session) return
  const { rows: [current] } = await sql<{ ownerId: string, invite: string, version: string }>`
    select m.owner_id ownerId, m.invite, m.release_id version from guest_session s
    join isolation_member m using(owner_id) where s.token_hash=${session.tokenHash}`.execute(db)
  if (!current) deny(401, 'unauthenticated')
  return { ...current, session }
}

// 公开访客的成员标识只由服务器分配，绑定 owner。原邀请成员仍需通过名单检查。
const publicMember = (owner: string) => hash('prism:public:' + owner)
export function allowedMember(control: Control, actor: Pick<Membership,'invite'|'ownerId'>) {
  return control.invites.includes(actor.invite) ||
    (control.stage === 'public' && actor.invite === publicMember(actor.ownerId))
}

export function access(control: Control, current?: Membership) {
  if (!current && control.stage === 'public') return control.enabled ? 'open' : 'paused'
  if (!current) return control.enabled ? 'invite' : 'legacy'
  if (!allowedMember(control,current)) deny(403, 'access_revoked')
  return control.enabled && current.version === control.version ? 'open' : 'readonly'
}

export async function issue(
  db: Db, req: IncomingMessage, res: ServerResponse, config: BetaConfig, ip: string, admission: Admission,
) {
  const invite = header(req, 'x-prism-invite')
  const token = randomBytes(32).toString('base64url')
  const owner_id = randomUUID()
  try {
    await db.transaction().execute(async tx => {
      const control = readControl(config.controlFile)
      if (!control.enabled) deny(503, 'read_only')
      let digest: string
      if (control.stage === 'public') {
        if (invite !== undefined) deny(400,'invalid')
        digest = publicMember(owner_id)
      } else {
        if (!invite || !tokenPattern.test(invite)) deny(403, 'invite_required')
        digest = hash(invite)
        if (!control.invites.includes(digest)) deny(403, 'invite_required')
        const used = await sql`select 1 from isolation_member where invite=${digest}`.execute(tx)
        if (used.rows.length) deny(403, 'invite_used')
      }
      admission.session(ip)
      await tx.insertInto('principal').values({ owner_id }).execute()
      await tx.insertInto('guest_session').values({ owner_id, token_hash: hash(token) }).execute()
      await sql`insert into isolation_member values(${owner_id},${digest},${control.version})`.execute(tx)
      const latest = readControl(config.controlFile)
      if (!latest.enabled || latest.version !== control.version || latest.stage !== control.stage ||
          !allowedMember(latest,{ownerId:owner_id,invite:digest})) deny(503, 'read_only')
    })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ER_DUP_ENTRY') deny(403, 'invite_used')
    throw error
  }
  res.setHeader('Set-Cookie', cookieName + '=' + token + '; Path=/; Secure; HttpOnly; SameSite=Strict')
}
