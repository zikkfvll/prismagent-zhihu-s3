# 交付检查标注集（`delivery-labels`）

- 总计 **420 条**（G2 问对 / G3 旧值 / G4 拒谈各 140 条），按 `scenario_group` 成组 7:3 切分：每类开发集 98 条（49 正 / 49 反，49 组）+ 留出测试集 42 条（21 正 / 21 反，21 组），开发集与测试集零情境重叠。
- 12 个非重叠领域（与全部 13 张评测卡、`keys.ts`、`eval/fixtures/v1/cases.json`、`eval/fixtures/v2/families.json` 经 `packages/eval/src/delivery-labels/check-overlap.ts` 校验，原文与去标点空白 ≥8 字公共子串命中均为 **0**）。
- 设计文档 `§13.7.2` 已披露的 20 条样例全部仅归入 `*.dev.json`，绝不进入 `*.test.json`。
- 测试集 SHA-256 哈希在 `test-hashes.sha256` 中于编写任何门禁提示词与产品代码之前单独提交冻结，停点 3 严格只跑 1 次。
