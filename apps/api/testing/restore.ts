import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createReadStream, createWriteStream, mkdirSync, mkdtempSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { createGunzip, createGzip } from 'node:zlib'
import { sql } from 'kysely'
import { connect, type Db } from '@prism/db'
import { startApi } from '../src/start.ts'
import { targetKey } from '../src/isolation/journal.ts'
import { verifyDeletion } from '../src/isolation/purge.ts'
import { rotateBackups } from '../src/isolation/rotation.ts'
import { base, command, enter, http, pathFor, task } from './beta-http.ts'
import { rehearsal } from './isolation.ts'
import { linkedDecisions, scenes } from './linked-decisions.ts'
import { plan } from './pressure.ts'

const src = 'prism_p1_beta_ci'
const dest = 'prism_p1_beta_restore'
const compose = process.env.P2_REHEARSAL_COMPOSE ?? 'apps/compose.yaml'
const args = ['compose','-f',compose,'exec','-T','mysql','sh','-c']
const auth = 'export MYSQL_PWD="$MYSQL_PASSWORD"; exec '
const local = '--host=127.0.0.1 --user="$MYSQL_USER" --default-character-set=utf8mb4'
const dry = ' --set-gtid-purged=OFF --no-tablespaces --skip-lock-tables --single-transaction --hex-blob --skip-comments '

async function snapshot(file:string,evaluation:boolean) {
  const database=src+(evaluation?'_evaluation':'')
  const child=spawn('docker',[...args,auth+'mysqldump '+local+dry+database],{stdio:['ignore','pipe','ignore']})
  const done=once(child,'close')
  await pipeline(child.stdout,createGzip(),createWriteStream(file+'.tmp',{mode:0o600,flags:'wx'}))
  assert.equal((await done)[0],0,'dump_failed')
  renameSync(file+'.tmp',file)
}
async function restore(file:string,evaluation:boolean) {
  const database=dest+(evaluation?'_evaluation':'')
  const child=spawn('docker',[...args,auth+'mysql '+local+' '+database],{stdio:['pipe','ignore','ignore']})
  const done=once(child,'close')
  await pipeline(createReadStream(file),createGunzip(),child.stdin)
  assert.equal((await done)[0],0,'restore_failed')
}

