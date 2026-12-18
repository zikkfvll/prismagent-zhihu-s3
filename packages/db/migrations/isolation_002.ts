import { sql, type Kysely } from 'kysely'
import { isolationName } from './isolation_001.ts'

// A material upload, consent change or task result need not increment the
// matter's conversational version. Use a separate deletion-scope revision.
export async function up<DB>(db:Kysely<DB>) {
  const {rows:[{name}]}=await sql<{name:string}>`select database() name`.execute(db)
  isolationName(name)
  const column=async ()=>(await sql<{type:string,nullable:string}>`select column_type type,is_nullable nullable
    from information_schema.columns where table_schema=database()
      and table_name='isolation_activity' and column_name='scope_revision'`.execute(db)).rows[0]
  if (!await column()) {
    try { await sql`alter table isolation_activity add column scope_revision bigint unsigned not null default 1`.execute(db) }
    catch (e) { if ((e as NodeJS.ErrnoException).code!=='ER_DUP_FIELDNAME') throw e }
  }
  const actual=await column()
  if (actual?.type!=='bigint unsigned' || actual.nullable!=='NO') throw new Error('invalid_scope_revision')
}
