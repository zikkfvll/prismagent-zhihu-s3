# search-mcp 调研：别人怎么把搜索能力包装成 MCP

核对日 2026-12-18。**全程只读、¥0**：没有注册、登录、领额度，没有调用任何付费接口，没有克隆或运行别人的爬虫。星数和最近提交取自 GitHub 公开接口；价格只写官方页面写明的，查不到的一律写「未核」。人民币与美元价按原页标注，不换算。

## 0　结论

1. **「一定还有别的办法」成立，但办法在「通用联网搜索 + 站点限定」，不在平台专用爬虫。** 比设计里的博查、百炼多出至少 4 家能用的：智谱、DeepSeek、腾讯云、百度（后两家价格未核）。
2. **能合规限定站点的有 5 家**：博查 `include`、智谱 `search_domain_filter`、DeepSeek `site:`、百炼 `assigned_site_list`、百度（站点范围）。只有智谱官方页写明「搜狗引擎覆盖知乎内容」，其余没有任何一家官方写明覆盖知乎、小红书、抖音。
3. **小红书基本搜不到**：它的 robots.txt 对 `*` 和所有主流搜索引擎全站禁止，通用搜索几乎不会收录。抖音、公众号同样没有查到任何正规的「站内搜索」接口。
4. **平台专用 MCP（小红书、抖音、公众号、知乎游客接口）全部靠登录态、模拟浏览器或逆向，且都踩平台条款**，归 C 档。这些项目 3 个已停更或归档。
5. **§5.5 的四个操作方向对，但要改 7 处**（见第 5 节）。最该补的是：错误分类、单次花费上限、分页、按成功计费、站点限定的「硬/软」标记。

## 1　调研清单（共 29 项）

合规栏：**可** = 可以用；**许** = 需要书面许可；**否** = 不能用。条款链接写在栏内或第 2 节。

### 1.1　官方或大厂的搜索 MCP

