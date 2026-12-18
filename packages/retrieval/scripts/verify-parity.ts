import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { localEncoder } from '../manual/local.ts'
import { BGE_QUERY_PREFIX, defaultModelDir, dot, onnxEncoder } from '../src/index.ts'

export const PARITY_SENTENCES: readonly string[] = [
  '我应该选离家近的实习还是有导师的远程项目？',
  '本地实习通勤只需二十分钟，每周到岗三天。',
  '远程项目有专职导师每周答疑，但要求周末参加讨论。',
  '期末考试前需要两周复习，不想增加通勤负担。',
  '我的汇报语言选英语。',
  '关于汇报语言的事，请在工作日联系我。',
  '所有涉及汇报语言的条目请用蓝色标记。',
  '核对汇报语言时从南侧入口进。',
  '我的出行日期选周三。',
  '我的出行日期不能选周五。',
  '从 5 月起，Markdown 也可以，到 5 月 31 日为止。',
  '本学期只有周末能到岗，节假日另行安排。',
  '我的报销方式选公务卡，不接受现金垫付。',
  '涉及报销方式变更时先找财务主管审批。',
  '每次确认会议纪要时同步抄送项目秘书。',
  '会议室选兰亭厅，不要选松涛厅！',
  '2029-05-01 至 2029-08-01 期间有效（含首日，不含末日）。',
  '价格上限：¥3,500.50/月，浮动不超过 ±5%。',
  'BGE-small-zh-v1.5 量化版生成 512 维 float32 单位向量。',
  'ONNX Runtime Node.js 与 Python 参考实现逐 token 对比。',
  'MySQL 8.4 使用 utf8mb4_0900_bin 和 ngram_token_size=2。',
  'RRF 融合公式为 sum(1 / (60 + rank))，未入榜记 0。',
  '引号测试：“双引号”、‘单引号’、《书名号》、【方括号】、「直角引号」。',
  '标点连用——省略号……间隔号·顿号、分号；冒号：问号？感叹号！',
  'ASCII 符号：!@#$%^&*()-_=+[]{}|;:\'",.<>?/`~',
  '大小写混合：GitHub Actions, TypeScript, camelCaseWord, ALLCAPS。',
  '重音字符测试：café、naïve、résumé、über、niño。',
  '全角字母与数字：ＡＢＣｄｅｆ１２３４５６　全角空格。',
  '空白字符处理：\t制表符\n换行符\r\n回车换行\u00A0不间断空格   多空格。',
  '控制字符与替换符：前面\u0000中间\uFFFD后面\u200B零宽空格。',
  '表情与代理对：📋本学期只有周末能到岗。🌊周四出发🌵。',
  '生僻字与扩展区：𠮷野家、𠀀字、饕餮、龘靐。',
  '单字查询：车',
  '双字查询：通勤',
  '空字符串测试前导空格   和尾随空格   ',
  '',
  '   \t\n  ',
  '特殊标记字面量：测试[UNK]和[SEP]以及[CLS]和[PAD]和[MASK]标记。',
  '超长非中文单词：' + 'a'.repeat(120) + ' 结束。',
  '中英数字混排：第3期PR#29在2026年12月18日16:30合入main分支。',
  '邮箱与网址：user.name+tag@example.com https://huggingface.co/Xenova/bge-small-zh-v1.5',
  '文件路径：~/.prismagent/models/bge-small-zh-v1.5/model_quantized.onnx',
  '科学计数法与版本：v1.31.1, 1e-5, 0.99999, 100%, 3/4, 2:1。',
  '否定表达：从来不接受晚班，也不能在周末临时加班。',
  '时间条件：从下周三上午九点半开始，到月底最后一个工作日截止。',
  '多条件并列：优先考虑离地铁站步行十分钟以内、带独立工位且提供午餐补贴的岗位。',
  '冲突提示：上周说周二方便，今天又改成周四下午，两个时间需要本人确认。',
  '撤权说明：撤销长期保存权限后，旧历史记录与缓存向量应立即失效。',
  '删除说明：只删除关联副本时，原事项仍保留原件，其他事项不得再读取。',
  '跨用途隔离：决策用途下保存的偏好不能被教学或外部展示用途检索到。',
  '同名异人：两位名叫小满的用户分别保存了不同的汇报语言偏好。',
  '表格行样式：| 项目 | 地点 | 时间 | 青岛 | 周四下午四时 |',
  '列表样式：- 第一条：确认截止日期\n- 第二条：核对原句出处',
  '超长文本截断测试：' + '本地实习通勤只需二十分钟，每周到岗三天。远程项目有专职导师每周答疑。'.repeat(25),
  BGE_QUERY_PREFIX + '我应该选离家近的实习还是有导师的远程项目？',
  BGE_QUERY_PREFIX + '汇报语言',
  BGE_QUERY_PREFIX + '出行日期 出行车站',
  BGE_QUERY_PREFIX + '报销方式 票据类型',
  BGE_QUERY_PREFIX + '答疑渠道 作业批改',
  BGE_QUERY_PREFIX + '酒店商圈 火车站旁',
]

