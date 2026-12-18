import { demoUnderstanding, scenarioGuides } from '@prism/shared/domain/scenarios'
import { fallbackQuestion } from '@prism/shared/domain/rules'
import type { Slot } from '@prism/shared/domain/types'
import { type A1, type A1Chat, type A3, type ToolOutputs, type ToolKind } from '@prism/shared'
import { finishedQuestion } from '../modules/b2/checklist'
import type { RunSpec } from './attempt'
import { runTool } from './assemble'
import { guideConditionCandidates, recordedQuestion } from './fixed-replay'

function routeOptions(topic: string): string[] {
  const separator = /还是|或者|\s+or\s+/iu
  const clauses = topic.split(/[，。？！；,.!?;\n]/u).filter(clause => separator.test(clause))
  if (clauses.length !== 1) return []
  const parts = clauses[0].trim().replace(/^(?:我(?:现在)?(?:该选?|应该选?|在比较|想比较|在考虑|想考虑)|比较)\s*/u, '')
    .split(separator).map(part => part.trim()).filter(Boolean)
  // In a parallel phrase the repeated opening can mark the start of the first option.
  if (parts.length === 2) {
    const [opening] = Array.from(parts[1])
    const offset = parts[0].lastIndexOf(opening)
    if (offset > 0 && offset + opening.length < parts[0].length) parts[0] = parts[0].slice(offset)
  }
  const unique = [...new Set(parts)]
  return unique.length >= 2 ? unique : []
}

const chatSlots = ['routes', 'lean', 'reason', 'limit', 'deadline', 'experience'] as const

function chatSample(spec: RunSpec): A1Chat {
  const state = spec.state as { topic: string; understanding: number; utteranceId?: string; requestedSlot?: Slot
    routes?: {id:string;label:string;status:string;lean:boolean}[]
    notes?: { slot: Slot; value: string; status?: A1Chat['notes'][number]['status'] }[] }
  const guide = Object.values(scenarioGuides).find(sample => state.topic === sample.prompt)
  const user = state.utteranceId ? spec.transcript?.find(entry => entry.id === state.utteranceId) : undefined
  const facts: Partial<Record<Slot, string>> = { topic: state.topic }
  for (const note of state.notes ?? []) facts[note.slot] = note.value
  const knownRoutes = state.routes ?? []
  const ledger_ops: A1Chat['ledger_ops'] = []
  const topicMessage = spec.transcript?.find(entry=>entry.role==='user' && !entry.basedOnOldTopic)
  const quotedRoutes = routeOptions(user?.text ?? state.topic)
  const basis = user ?? topicMessage
  for (const label of quotedRoutes) {
    if (!basis?.id || !basis.text.includes(label) || knownRoutes.some(route=>route.label===label)) continue
    ledger_ops.push({op:'add_route',route_id:'',label,detail:'',quote:label,source_message_id:basis.id,slot:'',route_quote:'',
      condition:{label:'',values:[],effects:[]}})
  }
  const order = guide?.questions.map(q => q.slot) ?? chatSlots
  const notes: A1Chat['notes'] = []
  const questions = (spec.transcript ?? []).filter(entry => entry.role === 'ai' && !entry.basedOnOldTopic)
  // 改答时后面还有别的问答。只用目标原话同一轮的最后一问判断槽位。
  const previous = questions.filter(entry => entry.turn === user?.turn).at(-1)?.text
  const questionFor = (key: Slot) => fallbackQuestion(state.topic, facts, key).title
  const slot = user?.slot ?? (!guide && previous ? order.find(key => questionFor(key) === previous) : undefined)
    ?? order.find(key => !facts[key])
  if (slot && user?.id && !user.skip && user.turn > 0 && facts[slot] !== user.text) {
    const status = /^(?:没有|没什么)/u.test(user.text) ? 'none' : /不确定|说不清|还想梳理一下/u.test(user.text) ? 'unsure' : 'answered'
    if (status !== 'answered' && slot !== 'topic' || status === 'answered' && slot === 'reason') {
      ledger_ops.push({ op:status==='none' ? 'mark_none' : status==='unsure' ? 'mark_unsure' : 'add_reason',
        slot, route_id:'',label:'',detail:slot==='reason' ? user.text : '',quote:user.text,source_message_id:user.id,
        route_quote:'',condition:{label:'',values:[],effects:[]} })
    } else if (['limit','deadline','experience'].includes(slot)) {
      notes.push({ slot, value: user.text, source_message_id: user.id, status })
    }
    facts[slot] = user.text
  }
  const next = state.requestedSlot ?? order.find(key => !facts[key] &&
    (guide || !questions.some(question => question.text === questionFor(key))))
  const known = Object.keys(facts)
  const { slot: questionSlot, ...next_question } = guide && !state.requestedSlot && next ? recordedQuestion(guide, known)
    : next ? fallbackQuestion(state.topic, facts, next)
      : { slot: 'none' as const, title: '如果之后出现新的情况，什么变化会让你重新考虑？', why: '', options: [], multi: false }
  const options = guide ? [] : routeOptions(state.topic)
  if (questionSlot === 'routes' && options.length) {
    next_question.options = options.slice(0, 5).map(text => ({ text, alone: false }))
    next_question.multi = true
  }
  if (knownRoutes.some(route=>route.status==='accepted') || ledger_ops.length) facts.routes = '已登记'
  const { understanding, understanding_reason } = demoUnderstanding(state.understanding, user?.text ?? (state.understanding === 0 && !state.requestedSlot ? state.topic : ''),
    Boolean(facts.routes && facts.reason && facts.limit))
  return { understanding, understanding_reason, reflection: '', next_question: {...next_question,slot:questionSlot}, notes, ledger_ops, utterance_kind: 'answer',
    search_queries: facts.routes && state.topic.trim() ? [[...state.topic.trim()].slice(0, 40).join('')] : [],
    correction: { condition_id: '', value: -1, quote: '' }, pending_change: { from_reason_id: '', to_text: '', quote: '' } }
}

