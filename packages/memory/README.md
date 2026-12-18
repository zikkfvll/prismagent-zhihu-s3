# 时间记忆与更正

**评测显示偏好先验目前不优于文本记事，接入对话循环时默认关闭。**

本包提供服务端存储、规则和可选的排序器。当前对话循环不会调用它。Node 24、MySQL 8.4 和根目录的锁定依赖与 P1 保持一致。下面的命令从仓库根目录运行，数据库测试请使用独立开发库。

```sh
ONNXRUNTIME_NODE_INSTALL=skip npm ci
npm --prefix packages/memory run check
npm --prefix packages/memory test
npm run db:p1
npm --prefix packages/memory run migrate
npm --prefix packages/memory run test:mysql
```

P1 的迁移表只登记到 002。本包的 migrate 先运行 P1 迁移，再运行可重试的 `memory_message_time`、`memory_001` 和 `memory_002`，不向旧迁移表插入新序号。只运行 `npm run migrate:p1` 不会建立记忆表。空库和升级都按上面顺序操作。测试只使用假模型。API 测试和记忆的账本测试共用 `@prism/api/testing/store-contract`，A 的存储合同暂留在原包。修改合同时应核对这两份代码。

消息说出时间取服务端写入该版本的时间。MySQL 迁移先为历史消息保留 NULL，再为后续插入设置 UTC 毫秒时间。列 `matter_message.memory_spoken_at` 设为 INVISIBLE，编辑消息时复制旧行的 `SELECT *` 不会带走旧时间。旧消息如果没有可靠时间，需本人明确起点才能保存，既不拿迁移时间也不拿摘录时间补齐。

## 服务端边界

1. 使用已验证的会话和本次使用标识装配 `mysqlMemory(db, session, binding, invalidate)`。绑定含事项、题目版本、领域和用途。每次事务都重新核对访客、主体和题目。服务器给出本次唯一的 turn，可选 term 来自本人确认的校历。真实会话不能使用 testing 的时钟或 seed。
2. 用户命令调用 `context()` 取当前代次，明确授权后才调用 `grant(expectedConsentVersion, rights)`。摘录和引用绑定 turn，长期保存、允许推荐与跨域学习各占一位。五权默认全关。本版本即使收到跨域允许也没有跨域读取路径。不同用途和领域各有独立分区。
3. `select(messageIds)` 在当前服务对象中冻结可用短代号。保存时再查本人原始消息的最新版本，按 UTF-16 计算唯一精确命中的起止偏移。返回的选择票据不可在另一实例使用。当前 #8 事项消息表只写本人原话。未来若存入其他角色，来源适配器必须同步按角色过滤。
4. `add(selection, mark)` 接受本人显式标记和规则。显式标记须把 value 逐字定位到 quote。明确日期按 UTC 零点处理，缺起点时取该版消息的说出时刻。没有截止日仍可查、可引用、可检测冲突，结果带 `validity: 'uncertain'` 和 `endUncertain: true`。只有明确写 `until: 'open'` 才表示长期有效。
5. `confirmCorrection(selection, mark, oldIds)` 只在本人选定旧项后调用。重复和证据不足为 NOOP，新时段为 ADD。未决冲突并存，返回 conflicts，使用者不得把冲突结果直接当作唯一条件。UPDATE 关闭旧行的系统时间，再写入有效期差集及更正段。旧行保留原有效期，因而能重放更正前判断。例子见 `test/time.test.ts`。
6. 查询 `visible({validAt, knownAt, use})` 中 validAt 判断事情当时是否成立，knownAt 判断那时系统知道什么。两个区间均左闭右开。权限与删除始终按现在检查。跨事项需要显式 shared、来源允许推荐及目标事项相应权限。`search` 只向注入的排序器传可用字段，事务外等待，并在返回前重验。只接受可见 ID，最多返回三条。关键词排序器只在 testing 中。
7. `record(expected, input, previous?)` 按档案编号和前一修订号追加。必须有可用事实或本人当前题目的账本修订，实际引用的 ledger_revision 按事项和题目校验。选项与问题由可信的确认处理器提供，服务不从原话推测选择或回访。`replay(ref, knownAt?)` 按当时证据版本复盘。未选为 choice 为空，未回访为 visitedAt 为空，回访不满意单独记录 unsatisfied。

