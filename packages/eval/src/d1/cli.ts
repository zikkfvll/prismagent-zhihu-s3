import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { deepSeekModel } from '@prism/model/deepseek'
import { checkOverlap, LABEL_FILES, type DeliveryLabelItem } from '../delivery-labels/check-overlap.ts'
import { externalDir, rawDirectory } from '../real/raw.ts'
import { checkFunds, checkWindow, confirmAbove, ceiling, Halt, meter, totals, estimate } from './ledger.ts'
import { labelReport, labelRun, sampleDev } from './labels.ts'
import { probes, runSpeed, schedule, speedReport } from './experiment.ts'

const root = resolve(import.meta.dirname,'../../../..')
const frozen = '678fca6d0245040ae3bc71b866531e0a100fc823'
const dir = join(homedir(),'.prismagent','d1-verify')
const path = join(dir,'budget.sqlite')
const plan = { frozen, schedule, probes:17, dev:60, test:126, turns:120, confirmAbove, ceiling, exploration:false, estimated:estimate() }

export function checkManifest(bytes: Buffer) {
  // 只认最早提交内清单的摘要。清单和样本一同替换也应拒绝。
  if (createHash('sha256').update(bytes).digest('hex') !== '6de40383f59c9afec6a6048a7acd83b05fd126dd689c20df863149e1fc6b6f40') {
    throw new Halt('manifest_changed')
  }
}
function frozenData() {
  const git = (...args:string[]) => execFileSync('git',args,{ cwd:root, env:{PATH:process.env.PATH,HOME:homedir()}, encoding:'utf8', stdio:['ignore','pipe','pipe'] }).trim()
  if (git('status','--porcelain')) throw new Halt('dirty_checkout')
  git('merge-base','--is-ancestor',frozen,'d55471b3')
  git('merge-base','--is-ancestor','d55471b3','HEAD')
  const revision = git('rev-parse','HEAD')
  const labels = join(root,'packages/eval/fixtures/delivery-labels')
  checkManifest(readFileSync(join(labels,'test-hashes.sha256')))
  const check = checkOverlap(root)
  if (check.rawHits.length || check.normHits.length || check.leakedGroups.length) throw new Halt('overlap')
  const items = LABEL_FILES.flatMap(name => {
    const bytes = readFileSync(join(labels,name))
    if (name.endsWith('.test.json') && createHash('sha256').update(bytes).digest('hex') !== check.testHashes[name]) throw new Halt('labels_changed')
    return JSON.parse(bytes.toString('utf8')) as DeliveryLabelItem[]
  })
  return {items,revision}
}

export async function execute(db:DatabaseSync, book:ReturnType<typeof meter>, revision:string, items:DeliveryLabelItem[],
  record:(name:string,data:unknown)=>void) {
  const dev = sampleDev(items), test = items.filter(x=>x.split==='test')
  if (dev.length!==plan.dev || test.length!==plan.test) throw new Halt('invalid_split')
  const prefixes = (xs:DeliveryLabelItem[]) => new Set(xs.flatMap(t=>t.originals.map((_,i)=>JSON.stringify(t.originals.slice(0,i+1))))).size
  const estimated = estimate(prefixes(dev),prefixes(test))
  const forecast = (...remaining:number[]) => {
    const {spent,held} = totals(db)
    checkFunds(spent,held+estimated.peakHold,remaining.reduce((sum,cost)=>sum+cost,0))
  }
  const {pressure} = estimated
  book.start(revision)
  record('registration',{...plan,estimated,revision,development:dev.map(x=>x.id)})
  const p = await probes(book.factory)
  book.verify()
  record('probes',p)
  for (const subset of [dev,test]) {
    forecast(subset === dev ? pressure.dev : 0,pressure.test,pressure.online)
    const result = await labelRun(subset,book.factory)
    book.verify()
    const groups = labelReport(result.rows,subset.length/6)
    record(subset[0].split,{...result,groups})
    if (subset === test && !groups.every(g=>g.pass)) return 'labels_failed'
  }
  forecast(pressure.online)
  const rows = await runSpeed(book.factory,p.forceToolChoice,book.verify)
  const report = await speedReport(rows,book.factory,db)
  book.verify()
  record('speed',report)
  return report.fallback ? 'guard_all_corrections_required' : report.pass ? 'passed' : 'speed_failed'
}

function ensurePrivate(path:string, kind:'file'|'directory') {
  const st = lstatSync(path)
  if (st.uid !== process.getuid?.() || (kind==='file' ? !st.isFile() || st.nlink!==1 : !st.isDirectory()) ||
    (st.mode & 0o777) !== (kind==='file' ? 0o600 : 0o700) || realpathSync(path)!==path) throw new Halt('unsafe_path')
}
function summary(db:DatabaseSync) {
  return { ...db.prepare('SELECT revision,state,strict,peak FROM session').get(), ...totals(db) }
}
async function main(args: string[]) {
  process.umask(0o077)
  if (args.length!==1) throw new Halt('use_plan_status_or_live')
  if (args[0]==='plan') return console.log(JSON.stringify(plan))
  if (args[0]==='--fake') {
    const { script, fixtures, scripted } = await import('../../test/d1-fixture.ts')
    const db = new DatabaseSync(':memory:')
    try {
      const book = meter(db,scripted(script),undefined,()=>Date.UTC(2026,11,18,16,30))
      const state = await execute(db,book,'synthetic',[...fixtures('dev',49),...fixtures('test',21)],()=>{})
      console.log(JSON.stringify({simulated:true,state,...plan,...totals(db)}))
      if (state!=='passed') process.exitCode = 1
    } finally { db.close() }
    return
  }
  if (args[0]==='status') {
    ensurePrivate(dir,'directory')
    ensurePrivate(path,'file')
    const db = new DatabaseSync(path,{readOnly:true})
    try { console.log(JSON.stringify(summary(db))) } finally { db.close() }
    return
  }
  if (args[0]!=='--live' || process.env.CI) throw new Halt('manual_only')
  checkWindow(Date.now())
  ensurePrivate(join(homedir(),'.config','prismagent','deepseek.env'),'file')
  if (!process.env.DEEPSEEK_API_KEY?.trim()) throw new Halt('missing_credential')
  if (existsSync(path)) throw new Halt('already_started')
  const {items,revision} = frozenData()
  mkdirSync(dir,{mode:0o700,recursive:true})
  ensurePrivate(dir,'directory')
  externalDir(dir)
  // 文件排它创建及 SQLite 单次登记同时保护。中断、未过线、缺票均不可自动重跑。
  writeFileSync(path,'',{flag:'wx',mode:0o600})
  const db = new DatabaseSync(path)
  try {
    const raw = rawDirectory(path)
    ensurePrivate(raw,'directory')
    const book = meter(db,thinking => deepSeekModel({thinking}),raw)
    let state = 'interrupted'
    try {
      state = await execute(db,book,revision,items,(name,data) => {
        writeFileSync(join(dir,name+'.json'),JSON.stringify(data,null,2),{flag:'wx',mode:0o600})
        console.log(JSON.stringify({phase:name,...summary(db)}))
      })
    } catch (e) {
      if (e instanceof Halt) state = e.message
      throw e
    } finally {
      db.prepare("UPDATE session SET state=? WHERE state='running'").run(state)
      console.log(JSON.stringify(summary(db)))
    }
    if (state!=='passed') process.exitCode = 1
  } finally { db.close() }
}

if (import.meta.main) main(process.argv.slice(2)).catch(e => {
  console.error(e instanceof Halt ? e.message : 'verification_stopped')
  process.exitCode = 1
})