/** Local fake speaks the same streaming wire protocol as the Pi adapter. */
export function sampleOutput(spec: RunSpec): ToolOutputs[ToolKind] | A1Chat {
  if (spec.chat) return chatSample(spec)
  const state = spec.state as {
    topic?: string; purpose?: string; requestedSlot?: Slot; understanding?: number; utteranceId?: string
    missingCoreSlots?: Slot[]; checklist?: { slot: Slot; value_text: string }[]
    conditions?: { id: string; label: string; value_a: string; value_b: string }[]; reasons?: { id: string; text: string }[]
  } | null
  const said = spec.blocks.find(block => block.tag === 'user_said')?.text ?? ''
  const topic = state?.topic ?? said
  const guide = Object.values(scenarioGuides).find(sample => topic === sample.prompt)
  const material = spec.blocks.find(block => block.tag === 'material')
  const claim = spec.manifest.nodes[0]
  switch (spec.kind) {
    case 'A2': {
      const claims = (spec.state as { claims?: { id: string; text: string }[] })?.claims ?? []
      for (const record of spec.blocks.filter(block => block.tag === 'material')) {
        const match = /^([^；]+)；([^；]+)与记录不符。$/u.exec(record.text)
        if (!match) continue
        const [, supports, doesNotSupport] = match
        const supporting = claims.find(row => row.text === supports)
        const contradicting = claims.find(row => row.text === doesNotSupport)
        if (supporting && contradicting) return { items: [supporting, contradicting].map(({ id }, i) => ({
          material_id: record.id, claim_id: id, relation: i === 0 ? 'supports' as const : 'contradicts' as const,
          headline: i === 0 ? '材料支持这条主张' : '材料与这条主张不符', supports, does_not_support: doesNotSupport, missing_conditions: [], quote: record.text, object_scope: '材料中明确对照的两个方案',
        })) }
      }
      return { items: material && claim ? [{ material_id: material.id, claim_id: claim, relation: 'undetermined',
      headline: '一段经验，适用性待核对', supports: '可以核对材料中所述的具体经验。', does_not_support: '还无法确定是否适用于当前方案。', missing_conditions: ['适用条件'],
      quote: material.text.slice(0, 80), object_scope: '材料描述的情况' }] : [] }
    }
    case 'A3': {
      if (spec.effectsFor) return {nodes:[{
        kind:'cause',depth:'middle',layer_hint:'variable',text:'',quote:'',reason_id:'',basis_ids:[],material_ids:[],how_to_verify:'',
        depends_on_condition:{condition_id:spec.effectsFor,label:'',values:[],effects:(spec.ids?.routes ?? []).flatMap(route_id=>[
          {route_id,value_index:0,effect:'favor' as const,note:'当前条件允许继续核实。'},
          {route_id,value_index:1,effect:'against' as const,note:'需要先处理此限制。'},
        ])},
      }]}
      const labels = ['拟比较的选项', '各选项需要的条件', '影响判断的理由', '可以先验证的一步']
      const nodes: A3['nodes'] = labels.map((label, i) => ({ text: label + '需要核实', quote: said.slice(0, 80),
        kind: i === 3 ? 'trial' : 'cause', depth: i < 2 ? 'surface' : 'middle',
        reason_id: '', layer_hint: 'none', depends_on_condition: { condition_id:'',label:'',values:[],effects:[] },
        material_ids: material ? [material.id] : [], basis_ids: claim ? [claim] : [], how_to_verify: '向当事人确认。' }))
      const relations = (spec.state as { evidence_relations?: { evidence_id: string; relation: string }[] })?.evidence_relations ?? []
      const opposed = relations.some(row => row.relation === 'supports' &&
        relations.some(other => other.evidence_id === row.evidence_id && other.relation === 'contradicts'))
      if (spec.batch === 2 && claim) {
        const blind:A3['nodes'][number]={...nodes[1],kind:'blind',depth:'deep',layer_hint:'blindspot',
          text:opposed ? '同一份材料对两个方案给出了相反的结论。' : '同一条件在两个方案中的含义可能不同。',
          quote:'',basis_ids:[claim]}
        const routes=spec.ids?.routes ?? []
        const effects=routes.flatMap(route_id=>[
          {route_id,value_index:0,effect:'favor' as const,note:'可以先验证关键步骤。'},
          {route_id,value_index:1,effect:'against' as const,note:'现有安排需要调整。'},
        ])
        const variable:A3['nodes'][number]={...nodes[1],layer_hint:'variable',text:'现有准备时间是否足够',
          depends_on_condition:{condition_id:'',label:'准备时间',values:['足够','不足'],effects}}
        return {nodes:effects.length ? [blind,variable] : [blind]}
      }
      return { nodes }
    }
    case 'A4': {
      const candidates = (spec.state as { candidates?: { id: string; text: string }[] })?.candidates ?? []
      return { reviews: (spec.ids?.candidates ?? []).map(candidate_id => {
        if (candidates.some(c => c.id === candidate_id && c.text === '同一份材料对两个方案给出了相反的结论。'))
          return { candidate_id, verdict: 'keep' as const, basis: '同一来源已对两个主张分别核对。', impact: '两种方案需要分别验证。',
            uncertainty: '还需核实目前安排。', drop_reason: '' }
        return { candidate_id, verdict: 'drop' as const, basis: '', impact: '', uncertainty: '', drop_reason: '现有材料不足以证实。' }
      }) }
    }
    case 'A5': return { text: '当前比较取决于已填写的条件。', uncertainty: { basis: '本次保存的条件取值',
      cannot_judge: '尚未核实的前提', how_to_verify: '向当事人核实条件。' }, cited_ids: claim ? [claim] : [], history_hint: !!spec.ask && /历史|上次.*判断/.test(topic) }
    case 'A6': return { items: (spec.ids?.diffs ?? []).map(diff_id => ({ diff_id, suggested_type: 'condition_changed' as const,
      basis: '程序对照标出的条件变化。' })) }
  }
  const candidates = state?.purpose === 'start_candidates'
  const utterance = spec.blocks.find(b => b.id === state?.utteranceId)?.text ?? (candidates ? topic : '')
  const facts: Partial<Record<Slot, string>> = {
    ...(topic ? { topic } : {}),
    ...Object.fromEntries((state?.checklist ?? []).map(row => [row.slot, row.value_text])),
  }
  const assessment = demoUnderstanding(state?.understanding ?? 0, utterance, state?.missingCoreSlots?.length === 0)
  const requested = state?.requestedSlot
  const missing = state?.missingCoreSlots
  const fallbackSlot = requested ?? (missing ? missing[0] ?? 'reason' : undefined)
  const question = guide && !requested ? recordedQuestion(guide, Object.keys(facts))
    : !requested && assessment.enough ? finishedQuestion(false) : fallbackQuestion(topic, facts, fallbackSlot)
  const options = guide ? [] : routeOptions(topic)
  if (question.slot === 'routes' && options.length) {
    question.options = options.slice(0, 5).map(text => ({ text, alone: false }))
    question.multi = true
  }
  const output: A1 = {
    next_question: question,
    utterance_kind: 'answer', slot_updates: [], claim: { text: '', quote: '' },
    ...assessment,
    route_candidates: candidates ? (guide?.routes ?? options.slice(0, 3).map(text => ({ text }))).map(({ text }) => ({ text })) : [],
    condition_candidates: candidates && guide ? guideConditionCandidates(guide) : [],
    search_queries: state?.purpose === 'ask_next' && facts.routes && topic.trim() ? [Array.from(topic.trim()).slice(0, 40).join('')] : [],
    correction: { condition_id: '', value: -1, quote: '' }, pending_change: { from_reason_id: '', to_text: '', quote: '' },
  }
  if (state?.purpose === 'classify_fact') {
    const said = spec.blocks.find(block => block.id === state.utteranceId)?.text.trim() ?? ''
    output.next_question = { title: '', slot: 'none', why: '', multi: false, options: [] }
    output.utterance_kind = said === '我维持原决定' ? 'keep_decision' : 'add_clue'
    // Explicit fixtures keep local HTTP runs repeatable for either scenario.
    for (const c of state.conditions ?? []) {
      const value = [c.value_a, c.value_b].findIndex(option => said === c.label + '：' + option)
      if (value >= 0) {
        output.utterance_kind = 'fact_correction'
        output.correction = { condition_id: c.id, value, quote: said }
        break
      }
    }
    const change = /^我的理由从「(.+?)」改为「(.+?)」$/u.exec(said)
    const reason = change && state.reasons?.find(r => r.text === change[1])
    if (change && reason) {
      output.utterance_kind = 'preference_change'
      output.pending_change = { from_reason_id: reason.id, to_text: change[2], quote: change[2] }
    }
  }
  return output
}

