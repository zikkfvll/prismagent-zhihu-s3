import { sql, type Kysely } from 'kysely'

// Separate from the P1, memory, retrieval and decision migration histories.
const hash = 'char(64) character set ascii collate ascii_bin'
const key = hash + ' not null'
const ms = 'bigint unsigned not null'
const scope = 'owner_id varchar(64) not null, matter_id varchar(64) not null'
const scoped = 'foreign key (owner_id, matter_id) references matter(owner_id, matter_id) on delete cascade'
const run = 'run_id varchar(64) not null'
const linked = 'foreign key (run_id) references agent_run(run_id) on delete cascade'
const clock = 'cast(unix_timestamp(current_timestamp(3)) * 1000 as unsigned)'
const tables = {
  isolation_origin: `singleton tinyint primary key, seed ${key}, check (singleton=1)`,
  isolation_member: `owner_id varchar(64) primary key, invite ${key} unique,
    release_id varchar(64) not null, foreign key (owner_id) references principal(owner_id)`,
  isolation_tombstone: `target ${hash} primary key, request_hash ${key}, created_at ${ms},
    attempts int unsigned not null default 0, purged_at bigint unsigned, reviewed_at bigint unsigned,
    key pending (purged_at, reviewed_at)`,
  isolation_activity: `${scope}, active_at ${ms}, primary key (owner_id, matter_id), key expiry (active_at), ${scoped}`,
  isolation_result: `${run} primary key, finished_at ${ms}, key expiry (finished_at), ${linked}`,
  isolation_dependency: `target ${key}, ${run}, primary key (target, run_id), ${linked}`,
  isolation_trace: `trace_id ${hash} primary key, ${scope}, mode enum('chat','task') not null,
    step int unsigned not null, attempt int unsigned not null, at_ms ${ms}, key expiry (at_ms), ${scoped}`,
  isolation_bill: `anonymous_id ${hash} primary key, owner_proof ${key}, team_proof ${key},
    billing_day char(10) not null, payer enum('team','personal') not null, amount ${ms}, paid ${ms},
    state enum('settled','pending','frozen') not null, meter json, receipt_hash ${hash},
    priced_at ${ms}, key expiry (priced_at), check (paid <= amount)`,
  isolation_invoice: `reference_hash ${hash} primary key, anonymous_id ${key}, at_ms ${ms}, key expiry (at_ms)`,
}

export function isolationName(name: string) {
  if (!/^prism_p1_beta(?:_[a-z0-9_]+)?$/.test(name) || name.endsWith('_evaluation') || name.length > 53) {
    throw new Error('need_isolated_database')
  }
  return name
}

export async function up<DB>(db: Kysely<DB>) {
  const { rows: [server] } = await sql<{ name: string, version: string }>`select database() name, version() version`.execute(db)
  const name = isolationName(server.name)
  if (!/^8\.4\./.test(server.version)) throw new Error('need_mysql_84')
  const charset = sql.raw('engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin')
  for (const [table, fields] of Object.entries(tables)) {
    await sql`create table if not exists ${sql.table(table)} (${sql.raw(fields)}) ${charset}`.execute(db)
  }
  // The approved evaluation store has no JSON/free-text column or copied identity.
  await sql`create table if not exists ${sql.table(name + '_evaluation.approved_sample')} (
    sample_id char(64) primary key, target char(64) not null, at_ms bigint unsigned not null,
    outcome enum('answered','cancelled','incomplete') not null, call_count int unsigned not null,
    key by_target (target), key expiry (at_ms)
  ) ${charset}`.execute(db)
  await sql`insert into isolation_activity (owner_id,matter_id,active_at)
    select owner_id,matter_id,coalesce((select cast(unix_timestamp(max(memory_spoken_at))*1000 as unsigned)
      from matter_message v where v.owner_id=m.owner_id and v.matter_id=m.matter_id), ${sql.raw(clock)}) from matter m
    where (owner_id,matter_id) not in (select owner_id,matter_id from isolation_activity)`.execute(db)
  const { rows } = await sql<{ name: string, pk: string }>`
    select table_name name, group_concat(column_name order by ordinal_position) pk
    from information_schema.key_column_usage where table_schema=database()
      and constraint_name='PRIMARY' and table_name like 'isolation_%' group by table_name`.execute(db)
  const primary = ['singleton', 'owner_id', 'target', 'owner_id,matter_id', 'run_id', 'target,run_id',
    'trace_id', 'anonymous_id', 'reference_hash']
  if (Object.keys(tables).some((name, i) => rows.find(row => row.name === name)?.pk !== primary[i])) {
    throw new Error('invalid_isolation_schema')
  }
  return name
}