## 显式启用排序器

[新留出集评测](../eval/src/memory/vector-results.md)显示，RRF 相对原关键词提高召回，但对比仅用 BM25 没有增量，且更容易在应拒答时返回无关原话。默认关闭向量，偏好先验也继续关闭。测试中的 `keyword` 仅作旧基线。

实验时，先按[模型校验说明](../retrieval/README.md)准备本地文件，调用 `onnxEncoder({ threads: 2 })`，再把 `createMemoryRanker(handle.encoder, { mode: 'rrf' })` 返回的 `rank` 传给 `search`。可选 `lexical` 仅运行双字 BM25，`vector` 仅运行内积。RRF 每路取前 20，按 `1 / (60 + 排名)` 求和。检索命中仍需复核其语义是否切题。

每个授权分区使用独立排序器。默认内存缓存上限为 4,096 条，键核对事实 ID、内容摘要和编码器版本。必须把 `invalidate` 接入已有的失效事件处理器，并保留其他下游的失效处理。更正、撤权和删除时清掉对应缓存，事件到达后不回填在途旧结果。退出时调用 `clear()` 和 `await handle.close()`。横向扩容时，宿主需把失效事件送到所有保存副本的进程。

## 时间限定与补充

时间限定和槽位分别解析。本人标记的任意槽位都能使用相同的时间规则。无标记时支持“我的某项选某值”“我喜欢某值”“只有某值能做某事”等可拆分的句式。原句和 UTF-16 偏移保留原样。

- “本学期”使用已确认的校历。没有校历时从来源消息时间起算，终点待确认。“从 5 月起”从当月首日生效。没有年份时先尝试校历中的唯一对应月份，再使用该消息的 UTC 年份。日期冲突或无法解析时请本人明确。
- “到某月为止”包含整个月，“到某日为止”包含当天。存储时转成下月首日或次日的排他上界。显式 ISO `until` 本身就是排他上界。原句与显式标记都有限定时取交集。
- “某值也行”“某值也可以”必须通过 `confirmCorrection` 选定一条仍可引用的肯定原话。沿用它的对象、槽位和单位，合并去重后仅更新相交时段。重复、否定基句、跨槽位和没有交集的补充均为 NOOP。补充沿用原件的删除依赖及共享限制。

例如“本学期交稿格式选 PDF”加上“从 5 月起，Markdown 也可以，到 5 月 31 日为止”，只有 5 月能选两种格式。又如“到六月为止，我坐高铁”加上“从五月起，轮渡也行”，两种交通工具只在 5、6 月共同适用。见 `test/generic-rules.test.ts` 和 `test/undated.test.ts`。

## 撤权、删除与恢复

授权代次按本人、领域、用途递增，当前事项的任何撤权还会提高该事项旧内容的读取门槛。采取保守策略，重新授权不会自动恢复旧记录。其他事项原有独立权限仍在，旧写入票据一律重取。发给模型的上下文不应包含服务对象、用户命令和运维端口。

`deleteFact(expected, id, range)` 中 original 删除本记忆分区的授权片段和同版本重叠摘录，copies 清除关联档案并收回跨事项使用，保留原事项的本地原件，all 覆盖同一消息版本的全部摘录。分段、依赖原件的补充与关联档案会沿依赖清除。为防止把删掉的原句从复盘文本找回来，有关联的整个档案只保留编号与修订号并显示“依据已删除，无法复算”。`deleteDecision` 只删除指定档案。原始 #8 业务消息、其他独立分区及已下载导出不属本存储，账号级清理需宿主逐个分区执行。

