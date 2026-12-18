// 岔路实验室纯规则适配：把原站路线台账、自定义变量、情景冻结映射到 /api/p1 decision_* 契约。
import type { Config, LabVariable, Scenario as P1Scenario } from '@prism/contracts/decision'
import { V2LabPlans, V2LabValues, V2LabVariables, V2LabVariableText } from '@prism/shared/domain/lab'
import { validNumberVariable } from '@prism/shared/domain/labConfig'
import { scenarioGuides } from '@prism/shared/domain/scenarios'
import type { Condition, LabValue, LabVariableSpec, Matter, Pin, Scenario } from '@prism/shared/domain/types'
import type { LedgerRoute } from '@prism/shared/domain/ledger'
import type { Command } from './client.ts'

export type RouteCommand = Extract<Command, { type: 'route' }>

export interface LocalLabDraft {
  topic: string
  scenario: Scenario
  routes: LedgerRoute[]
  updatedAt: number
}

const MAX_ROUTES = 3
const MAX_CUSTOM_VARIABLES = 16
const norm = (s: string) => s.normalize('NFKC').trim()
const isSafeId = (s: string) => /^[A-Za-z0-9_-]{1,64}$/.test(s)
const safeId = (prefix: string, raw: string) => {
  const clean = raw.replace(/[^A-Za-z0-9_-]/g, '')
  return (prefix + (clean || 'item')).slice(0, 64)
}

export function applyRouteCommand(
  current: readonly LedgerRoute[],
  command: RouteCommand,
  newId: () => string,
  revision = 1,
): LedgerRoute[] {
  const routes = current.map(r => ({ ...r }))
  const active = () => routes.filter(r => r.status !== 'withdrawn')

  if (command.op === 'add') {
    const label = (command.label ?? '').trim()
    if (!label || [...label].length > 100 || label.includes('\0')) throw Error('请填写路线名称。')
    if (active().some(r => norm(r.label) === norm(label))) throw Error('请为每条路线填写不同的名称。')
    if (active().length >= MAX_ROUTES) throw Error('最多比较 3 条路线。')
    const id = safeId('r_', newId())
    routes.push({ id, label, status: 'accepted', origin: 'user', lean: false, inLab: true, revision })
    return routes
  }

  if (command.op === 'withdraw' && 'targets' in command) {
    const ids = new Set(command.targets.map(t => t.id))
    return routes.filter(r => !ids.has(r.id))
  }

  const target = 'id' in command ? routes.find(r => r.id === command.id) : undefined
  if (!target) throw Error('找不到这条路线。')

  if (command.op === 'rename') {
    const label = (command.label ?? '').trim()
    if (!label || [...label].length > 100 || label.includes('\0')) throw Error('请填写路线名称。')
    if (active().some(r => r.id !== target.id && norm(r.label) === norm(label))) throw Error('请为每条路线填写不同的名称。')
    target.label = label
    target.revision = revision
    return routes
  }

  if (command.op === 'accept') {
    target.status = 'accepted'
    target.inLab = true
    target.revision = revision
    return routes
  }

  if (command.op === 'reject' || command.op === 'withdraw') {
    return routes.filter(r => r.id !== target.id)
  }

  if (command.op === 'lean') {
    for (const r of routes) r.lean = r.id === target.id
    target.revision = revision
    return routes
  }

  return routes
}

