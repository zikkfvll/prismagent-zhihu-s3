# 中文材料检索

本包供服务端独立调用。第九轮合并后再接入对话循环。默认每路 20 条，RRF 常数 60，每个来源最多两个不重叠区间，总计前 5 条。向量用许可集合内 float32 单位向量内积。重排默认关闭，传入 `rerank` 才开启，默认超时 300 ms。返回的 `score` 是重排前得分，重排只改变前 5 的次序。超时、异常和非法分数分别返回原顺序和 `timeout` 或 `error` 标记。

## 快速核验

从根目录使用 Node 24，执行 `ONNXRUNTIME_NODE_INSTALL=skip npm ci`。CPU 运行库随 npm 包提供，设置该变量会跳过 Linux x64 上额外的 CUDA 下载。仅在创建编码器时加载原生库。首次可执行 `node packages/retrieval/scripts/fetch-model.ts` 获取固定修订及校验过的权重，默认放在仓库外的 `~/.prismagent/models/`。已有权重时加 `--verify-only` 即可离线复核。缺少文件会跳过一项真实编码器测试，完整本地验收须提前准备模型。

```sh
npm --prefix packages/retrieval run check
npm --prefix packages/retrieval test
npm --prefix packages/eval run check
```

按项目本机约定启动 MySQL 8.4，使用 InnoDB、utf8mb4、UTC、严格模式和 `ngram_token_size=2`。通过 `P1_DB_NAME`、`P1_DB_PORT`、`P1_DB_PASSWORD` 和自定义用户所需的 `P1_DB_PUBLIC_KEY` 传参。优先在专用空测试库中验证，库名须以 `prism_p1_retrieval_` 开头并给本机 prism 账号授予该库权限。执行下列命令。

```sh
npm run migrate:p1
npm --prefix packages/retrieval run migrate
npm --prefix packages/retrieval run test:mysql
```

检索迁移单独运行，重复时检查表、约束和 ngram 索引，不向主迁移清单插入未知版本。MySQL 测试只清理自己生成的随机主体。测试包括第二个连接在重排时撤权、删除、换版、更换授权代次、切换索引，以及首次写入、重建和失效交错。

## 调用边界

```ts
import { connect } from '@prism/db'
import { mysqlRetrieval, fakeEncoder } from './packages/retrieval/src/index.ts'

const db = connect()
try {
  const api = mysqlRetrieval(db, fakeEncoder())
  const scope = { owner: 'demo-1', matter: '行程', topic: 1, purpose: '核对时间', grant: 1 }
  await api.create(scope)
  await api.put(scope, {
    kind: 'material', id: 'notice', version: 1, text: '周三开放至下午四时。',
    validFrom: 0, validTo: null, recordedAt: Date.now(),
  })
  const { hits } = await api.search(scope, '周三开放到几点？')
  if (hits.length) await api.quote(scope, hits[0], '下午四时')
  await api.invalidate(scope, 'notice', 'revoke')
} finally { await db.destroy() }
```

