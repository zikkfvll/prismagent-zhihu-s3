# @prism/verify：主张与证据核查（基础档）

本包实现规划 `docx/重构/设计/技术深度规划.md` §6.2④、§9.5 第 6 行与附录二 E（P26、P27）定义的基础档主张核查器。本包独立运行，不接入对话循环、不改写正文、不阻断交付，只给每条主张返回结论、原因码以及主张和原话中的字符偏移区间，由上层决定展示方式。

## 1. 接口约定

输入可直接承接交付层结构：

- 主张列表：`Claim[]`，每条为 `{ id, text, cites: [{ ref, quote }] }`（可选附带 `sourceId`、`version`）。
- 证据快照：`EvidenceSnapshot`，形如 `ref -> { sourceId, version, text }`（支持普通对象或 `Map`，可选附带 `currentVersion` 或 `options.currentVersions`）。

输出为 `ClaimVerdict[]`：

- `verdict`：`supported` | `contradicted` | `insufficient` | `non_factual`
- `reason` / `reasons`：具体原因码（如 `verified_supported`、`personal_preference`、`stale_version`、`quote_not_found`、`quote_ambiguous`、`number_mismatch`、`unit_mismatch`、`comparator_mismatch`、`time_mismatch`、`scope_weakened`、`polarity_mismatch`、`unanchored_claim` 等）
- `claimSpan`：主张文本中的 UTF-16 左闭右开区间 `{ start, end, text }`
- `evidenceSpan`：证据原文中的 UTF-16 左闭右开区间 `{ ref, sourceId, version, start, end, text }`

核心原则：**拿不准时一律判为 `insufficient`，绝不默认放行为 `supported`。**

## 2. 第一版程序检查项

1. **来源与版本**：校验引用代号存在且指向快照中的当前版本，并复用 `@prism/tools/registry` 的 `locateQuote` 校验原话唯一逐字命中。
2. **数字、单位与比较方向**：校验主张与原话（含原话前后相邻一句）中的数值、单位及比较方向（如至少/最多、不少于/不超过、高于/低于、以上/以下等）。
3. **时间与范围限定**：校验日期、星期、时段、周期及限定词（如仅、只、首、前、截至、起），防止主张丢掉或放宽适用范围。
4. **否定极性**：校验肯定与否定一致，覆盖不、没、无、未、非、禁止、不能、无需等通用中文否定与豁免表达。
5. **个人偏好识别**：识别第一人称主观偏好（如我喜欢、我更看重、我偏爱等），标记为 `non_factual`，不作为事实错误。

所有规则均为通用中文语言规则，不写入任何题目、卡片或样本特定词。

## 3. 标注集与冻结记录

- 共 30 份中文合成材料，每份 4 条事实主张（被支持、被反驳、缺证据、原话存在但语境不对各 1 条），合计 120 条；另设 20 条本人偏好主张单独计分。
- 按材料整组切分：开发集 `data/dev.json`（18 份材料 / 72 条事实主张 + 12 条偏好），测试集 `data/test.json`（12 份材料 / 48 条事实主张 + 8 条偏好）。
- 测试集与 `data/SHA256.txt` 已在实现检查代码之前单独提交冻结，冻结后不再修改，也不针对测试集调参或改规则。
- 扰动集：对开发集与测试集里每条被支持主张，用程序各生成 4 种扰动（改数字、改方向、改时间、加或去否定），每种扰动均应判为非 `supported`。

## 4. 事先登记目标（运行测试集前锁定）

在实现检查代码与运行测试集之前，预先登记以下测试集目标：

1. **错放率显著低于基线**：基线为「只核原话存在」（原话存在即判 `supported`）；完整版相对基线的错放率（被反驳、缺证据或语境不对的主张被判为 `supported` 的比例）按材料配对重抽样（2,000 次）的 95% 区间上界低于 0（即显著下降）。
2. **误拦率 ≤ 15%**：被支持主张被判为非 `supported` 的比例不高于 15%。
3. **扰动检出率 ≥ 85%**：改数字、改方向、改时间、加或去否定四种扰动各自的检出率均不低于 85%。
4. **单列局限类别**：「原话存在但语境不对」一类单独统计错放率与检出率；预期程序规则难以完全覆盖实体归属互换、顺序反转与隐含语境冲突，需要进阶档独立模型盲审补充。