| # | 项目 | 数据怎么拿 | MCP 设计要点 | 维护 | 价格（官方页） | 合规 |
|---|---|---|---|---|---|---|
| 1 | [Brave](https://github.com/brave/brave-search-mcp-server) | 官方 Search API，自有索引 | 工具 `brave_web_search/local/video/image/news/answers/place/llm_context`。`count` 1–20、`offset` ≤9；`freshness`、`result_filter`、`goggles`（自定义重排）。2.x 有输出 schema 定义；默认 STDIO，可切 HTTP；`brave_answers` 流式并发进度通知 | 1,643★；2026-12-16；MIT | [$5/千次，每月含 $5 免费额度，50 请求/秒；Answers $4/千次加 token](https://api-dashboard.search.brave.com/documentation/pricing) | **可**（官方付费 API；缓存与展示条款未核）。中文站点覆盖弱 |
| 2 | [Exa](https://github.com/exa-labs/exa-mcp-server) | 官方 API，自有索引 | 默认只开 `web_search_exa`、`web_fetch_exa`；`web_search_advanced_exa`、`agent_run` 用 URL 参数 `?tools=` 打开；`dynamicHighlights` 让多条结果共用一个文本预算 | 5,346★；2026-12-13；MIT | [搜索从 $4/千次起；正文 $1/千页/类型](https://exa.ai/pricing) | **可**。同上 |
| 3 | [Tavily](https://github.com/tavily-ai/tavily-mcp) | 官方 API | `tavily-search/extract/map/crawl`；环境变量 `DEFAULT_PARAMETERS` 给默认参数；`TAVILY_HUMAN_ID` 作为 `X-Human-Id` 头传终端用户，服务端哈希后才存 | 2,532★；2026-12-12；MIT | [免费 1,000 credits/月；按量 $0.008/credit](https://www.tavily.com/pricing) | **可** |
| 4 | [Firecrawl](https://github.com/firecrawl/firecrawl-mcp-server) | 官方 API（搜索 + 抓取 + 爬取） | 34 个工具；另有只含 12 个工具的「仅搜索」端点；每次调用可设 `max_credits`；回传 `credits_used`、`credits_pending`、`stopped:"team_quota"`；`firecrawl_credit_usage` 查账；`X-Firecrawl-Origin` 头标记调用方；出错带 `next_actions`（`human_action_required` / `retry_same_request`）；搜索反馈工具可退 1 credit，每队每日上限 100 | 8,088★；2026-12-18；MIT | [免费 1,000 credits（约 500 次搜索）；Hobby $16/月 5,000 credits（年付）](https://www.firecrawl.dev/pricing) | **可**。抓取页面的合法性由调用方负责 |
| 5 | [Jina](https://github.com/jina-ai/MCP) | 官方 API | `read_url`（带 `question` 只返回相关段落）、`search_web/arxiv/ssrn/images`；一次最多 5 个 URL 或查询并发；URL 参数 `include_tools/exclude_tools/include_tags` 在注册前裁剪工具；响应超 25k token 时截断并附 `[jina-mcp]` 说明；无密钥可用但限速更低 | 942★；2026-12-16；Apache-2.0 | 官方价格页是动态页面，**未取到** | **可**（价格未核） |
| 6 | [Perplexity Search API MCP](https://github.com/perplexityai/modelcontextprotocol) | 官方 Search API | 远程 Streamable HTTP，也可本地；可设超时、日志级别；搜索 API 可按域名、语言、日期过滤，一次最多 20 条，不收 token 费 | 2,700★；2026-12-12；MIT | [搜索 API $5/千次，成功请求才计](https://docs.perplexity.ai/guides/pricing) | **可** |
| 7 | [Kagi](https://github.com/kagisearch/kagimcp) | 官方 Kagi API | 工具 `kagi_search_fetch`、`kagi_extract`；搜索超时默认 10 秒、提取 30 秒；托管版支持 OAuth 登录；旧的 FastGPT、Summarizer 工具已移除 | 587★；2026-12-08；MIT | [API 文档](https://help.kagi.com/kagi/api/search.html)未列价格，开放状态**未核** | **可**（开放状态未核） |
| 8 | [MCP 官方 fetch](https://github.com/modelcontextprotocol/servers/tree/main/src/fetch) | 自己发 HTTP 请求，转 Markdown | 单个工具 `fetch`：`url`、`max_length`（默认 5000）、`start_index`（分块读）、`raw`。**由模型发起时默认遵守 robots.txt**（5xx 视为全禁），拒绝私网地址，响应上限 5 MiB。失败返回 `isError:true` 的文本；未知工具走协议错误 `-32602` | 92,982★（整个仓库）；2026-12-18 | 免费 | **可**：只读允许读取的页面；robots 与条款自负 |
| 9 | [SearXNG MCP](https://github.com/ihor-sokoliuk/mcp-searxng) | 自托管元搜索，转发给上游引擎 | `searxng_web_search`、`web_url_read`、`searxng_instance_info` 等；有 outputSchema 与 `structuredContent` | 1,421★；2026-12-15；MIT。[SearXNG 本体](https://github.com/searxng/searxng) 40,618★，AGPL-3.0 | 自托管无费用 | **许**：结果来自 Google、Bing 等上游，条款各不同，多人商用不建议 |
| 10 | [DeepSeek Search/Fetch API](https://api-docs.deepseek.com/zh-cn/guides/search) | 官方 API，自研引擎 | `POST /v1/tools/search`：`query` 内可写 `site:`、`-site:`、`lang:`、`after:`、`before:`；`count` 1–50；`need_content`。错误用 OpenAI 兼容格式；**官方写明重试规则**：408/429/5xx 等待重试，402 先充值，其他 4xx 不重试。没有查到官方 MCP | 文档站（无仓库） | [搜索 5 元/千次，Fetch 5 元/千次，**只有 HTTP 200 且结果非空才计费**，无结果与超时不计](https://api-docs.deepseek.com/zh-cn/quick_start/pricing) | **可**。覆盖知乎、小红书、抖音的能力**未核** |
| 11 | [Bing Search API](https://learn.microsoft.com/en-us/lifecycle/announcements/bing-search-api-retirement) | — | 已于 2025-08-11 退役，官方建议改用 Azure 里的「Grounding with Bing」，拿不到原始结果 | — | — | **否**（已下线），不作候选 |
| 12 | [Serper](https://serper.dev/) | 转售 Google 搜索结果 | 只有 REST，没有查官方 MCP | — | 首页写「2,500 次免费」；大套餐 $0.30–0.50/千次 | **许**：上游是 Google，授权关系未核，不建议 |

### 1.2　国内联网搜索 API 与 MCP（重点：能否限定知乎、小红书、抖音等站点）

| # | 项目 | 站点限定与覆盖 | 接口与 MCP 要点 | 维护 | 价格（官方页） | 合规 |
|---|---|---|---|---|---|---|
| 13 | [博查 Web Search](https://docs.bocha.cn/api-reference/web-search) + [bocha-search-mcp](https://github.com/BochaAI/bocha-search-mcp) | `include`/`exclude` 填根域或子域，**最多 100 个**，是硬过滤。没有任何页面写覆盖哪些站 | `freshness`、`summary`、`count`≤50（实际可能更少）。官方 MCP 仅两个工具（Web、AI Search；据目录页）、参数 `query/freshness/count` | MCP：187★；**最后提交 2025-04-14，已 8 个月未更新**；仓库无许可证 | [Web Search 标准包 36 元/千次，1 年；套餐 28–32 元/千次；体验包 3.6 元/千次、3 个月；免费试用 1,000 次、3 个月；AI Search 60 元/千次；QPS 扩展包 600 元/月起](https://docs.bocha.cn/pricing) | **可**。缓存、转展示条款未核 |
| 14 | [智谱 Web Search API](https://docs.bigmodel.cn/cn/guide/tools/web-search) | `search_domain_filter` 域名白名单（std、pro、sogou 引擎支持；夸克不支持）。**官方写明：搜狗引擎「覆盖腾讯生态（新闻/企鹅号）和知乎内容」**，是唯一一家有此表述的 | [`POST /paas/v4/web_search`](https://docs.bigmodel.cn/api-reference/%E5%B7%A5%E5%85%B7-api/%E7%BD%91%E7%BB%9C%E6%90%9C%E7%B4%A2.md)：`search_query` ≤70 字、`count` 1–50（搜狗只能取 10/20/30/40/50，同时设域名和时间时 `count` 失效）、`content_size`、`request_id`（调用方生成，6–64 字）、`user_id`（终端用户标识）。错误码 1701 并发超限、1702 无可用引擎、1703 无有效数据。文档提到有 Web Search API MCP Server | 文档站 | 同页：std 0.01、pro 0.03、**搜狗 0.05**、夸克 0.05 元/次 | **可**。条款、缓存、展示范围未核 |
| 15 | [阿里云百炼联网搜索](https://help.aliyun.com/zh/model-studio/web-search/) | 三种形态：① 模型的 `enable_search`，`assigned_site_list` 最多 25 站；② 独立的[联网搜索 WebSearch](https://help.aliyun.com/zh/document_detail/2862023.html) 接口；③ [千问联网检索 Agent](https://help.aliyun.com/zh/model-studio/web-search-agent-guide)，指定范围最多 100 站，但**官方写「优先从这些站取，没有再换别的站」，是软限定** | ②国内版 Lite 8 元/千次、Auto 18 元/千次，新购默认 10 QPS；③ 22 元/千次。另有 [WebSearch MCP](https://help.aliyun.com/zh/model-studio/web-search-mcp)（Streamable HTTP，用百炼通用 key） | 文档站 | ①②③ 见左；①另收模型 token。MCP「前 2,000 次免费、之后 29 元/千次」只在阿里开发者社区文章里出现，官方价页**未核**（[文章](https://developer.aliyun.com/article/1745703)） | **可**；注意②与③的限定硬度不同 |
| 16 | 百度 AI 搜索（千帆） | 据目录页描述可设站点范围与发布时间。覆盖哪些站**未核** | 有官方 MCP 地址，鉴权用 API key（来源为 [mcp.so 页](https://mcp.so/servers/ai_search)，非官方原文） | 未核 | 活动期最低 4.9 元/千次，[新京报 2026-10-30 报道](https://m.bjnews.com.cn/detail/1793359785129215.html)；**官方价页未取到** | **可**（价格、条款待核） |
| 17 | [火山引擎豆包搜索](https://www.ithome.com/0/982/610.htm) | 2026-07-28 上线，称融合「字节独家内容资源」；**是否含抖音、头条、能否限定站点：未核** | 支持 API、Skill、MCP。另有「融合信息搜索」MCP（[目录页](https://www.pingwest.com/a/316004)），要火山 AK/SK | — | 每月 500 次免费，超出按量后付费（[中国日报转载通稿](https://cn.chinadaily.com.cn/a/202607/30/WS6a6abf23a310d709c2fc0811.html)）；单价**未核** | **许**：要找销售确认抖音、头条是否可检索及展示范围 |
| 18 | [Kimi `$web_search`](https://platform.kimi.com/docs/pricing/tools) | 绑定在 Kimi 模型的工具调用里，不能单独当搜索 API；不能限站 | 触发工具调用才计费 | — | 中文页 ¥0.03/次加 token；英文页另有美元标价并提示将弃用，**页面间不一致，未能核定** | **可**，但不适合当通用来源 |
| 19 | [腾讯云联网搜索 API](https://cloud.tencent.com/document/product/845/118215) | 底层是搜狗搜索。标准版 5–20 条；「尊享版」才有 50 条、动态摘要、**指定垂域**。是否含公众号：**未核**。另有 [Tencent/WebSearchMCP](https://github.com/Tencent/WebSearchMCP)（8★，2026-04-16） | TC3 签名；标准版、尊享版 SSE 地址不同 | 同左 | **未核**（页面抓取失败） | **可**（待核价；要问公众号是否在垂域里） |
| 20 | [秘塔](https://github.com/HundunOnline/mcp-metaso) | 搜索类型 `scope`：网页、文库、学术、图片、视频、播客。不能限站 | **非官方**封装；官方开放平台文档**没有找到** | 19★；2025-08-26；MIT | **未核** | **许**：先找官方开放文档 |

### 1.3　单个平台的 MCP 与聚合器

| # | 项目 | 数据怎么拿 | MCP 设计要点 | 维护 | 合规 |
|---|---|---|---|---|---|
| 21 | [xiaohongshu-mcp](https://github.com/xpzouying/xiaohongshu-mcp) | **本机 Chrome 登录小红书**，模拟页面操作。需先扫码登录；帖子详情要 `xsec_token`（页面签名参数） | 工具：`check_login_status`、`get_login_qrcode`、`search_feeds`（`sort_by/note_type/publish_time/search_scope/location` 过滤）、`get_feed_detail`（`load_all_comments`、`limit`、`scroll_speed`）、`user_profile`，以及发布、评论、点赞、收藏。README 说明「同一账号不能在多个网页端登录」；自述「基于学习目的」 | 17,786★；2026-12-14；Apache-2.0 | **否**：登录态加自动化，见第 2 节 |
| 22 | [RedNote-MCP](https://github.com/iFurySt/RedNote-MCP) | Playwright 登录，cookie 存 `~/.mcp/rednote/cookies.json` | 搜索、读笔记 | 1,137★；**2025-05-11 后无提交** | **否**。注意：设计 §5.3 链接的 `emosamastudio/rednote-mcp` 只有 0★，建议改成上面这个主流仓库 |
| 23 | [douyin-mcp-server](https://github.com/yzfly/douyin-mcp-server) | 解析分享链接，取**无水印下载地址**，下载视频后用第三方语音识别转文字 | 获取信息、提取文案、下载 | 1,288★；**已归档**（最后提交 2026-07-02） | **否**：抖音协议禁止爬取、镜像、下载 |
| 24 | [zhihu-search](https://github.com/klarkxy/zhihu-search) | **知乎数据开放平台官方 API**，用个人 Access Secret | 默认只开 `search`、`ask`、`trending` 三个工具；`--tools` 切换档位（research、knowledge、creator 等）；额度可查；Secret 只存本机，文件上传不暴露给 MCP。是否与知乎官方有关联：**未核** | 29★；2026-12-15；许可证未声明 | **许**：单人个人用可；转供多人要知乎书面许可（设计 §5.1） |
| 25 | 知乎游客接口类：[astron-zhihu-mcp](https://pypi.org/project/astron-zhihu-mcp/)、[emilejones/zhihu-mcp](https://lobehub.com/mcp/emilejones-zhihu-mcp)、luyanhexay/zhihu-scraper-mcp | 前者调用「游客态公开接口」（非开放平台）；后两者用 Chromium 扫码登录或导入浏览器会话。第三个仓库 1★，2026-08-20 | `search_content` 等 | 均为个人项目，星数极低 | **否**：非官方接口或登录态；知乎 robots 对 `*` 全站禁止 |
| 26 | [weixin-search-mcp](https://pypi.org/project/weixin-search-mcp/)（另有 [fancyboi999 版 209★](https://github.com/fancyboi999/weixin_search_mcp)，2026-08-17） | 抓取**搜狗微信搜索**网页，把跳转链接换成微信原链，再抓正文 | `weixin_search`、`get_weixin_article_content`；作者提醒控制频率、仅供学习 | 如左 | **否**：不是官方接口，且读取正文违反微信条款 §8.2.1.6 |
| 27 | [RSSHub](https://github.com/DIYgod/RSSHub) | 路由表，每个站点一个爬取规则，自托管；各路由有的用公开 RSS，有的靠抓网页，有的要 cookie | 本身不是 MCP，没有查到官方 MCP | 47,710★；2026-12-18；AGPL-3.0 | **许**：逐条路由判断。三个目标站默认不用；有官方 RSS 的来源可单独评估 |
| 28 | [MediaCrawler](https://github.com/NanmiCoder/MediaCrawler) | 登录态抓取小红书、抖音等 | 不是 MCP | 71,903★；**已归档** | **否**（设计 §5.3 已排除） |
| 29 | [Apify MCP](https://github.com/apify/apify-mcp-server) | 平台上有第三方做的「小红书采集」等 Actor（如[这个](https://apify.com/doliz/rednote-scraper)）。MCP 本身只是转调 | `search-actors`、`fetch-actor-details`（**先看输入格式与价格**再 `call-actor`）、输出 schema 可选 | 21,385★；2026-12-17；MIT | **否**（对三站）：把抓取外包给第三方，条款风险原样转给我们。对其他有合法授权的 Actor 另议 |

## 2　合规依据（条款原文）

- **知乎**：[知乎协议](https://www.zhihu.com/plainterms)只写了转载规则（非商业转载须署名、给原链接、不得修改；标「禁止转载」的不得转载；商用须单独授权），**没有查到爬取条款**。[robots.txt](https://www.zhihu.com/robots.txt) 对 `*` 全站禁止；搜狗爬虫只开放 `/tardis/sogou/` 一个路径（说明搜狗有特殊安排，与智谱的说法一致，但这是推断）。官方 API 的[订购协议](https://developer.zhihu.com/content/order-agreement)页面是动态页，未能读到正文，沿用设计 §5.1。
- **小红书**：官方[协议页](https://www.xiaohongshu.com/protocols/service)当前打不开，条文取自 [elawcn 收录的 2025-12-08 版](https://www.elawcn.com/agreement/2026/0301/1751.html)（镜像，以官方为准）：禁止「盗链、冗余盗取、非法抓取、模拟下载」取得内容；禁止「通过非小红书开发、授权的第三方软件、插件、外挂、系统，登录或使用平台」。[robots.txt](https://www.xiaohongshu.com/robots.txt) 对 `*`、Googlebot、百度、必应、360、搜狗全站禁止（只放行个别路径）。2026-03 平台公告还禁止 AI 托管账号运营（[报道](https://global.hk01.com/即时中国/60329585/openclaw-靠龙虾发文引流量赚钱梦碎-小红书-ai营运将封禁)）。
- **抖音**：[用户协议](https://www.douyin.com/draft/douyin_agreement/douyin_agreement_user.html?id=6773906068725565448)（2026-02-20 生效）§2.4：除非书面授权，不得「爬虫、垂直搜索、镜像」；§5.3 禁止未经书面许可「爬虫抓取、模拟下载」并展示、使用抖音内容；§5.1 禁止「任何自动化程序、软件」接入抖音收集内容。robots.txt 对搜索引擎只禁少数路径，不等于允许抓取。
- **微信**：[软件许可及服务协议](https://weixin.qq.com/cgi-bin/readtemplate?lang=zh_CN&t=weixin_agreement&s=default&cc=CN) §8.2.1.6：禁止通过第三方软件「进行自动化操作，对软件及其数据进行访问、读取或控制」；§8.2.2：腾讯有权决定对谁开放数据接口。`mp.weixin.qq.com` 的 [robots.txt](https://mp.weixin.qq.com/robots.txt) 对 `*` 只放行个别路径，其余禁止。**没有查到公众号文章的公开搜索接口。**
- **个人信息**：[个人信息保护法 §45](http://www.npc.gov.cn/npc/c2/c30834/202108/t20210820_313088.html)：个人有权查阅、复制自己的个人信息，处理者应当及时提供；符合条件的，还应提供转移途径。这是「用户导出自己的数据」的法律依据。

## 3　三档可行路线

| 档 | 路线 | 能做什么 | 差什么 | 估算费用 |
|---|---|---|---|---|
| **A 现在可接，只差付费** | 博查（`include` 硬过滤） | 限定 zhihu.com 等站，返回标题、链接、摘要 | 缓存与展示条款书面核对；账号 | 36 元/千次；试用 1,000 次资格未核 |
| A | 智谱 `search_pro_sogou` | 官方写覆盖知乎；域名白名单 | 同上 | 0.05 元/次 |
| A | DeepSeek Search（`site:`） | 最便宜；只对非空结果计费，天然适合「按尝试号计费」 | 对三站的覆盖要实测 | 5 元/千次 |
| A | 阿里百炼联网搜索 WebSearch | ①②硬限定最多 25 站；③ 软限定 | 选哪种形态；官方价页核对 MCP 价 | 8 元/千次起（Lite） |
| A（待价） | 腾讯云联网搜索、百度 AI 搜索 | 搜狗/百度索引，可能含公众号、百家号 | 价格与站点能力未核，先问客服 | 未核（百度活动价 4.9 元/千次，新闻报道） |
| A（仅英文与海外资料） | Brave、Exa、Tavily、Perplexity、Jina、Kagi | 设计与计费最成熟，可当「接口范本」 | 中文站点弱；查询词出境，要用户同意 | $4–8/千次量级 |
| **B 需书面许可或商务** | 知乎开放平台官方 API | 知乎站内搜索，字段最全 | 多人展示、缓存、摘录要书面许可 | 20 元/千次 |
| B | 豆包搜索（含抖音、头条内容？） | 唯一可能正规覆盖抖音/头条的入口 | 找销售确认含不含、能否限站 | 每月 500 次免费，之后未核 |
| B | 抖音开放平台关键词视频、小红书开放平台 | 设计 §5.1 已列：只有受限的特殊权限，无通用搜索 | 品牌自有场景，不能当通用入口 | 未核 |
| B | 腾讯云尊享版「指定垂域」 | 可能覆盖公众号 | 问清垂域清单 | 未核 |
| **C 不能用** | xiaohongshu-mcp、RedNote-MCP、MediaCrawler、douyin-mcp-server、weixin-search-mcp、知乎游客接口类、Apify 上的三站采集 Actor | — | 登录态、模拟浏览器、逆向、或绕过反爬，违反上节条款；其中 MediaCrawler、douyin-mcp-server 已归档，RedNote-MCP 已 7 个月无提交 | — |
| C | SearXNG、Serper | 转发或转售 Google、Bing 的结果 | 上游授权不清，多人商用不建议 | — |
| C | Bing Search API | 已退役 | — | — |

## 4　「跑在用户自己电脑上」单独分析（只分析，不实现，由 zly 决定）

**这条路是怎么做的**：xiaohongshu-mcp 的 README 自己写「在常用浏览器和本地网络运行，无服务器 IP 风险」。用户本机起一个 MCP（stdio），用用户自己的账号，我们的服务器不碰账号。

**合规风险在哪里**

1. **合同风险不会因为「在本机」消失**。小红书、抖音、微信的条款是用户与平台之间的合同，禁止的是「第三方工具自动化登录、读取」，不管工具在哪运行。我们发布并推荐这个工具，等于教唆或协助用户违约；账号被封的后果由用户承担，但产品责任在我们。
2. **robots 与反爬**：三站对 `*` 全站禁止或限制自动化；需要 `xsec_token` 等页面签名才能读详情，本质是在配合反爬机制工作。
3. **「不是代多人搜索」也不够**：每人用自己的号，看起来不是账号池，但我们提供了批量能力，且搜到的内容（作者、评论）含他人个人信息，进入我们的流水线后，我们就是接收方和处理者，要有合法基础。
4. **架构也不顺**：我们的 Agent 跑在云端（Cloudflare 或阿里云），调不到用户本机的 MCP，必须再做一个桌面伴侣程序或浏览器扩展。这不是「小改」。

**有没有能做成合规的版本**（风险从高到低，建议只考虑后三项）

| 版本 | 做法 | 风险 | 建议 |
|---|---|---|---|
| ① 本机自动搜索 | 用户账号 + 自动化浏览器 | 高，违反三站条款 | **不做** |
| ② 用户亲手剪藏一页 | 用户在自己浏览器里打开页面，点一下扩展，把**当前页**文字送进来；不自动翻页、不搜索、不批量 | 中低。仍可能被视为读取，但是用户本人在看的内容，一次一页 | 可作为「本人链接」的增强，需律师看一眼 |
| ③ 读用户自己导出的数据 | 用户从平台的「下载个人数据」入口导出，上传文本文件；依据个保法 §45 | 低。设计 §5.2 已有这条路径 | **推荐先做**。三站的导出入口与字段仍要样本核验 |
| ④ 读用户自己发布的内容 | 同上，范围限于本人作品，版权在用户自己 | 低 | 与③合并 |
| ⑤ 官方 OAuth | 用户在平台开放平台授权，读取本人账号下的数据（抖音有此类能力） | 低，需平台审核 | 与 B 档一起问 |

**结论**：把「本机运行」从「搜索别人的内容」改成「读用户自己的数据」，才是可做的版本。

## 5　值得借鉴的接口设计，及 §5.5 该怎么改

### 5.1　借鉴点（出处见第 1 节编号）

- **只给模型少量工具**：Exa 默认 2 个、Jina 与 Exa 用 URL 参数裁剪（#2、#5）；Firecrawl 另开「仅搜索」端点（#4）。我们对模型只暴露 3 个：`search`、`read_source`、`estimate`；`receipt` 只给宿主。
- **成功才计费、无结果不计费**：DeepSeek、Perplexity（#6、#10）。意味着「空结果」是合法的免费结果，要和「失败」分开。
- **一次调用封顶**：Firecrawl `max_credits`、Apify 先看价格再运行（#4、#29）。
- **回传用量**：Firecrawl 每次回 `credits_used`；智谱与 Firecrawl 允许调用方自带 `request_id`（#4、#14）。
- **终端用户标识**：Tavily `X-Human-Id`（服务端哈希）、智谱 `user_id`（#3、#14）。我们传哈希后的不透明用户号，不传原始身份。
- **错误分两层**：协议错误（未知工具，`-32602`）与工具错误（`isError:true`，带文字说明，让模型自己读并决定）（#8）。DeepSeek 明确给出哪些码可重试（#10）。Firecrawl 用 `next_actions` 区分「要人介入」和「原样重试」（#4）。
- **分页**：Brave 用 `offset`（最多翻到第 10 页）（#1）；fetch 用 `start_index` + `max_length` 分块读长文（#8）；博查、DeepSeek、智谱都只有 `count` 没有翻页（#10、#13、#14）。**所以不要承诺通用游标**。
- **长度保护**：fetch 5 MiB 上限与私网拒绝（#8）；Jina 超过 25k token 就截断并说明截了什么（#5）。
- **结构化输出**：Brave、SearXNG 带 outputSchema 和 `structuredContent`（#1、#9）。
- **限定站点要标「硬还是软」**：百炼 Agent 的范围是优先而非限制（#15）；智谱同时设域名和时间时 `count` 失效（#14）。
- **robots 与 SSRF**：fetch 的做法可直接照搬到 `read_source`（#8）。

### 5.2　§5.5 四个操作的修改建议

| 操作 | §5.5 现状 | 建议修改 |
|---|---|---|
| `capabilities` / `estimate` | 返回字段、许可、价表版本、最坏费用 | ① 增加 `billing_basis`：`per_success`（DeepSeek）、`per_request`（博查）、`per_token_plus_call`（百炼模型形态）。② 增加 `site_filter`：`hard` / `soft` / `none`，并写明哪些引擎支持（智谱夸克不支持）。③ 增加 `pagination`：`none` / `offset(max)` / `chunk`。④ 写明 `empty_result_billed`。⑤ 「覆盖哪些站」一律标 `unverified`，不信厂商宣传 |
| `search` | 命中列表、部分失败、账单回执或待核 | ① 入参加 `max_cost_micros`（单次封顶）和宿主生成的 `request_id`（作幂等键，智谱、Firecrawl 都支持自带）。② 出参区分四种状态：`ok`、`empty`（成功但无结果，可能不计费）、`failed`、`unknown`（超时，计费待核）。③ 适配器要逐条检查命中域名是否在批准站点内，越界标 `out_of_scope`。④ 不承诺翻页；要翻页就由宿主换词再发新尝试号 |
| `read_source` | 用结果代号读，禁止传地址 | 保留。补：`start_index/max_length` 分块、`truncated` 与总长度、读前核 robots（5xx 视为全禁）、拒绝私网地址、响应上限；返回「只可看摘要」时给原因码 |
| `receipt` | 计费单位、回执号、金额、状态 | **多数供应商没有逐次回执**（只有后台用量页）。所以回执以我方本地账为准，状态固定为 `estimated` → `reconciled`，对账后才算确认。DeepSeek 与 Firecrawl 的响应里有用量，可直接填入 |

另外 3 处 §5.5 没写到：

1. **错误码表**。建议最小集合：`NO_GRANT`、`GRANT_EXPIRED`、`BUDGET_EXCEEDED`、`RATE_LIMITED`（带 `retry_after`）、`UPSTREAM_TIMEOUT`、`UPSTREAM_EMPTY`、`SITE_NOT_PERMITTED`、`ROBOTS_DISALLOW`、`UNSUPPORTED_FILTER`（Firecrawl 也有同名做法）。每个码标注「可重试 / 须换参数 / 须人介入」。
2. **调用凭据放哪**：MCP 协议没有「一次性授权」的概念。建议凭据放在请求的 `_meta` 里，由宿主在每次 `tools/call` 注入，模型看不到；远程部署时再加 HTTP 鉴权头。
3. **终端用户标识**：向供应商传哈希后的 `user_id`，便于对方处理滥用，也避免我们把原始身份交出去。

## 6　建议

**第一个接哪个真实来源：博查 Web Search。** 理由：站点限定是硬过滤且写在官方参数里；价表公开；按次计费，容易对账；不要求登录，也不抓平台。它只当「线索来源」，不代表能读原文。

**预计费用**：开发联调 ≤ 300 次，约 **¥10.8**（0.036 元/次）。如试用 1,000 次的资格成立，则为 0。上线后按 0.036 元/次。

**同时做一轮同题实验**（设计 §5.4 的三站 × 12 问，扩到四家）：博查 36 次约 ¥1.30；智谱搜狗 36 次 ¥1.80；DeepSeek 36 次最多 ¥0.18（空结果不计）；百炼联网搜索 Lite 36 次约 ¥0.29。**合计约 ¥3.6**，不含百炼若走模型形态的 token 费。实验结果决定第二家接谁；这一步等批复后才做，本次未执行。

**要 zly 决定的事**：

1. 先接博查，还是等实验结果再定。
2. 知乎官方 API 的书面许可，是否现在就发邮件去问（多人展示、缓存、摘录）。
3. 「本机运行」只做③④（读本人导出的数据），是否同意。
4. 向豆包搜索、腾讯云、百度三家问清「是否含抖音、头条、公众号，能否限站，单价多少」，是否由商务去问。

## 7　没能核实的事（不要当作结论用）

- 博查、智谱、百炼、DeepSeek 对知乎、小红书、抖音的**实际收录程度**：只有文档能查，没有实测，因为实测要注册并调用。
- 百度、腾讯云、火山豆包的官方价格页，Jina 与 Kagi 的价格，秘塔官方文档。
- 各家 API 的条款是否允许缓存、转展示、给多个终端用户使用：均未核，沿用设计 §5.2 的「默认不持久化正文」。
- 小红书官方协议页打不开，用了镜像；知乎开放平台订购协议页是动态页，未读到正文。
