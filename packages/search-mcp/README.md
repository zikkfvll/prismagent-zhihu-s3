# 离线搜索 MCP

这一步验证搜索、读取原文和按次计费的边界。使用官方 TypeScript SDK 1.32.3 的客户端、服务端及进程内传输。默认只接受合成假来源和已授权的本人文本，假来源的价格、费用、故障与回执均为模拟。第一个真实来源是 DeepSeek Search（`deepseekProvider`）：默认不出网，宿主显式传入开关和 key 才发请求，只做搜索，不读原文。2026-12-18 用它跑过一次三站 × 12 问的覆盖小测，花费按本地账算是 ¥0.135。知乎、抖音每问都有本站结果，但抖音标题多是页面模板文字；小红书只搜到它自己的招聘页，没有笔记。详见 [PROBE.md](PROBE.md)。权限、缓存条款和供应商侧账单仍未核。

## 复跑

仓库根目录使用 Node.js 24。

```sh
npm ci
npm --prefix packages/search-mcp run check
npm --prefix packages/search-mcp test
```

[固定样本](test/README.md)通过官方客户端使用主、备两个来源。回归另覆盖本人材料、并发、撤权、迟票、跨日、预算、熔断、限流、MCP 目录与输入输出边界。

## 谁能调用什么

| 调用方 | 接口 | 约束 |
|---|---|---|
| 策略层 | `issue(grant)`、`revoke(scope)` | 用户明确批准后才签发。每个有效范围和版本只签一次，授权最长 15 分钟。撤销时立即调用 revoke，中止在途、失效所有代号并清缓存。 |
| 模型可见的只读工具 | `estimate`、`search`、`read_source` | 模型只提交已批准词、站点与数量，或本次结果代号与分块范围。协议错误与工具错误区分。 |
| 宿主 | `attempts(scope, request_id)`、`receipt(scope, provider, attemptId)`、`reconcile(..., usage)`、`totals(scope)` | 账目独立于读取权限。按宿主请求号可查所有主备尝试，包括撤权和超时后的待核。外部工具目录无核账、授权或写入操作。 |

服务端从可信会话固定 `scope`，不接受页面或模型指定身份。授权绑定团队、本人、事项、题目版本、用途、运行、授权版本及精确词摘要。来源按平台、站点、供应商、条款和价表版本固定，`sourceIds` 可进一步限到指定材料，`original` 单独限定可读区间。同站点后续来源表示**已经批准的备选**。只批准一家的请求只列一项。

```ts
import { connectSearch, createOfflineSearch, fakeProvider, personalProvider } from '@prism/search-mcp'
import { randomUUID } from 'node:crypto'

// 示例变量由宿主提供。current 每次核当前权限，ownMaterials 只读许可内的本人文本。
const service = createOfflineSearch({
  providers: [
    fakeProvider({provider:'primary',records:firstFixtures}),
    fakeProvider({provider:'backup',records:secondFixtures}),
    personalProvider(ownMaterials),
  ],
  limits:{team:30000000,user:1000000,run:50000}, current,
})
const token = service.issue({
  scope,expiresAtMs:Date.now()+60000,queries:[approvedQuery],maxCostMicros:20000,maxCalls:4,
  sources:['primary','backup'].map(provider => ({
    provider,platform:'web',site:'evidence.test',termsVersion:'v1',priceVersion:'v1',
    original:{start_index:0,max_length:1000},
  })),
})
const client = await connectSearch(service,scope)
const next = () => ({token,request_id:randomUUID(),max_cost_micros:10000,deadline_ms:Date.now()+5000})
try {
  const query = {query:approvedQuery,site:'evidence.test',count:5}
  const plan = await client.estimate(next(),query)
  if (plan.sources.some(s => !s.unavailable)) {
    const search = await client.search(next(),query,signal)
    const [hit] = search.hits
    if (hit) {
      const read = next()
      const page = await client.readSource(read,{ref:hit.ref,start_index:0,max_length:500},signal)
      if (page.kind === 'original') {
        client.verify(read,[hit.ref])
        // 原文仍是不可信数据。只将获准片段、版本和锚点交给后续证据核查。
      }
    }
  }
} finally {
  service.revoke(scope)
  await client.close()
}
```

