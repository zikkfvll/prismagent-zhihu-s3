import type { ClaimChecker, ResolvedSource } from '@prism/agent-core'
import type { Board, Source } from '@prism/contracts/decision'
import { claimChecker as rawClaimChecker, verifyClaim, type EvidenceSource } from '@prism/verify'

export type PublicVerdict = 'supported' | 'contradicted' | 'insufficient' | 'preference'

export interface ClaimCheckItem {
  text: string
  verdict: PublicVerdict
  reason: string
  flaggedSpans?: { start: number; end: number }[]
}

export interface ClaimCheckSummary {
  verdict: PublicVerdict
  claims: ClaimCheckItem[]
}

export interface NodeClaimCheck {
  verdict: PublicVerdict
  reason: string
  flaggedSpans?: { start: number; end: number }[]
}

const mapVerdict = (v: 'supported' | 'contradicted' | 'insufficient' | 'non_factual'): PublicVerdict =>
  v === 'non_factual' ? 'preference' : v

const HARD_BLOCK_REASONS = new Set([
  'missing_source',
  'invalid_source_version',
  'source_mismatch',
  'stale_version',
  'quote_not_found',
  'quote_ambiguous',
])

// 交付拦截器：对引文缺失、版本过期或原文定位失败等伪引严格拦截；
// 语义级核查结论（supported/contradicted/insufficient/preference）随响应体 claimCheck 完整返回前端标注展示。
export function deliveryClaimChecker(): ClaimChecker {
  return async ({ segment, evidences, signal }) => {
    signal.throwIfAborted()
    if (!segment.cites.length) return { verdict: 'preference' }
    if (!segment.text.trim() || new Set(segment.cites).size !== segment.cites.length) {
      return { verdict: 'insufficient' }
    }
    const snapshot = new Map<string, EvidenceSource & { quote?: string }>()
    for (const ev of evidences) {
      if (snapshot.has(ev.ref) || !ev.ref.trim() || !ev.text.trim() || !ev.sourceId.trim() ||
          !Number.isSafeInteger(ev.version) || ev.version < 1) {
        return { verdict: 'insufficient' }
      }
      snapshot.set(ev.ref, ev)
    }
    const cites = []
    for (const ref of segment.cites) {
      const src = snapshot.get(ref)
      if (!src) return { verdict: 'insufficient' }
      cites.push({ ref, quote: src.quote ?? src.text })
    }
    const res = verifyClaim({ id: 'segment', text: segment.text, cites }, snapshot)
    if (res.verdict === 'insufficient' && HARD_BLOCK_REASONS.has(res.reason)) {
      return { verdict: 'insufficient' }
    }
    return { verdict: res.verdict === 'supported' ? 'supported' : 'preference' }
  }
}

export { rawClaimChecker }

// 对话中的行动建议和追问没有要核实的事实。混合数字、因果或断言的句子仍须核对。
function conversational(text:string) {
  // 追问本身不断言事实（「主要是因为什么？」问的是理由）；问句里夹带数字或「数据显示」等断言时仍须核对。
  if (/^[^。；！]*[?？]$/.test(text)) return !/[0-9%％]|据说|数据显示|事实是|显示|规定|为期/.test(text)
  if (/[0-9%％]|因为|由于|据说|数据显示|已经|一定|必然|保证|事实是|意味着|显示|规定|为期/.test(text)) return false
  return /^(?:我建议|建议|不妨|可以先|你可以|可先|最好先|试着|请先|先把|先算|先列|先看|先确认|先核对|先比较|先了解|先记账|我的判断是|我认为|我会优先)/.test(text) ||
    evaluative(text)
}

// 不带数字、时间或因果断言的总结性评价（各有取舍、取决于你更看重什么）没有可核实的事实。
function evaluative(text:string) {
  return /^(?:综合来看|总的来看|总体来看|整体来看|总之|总结一下|归根结底|说到底)|各有(?:取舍|利弊|优劣|优缺点|千秋)|取决于你|看你(?:更)?(?:看重|在意)|没有标准答案/.test(text)
}