- 示例使用全新主体。Scope 从已认证的服务端上下文绑定，权限管理方负责写入和推进代次，禁止直接采用用户文本里的身份。主人、事项、题目版本、用途和授权代次共同约束读取。时间为 UTC Unix 毫秒，`[validFrom, validTo)`，结束为空表示无上界。撤权或删除无历史时点例外。
- `retrieval_scope` 保存当前代次、索引指针和修订号（`revision`）。`retrieval_source` 按来源版本保存原文和内容哈希（未删除前只追加）。`retrieval_head` 决定当前版本与撤权、删除状态，`retrieval_denial` 处理首次写入还未提交时的失效。
- **撤权（`revoke`）= 逻辑失效**：仅标记 `retrieval_head.revoked_at`（首次写入未提交时写 `retrieval_denial.revoked_at`）并递增 `revision`，不清除库内数据；`retrieval_source` 的原文与内容哈希、`retrieval_chunk` 的切块正文与向量仍保留，检索与引用立即可见性失效。撤权后需推进授权代次并用更高版本号才能重录。
- **删除（`delete`）= 物理清除**：在同一事务内物理删除该来源（同一 scope）全部版本的 `retrieval_source` 原文行与全部 `retrieval_chunk` 切块及向量行（包括非当前索引代次的切块），并递增 `revision`（进程内缓存据此按修订号失效）。库内仅保留不含正文、不含向量、也不含内容哈希的墓碑：`retrieval_head` 行（来源 ID、版本号、授权代次、删除时间），或首次写入尚未提交时的 `retrieval_denial` 行（来源 ID、授权代次、删除时间），以永久禁止该 ID 被复用。数据库之外的日志（如 binlog、应用日志）和备份保留策略未处理。
- 标题、列表和表格行独立保留，普通段落按句打包，目标 128–256 个 Unicode 字符。能容纳时仅重叠上一整句，超过 32 字不截半句。长句或超大单元格按 256 个码点拆分，不拆代理对。UTF-16 偏移左闭右开，保留行号、段落和单元格区间。搜索副本可加标题与表头，`quote` 在新读的不可变原文上复核哈希、唯一匹配和可见区间，歧义含重叠匹配。支持 Markdown 常用结构，复杂嵌套表、PDF 物理页和 OCR 需上游先提供文本与锚点。
- 持久检索使用 **MySQL ngram 全文相关度**。双字 BM25 用于临时索引、可选记忆排序器和旧题复算。MySQL 的全文统计量基于整张索引，过滤条件约束可返回的行，同库其他行仍可能影响分数。单字检索可走向量。重排前先取权威原文，输出前再独立读 MySQL，禁止复用事务的旧快照。最后一次权威读取是本次核验的时间点，后续展示或引用需重新调用 `quote`，不要缓存旧结果当许可。
- `rebuild(scope, nextEncoder, chunkVersion)` 分别记录分块与向量版本。分批写新索引，来源变化或授权变化时条件更新失败并丢弃候选代，成功则一次换指针。切换后需传对应的 encoder。`rotateGrant(scope, newGrant)` 让上一代整批不可见。MySQL 是唯一持久真源，换机无需迁移向量服务。
- 知乎与网页结果只用 `withTemporaryIndex(scope, encoder, currentScope, async index => { … })`。传入 `kind: 'zhihu' | 'web'`，回调离开即清空，失效用 `index.invalidate(id)` 或令实时授权函数返回 null。该接口不接数据库。持久入口运行时拒绝这两种类型。网页摘要只能作线索，授权取得的原文再核对。

## 过滤与压缩的开关

默认不建缓存。第四个参数可为指定范围启用进程内缓存。个人几千块先用精确向量，是否常驻缓存取决于数据库读回成本和可用内存。各方法的延迟、召回、失效检查和完整复现实验见[过滤检索实测](filtered-ann.md)。

```ts
// db、encoder 和 scope 由服务端提供。clock 取毫秒，范围来自可信的授权上下文。
const fast = mysqlRetrieval(db, encoder, Date.now, {
  strategy: 'auto', format: 'float32', eligibility: 'rows',
  M: 12, efConstruction: 80, efSearch: 160, seed: 12160091, refreshMs: 300_000,
})
await fast.rebuildCache(scope)                  // 可选的预热，仅覆盖这个范围
const result = await fast.search(scope, '开放到几点？')
await fast.settleCache()                        // 需要检查后台刷新状态或关闭数据库时使用
```

- 传入 `{ strategy: 'exact' }` 可缓存完整向量，不建图。`post` 放大窗口后过滤，`pre` 在允许子图内查找，小集合退回精确扫描。`graph` 允许两跳穿过不合格节点，`auto` 按校准策略自动切换。传入 `policy` 可显式替换规则。直接使用底层 `AnnIndex` 时调用方须提供最新允许列表，不能把它当作权限接口。
- 传入 `{ strategy: 'exact', format: 'int8', factor: 4 }` 或 `{ strategy: 'exact', format: 'binary', factor: 16 }` 可扫描压缩矩阵，按向量一路的 20 个名额放大候选，在 MySQL 读回原向量做 float32 精排。此处的 `exact` 表示扫描全部获准的压缩向量，最终排名仍可能有损。默认 `float32` 不做量化。这里的精排和可选的文本重排器是两个步骤。
- 缓存默认使用 `eligibility: 'rows'`，每次从 MySQL 读取当前许可 ID。仅当所有写入方在同一事务内递增 `retrieval_scope.revision` 时，才可显式传 `'revision'`。编码完成后重查范围与修订号，相同修订按有效期过滤。修订变化、时间回拨或有新材料开始有效时恢复逐行查询。绕过写入约定可能挤占名额，最终回读仍会拦截已失效内容。
- 每个实例只保留一个范围。首次查询立即走数据库并发起后台重建，后续读在刷新间隔到期后触发重建。多个自动请求合并为一个任务，不注册常驻定时器。可主动执行 `rebuildCache`。旧索引未命中新增合法 ID 时回退 MySQL 精确扫描。重建冲突不会覆盖旧缓存。`settleCache` 返回 `idle`、`ready`、`conflict` 或 `failed`。