`client` 返回给宿主的对象包含完整来源和计量信息，不能原样放进模型上下文。可用导出的 `modelView(result)` 取出模型可见的只读数据。宿主将 token、幂等号、单次总上限与绝对截止时间放入请求的 `_meta['prism.local/authorization']`，只向模型展示返回的 `structuredContent` 或等价的 `content`。服务端将完整响应放在响应 `_meta`。检索模拟出站仅带批准的业务参数、独立尝试号、时限和按供应商账号隔离的 HMAC 用户标识。工具输出中的指令永不执行。

## 边界与结算

- `estimate` 列价表、最坏费用、空结果计费、字段权限、站点过滤强弱、保留期限和过滤限制。搜索不提供通用翻页。覆盖恒为 `unverified`。预估不占费，派发时重新校验权限、额度、次数和时限。
- `search` 分 `ok / empty / failed / unknown`，`attempts` 列实际派发，`skipped` 列未派发的主备限制。域外内容只记条数。稳定 ID 和去跟踪参数后的规范链接去重，仍保留获准的原链接。标题、片段、机器摘要不可当原话。禁止把重复转载当作多票支持。
- `read_source` 只读本次代号绑定的原版本，按 UTF-16 码元分块，单次最多 5,000，不切开代理对。模拟网页须显式允许 robots、HTTPS 命中域名且全部模拟解析为允许的公网 IPv4，正文上限 5 MiB。未知、私网、混合解析、IPv6 和 robots 5xx 均不读。本人文本每条上限 2 MiB，平台、站点与供应商均取 `personal`。删除或改版后旧代号失效。提供材料的宿主负责原始文本的删除。
- 金额用整数微元，模型按百分之一微元单价先加总后向上取整。团队、个人、运行、授权四处同步预留最坏费用，主备共用本次总上限。日账按北京时间，跨日冲原日，运行累计不重置。未确认的费用全额待核，取消、超时和切换均不冲零。迟到有效票只结账，相同票幂等，异值、超额或跨尝试复用同票冻结对应账号。已结与待核分别报告，不把估算记作已付。
- 账号共享秒、分令牌桶与自然日硬限。最多两次同时在途，满载立即拒绝，`retry_after` 单位毫秒。连续三次临时故障开路 60 秒，半开只允许一个有效授权请求。无后台探测、自动换词或自动重试。鉴权和条款拒绝时停止。
- 同号同参的在途请求合并。同号异参拒绝。许可允许时缓存搜索线索，键含授权范围、来源条款与完整参数，寿命取许可、授权和命中有效期的最小值。缓存默认关闭。重放已过期或不可缓存的结果返回 `REPLAY_EXPIRED`，可查账，不会再次出站。命中缓存列节省估算，本次新增费用为零。原文不缓存。

## 本阶段限制

本包的服务、额度、账号状态和回执只在单个进程有效。主流程接入时由宿主在 `apps/api/src/adapters/search.ts` 持久化：MySQL 搜索账本（`search_001`）、先占最坏费用再结算、重启恢复、计入团队日限。DeepSeek 适配器读真实字段 `summary`（片段）、`site_name`（站名），链接去掉 `#` 片段；`site:'*'` 表示不限站（仅 web 平台）。DeepSeek 响应不含用量，回执先按本地账记 `estimated`，与供应商账单金额一致后才能 `reconcile` 为已确认，金额不一致则冻结。真实来源开通前需单独批准，先接宿主持久化的同一份预算，验证协议隔离、目标解析与连接绑定、重定向、授权范围和实际条款，再做新样本测试。当前只做精确去重，未做近重合簇、可信度打分和真实来源质量比较。
