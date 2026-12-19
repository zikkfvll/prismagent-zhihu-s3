import { sql, type Kysely } from 'kysely'

// 联网搜索来源元数据（仅存标题、链接、站名、平台、抓取时间、搜索词，不存网页正文或摘要）。
// 随 search_request 级联删除；授权版本变更（search_revoke）后由读取层按版本失效展示。
const id = 'varchar(64) not null'
const big = 'bigint unsigned not null'
const n = 'int unsigned not null'

export async function up(db: Kysely<unknown>) {
  const charset = sql.raw('engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin')
  await sql`create table if not exists search_source (
    owner_id ${sql.raw(id)},
    request_id ${sql.raw(id)},
    source_id ${sql.raw(id)},
    seq ${sql.raw(n)},
    title varchar(512) not null,
    url varchar(1024) not null,
    site varchar(255) not null,
    site_name varchar(255) null,
    provider varchar(40) not null,
    platform enum('web','zhihu') not null,
    published_at bigint unsigned null,
    fetched_at ${sql.raw(big)},
    expires_at ${sql.raw(big)},
    query varchar(200) not null,
    primary key (owner_id, request_id, source_id),
    key by_request_seq (owner_id, request_id, seq),
    foreign key (owner_id, request_id) references search_request(owner_id, request_id) on delete cascade
  ) ${charset}`.execute(db)
  await sql`create table if not exists search_answer (
    owner_id ${sql.raw(id)},
    request_id ${sql.raw(id)},
    run_id ${sql.raw(id)},
    answer_text mediumtext not null,
    cited_source_ids json not null,
    question text null,
    primary key (owner_id, request_id),
    foreign key (owner_id, request_id) references search_request(owner_id, request_id) on delete cascade
  ) ${charset}`.execute(db)
  const actual = await db.introspection.getTables()
  if (!actual.some(t => t.name === 'search_source')) throw new Error('t4b_search_sources 表结构不完整 search_source')
  if (!actual.some(t => t.name === 'search_answer')) throw new Error('t4b_search_sources 表结构不完整 search_answer')
}