export function checkAnswerClaims(text: string, citations: readonly ResolvedSource[]): ClaimCheckSummary {
  const sentences = text
    .split(/(?<=[。！？；\n])/u)
    .map(s => s.trim())
    .filter(Boolean)

  if (!sentences.length) {
    return { verdict: 'preference', claims: [] }
  }

  const snapshot = new Map<string, EvidenceSource>()
  const cites: { ref: string; quote: string }[] = []
  citations.forEach((src, i) => {
    const ref = src.objectKey ?? src.id ?? `c${i + 1}`
    if (!src.quote?.trim()) return
    const version = Number.isSafeInteger(src.sourceVersion ?? src.version) && (src.sourceVersion ?? src.version) >= 1
      ? (src.sourceVersion ?? src.version)
      : 1
    snapshot.set(ref, { sourceId: ref, version, text: src.quote })
    cites.push({ ref, quote: src.quote })
  })

  const grams = (s: string) => {
    const clean = s.replace(/[^\p{L}\p{N}]+/gu, '').toLowerCase()
    const out = new Set<string>()
    for (let i = 0; i + 1 < clean.length; i++) out.add(clean.slice(i, i + 2))
    return out
  }
  const citeGrams = cites.map(c => ({ cite: c, set: grams(c.quote) }))
  const relevantCites = (sentence: string) => {
    if (cites.length <= 1) return cites
    const sg = grams(sentence)
    if (!sg.size) return []
    const matched = citeGrams.filter(({ set }) => {
      let hits = 0
      for (const g of sg) if (set.has(g)) hits++
      return hits >= 2
    }).map(x => x.cite)
    return matched
  }

  // 多条引用时，句子只要被其中一组相关引文完整支持就算支持；只有所有相关引文都给出冲突才判冲突，其余拿不准一律 insufficient。
  const judge = (id: string, sentence: string, scoped: { ref: string; quote: string }[]) => {
    const combined = verifyClaim({ id, text: sentence, cites: scoped }, snapshot)
    if (scoped.length <= 1 || combined.verdict === 'supported' || combined.verdict === 'non_factual') return combined
    const singles = scoped.map(c => verifyClaim({ id, text: sentence, cites: [c] }, snapshot))
    const ok = singles.find(r => r.verdict === 'supported')
    if (ok) return ok
    if (combined.verdict === 'contradicted' && singles.some(r => r.verdict !== 'contradicted')) {
      return singles.find(r => r.verdict === 'insufficient') ?? { ...combined, verdict: 'insufficient' as const }
    }
    return combined
  }

  const claims: ClaimCheckItem[] = sentences.map((sentence, idx) => {
    if (conversational(sentence)) return {text:sentence,verdict:'preference',reason:'advice_or_question'}
    const scopedCites = relevantCites(sentence)
    const res = judge(`s${idx + 1}`, sentence, scopedCites)
    const verdict = mapVerdict(res.verdict)
    const flaggedSpans = res.findings.flatMap(f => f.claimSpan ? [{ start: f.claimSpan.start, end: f.claimSpan.end }] : [])
    return {
      text: sentence,
      verdict,
      reason: res.reason,
      ...(flaggedSpans.length ? { flaggedSpans } : {}),
    }
  })

  // 整轮汇总：任一句冲突才判冲突；建议、追问与评价句不算待核事实；
  // 只有存在需核实的事实句且没核实时才 insufficient；其余按有无被支持的事实句给 supported 或 preference。
  const verdict: PublicVerdict =
    claims.some(c => c.verdict === 'contradicted') ? 'contradicted'
      : claims.some(c => c.verdict === 'insufficient') ? 'insufficient'
        : claims.some(c => c.verdict === 'supported') ? 'supported'
          : 'preference'

  return { verdict, claims }
}

export function checkBoardClaims(
  board: Board,
  context: {
    claimMessage?: { id: string; version: number; text: string }
    assumption?: string
    reasons: readonly { id: string; text: string }[]
    research?: readonly Source[]
  },
): Board {
  const snapshot = new Map<string, EvidenceSource>()
  if (context.claimMessage?.text.trim()) {
    snapshot.set('message:' + context.claimMessage.id, {
      sourceId: 'message:' + context.claimMessage.id,
      version: Math.max(1, context.claimMessage.version),
      text: context.claimMessage.text,
    })
  }
  if (context.assumption?.trim()) {
    snapshot.set('assumption:assumption', {
      sourceId: 'assumption:assumption',
      version: 1,
      text: context.assumption,
    })
  }
  for (const r of context.reasons) {
    if (r.text.trim()) {
      snapshot.set('reason:' + r.id, { sourceId: 'reason:' + r.id, version: 1, text: r.text })
    }
  }
  for (const s of context.research ?? []) {
    if (s.status === 'original' && s.quote?.trim()) {
      snapshot.set('source:' + s.id, {
        sourceId: 'source:' + s.id,
        version: Math.max(1, s.version ?? 1),
        text: s.quote,
      })
    }
  }

  const nodeMap = new Map<string, { text: string; basisKind?: string; basis: string[] }>()
  for (const layer of board.layers) {
    for (const node of layer.nodes) {
      nodeMap.set(node.id, node)
    }
  }

  const out = structuredClone(board)
  for (const layer of out.layers) {
    for (const node of layer.nodes) {
      // 主张层是本人要做的选择和倾向，不是需要外部证据的事实。
      if (layer.kind === 'claim') { node.claimCheck = { verdict: 'preference', reason: 'user_decision' }; continue }
      const cites: { ref: string; quote: string }[] = []
      const collect = (kind: string | undefined, ids: readonly string[], depth = 0) => {
        if (!kind || depth > 2) return
        for (const id of ids) {
          if (kind === 'node') {
            const refNode = nodeMap.get(id)
            if (refNode) collect(refNode.basisKind, refNode.basis, depth + 1)
          } else {
            const key = `${kind}:${id}`
            const src = snapshot.get(key)
            if (src && !cites.some(c => c.ref === key)) {
              cites.push({ ref: key, quote: src.text })
            }
          }
        }
      }
      collect(node.basisKind, node.basis)
      const claimText = node.review?.support?.trim() || node.text
      const res = verifyClaim({ id: node.id, text: claimText, cites }, snapshot)
      const verdict = mapVerdict(res.verdict)
      const flaggedSpans = res.findings.flatMap(f => f.claimSpan ? [{ start: f.claimSpan.start, end: f.claimSpan.end }] : [])
      node.claimCheck = {
        verdict,
        reason: res.reason,
        ...(flaggedSpans.length ? { flaggedSpans } : {}),
      }
    }
  }
  return out
}
