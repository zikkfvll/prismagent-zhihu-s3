import { z } from 'zod'
import type { Config, DecisionCommand } from '@prism/contracts/decision'
import { limitsFor } from '@prism/agent-core'

const obj = z.strictObject
const id = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/)
const varId = z.string().regex(/^[A-Za-z0-9_/-]{1,64}$/)
const pos = z.int().positive()
const text = (max = 300, required = true) => z.string().max(max)
  .refine(s => !/[\uD800-\uDFFF\0]/u.test(s) && (!required || !!s.trim()))
const bit = z.union([z.literal(0), z.literal(1)])
const effect = z.enum(['favor','against','none']).nullable()
const weeks = z.int().min(0).max(520)
const distinct = (items: string[]) => items.length === new Set(items.map(x => x.normalize('NFKC').trim())).size
const varValue = z.union([z.number().finite(), text(300, false)]).nullable()
const labVariable = obj({
  id: varId,
  label: text(100),
  hint: text(300, false),
  kind: z.enum(['binary', 'select', 'number', 'constraint']),
  initial: varValue,
  value: varValue,
  min: z.number().finite().optional(),
  max: z.number().finite().optional(),
  step: z.number().finite().positive().optional(),
  unit: text(32, false).optional(),
  options: z.array(text(100)).min(2).max(12).optional(),
  rule: obj({
    routeIds: z.array(id).min(1).max(3),
    operator: z.enum(['min', 'max', 'equals', 'confirmed']),
    target: z.number().finite().optional(),
  }).optional(),
})

const config = obj({
  variables: z.array(labVariable).max(16).optional(),
  routes: z.array(obj({ id, label:text(100), accepted:z.boolean() })).min(2).max(3),
  lean: id.nullable(), assumption:text(300,false),
  reasons:z.array(obj({id, routeId:id, text:text()})).max(24),
  conditions:z.array(obj({
    id, label:text(100), options:z.tuple([text(100),text(100)]), reasonIds:z.array(id).max(24),
    effects:z.array(obj({routeId:id,values:z.tuple([effect,effect])})).max(3).optional(),
    weeks:z.tuple([weeks,weeks]).optional(),
  })).max(8),
  weekLimit:weeks.optional(), basis:obj({messageId:id,version:pos}).optional(),
}).refine((c:Config) => {
  const routes = c.routes.map(r => r.id), reasons = c.reasons.map(r => r.id)
  const variables = c.variables ?? []
  const special = ['none','declined','unsure']
  return distinct([...routes, ...reasons, ...c.conditions.map(r => r.id), ...variables.map(v => v.id)])
    && routes.every(r => !special.includes(r))
    && distinct(c.routes.map(r => r.label))
    && distinct([...c.conditions.map(c => c.label), ...variables.map(v => v.label)])
    && (!c.lean || special.includes(c.lean) || c.routes.some(r => r.accepted && r.id === c.lean))
    && c.reasons.every(r => routes.includes(r.routeId))
    && c.conditions.every(x => distinct(x.options) && distinct(x.reasonIds) && x.reasonIds.every(r => reasons.includes(r))
      && (c.weekLimit !== undefined) === !!x.weeks
      && (!x.effects || distinct(x.effects.map(e => e.routeId)) && x.effects.every(e => routes.includes(e.routeId))))
    && variables.every(v => {
      if (v.kind === 'number' && (v.min === undefined || v.max === undefined || v.min > v.max)) return false
      if ((v.kind === 'binary' || v.kind === 'select') && (!v.options || !distinct(v.options))) return false
      if (v.rule && (!distinct(v.rule.routeIds) || !v.rule.routeIds.every(r => routes.includes(r)))) return false
      return true
    })
})

const approved = z.literal(true)
const research = obj({
  query:text(80).refine(s => s === s.trim() && !/[\p{Cc}\p{Cf}]/u.test(s)),
  sites:z.array(z.enum(['alpha.example','beta.example'])).max(2),
  materials:z.array(obj({id,version:pos})).max(4), approved,
}).refine(r => !!(r.sites.length + r.materials.length) && distinct(r.sites) && distinct(r.materials.map(m => m.id)))
const money = {tier:z.enum(['quick','standard','deep']), funding:z.enum(['team','personal']), approvedCostLimit:pos}
const base = {requestId:id, expectedVersion:z.int().nonnegative(), topic:pos}
const command = <K extends DecisionCommand['kind'], S extends z.ZodRawShape>(kind:K, shape:S) =>
  obj({...base,kind:z.literal(kind),...shape})

const schema = z.union([
  command('decision_init',{config,text:text(4000)}),
  command('decision_configure',{config}),
  command('decision_value',{conditionId:id,value:bit.nullable()}),
  command('decision_correct',{conditionId:id,value:bit}),
  command('decision_undo',{correctionId:id}),
  command('decision_reset',{}), command('decision_freeze',{name:text(100).optional(),archived:z.boolean().optional()}),
  command('decision_archive',{scenarioId:id,archived:z.boolean()}),
  command('decision_draft',{stance:text(),reason:text(1000,false),next:text(300,false)}),
  command('decision_decline',{}), command('decision_save',{}),
  command('decision_delete_version',{versionId:id}),
  command('decision_compare',{leftId:id,rightId:id}),
  command('decision_classify',{comparisonId:id,diffId:id,choice:z.enum(['fact','preference','assumption','other'])}),
  command('decision_history_grant',{sourceMatterId:id,sourceTopic:pos,versionId:id,conditionId:id}),
  command('decision_history_use',{referenceId:id}),command('decision_history_revoke',{referenceId:id}),
  command('decision_run',{...money,purpose:z.literal('profile'),pauseBeforeReview:z.boolean().optional(),research:research.optional()}),
  command('decision_run',{...money,purpose:z.literal('research'),research}),
  command('decision_run',{...money,purpose:z.literal('changes'),comparisonId:id,authorize:approved}),
  command('decision_run',{...money,purpose:z.literal('experiment'),scenarioId:id}),
  command('decision_resume',{runId:id,runVersion:pos,approved}),
  command('decision_cancel',{runId:id}),command('decision_cancel',{targetRequestId:id}),
  command('decision_revoke',{runId:id}),
  command('decision_node',{boardId:id,nodeId:id,action:z.enum(['seen','accept','reject','supplement','select']),text:text().optional()}),
])
export function parseDecision(raw:unknown):DecisionCommand {
  const result = schema.safeParse(raw)
  if (!result.success) throw new Error('invalid')
  const x = result.data
  if (x.requestId.startsWith('__prism_')) throw new Error('invalid')
  if (x.kind === 'decision_run') {
    if (x.tier === 'deep' && x.funding !== 'personal' ||
        x.approvedCostLimit > limitsFor({mode:'task',tier:x.tier,funding:x.funding} as Parameters<typeof limitsFor>[0]).costMicroCny)
      throw new Error('invalid')
  }
  if (x.kind === 'decision_node' && (x.action === 'supplement') !== !!x.text) throw new Error('invalid')
  return x
}
