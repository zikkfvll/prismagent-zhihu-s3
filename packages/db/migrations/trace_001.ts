import { sql } from 'kysely'
import type { Db } from '@prism/db'

// run_id 是服务端生成的 UUID；不复制主体、事项、请求号或任何对话内容。
export async function migrateTrace(db: Db) {
  await sql`create table if not exists trace_delivery (
    run_id varchar(64) not null primary key,
    finished_at bigint unsigned not null,
    first_ms int unsigned not null,
    total_ms int unsigned not null,
    kind enum('answer','permission','program') not null,
    display_hash char(64) not null,
    display_chars int unsigned not null,
    question_hash char(64),
    sources json not null,
    key expiry (finished_at),
    foreign key (run_id) references agent_run(run_id) on delete cascade
  ) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin`.execute(db)
}