const python = process.env.PYTHON ?? 'python3'
const modelDir = process.env.PRISM_MODEL_DIR_EXACT ?? defaultModelDir()

function cosine(a: Float32Array, b: Float32Array) {
  return dot(a, b) / (Math.hypot(...a) * Math.hypot(...b))
}

const pyTokScript = `
import json, sys
from tokenizers import Tokenizer
tok = Tokenizer.from_file(sys.argv[1])
tok.enable_truncation(max_length=512)
tok.enable_padding(pad_id=0, pad_token="[PAD]")
sentences = json.loads(sys.stdin.read())
out = []
for s in sentences:
    enc = tok.encode(s)
    out.append({"ids": enc.ids, "mask": enc.attention_mask, "type_ids": enc.type_ids})
print(json.dumps(out))
`

if (import.meta.main) {
  const handle = await onnxEncoder({ modelDir, threads: 2 })
  process.env.PYTHON = python
  process.env.PRISM_RETRIEVAL_CACHE ??= dirname(dirname(modelDir))
  process.env.PRISM_RETRIEVAL_OFFLINE = '1'
  try {
    // 1. Token-by-token parity on all 60 sentences
    const raw = execFileSync(python, ['-c', pyTokScript, join(modelDir, 'tokenizer.json')], {
      input: JSON.stringify(PARITY_SENTENCES),
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
    })
    const pyTokens = JSON.parse(raw) as { ids: number[], mask: number[], type_ids: number[] }[]
    assert.equal(pyTokens.length, PARITY_SENTENCES.length)
    const mismatches: { index: number, text: string, nodeIds: number[], pyIds: number[] }[] = []
    for (let i = 0; i < PARITY_SENTENCES.length; i++) {
      const text = PARITY_SENTENCES[i]
      const input = handle.tokenizer.encodeBatch([text])
      const nodeIds = input.ids[0]
      assert.deepEqual(Array.from(input.attentionMask, Number), pyTokens[i].mask)
      assert.deepEqual(Array.from(input.tokenTypeIds, Number), pyTokens[i].type_ids)
      const pyIds = pyTokens[i].ids
      const same = nodeIds.length === pyIds.length && nodeIds.every((id, j) => id === pyIds[j])
      if (!same) mismatches.push({ index: i, text: text.slice(0, 80), nodeIds, pyIds })
    }
    console.log(JSON.stringify({
      stage: 'tokenizer',
      total: PARITY_SENTENCES.length,
      matched: PARITY_SENTENCES.length - mismatches.length,
      mismatches: mismatches.slice(0, 10),
    }, null, 2))
    assert.equal(mismatches.length, 0, `tokenizer mismatches: ${mismatches.length}`)

    // 2. Vector cosine similarity vs manual/local.ts (Python onnx_cpu.py)
    const pyEnc = await localEncoder(2)
    try {
      const queries = PARITY_SENTENCES.slice(0, 15).filter(Boolean)
      const docs = PARITY_SENTENCES.slice(15)
      const nodeDocs = await handle.encoder.documents(docs)
      const pyDocs = await pyEnc.encoder.documents(docs)
      const docCos = nodeDocs.map((v, i) => cosine(v, pyDocs[i]))
      const queryCos: number[] = []
      for (const q of queries) {
        const nv = await handle.encoder.query(q)
        const pv = await pyEnc.encoder.query(q)
        queryCos.push(cosine(nv, pv))
      }
      const all = [...queryCos, ...docCos]
      const summary = {
        stage: 'vectors',
        queries: queries.length,
        documents: docs.length,
        minCosine: Math.min(...all),
        meanCosine: all.reduce((a, b) => a + b, 0) / all.length,
        maxCosine: Math.max(...all),
        minQueryCosine: Math.min(...queryCos),
        minDocCosine: Math.min(...docCos),
        pyStats: pyEnc.stats(),
      }
      console.log(JSON.stringify(summary, null, 2))
      assert.ok(summary.minCosine >= 0.999, `cosine too low: ${summary.minCosine}`)
    } finally {
      await pyEnc.close()
    }
  } finally {
    await handle.close()
  }
}