export function buildDecisionConfig(params: {
  routes: { id: string; label: string; accepted: boolean; lean?: boolean }[]
  previous?: Config | null
  conditions?: Config['conditions']
  variables?: LabVariable[]
  basis?: Config['basis']
}): Config {
  const { previous, basis } = params
  const accepted = params.routes.filter(r => r.accepted)
  if (accepted.length < 2 || accepted.length > 3) throw Error('请至少选择 2 条、最多 3 条路线进行比较。')

  const seenLabels = new Set<string>()
  const idMap = new Map<string, string>()
  const routes: Config['routes'] = []
  for (const r of accepted) {
    const label = r.label.trim()
    if (!label) throw Error('请为每条路线填写名称。')
    const key = norm(label)
    if (seenLabels.has(key)) throw Error('请为每条路线填写不同的名称。')
    seenLabels.add(key)
    const id = isSafeId(r.id) && !['none', 'declined', 'unsure'].includes(r.id) ? r.id : safeId('r_', r.id)
    idMap.set(r.id, id)
    routes.push({ id, label, accepted: true })
  }
  const routeIdSet = new Set(routes.map(r => r.id))

  const explicitLean = params.routes.find(r => r.lean && r.accepted)
  const rawLean = explicitLean ? idMap.get(explicitLean.id) ?? null : previous?.lean ?? null
  const lean = rawLean && (['none', 'declined', 'unsure'].includes(rawLean) || routeIdSet.has(rawLean)) ? rawLean : null

  const reasons = (previous?.reasons ?? [])
    .map(r => ({ ...r, routeId: idMap.get(r.routeId) ?? r.routeId }))
    .filter(r => routeIdSet.has(r.routeId))
  const reasonIdSet = new Set(reasons.map(r => r.id))

  const rawConditions = params.conditions ?? previous?.conditions ?? []
  const conditions: Config['conditions'] = rawConditions.slice(0, 8).map(c => {
    const effects = c.effects
      ?.map(e => ({ ...e, routeId: idMap.get(e.routeId) ?? e.routeId }))
      .filter(e => routeIdSet.has(e.routeId))
    return {
      ...c,
      reasonIds: c.reasonIds.filter(rid => reasonIdSet.has(rid)),
      ...(effects?.length ? { effects } : { effects: undefined }),
    }
  })

  const rawVariables = params.variables ?? previous?.variables
  const variables = rawVariables?.length
    ? rawVariables.slice(0, MAX_CUSTOM_VARIABLES).map(v => {
        if (!v.rule) return { ...v }
        const ruleRoutes = [...new Set(v.rule.routeIds.map(rid => idMap.get(rid) ?? rid).filter(rid => routeIdSet.has(rid)))]
        if (!ruleRoutes.length) {
          const { rule: _drop, ...rest } = v
          return rest
        }
        return { ...v, rule: { ...v.rule, routeIds: ruleRoutes } }
      })
    : undefined

  return {
    routes,
    lean,
    reasons,
    assumption: previous?.assumption ?? '',
    conditions,
    ...(variables?.length ? { variables } : {}),
    ...(previous?.weekLimit !== undefined && conditions.every(c => !!c.weeks) ? { weekLimit: previous.weekLimit } : {}),
    ...(basis ? { basis } : {}),
  }
}

export function addCustomVariable(
  config: Config,
  spec: LabVariableSpec,
  newId: () => string,
): LabVariable[] {
  const existing = config.variables ?? []
  if (existing.length >= MAX_CUSTOM_VARIABLES) throw Error(`自定义变量最多添加 ${MAX_CUSTOM_VARIABLES} 项。`)
  if (!validNumberVariable(spec)) throw Error('请填写有效且有序的数值上下界。')
  const label = spec.label.trim()
  if (!label || [...label].length > 100 || label.includes('\0')) throw Error('请填写不超过 100 字的变量名称。')
  const usedLabels = new Set([...config.conditions.map(c => norm(c.label)), ...existing.map(v => norm(v.label))])
  if (usedLabels.has(norm(label))) throw Error('请填写一个尚未使用的变量名称。')

  const validRoutes = new Set(config.routes.map(r => r.id))
  const ruleRoutes = spec.rule
    ? [...new Set(spec.rule.routeIds.filter(rid => validRoutes.has(rid)))]
    : []
  const op = spec.rule?.operator
  const validOp = op === 'min' || op === 'max' || op === 'equals' || op === 'confirmed' ? op : undefined

  const initial: LabValue = spec.kind === 'constraint'
    ? (typeof spec.initial === 'string' ? spec.initial : '')
    : (spec.initial ?? null)

  const variable: LabVariable = {
    id: safeId('custom_', newId()),
    label,
    hint: (spec.hint ?? '').trim().slice(0, 300),
    kind: spec.kind,
    initial,
    value: initial,
    ...(spec.kind === 'number' ? {
      min: spec.min,
      max: spec.max,
      ...(spec.step !== undefined && Number.isFinite(spec.step) && spec.step > 0 ? { step: spec.step } : {}),
      ...(spec.unit !== undefined ? { unit: spec.unit.trim().slice(0, 32) } : {}),
    } : {}),
    ...((spec.kind === 'binary' || spec.kind === 'select') && spec.options?.length ? {
      options: spec.options.map(o => o.trim()).filter(Boolean).slice(0, 12),
    } : {}),
    ...(ruleRoutes.length && validOp ? {
      rule: {
        routeIds: ruleRoutes,
        operator: validOp,
        ...(spec.rule?.target !== undefined && Number.isFinite(spec.rule.target) ? { target: spec.rule.target } : {}),
      },
    } : {}),
  }

  if ((variable.kind === 'binary' || variable.kind === 'select') && (!variable.options || variable.options.length < 2)) {
    throw Error('请填写至少两个不同的选项。')
  }
  return [...existing, variable]
}

