// 本机验收用的旁路模型（¥0）：apps/api 自带的模拟模型旁路恒为空，账本永远是空的，
// 页面上的「我记住了什么」和引用就无从验证。这里按通用关键词把本人原话登记成账本操作，
// 走的仍是 apps/api → agent-core 的真实解析、核对引用、入账和快照投影，只替换「模型输出」这一处。
// 只作用于 lane=side；正文、审查、改写仍用 apps/api 的模拟模型。
import { randomUUID } from 'node:crypto'
import { fakeModel } from '@prism/model/fake'

const rules = [
  { test: /存款|预算|钱|经济|收入/u, op: text => ({ op: 'set_fact', slot: 'limit', value: text }) },
  { test: /年底|月底|月前|之前要|前要|截止|期限/u, op: text => ({ op: 'set_fact', slot: 'deadline', value: text }) },
  { test: /实习|做过|经历|工作过/u, op: text => ({ op: 'set_fact', slot: 'experience', value: text }) },
  { test: /因为|想先|担心|希望|压力/u, op: text => ({ op: 'add_reason', text }) },
]

export function sideOps(content) {
  const ops = []
  const routes = (content.ledger ?? []).filter(([, kind]) => kind === 'route')
  for (const { ref, text } of content.user_messages ?? []) {
    const from = { ref, quote: text }
    // 「A 还是 B」形式的开场：登记两条候选路线。
    const pair = /^(.{1,30}?)还是(.{1,30}?)[？?]/u.exec(text)
    if (pair && !routes.length) for (const label of pair.slice(1)) ops.push({ op: 'add_route', label: label.replace(/^(毕业后|我)/u, '').trim(), from })
    for (const rule of rules) if (rule.test.test(text)) ops.push({ ...rule.op(text), from })
  }
  return ops.slice(0, 8)
}

const usage = () => ({ type: 'usage', providerRequestId: randomUUID(), usage: { inputMissTokens: 100, inputHitTokens: 0, outputTokens: 20 } })

export function ledgerModelFor(ctx) {
  if (ctx.lane !== 'side') return undefined
  return {
    discardReasoning() {},
    async *generate(req, signal, first) {
      let content = {}
      try { content = JSON.parse(req.messages[0].content) } catch { /* 空账本 */ }
      const latest = content.user_messages?.at(-1)
      const cov = []
      // 两轮本人原话分别覆盖六个维度，账本负责逐字核验与计分。
      for (const [dim, phrases] of Object.entries({
        p: ['读研还是直接工作', '先就业还是继续读研'], c: ['预算只有三万元', '每月生活费两千元'],
        v: ['我看重学习机会', '我也在意独立生活'], l: ['我更倾向读研', '我还是想先读研'],
        a: ['前提是有奖学金', '家里能支持两年'], u: ['不确定能否录取', '导师名额还没定'],
      })) {
        const quote = phrases.find(text => latest?.text.includes(text))
        if (quote) cov.push([dim, 3, latest.ref, quote, quote])
      }
      const body = { boundaries: { corrections: [], refusals: [], reopened: [], stop_asking: false }, ops: sideOps(content), cov }
      yield* fakeModel([{ events: [{ type: 'text_delta', text: JSON.stringify(body) }, usage(), { type: 'done', stopReason: 'stop' }] }])
        .generate(req, signal, first)
    },
  }
}