// Both the source and the target are local synthetic schemas. Never pass a
// user-supplied schema to the shell. Refuse replacement of unrelated data.
async function checkTarget(source:Db,target:Db) {
  const {rows}=await sql`select 1 from information_schema.tables where table_schema=${dest} limit 1`.execute(target)
  if (!rows.length) {
    const empty=await sql`select 1 from information_schema.tables where table_schema=${dest+'_evaluation'} limit 1`.execute(target)
    assert.equal(empty.rows.length,0,'rehearsal_target_not_empty')
    return
  }
  const seed=async (db:Db)=>(await sql<{seed:string}>`select seed from isolation_origin where singleton=1`.execute(db)).rows[0]?.seed
  assert.ok(await seed(source) && await seed(source)===await seed(target),'rehearsal_target_not_empty')
}
async function run() {
  if (process.env.P2_LOCAL_REHEARSAL!=='true') throw new Error('local_rehearsal_required')
  const setup=await rehearsal()
  const {db,dir,tokens}=setup
  const home=join(homedir(),'.prismagent','beta-backups',basename(dir))
  mkdirSync(home,{recursive:true,mode:0o700})
  const env={...setup.env,P2_BACKUP_DIR:home,FEATURE_RETRIEVAL_CHAT:'true',FEATURE_MEMORY_CHAT:'true',
    FEATURE_DECISIONS:'true',FEATURE_TASK_MODE:'true',MODEL_MODE:'fake',ZHIHU_MODE:'fake'}
  const restoreEnv={...env,P1_DB_NAME:dest}
  const target=connect(restoreEnv)
  let server:Awaited<ReturnType<typeof startApi>>|undefined
  async function stop() { const current=server; server=undefined; await current?.close() }
  try {
    await checkTarget(db,target)
    const stamp=Date.now(),suffix=randomBytes(8).toString('hex')
    const name=(time:number,kind:string)=>join(home,'prism-beta-'+time+'-'+suffix+'-'+kind+'.sql.gz')
    const primary=name(stamp,'primary'),evaluation=name(stamp,'evaluation')
    writeFileSync(name(stamp-7*86_400_000,'primary'),'',{mode:0o600})
    assert.ok(rotateBackups(home,dir,stamp)>=1)
    server=await startApi(env,0)
    const visitor=await enter(server.origin,tokens[0],'2001:db8::'+suffix.slice(0,4)+':'+suffix.slice(4,8))
    const get=(path:string)=>http(server!.origin,path,visitor)
    async function send(path:string,body:unknown,expected=200) {
      const r=await http(server!.origin,path,{...visitor,body})
      assert.equal(r.status,expected,r.body?.error)
      return r.body
    }
    const first=randomUUID(),doomed=pathFor(first),kept=randomUUID(),partial=pathFor(kept)
    const linked=await linkedDecisions(server.origin,visitor)
    const chat=command('chat',0,{text:plan.erase.messages[0]})
    await send(doomed+'/commands',chat)
    await send(doomed+'/commands',command('material_add',1,{text:plan.erase.material}))
    const pending=await send(doomed+'/commands',task())
    assert.equal(pending.status,'paused')
    await send(doomed+'/evaluation',{approved:true},204)
    const audit=base+'/internal/traces?matterId='+first
    assert.equal((await get(audit)).body.reviews.length,1)
    const {rows:[{owner}]}=await sql<{owner:string}>`select owner_id owner from matter where matter_id=${first}`.execute(db)
    const victim=targetKey(owner,first)
    const {text,config,draft}=scenes[0]
    const open=command('decision_init',0,{text,config})
    const route=partial+'/commands'
    await send(route,open)
    await send(route,command('memory_grant',1,{expectedConsentVersion:0,
      rights:{excerpt:true,cite:true,recommend:true,retain:true,crossDomain:false}}))
    const saved = await send(route,command('memory_save',1,{expectedConsentVersion:1,
      messageId:open.requestId,sourceVersion:1,quote:text.split('。')[0]}))
    assert.equal(saved.action,'ADD')
    const before=(await get(partial)).body
    assert.equal(before.memories.length,1)
    const doomedFact=before.memories[0].id
    const remove=command('material_add',1,{text:plan.erase.material})
    const keep=command('material_add',1,{text:scenes[1].material})
    await send(route,remove)
    await send(route,keep)
    await send(route,command('decision_draft',1,draft))
    const version=await send(route,command('decision_save',2))
    await send(route,command('decision_draft',3,{...draft,next:'核实另一位带教人'}))
    const retained=await send(route,command('decision_save',4))
    await stop()
    // No service writes during the two cold snapshots. The journal and rate
    // window files live outside this backup set.
    await snapshot(primary,false)
    await snapshot(evaluation,true)
    server=await startApi(env,0)
    const erase=async (path:string,version:number)=>({requestId:randomUUID(),expectedVersion:version,confirm:true,
      expectedScopeRevision:(await get(path+'/privacy')).body.scopeRevision})
    const deletion=await erase(doomed,1)
    await send(doomed+'/delete',deletion,204)
    await send(linked.source.path+'/delete',await erase(linked.source.path,linked.source.version()),204)
    await send(route,command('memory_delete',5,{id:doomedFact,range:'all',expectedConsentVersion:before.consentVersion}))
    await send(route,command('material_delete',5,{id:remove.requestId}))
    await send(route,command('decision_delete_version',5,{versionId:version.id}))
    const inspect=async (db:Db,database:string)=>{
      for (const path of [doomed,doomed+'/privacy',doomed+'/export',doomed+'/task/'+pending.runId,
        audit,audit.replace('/traces?','/inspection?'),linked.source.path]) assert.equal((await get(path)).status,404)
      await send(doomed+'/commands',chat,404)
      await send(doomed+'/delete',deletion,204)
      await verifyDeletion(db,database,victim)
      await verifyDeletion(db,database,targetKey(owner,linked.source.matter))
      assert.ok(!JSON.stringify((await get(linked.target.path+'/export')).body).includes(linked.label))
      const result=(await get(partial)).body
      assert.equal(result.messages[0].text,text)
      assert.equal(result.memories.length,0)
      assert.deepEqual(result.materials.map((m:{id:string})=>m.id),[keep.requestId])
      assert.deepEqual(result.extensions.decision.versions.map((v:{id:string})=>v.id),[retained.id])
      const leftovers=await sql`select 1 from memory_fact where owner_id=${owner} and row_key=${doomedFact}
        union all select 1 from decision_version where version_id in (${version.id},${linked.copyId},${linked.source.saved})
        union all select 1 from decision_reference where source_matter_id=${linked.source.matter}
        union all select 1 from decision_state where matter_id=${linked.target.matter} and payload like ${'%'+linked.label+'%'}
        union all select 1 from retrieval_source where source_id=${remove.requestId}
        union all select 1 from retrieval_chunk where source_id=${remove.requestId}`.execute(db)
      assert.equal(leftovers.rows.length,0)
    }
    await inspect(db,src)
    await stop()
    await restore(primary,false)
    await restore(evaluation,true)
    const old=await sql`select 1 from matter where matter_id=${first}
      union all select 1 from prism_p1_beta_restore_evaluation.approved_sample where target=${victim}
      union all select 1 from memory_fact where owner_id=${owner} and row_key=${doomedFact}
      union all select 1 from retrieval_source where source_id=${remove.requestId}
      union all select 1 from decision_version where version_id in (${version.id},${linked.copyId})`.execute(target)
    assert.equal(old.rows.length,6)
    const empty=mkdtempSync(join(home,'empty-'))
    await assert.rejects(startApi({...restoreEnv,P2_JOURNAL_DIR:empty},0))
    server=await startApi(restoreEnv,0)
    await inspect(target,dest)
    await stop()
    server=await startApi(restoreEnv,0)
    await inspect(target,dest)
    return {mysql:'8.4',backups:2,snapshotHits:old.rows.length,afterReplay:0,afterRestart:0,
      unrelatedVersion:true,unrelatedMaterial:true,missingJournal:'blocked',rotationDays:7}
  } finally {
    await stop()
    await setup.close()
    await target.destroy()
  }
}

if (import.meta.main) console.log(JSON.stringify(await run()))
