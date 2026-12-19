import { sql, type Kysely } from 'kysely'

// 联网搜索账本。单独的迁移序列，不改旧表和旧编号。
// 钱的权威记录仍在运行存档（run_attempt / attempt_hold / budget_bucket），这里记请求状态、幂等键和逐次外发，
// 用来防重复外发、重启后认领在途预留、以及对账。不存搜索词原文，也不存网页标题、链接和片段。
const id = 'varchar(64) not null'
const big = 'bigint unsigned not null'
const n = 'int unsigned not null'
const hash = 'char(64) character set ascii collate ascii_bin not null'
const tables = {
  search_request: `owner_id ${id}, request_id ${id}, matter_id ${id}, topic ${n},
    permission_run_id ${id}, grant_version ${n}, carrier_run_id varchar(64) null,
    funding enum('team','personal') not null,
    state enum('running','done','empty','cancelled','revoked','failed') not null,
    reason varchar(64) null, queries_digest ${hash}, query_count ${n},
    worst_micros ${big}, paid_micros ${big}, pending_micros ${big}, source_count ${n},
    created_at ${big}, updated_at ${big},
    primary key (owner_id, request_id),
    key by_matter (owner_id, matter_id, topic, created_at),
    key by_state (state, updated_at),
    foreign key (owner_id, matter_id) references matter(owner_id, matter_id) on delete cascade`,
  search_attempt: `owner_id ${id}, request_id ${id}, seq ${n}, provider varchar(40) not null,
    platform enum('web','zhihu') not null, query_digest ${hash}, step_no ${n},
    state enum('reserved','settled','pending','empty','failed','skipped') not null,
    held_micros ${big}, paid_micros ${big}, result_count ${n}, error varchar(40) null,
    created_at ${big}, updated_at ${big},
    primary key (owner_id, request_id, seq),
    foreign key (owner_id, request_id) references search_request(owner_id, request_id) on delete cascade`,
} as const

export async function up(db: Kysely<unknown>) {
  const charset = sql.raw('engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin')
  for (const [table, fields] of Object.entries(tables)) {
    await sql`create table if not exists ${sql.table(table)} (${sql.raw(fields)}) ${charset}`.execute(db)
  }
  const actual = await db.introspection.getTables()
  for (const name of Object.keys(tables)) {
    if (!actual.some(t => t.name === name)) throw new Error('search_001 表结构不完整 ' + name)
  }
}
