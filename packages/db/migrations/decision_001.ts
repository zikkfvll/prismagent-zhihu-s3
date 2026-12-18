import { sql } from 'kysely'
import type { Db } from '../src/index.ts'

const id = 'varchar(64) not null'
const n = 'int unsigned not null' as const
const payload = 'mediumtext not null'
const base = {owner_id:id,matter_id:id,topic:n} as const
const scope = 'owner_id, matter_id, topic'
const schema = {
  decision_state:{fields:{...base,payload},key:scope,indexes:[]},
  decision_version:{
    fields:{...base,version_id:id,series_no:n,payload,blocked:n},key:scope+', version_id',
    indexes:['unique key series ('+scope+', series_no)','check(blocked in (0,1))'],
  },
  decision_receipt:{
    fields:{...base,request_id:id,command_hash:'char(64) not null',payload},key:'owner_id, request_id',
    indexes:['foreign key (owner_id,request_id) references request_receipt(owner_id,request_id)'],
  },
  decision_reference:{
    fields:{...base,reference_id:id,source_matter_id:id,source_topic:n,version_id:id,condition_id:id,used:n,active:n},
    key:scope+', reference_id',
    indexes:[
      'foreign key (owner_id,source_matter_id,source_topic,version_id) references decision_version('+scope+',version_id)',
      'check(used in (0,1) and active in (0,1))',
    ],
  },
} as const

type Row<T> = { [K in keyof T]: T[K] extends 'int unsigned not null' ? number : string }
export type DecisionTables = { [K in keyof typeof schema]: Row<(typeof schema)[K]['fields']> }

// 扩展仅在启用决策包的独立库执行，旧版迁移表和编号不受影响。
export async function migrateDecision(db:Db) {
  for (const [name,{fields,key,indexes}] of Object.entries(schema)) {
    const columns = Object.entries(fields).map(([k,def]) => sql`${sql.id(k)} ${sql.raw(def)}`)
    const keys = ['primary key ('+key+')','foreign key (owner_id,matter_id) references matter(owner_id,matter_id)',...indexes]
    await sql`create table if not exists ${sql.table(name)} (${sql.join([...columns,...keys.map(x => sql.raw(x))])})
      engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin`.execute(db)
  }
  const actual = await db.introspection.getTables()
  const {rows} = await sql<{tbl:string,cols:string}>`select TABLE_NAME as tbl,group_concat(COLUMN_NAME order by SEQ_IN_INDEX separator ', ') as cols
    from information_schema.STATISTICS where TABLE_SCHEMA = database() and INDEX_NAME='PRIMARY' group by TABLE_NAME`.execute(db)
  for (const [name,{fields,key}] of Object.entries(schema)) {
    const table = actual.find(t => t.name === name)
    if (!table || !Object.keys(fields).every(k => table.columns.some(c => c.name === k && !c.isNullable)) ||
      !rows.some(r => r.tbl === name && r.cols === key)) throw new Error('decision_001 表结构不完整 '+name)
  }
}
