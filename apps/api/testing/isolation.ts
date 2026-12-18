import { mkdirSync, mkdtempSync, renameSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import type { TestContext } from 'node:test'
import { sql } from 'kysely'
import { connect, type Db } from '@prism/db'
import { migrateIsolation } from '../src/isolation/index.ts'
import { openJournal } from '../src/isolation/journal.ts'
import { hash, type Control } from '../src/isolation/access.ts'
import { writeFileSync } from 'node:fs'

export const origin = 'https://beta.example.test'
const root = join(homedir(),'.prismagent','beta-tests')
export const invite = () => randomBytes(32).toString('base64url')

export async function directory(db: Db) {
  // CI containers start empty. Re-runs against the same local test schema
  // must retain its independent log without confusing a new Compose volume.
  mkdirSync(root, { mode: 0o700, recursive: true })
  const { rows: [current] } = await sql<{seed:string}>`select seed from isolation_origin`.execute(db)
  if (current) {
    if (!/^[a-f0-9]{64}$/.test(current.seed)) throw new Error('invalid_origin_id')
    return join(root,current.seed)
  }
  const temp = mkdtempSync(join(root,'init-'))
  await openJournal(db,temp)
  const {rows: [row]} = await sql<{seed:string}>`select seed from isolation_origin`.execute(db)
  const path = join(root,row.seed)
  renameSync(temp,path)
  return path
}

export async function isolated(t: TestContext) {
  const result = await rehearsal()
  t.after(result.close)
  return result
}

export async function rehearsal() {
  const env = {
    ...process.env, P1_DB_NAME:'prism_p1_beta_ci', P2_ISOLATED:'true',
    P2_ORIGIN:origin, P2_LEGACY_ORIGIN:'https://example.test', P2_TRUSTED_PROXY:'127.0.0.1',
    P2_CONTROL_FILE:'', P2_JOURNAL_DIR:'',
  }
  const db = connect(env), peer = connect(env)
  const close=async () => { await Promise.all([db.destroy(),peer.destroy()]) }
  const database = await migrateIsolation(db)
  const dir = await directory(db)
  const tokens = [invite(),invite(),invite()]
  env.P2_CONTROL_FILE = join(dir,'control.json')
  env.P2_JOURNAL_DIR = dir
  function control(options: Partial<Control> = {}) {
    const settings: Control = {
      enabled:true, version:'v1', stage:'team', invites: tokens.map(hash), operators:[hash(tokens[0])], ...options,
    }
    const temp = env.P2_CONTROL_FILE + '.tmp'
    writeFileSync(temp,JSON.stringify(settings),{mode:0o600})
    renameSync(temp,env.P2_CONTROL_FILE)
  }
  control()
  return { db,peer,env,database,dir,tokens,control,close }
}