export function editCustomVariable(
  config: Config,
  command: { id: string; label: string; unit?: string },
): LabVariable[] {
  const existing = config.variables ?? []
  const idx = existing.findIndex(v => v.id === command.id)
  if (idx < 0) throw Error('找不到该自定义变量。')
  const target = existing[idx]
  const label = command.label.trim()
  const unit = command.unit?.trim()
  const usedLabels = new Set([
    ...config.conditions.map(c => norm(c.label)),
    ...existing.filter(v => v.id !== target.id).map(v => norm(v.label)),
  ])
  if (!label || [...label].length > 100 || label.includes('\0') || usedLabels.has(norm(label))) {
    throw Error('请填写不超过 100 字且尚未使用的变量名。')
  }
  if (unit !== undefined && (target.kind !== 'number' || [...unit].length > 32 || unit.includes('\0'))) {
    throw Error('数值变量的单位须为 32 字以内。')
  }
  return existing.map(v => v.id !== target.id ? v : {
    ...v,
    label,
    ...(unit !== undefined ? { unit } : {}),
  })
}

export function removeCustomVariable(config: Config, id: string): LabVariable[] {
  return (config.variables ?? []).filter(v => v.id !== id)
}

export function updateCustomVariableValue(config: Config, id: string, raw: LabValue): LabVariable[] | null {
  const existing = config.variables ?? []
  const target = existing.find(v => v.id === id)
  if (!target) return null
  let value: LabValue = raw
  if (target.kind === 'number' && value !== null) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return existing
    if (target.min !== undefined && target.max !== undefined) {
      value = Math.max(target.min, Math.min(target.max, value))
    }
  } else if (target.options && value !== null) {
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value >= target.options.length) return existing
  } else if (target.kind === 'constraint') {
    if (typeof value !== 'string') return existing
    value = value.slice(0, 300)
  }
  return existing.map(v => v.id === id ? { ...v, value } : v)
}

export function buildLabV2State(variables?: LabVariable[]): Matter['labV2'] {
  const custom = (variables ?? []).map(v => ({
    ...v,
    custom: true as const,
  }))
  return {
    custom,
    values: Object.fromEntries(custom.map(v => [v.id, v.value])),
    baseline: Object.fromEntries(custom.map(v => [v.id, v.initial])),
  }
}

export function formatLabVariableSummary(variable: LabVariable): string {
  const text = V2LabVariableText(variable, variable.value)
  return `${variable.label} · ${text}（用户设定）`
}

export function decisionScenarioToPin(
  sc: P1Scenario,
  idx: number,
  topic: string,
  scenario: Scenario,
): Pin {
  const guide = scenarioGuides[scenario] ?? scenarioGuides.research
  const routes = sc.config.routes.filter(r => r.accepted).map(r => ({ id: r.id, text: r.label }))
  const conditions: Condition[] = sc.config.conditions.map(c => {
    const val = sc.values.find(v => v.conditionId === c.id)
    return {
      id: c.id,
      label: c.label,
      values: c.options,
      verified: val?.verified ?? null,
      revision: 1,
      status: 'accepted',
      effects: (c.effects ?? []).flatMap(e => e.values.flatMap((effect, value) => effect === null ? [] :
        [{ route: e.routeId, value: value as 0 | 1, effect, note: '', origin: 'user' as const }])),
    }
  })
  const values: Record<string, number | null> = Object.fromEntries(sc.values.map(v => [v.conditionId, v.verified ?? v.value ?? null]))
  const labV2 = buildLabV2State(sc.config.variables)
  const synthetic = {
    topic,
    scenario,
    routes,
    conditions,
    reasons: [],
    values,
    metrics: {},
    facts: {},
    clues: [],
    references: [],
    labV2,
  }
  const variables = V2LabVariables(synthetic, guide)
  const controlValues = V2LabValues(synthetic, variables)
  const review = V2LabPlans(synthetic, guide, variables, controlValues)
  return {
    id: sc.id,
    name: sc.name?.trim() || `冻结情景 ${idx + 1}`,
    topic,
    time: sc.createdAt ?? 0,
    routes,
    conditions,
    values,
    metrics: {},
    variables,
    controlValues,
    review,
    refs: [],
    results: sc.result.map(r => ({
      route: { id: r.routeId, text: sc.config.routes.find(x => x.id === r.routeId)?.label ?? r.routeId },
      lines: r.lines.map(l => ({
        id: l.conditionId,
        text: `${sc.config.conditions.find(c => c.id === l.conditionId)?.label ?? l.conditionId}:${l.effect ?? '未知'}`,
      })),
    })),
  }
}
