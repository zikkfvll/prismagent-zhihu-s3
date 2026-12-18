# 第十一轮离线评测准备材料（`packages/eval/r11/`，定稿候选版）

> 状态：**离线候选草案（未冻结、未试跑、未开展用户实验、未产生任何费用）**。本目录共 19 个自包含离线文件，等待总指导亲审。

## 与历史轮次及产品构建的隔离

- 全部新增文件均位于 `packages/eval/r11/`，零改动仓库任何既有文件，保留第九、十轮原件。
- 参照基线 `3c09d3e3cf29d89bce421304fdc08349b9d7bd91`：`packages/eval/tsconfig.json` 仅含 `["src", "test"]`，`packages/eval/src/real/registration.ts` 的 `protocolDigest()` 不扫描 `packages/eval/r11/`；产品构建不引用本目录。

## 文件清单（19 个离线自包含文件）

| 路径 | 交付项 | 说明 |
|---|---|---|
| `cards/formal/drafts.json` | 交付 1 | 24 张正式候选卡双方可见草稿（不透明编号、严白名单、逐对长度平衡） |
| `cards/formal/user-scripts.json` | 交付 1 | 24 张正式候选卡模拟用户私有脚本（绝对星期锚点、延迟解锁 `availableFromTurn ∈ {1,8,10}`、固定轮打断与第 11 轮终结契约） |
| `cards/pilot/drafts.json` | 交付 1 | 2 张独立试跑卡双方可见草稿（与正式集完全隔离） |
| `cards/pilot/user-scripts.json` | 交付 1 | 2 张独立试跑卡模拟用户私有脚本 |
| `keys/formal/scoring-keys.json` | 交付 1 | 24 张正式候选卡独立评分键、题内可知后果依据、旧值四类排除与人工必核字段 |
| `keys/pilot/scoring-keys.json` | 交付 1 | 2 张独立试跑卡独立评分键与依据 |
| `docs/01_scenarios_and_scoring_design.md` | 交付 1 | 反事实提问依赖统计（14+1 / 10+1）、逐对长度事后诊断、因果时间线与单终点非中心 t 功效参考 |
| `docs/02_three_arm_comparison_protocol.md` | 交付 2 | 同步 zly 已批 D2 调用上限与方案 B（按风险分级）规则、新增 NQ「不许提问」对照臂与 `< 8` 张依赖卡停机门禁、差异白名单、同预算判定与两项次要指标 |
| `blind/cross_vendor_judge_spec.md` | 交付 3 | 安全防伪引规范化（保留 `3²`/`>`/`- 5`/`10**3**5`/`3*5元`/`A__B`/段落边界）、R10/R11 双轨对照、全出现位置否定盲核与 Pass A/B 12 行防双计 |
| `blind/sampling_and_randomization.md` | 交付 3 | 64 位小写 hex 盐与 ASCII 字节排序的 Commit-Reveal 随机化、零重合双 12 对 + 6 对包、`K≥24 & R≥1` 可执行守卫与 0700/0600 隔离 |
| `blind/human_rater_manual.md` | 交付 3 | 真人盲评操作说明与统一 15 字段锚定标准（零身份/答案泄露） |
| `blind/disagreement_adjudication_rules.md` | 交付 3 | 双层抽样复核、配对绑定精确平衡置换检验（924/20 枚举）、`κ` 退化未测规则与真人净胜差成簇 95% 区间 |
| `blind/blind_packet_template.html` | 交付 3 | 离线 CSP 匿名盲评空白模板（内嵌可机验 `validateBlindSubmission`，严核应有对数/1-12 完整轮/合法轮号/风格条件/占位符） |
| `blind/human_rating_sheet_template.csv` | 交付 3 | 真人评分表空白模板（CSV，统一 15 字段，全留空） |
| `blind/human_rating_sheet_template.json` | 交付 3 | 真人评分表空白模板（JSON，含 `expected_pairs: 12`，全 `null`） |
| `blind/key_separate/mapping_key_template.json` | 交付 3 | 独立密封映射键模板（0700 目录 / 0600 文件要求，严白名单全 `null`） |
| `protocol/preregistration_draft.md` | 交付 4 | 预登记草案（三分离检验家族、NQ 实测依赖分层与 `< 8` 张停机门禁、同步 D2 与方案 B 分角色预算公式、两项次要指标、zly 三段审批与全角色熔断） |
| `scripts/verify_r11_offline.mjs` | 交付 5 | 零依赖离线静态+行为校验脚本（基线 `stories.ts`/`keys.ts`/`pilot.ts` 全字段双口径查重、Node VM 实跑 HTML 导出正负例、时序隔离、置换与守卫单测、全套内存坏例反证） |

## 离线自查运行方法（零费用、不联网、不跑对话）

```bash
node packages/eval/r11/scripts/verify_r11_offline.mjs
```
