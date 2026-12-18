import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { sql } from 'kysely'
import type { Db } from '@prism/db'

const FREE_MATTERS = 2
export const metered = (env:NodeJS.ProcessEnv) => env.P2_ISOLATED === 'true' && env.MODEL_MODE === 'live'
const aad = (owner: string) => Buffer.from('prism:model-credential:' + owner)
function master(env: NodeJS.ProcessEnv) {
  const raw = env.MODEL_CREDENTIAL_KEY?.trim()
  if (!raw) throw new Error('MODEL_CREDENTIAL_KEY is required')
  const key = /^[0-9a-fA-F]{64}$/.test(raw) ? Buffer.from(raw, 'hex') : Buffer.from(raw, 'base64url')
  if (key.length !== 32) throw new Error('MODEL_CREDENTIAL_KEY must be 32 bytes (64 hex or base64url)')
  return key
}
function encrypt(owner:string,value:string,env:NodeJS.ProcessEnv) {
  const iv=randomBytes(12), cipher=createCipheriv('aes-256-gcm',master(env),iv); cipher.setAAD(aad(owner))
  const body=Buffer.concat([cipher.update(value,'utf8'),cipher.final()])
  return Buffer.concat([iv,cipher.getAuthTag(),body]).toString('base64url')
}
function decrypt(owner:string,value:string,env:NodeJS.ProcessEnv) {
  try {
    const packed=Buffer.from(value,'base64url'); if(packed.length<29) return undefined
    const d=createDecipheriv('aes-256-gcm',master(env),packed.subarray(0,12)); d.setAAD(aad(owner)); d.setAuthTag(packed.subarray(12,28))
    return Buffer.concat([d.update(packed.subarray(28)),d.final()]).toString('utf8')
  } catch { return undefined }
}
export type ModelAccess={remaining:number,configured:boolean,lastFour:string|null}
export async function modelAccess(db:Db,owner:string,env:NodeJS.ProcessEnv):Promise<ModelAccess> {
  const {rows}=await sql<{used:number,credential:string|null}>`select successful_new_matters used,credential from model_access where owner_id=${owner}`.execute(db)
  const row=rows[0], key=row?.credential?decrypt(owner,row.credential,env):undefined
  return {remaining:Math.max(0,FREE_MATTERS-(row?.used??0)),configured:!!key,lastFour:key?key.slice(-4):null}
}
export async function setModelAccess(db:Db,owner:string,env:NodeJS.ProcessEnv,key:string|null) {
  if(key!==null&&(key.length<12||key.length>512||!/^[!-~]+$/.test(key))) throw Object.assign(new Error('invalid'),{statusCode:400})
  const encrypted=key===null?null:encrypt(owner,key,env)
  await sql`insert into model_access(owner_id,successful_new_matters,credential) values(${owner},0,${encrypted})
    on duplicate key update credential=values(credential)`.execute(db)
  return modelAccess(db,owner,env)
}
export async function claimNewMatter(db:Db,owner:string,env:NodeJS.ProcessEnv,matter:string) {
  await sql`insert into model_access(owner_id,successful_new_matters,credential) values(${owner},1,null)
    on duplicate key update successful_new_matters=successful_new_matters+1`.execute(db)
  const {rows}=await sql<{used:number,credential:string|null}>`select successful_new_matters used,credential from model_access where owner_id=${owner} for update`.execute(db)
  const row=rows[0]
  if(!row||row.used>FREE_MATTERS&&(!row.credential || !decrypt(owner,row.credential,env))) throw Object.assign(new Error('personal_api_required'),{statusCode:422})
  const personal=row.used>FREE_MATTERS
  if(personal) await sql`insert into model_personal_matter(owner_id,matter_id) values(${owner},${matter})`.execute(db)
  return personal
}
export async function isPersonalMatter(db:Db,owner:string,matter:string) {
  const {rows}=await sql`select 1 from model_personal_matter where owner_id=${owner} and matter_id=${matter}`.execute(db)
  return rows.length>0
}
export async function modelCredential(db:Db,owner:string,env:NodeJS.ProcessEnv) {
  const {rows}=await sql<{credential:string|null}>`select credential from model_access where owner_id=${owner}`.execute(db)
  return rows[0]?.credential?decrypt(owner,rows[0].credential,env):undefined
}
