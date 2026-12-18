import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import test from 'node:test'
import { changeMatter, connect, createGuest, mysqlRunStore } from '@prism/db'
import { denied } from '@prism/memory'
import { migrateMemory } from '@prism/memory/mysql'
import { memoryBinding, memoryCommand, recallMemory, validMemories, invalidateMemory } from '../src/adapters/memory.ts'

test('MySQL 记忆仅本人可写，跨事项撤权即失效，失败补投只推进一次', async t => {
  const db = connect(), peer = connect()
  t.after(async () => { await Promise.all([db.destroy(),peer.destroy()]) })
  await migrateMemory(db)
  const session = {tokenHash:createHash('sha256').update(randomUUID()).digest('hex')}
  await createGuest(db,session)
  const { owner_id:userId } = await db.selectFrom('guest_session').select('owner_id').where('token_hash','=',session.tokenHash).executeTakeFirstOrThrow()
  const scope = {userId,matterId:'a',topicRevision:1}, other = {...scope,matterId:'b'}
  const text = '我喜欢清晨'
  for (const {matterId} of [scope,other]) await changeMatter(db,session,randomUUID(),{kind:'open',matterId,messageId:'m',text})
  const notify = invalidateMemory(peer,session,() => {})
  const here = memoryBinding(db,session,scope,'m',notify), there = memoryBinding(db,session,other,'m',notify)
  const rights = {...denied,excerpt:true,retain:true,recommend:true,cite:true}
  assert.deepEqual(await recallMemory(here,scope,text),[])
  await memoryCommand(here,{kind:'memory_grant',expectedConsentVersion:0,rights})
  await memoryCommand(here,{kind:'memory_save',messageId:'m',sourceVersion:1,quote:text,expectedConsentVersion:1,shared:true})
  assert.deepEqual(await recallMemory(there,other,text),[])
  await memoryCommand(there,{kind:'memory_grant',expectedConsentVersion:1,rights})
  const rows = await recallMemory(there,other,text)
  assert.equal(rows.length,1)
  assert.equal(rows[0].evidence?.quote,text)
  assert.ok(await validMemories(there,[rows[0].evidence!],Date.now()))
  const store = mysqlRunStore(db,session)
  const run = await store.create({scope:other,origin:{kind:'user',requestId:'start'},matterVersion:1,profile:{mode:'chat',funding:'team'},plan:[]})
  const failed = memoryBinding(db,session,scope,'m',async () => {throw Error('offline')})
  await memoryCommand(failed,{kind:'memory_grant',expectedConsentVersion:2,rights:denied})
  assert.equal(await validMemories(there,[rows[0].evidence!],Date.now()),false)
  await Promise.all([here.flush(),there.flush()])
  const value = await store.get(other,run.runId)
  await assert.rejects(store.claim({scope:other,runId:value.runId,expectedVersion:value.version},'worker',5000))
  await store.setGrantVersion(other,run.grantVersion + 1,run.grantVersion + 2)
})

test('本人单轮选择与推荐分权，原件被编辑或切题后共享原文也不可再用', async t => {
  const db = connect()
  t.after(() => db.destroy())
  await migrateMemory(db)
  const session = {tokenHash:createHash('sha256').update(randomUUID()).digest('hex')}
  await createGuest(db,session)
  const { owner_id:userId } = await db.selectFrom('guest_session').select('owner_id').where('token_hash','=',session.tokenHash).executeTakeFirstOrThrow()
  const s = {userId,matterId:'a',topicRevision:1}
  const text = '我喜欢清晨'
  await changeMatter(db,session,randomUUID(),{kind:'open',matterId:'a',messageId:'m',text})
  const remember = memoryBinding(db,session,s,'m')
  await memoryCommand(remember,{kind:'memory_grant',expectedConsentVersion:0,rights:{...denied,excerpt:true,retain:true,cite:true}})
  await memoryCommand(remember,{kind:'memory_save',messageId:'m',sourceVersion:1,quote:text,expectedConsentVersion:1,shared:true})
  const selected = {memoryIds:(await remember.review()).map(f => f.id),expectedConsentVersion:1}
  assert.equal((await recallMemory(remember,s,text)).length,0)
  const seen = await recallMemory(remember,s,text,selected)
  assert.equal(seen.length,1)
  await assert.rejects(recallMemory(memoryBinding(db,session,s,'new'),s,text,selected))
  const other = {...s,matterId:'b'}
  await changeMatter(db,session,randomUUID(),{kind:'open',matterId:'b',messageId:'z',text:'问题'})
  const there = memoryBinding(db,session,other,'z')
  const rights = {...denied,excerpt:true,cite:true,retain:true,recommend:true}
  await remember.grant(1,rights)
  await there.grant(2,rights)
  const shared = await recallMemory(there,other,text)
  assert.equal(shared.length,1)
  const switchTo = (topic:number) => db.updateTable('matter').set({topic}).where('owner_id','=',userId)
    .where('matter_id','=','a').execute()
  await switchTo(2)
  assert.equal((await recallMemory(there,other,text)).length,0)
  await switchTo(1)
  await changeMatter(db,session,randomUUID(),{kind:'edit',matterId:'a',topic:1,expectedVersion:1,messageId:'m',sourceVersion:1,text:'已更正'})
  assert.equal(await validMemories(there,[shared[0].evidence!],Date.now()),false)
})