若测试集结果未达上述任一目标，均如实记录，不修改测试集，也不针对测试集回调规则。

## 5. 复现协议

以下记录 `d78c16f7` 的运行方法。正式评分已完成，不用此留出集验收后续修复。从仓库根目录用 Node 24 执行。CI 只跑类型检查、单测与冻结完整性验证。

```sh
npm ci
npm --prefix packages/verify run check
npm --prefix packages/verify test
npm --prefix packages/verify run overlap
npm --silent --prefix packages/verify run eval
```

测试前按以下约定锁定评测脚本。开发集先跑作预热，测试集各臂每条只运行一次，轮换调用顺序。核查器拿到的只有统一占位编号、主张、引句和当前材料的快照。原始测试文件与冻结摘要都须匹配 `2bd0b9e8`，扰动结果也须与 `21d51b2e` 的生成结果匹配。输出只含计数、诊断编号、原因码及耗时，不输出原文。

- 正式基线按第 4 节，只要有引用且所有非空引句在指定原文中逐字存在就放行。另报已有的 `baseline: true`，它还要求每条引句唯一。两者都不检查版本。三组消融分别只关数字与方向、时间与范围、否定与豁免，其他选项同完整版。
- 原始事实主张按材料成组，每份 1 条应放、3 条应拦。错放与误拦分别以应拦、应放条数为分母。偏好单列，四种扰动各自取非 `supported` 比例。引用覆盖按事实主张中通过本臂引句和来源前置检查的比例计，包含随后被语义规则拦截的主张。每条耗时只统计原始事实主张的一次本地同步调用，单位毫秒。
- 同一组 2,000 次材料有放回抽样覆盖各臂、指标和差值。种子 121806，沿用 `packages/eval/src/statistics.ts` 的线性同余法和分位数线性插值。每次抽满原材料数，先汇总分子分母再作比，配对差为完整版减对应对照，零分母记未测。区间取 2.5% 和 97.5% 分位数。预登记阈值按第 4 节核对，未达标也输出完整结果。
- 默认只核对当前分支可见的中文 8 字重叠，缺少的外部分支单列 `absent_in_tree`。若要覆盖其他分支，令 `VERIFY_PEERS_ROOT` 指向仓库外的只读目录，按原路径放置 `6a29342c` 的 `packages/eval/r11`、`b2d2a45e` 的 `packages/eval/src/memory/corpus/holdout-v2.json` 和 `8276e4ea` 的 `packages/eval/fixtures/delivery-labels`。指定该目录后，缺任一目标都会使检查失败。

## 6. 交付端口

`src/index.ts` 导出 `ClaimChecker` 与异步函数 `claimChecker`。由上游先分离事实与偏好，每次只传一条主张所在的 `segment: { text, cites: string[] }`、获准的 `evidences: { ref, sourceId, version, currentVersion?, text, quote? }[]` 和 `signal`。文本是已授权的原文片段，省略 `quote` 时使用整个片段。上游须在调用前复验来源权限、真实当前版本和原话定位，输出前再次查撤权。核查器没有读取权威库、写账或外发的能力。

端口只返回 `verdict` 和可选的正文 `flaggedSpans`，其中 `non_factual` 映射到 `preference`。空白、重复引用、证据重号、无效版本或显式版本不一致返回 `insufficient`。已取消请求直接抛出取消原因。偏好识别优先执行，混合句可能把后半句事实也当成偏好，不能据此将整段交付认定为事实已核实。

[查看评测版结果、失败例、进阶档盲审设计和后续数字修复](RESULTS.md)。原留出成绩只对应 `d78c16f7`，当前版本尚未另做留出验证。
