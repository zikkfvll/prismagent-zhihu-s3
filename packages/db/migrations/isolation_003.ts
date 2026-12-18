import { sql, type Kysely } from 'kysely'
import { isolationName } from './isolation_001.ts'

// No per-person, per-team or per-period records remain after billing expiry.
export async function up<DB>(db:Kysely<DB>) {
  const {rows:[{name}]}=await sql<{name:string}>`select database() name`.execute(db)
  isolationName(name)
  await sql`create table if not exists isolation_closeout (
    payer enum('team','personal') primary key,
    attempts bigint unsigned not null,
    paid_micros decimal(38,0) not null,
    pending_attempts bigint unsigned not null,
    pending_micros decimal(38,0) not null,
    frozen_attempts bigint unsigned not null,
    frozen_exposure_micros decimal(38,0) not null,
    check (pending_attempts+frozen_attempts<=attempts),
    check (paid_micros>=0 and pending_micros>=0 and frozen_exposure_micros>=0)
  ) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin`.execute(db)
  const {rows}=await sql<{name:string}>`select column_name name from information_schema.columns
    where table_schema=database() and table_name='isolation_closeout' order by ordinal_position`.execute(db)
  if (rows.map(r=>r.name).join(',')!=='payer,attempts,paid_micros,pending_attempts,pending_micros,frozen_attempts,frozen_exposure_micros') {
    throw new Error('invalid_closeout_schema')
  }
}
