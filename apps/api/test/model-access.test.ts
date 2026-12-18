import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import test from 'node:test'
import { sql } from 'kysely'
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { ratePersistence } from '../src/isolation/journal.ts'
import { startApi } from '../src/start.ts'
import { modelCredential } from '../src/model-access.ts'
import { base, command, enter, http, pathFor } from '../testing/beta-http.ts'
import { isolated } from '../testing/isolation.ts'
import { scenes } from '../testing/linked-decisions.ts'

const secret = () => randomBytes(32).toString('hex')
test('隔离内测按事项扣两次，个人付费跟随事项，删除密钥不转团队', async t => {
  const setup = await isolated(t)
  // 沿用该库的删除日志，单独记录本用例的模拟上游限流窗口。
  const journal = mkdtempSync(join(setup.dir,'billing-'))
  t.after(()=>rmSync(journal,{force:true,recursive:true}))
  for (const file of ['deletions.head','deletions.log']) copyFileSync(join(setup.dir,file),join(journal,file))
  ratePersistence(journal)
  const env = {...setup.env, P2_JOURNAL_DIR:journal, MODEL_MODE:'live', DEEPSEEK_API_KEY:secret(), MODEL_CREDENTIAL_KEY:secret(), FEATURE_DECISIONS:'true'}
  const api = await startApi(env,0)
  t.after(() => api.close())
  const a = await enter(api.origin,setup.tokens[0],'192.0.2.106')
  const b = await enter(api.origin,setup.tokens[1],'192.0.2.107')
  const access = base+'/model-access'
  const status = async (guest = a) => (await http(api.origin,access,guest)).body
  const save = (key:string|null) => http(api.origin,access,{...a,body:{key}})
  const personal = secret()
  const prior = process.env.DEEPSEEK_API_KEY
  process.env.DEEPSEEK_API_KEY=env.DEEPSEEK_API_KEY
  t.after(()=>{ if (prior === undefined) delete process.env.DEEPSEEK_API_KEY; else process.env.DEEPSEEK_API_KEY=prior })
  const payers:string[]=[]
  const onlyPayer = (who:string) => payers.length>0 && payers.every(p=>p===who)
  t.mock.method(globalThis,'fetch',async (_url:string,init:RequestInit)=>{
    const bearer = new Headers(init.headers).get('Authorization')
    payers.push(bearer === 'Bearer '+personal ? 'personal' : bearer === 'Bearer '+env.DEEPSEEK_API_KEY ? 'team' : 'unexpected')
    const frame = {id:randomUUID(),choices:[{index:0,delta:{content:'ok'},finish_reason:'stop'}],
      usage:{prompt_tokens:2,prompt_cache_hit_tokens:0,completion_tokens:1,total_tokens:3}}
    return new Response(`data: ${JSON.stringify(frame)}\n\ndata: [DONE]\n\n`)
  })
  const chat = async (id:string,expectedVersion=0) => http(api.origin,pathFor(id)+'/commands',{
    ...a, body:command('chat',expectedVersion,{text:'我想规划学习时间。'})})
  const version = async (id:string) => (await http(api.origin,pathFor(id),a)).body.version
  assert.equal((await http(api.origin,access)).status,401)
  assert.equal((await save('bad')).status,400)
  assert.equal((await status()).remaining,2)
  const first=randomUUID(), second=randomUUID(), third=randomUUID()
  assert.equal((await chat(first)).status,200)
  assert.equal((await status()).remaining,1)
  assert.equal((await chat(first,await version(first))).status,200)
  assert.equal((await status()).remaining,1)
  const {text,config}=scenes[0]
  const init=command('decision_init',0,{text,config})
  for (let i=0;i<2;i++) assert.equal((await http(api.origin,pathFor(second)+'/commands',{...a,body:init})).status,200)
  assert.equal((await status()).remaining,0)
  assert.ok(onlyPayer('team'))
  assert.equal((await chat(third)).status,422)
  assert.equal((await http(api.origin,pathFor(third),a)).status,404)
  const saved=await save(personal)
  assert.deepEqual(saved.body,{configured:true,lastFour:personal.slice(-4),remaining:0})
  assert.deepEqual(await status(b),{configured:false,lastFour:null,remaining:2})
  const {rows:[row]}=await sql<{owner:string,credential:string}>`select m.owner_id owner,credential from model_access m join matter using(owner_id) where matter_id=${first}`.execute(setup.db)
  assert.ok(row.credential && !row.credential.includes(personal))
  assert.ok(await modelCredential(setup.db,row.owner,env)===personal)
  assert.equal(await modelCredential(setup.db,row.owner,{...env,MODEL_CREDENTIAL_KEY:secret()}),undefined)
  payers.length=0
  assert.equal((await chat(third)).status,200)
  assert.ok(onlyPayer('personal'))
  const v=await version(third)
  setup.control({enabled:false})
  assert.equal((await save(null)).status,403)
  setup.control()
  assert.equal((await save(null)).body.configured,false)
  assert.equal(await modelCredential(setup.db,row.owner,env),undefined)
  payers.length=0
  assert.equal((await chat(third,v)).status,422)
  assert.equal((await http(api.origin,pathFor(randomUUID())+'/commands',{
    ...a,body:command('decision_init',0,{text,config})})).status,422)
  assert.equal(payers.length,0)
  assert.equal((await chat(first,await version(first))).status,200)
  assert.ok(onlyPayer('team'))
  const {rows:[record]}=await sql<{used:number,credential:string|null}>`select successful_new_matters used,credential from model_access where owner_id=${row.owner}`.execute(setup.db)
  assert.deepEqual([record.used,record.credential],[3,null])
})