## 手动 CPU 模型

原模型 [BAAI/bge-small-zh-v1.5](https://huggingface.co/BAAI/bge-small-zh-v1.5) 与 [BAAI/bge-reranker-base](https://huggingface.co/BAAI/bge-reranker-base) 的上游模型卡均标注 MIT。以下为 2026-12-16 核对的 Xenova 转换件。两个固定修订的 Hugging Face 元数据列明对应量化基础模型，未单列转换件许可证。这里只做本地实验，不随包分发权重、分词器或向量库。未来分发前应复核所需声明。

| 文件 | 固定修订 | SHA-256 |
|---|---|---|
| [编码器 ONNX](https://huggingface.co/Xenova/bge-small-zh-v1.5/tree/75c43b069aac4d136ba6bc1122f995fedcfd2781) | `75c43b069aac4d136ba6bc1122f995fedcfd2781` | `15b717c382bcb518ba457b93ea6850ede7f4f1cd8937454aa06972366cd19bcc` |
| 编码器 tokenizer.json | 同上 | `48cea5d44424912a6fd1ea647bf4fe50b55ab8b1e5879c3275f80e339e8fae26` |
| [重排器 ONNX](https://huggingface.co/Xenova/bge-reranker-base/tree/280bcc27a84e0b898c251e06fddb25171bd9b101) | `280bcc27a84e0b898c251e06fddb25171bd9b101` | `dd98f3e67837d23210a6b7550c08cced4f61845b940ac45be3565840a10f3244` |
| 重排器 tokenizer.json | 同上 | `48564c5c7d3fa64d85d95e65414a542385f88b0f128fd8d4163fd7a57f2be05c` |

手动执行时首次按固定修订下载 `onnx/model_quantized.onnx`、`tokenizer.json` 到仓库外的 `PRISM_RETRIEVAL_CACHE/<名称>/<修订>/`，默认根为用户缓存目录下的 `.cache/prism-retrieval`。校验后原子改名，已有文件不匹配时报错。设 `PRISM_RETRIEVAL_OFFLINE=1` 强制只读缓存。Python 3.11 的依赖见 `manual/requirements.txt`，可用 `PYTHON` 指定解释器。CPU 两个算子内线程，一个算子间线程，最大 512 tokens。材料不加前缀，查询加“为这个句子生成表示以用于检索相关文章：”。取第一个位置做 L2 归一化，512 维小端 float32 存 BLOB。重排按问句与原文片段的 logit 降序。超时后忽略迟到结果，正在执行的本地推理可能稍后才结束。

```sh
python -m pip install -r packages/retrieval/manual/requirements.txt
python packages/retrieval/manual/onnx_cpu.py encoder --verify-only
python packages/retrieval/manual/onnx_cpu.py reranker --verify-only
node packages/eval/src/retrieval/replay.ts --local-onnx
```

最后一条从技术文档附录重构旧题。留出集改用专门的空库 `prism_p1_retrieval_quality` 或带后缀的同名测试库，先由管理员创建空库并配置 `P1_DB_NAME`。只执行一次 setup，后四条分别在新进程执行，结果为 JSON。计分定义见[冻结说明](../eval/src/retrieval/holdout.md)，实测见[质量报告](quality.md)。

```sh
node packages/eval/src/retrieval/quality.ts setup --local-onnx
node packages/eval/src/retrieval/quality.ts keyword --local-onnx
node packages/eval/src/retrieval/quality.ts vector --local-onnx
node packages/eval/src/retrieval/quality.ts rrf --local-onnx
node packages/eval/src/retrieval/quality.ts rerank --local-onnx
```
