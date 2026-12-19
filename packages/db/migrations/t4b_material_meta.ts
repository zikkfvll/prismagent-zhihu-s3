import { sql, type Kysely } from 'kysely'

// 材料文件名等展示元数据（不存正文，随 matter 级联删除，材料物理删除时同步清理）。
const id = 'varchar(128) not null'
const n = 'int unsigned not null'

export async function up(db: Kysely<unknown>) {
  const charset = sql.raw('engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin')
  await sql`create table if not exists material_meta (
    owner_id varchar(64) not null,
    matter_id varchar(64) not null,
    topic ${sql.raw(n)},
    source_id ${sql.raw(id)},
    source_version ${sql.raw(n)},
    filename varchar(255) not null,
    primary key (owner_id, matter_id, topic, source_id, source_version),
    foreign key (owner_id, matter_id) references matter(owner_id, matter_id) on delete cascade
  ) ${charset}`.execute(db)
  const actual = await db.introspection.getTables()
  if (!actual.some(t => t.name === 'material_meta')) throw new Error('t4b_material_meta 表结构不完整 material_meta')
}
