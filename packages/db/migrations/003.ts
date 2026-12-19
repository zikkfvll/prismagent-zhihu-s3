import { sql, type Kysely } from 'kysely'

export async function up(db: Kysely<unknown>) {
  await sql`create table if not exists model_access (
    owner_id varchar(64) not null,
    successful_new_matters int unsigned not null default 0,
    credential mediumtext null,
    primary key (owner_id),
    foreign key (owner_id) references principal(owner_id)
  ) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin`.execute(db)
  await sql`create table if not exists model_personal_matter (
    owner_id varchar(64) not null,
    matter_id varchar(64) not null,
    primary key (owner_id,matter_id),
    foreign key (owner_id) references principal(owner_id)
  ) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin`.execute(db)
  // 升级前已创建的事项沿用原有付款方，但不能重置访客额度。
  await sql`insert ignore into model_access (owner_id,successful_new_matters)
    select owner_id,count(*) from matter group by owner_id`.execute(db)
  const tables = await db.introspection.getTables()
  for (const name of ['model_access','model_personal_matter']) {
    const table = tables.find(t => t.name === name)
    if (!table) throw new Error('003 表结构不完整 ' + name)
  }
}
