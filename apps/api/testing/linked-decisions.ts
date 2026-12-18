import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { Config, Draft } from '@prism/contracts/decision'
import { command, http, pathFor } from './beta-http.ts'

type Scene = { config:Config,text:string,draft:Omit<Draft,'declined'>,query:string,material:string }
export const scenes: Scene[] = JSON.parse(readFileSync(
  new URL('../../../eval/fixtures/phase2/decisions.json',import.meta.url),'utf8')).scenarios

export async function linkedDecisions(host:string,visitor:{ip:string,cookie:string}) {
  async function create(scene:Scene) {
    const matter = randomUUID(),path = pathFor(matter)
    let version = 0
    async function act(kind:string,fields:Record<string,unknown>={}) {
      const body = command('decision_'+kind,version,fields)
      const result = await http(host,path+'/commands',{...visitor,body})
      assert.equal(result.status,200,result.body?.error)
      version=result.body.version
      return result.body
    }
    await act('init',{text:scene.text,config:scene.config})
    await act('value',{conditionId:scene.config.conditions[0].id,value:0})
    await act('draft',scene.draft)
    const saved = await act('save')
    return {matter,path,act,saved:saved.id as string,version:()=>version}
  }
  const source=await create(scenes[0]),target=await create(scenes[1])
  const condition=scenes[0].config.conditions[0]
  const grant = await target.act('history_grant',{sourceMatterId:source.matter,sourceTopic:1,
    versionId:source.saved,conditionId:condition.id})
  await target.act('history_use',{referenceId:grant.id})
  await target.act('freeze')
  const copy = await target.act('save')
  await target.act('history_revoke',{referenceId:grant.id})
  return {source,target,copyId:copy.id as string,label:condition.label}
}