export function fakeCompletion(spec: RunSpec, _payload?: unknown): Response {
  return completionFrames(spec, sampleOutput(spec))
}

export function completionFrames(spec: RunSpec, output: unknown, includeFakeUsage = true): Response {
  const json = JSON.stringify(output)
  const pieces = json.match(/[\s\S]{1,19}/gu) ?? []
  const name = runTool(spec).name
  const deltas = pieces.map((piece, i) => spec.format === 'json' ? { content: piece } : {
    tool_calls: [{ index: 0, ...(i === 0 ? { id: 'call_1', type: 'function' } : {}),
      function: { ...(i === 0 ? { name } : {}), arguments: piece } }],
  })
  const packets: unknown[] = deltas.map(delta => ({ choices: [{ index: 0, delta, finish_reason: null }] }))
  packets.push({ choices: [{ index: 0, delta: {}, finish_reason: spec.format === 'json' ? 'stop' : 'tool_calls' }] })
  return wireFrames(packets, includeFakeUsage)
}

export function textFrames(reasoning: string, content: string): Response {
  return wireFrames([
    { choices: [{ index: 0, delta: { reasoning_content: reasoning }, finish_reason: null }] },
    { choices: [{ index: 0, delta: { content }, finish_reason: null }] },
    { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
  ], true)
}

function wireFrames(packets: unknown[], includeFakeUsage: boolean): Response {
  if (includeFakeUsage) packets.push({ choices: [], usage: { prompt_tokens: 80, prompt_cache_hit_tokens: 12, completion_tokens: 100, total_tokens: 180 } })
  const frames = packets.map(packet => 'data: ' + JSON.stringify({ id: 'fake', model: 'deepseek-flash',
    created: 1, object: 'chat.completion.chunk', ...packet as object }) + '\n\n')
  frames.push('data: [DONE]\n\n')
  return new Response(frames.join(''), { headers: { 'Content-Type': 'text/event-stream' } })
}