依赖原句的补充取两份共享许可的交集。例如先删除“只有周末”的跨事项副本，再确认“周三也行”，原事项仍然能看到“周末、周三”。其他事项不能从新补充读回原条件，即使单独勾选了共享补充句。

撤权、更正或删除与失效事件同事务提交。提交后才调用外部钩子，事件只含标识和版本。接收端按 eventId 去重，处理摘要、向量、缓存、先验和待运行任务。没有接收端或遇到故障时，事件保留在 memory_outbox，重试调用 `flush()`。本包不实现 B 的索引清理器。系统接入后宿主需在发布结果前复验权限与来源。

`src/maintenance.ts` 是隔离运维入口。备份内容和最新控制清单分开保存，恢复时先从独立可信位置取最新 manifest，再在一个事务内应用清单、提高代次并换入内容。缺清单、分区错误、低于本地已知版本时拒绝恢复。不能把旧库连同它自己当时的清单一起当作最新授权。离线保管、签名与灾备编排归宿主负责。

MySQL 逐行存储事实、档案、来源反向边、删除清单和失效事件。为复用同一套规则，目前每次在主体锁内读取一个本人领域用途分区，只写入变化行。大量长期记录的吞吐量和分区分页尚未验证。

## 经本人确认的同域先验

在服务端 binding.preference 中传稳定属性名 dimensions、可选相关属性组 correlated、当前已知条件 conditions 和对应明确概率 confirmedProbabilities。建议先看 `test/preference-fixture.ts`。以下操作均来自本人命令。

1. 只有共享且仍允许推荐的决策与原话可参与更新。调用 `proposePreference(consentVersion, decisionRef, tradeoff)`，另需 learn 为真和明确的权衡或回访确认。只确认选择、拒答、停留、点选、沉默和第三方内容都无法自动更新。首次可以额外提供本人在本域明确的共同倾向 personal，缺失时取对称中心。声明与选择不符时可提示“这次是例外，还是以后都要改？”。
2. 每份档案修订按决定、修订和来源版本去重。每个维度映射仅保留一张待审卡，先处置已有卡片再提另一项。`pendingPreference()` 返回前后权重、证据、领域、用途、授权代次和依据版本。确认时调用 `confirmPreference(consentVersion, card.id, 'approve')`，跳过用 'skip'。只有前者递增 priorVersion。回访须有实际回访时间和结果。修订会替代该决定的旧观测，避免同一次理由多次计票。
3. 两属性时给定本人倾向 g 和强度 κ=12。n 次观测中有 s 份支持，得到 Beta(κg+s, κ(1−g)+n−s)。多维使用同一归一化向量上的 Dirichlet 更新，每一维的边缘为 Beta。相关组内先按组内属性数分摊，只有一份总质量。这是显式组的近似，不能自动发现未知相关性。区间为每维 95% 等尾可信区间。权衡得分允许非负小数。
4. 更正、删除、撤权会在同一事务撤下受影响的先验和候选。受影响的观测及后续累计点同时停用。下次打开待审卡时，从最近仍与观测前缀摘要一致的可信批准点重放。没有剩余获准证据就不发卡。恢复备份只保留批准序号，不恢复衍生权重和未确认卡。
5. `readDecisionPrior(owner, matterVersion, domain, purpose, asOf, consentVersion)` 返回 priorVersion、modelVersion、archiveRevisions、approvedAt、weights、uncertainty、factPriors、fallbackReason。owner 和所有版本仅供复核。读取前检查当前权限与时效，未批准、过期、撤下、超出标准差门槛或维度不符时回退。当前明确的 currentWeights 优先。缺少维度映射则交由调用方设默认值。本轮不连接 agent-core。

**通勤权重只回答用户多看重通勤。** 公司允许远程办公的概率由独立条件证据决定。当前已知事实优先、本人针对同一条件明示的获准概率次之，其余未知项保持 0.5。跨领域默认关闭。第五轮的共享网格只保留为[离线对照](../eval/src/memory/README.md)。
