import { arr, bool, compile, int, lit, map, nul, nullable, num, obj, oneOf, opt, str, tuple, union } from '@earendil-works/pi-schema'
import type { ParseResult, Schema, Static, ValidationError } from '@earendil-works/pi-schema'
import { COMMAND_SPECS, requiresRevision } from './commands.ts'
import type { CommandName, ImplementedCommand } from './commands.ts'
import { LAB_CONDITION_LIMIT, LAB_ROUTE_LIMIT, validNumberVariable } from './domain/labConfig.ts'
import { LEDGER_CONDITION_LABEL_MAX, LEDGER_CONDITION_VALUE_MAX, LEDGER_EFFECT_NOTE_MAX, LEDGER_ROUTE_LABEL_MAX } from './domain/ledger.ts'
import { UUID_V7_PATTERN } from './domain/id.ts'
import { scenarioGuides } from './domain/scenarios.ts'
import type { ApiErrorBody } from './index.ts'

export const KNOWN_COMMAND_TYPES: readonly CommandName[] = Object.keys(COMMAND_SPECS) as CommandName[]
export type KnownCommandType = CommandName

/** 04 §1.2：先读闭合信封，命令参数在分流后校验。 */
export const CommandRequestSchema = obj({
  requestId: str({ minLength: 8, maxLength: 64, pattern: UUID_V7_PATTERN }),
  expectedRevision: opt(int({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })),
  matterId: opt(str()),
  command: obj({ type: str() }, { open: true }),
})

const envelopeValidator = compile(CommandRequestSchema)
const text = str()
const nonEmptyText = str({ minLength: 1, pattern: '\\S' })
const id = str({ minLength: 1 })
const scenario = oneOf(['career', 'research'])
const slot = oneOf(['topic', 'routes', 'lean', 'reason', 'limit', 'deadline', 'experience'])
const kind = oneOf(['可选方向', '可能原因', '可能没想到', '可以试做'])
const category = oneOf([
  'background', 'education', 'career', 'skills', 'goals', 'interests', 'values', 'risk', 'constraints', 'memory',
])
const choice = oneOf([0, 1])
const layerIndex = int({ minimum: 0, maximum: 4 })
const rating = int({ minimum: 0, maximum: 3 })
const note = obj({ id, text })
const ledgerLabel = (limit: number) => str({ minLength: 1, maxLength: limit, pattern: '\\S' })
const routeFields = { label: ledgerLabel(LEDGER_ROUTE_LABEL_MAX), detail: opt(str({maxLength:2000})) }
const membership = { routeIds: arr(id), conditionIds: arr(id) }
const labValue = union([num(), text, nul()])
const variableFields = {
  label: nonEmptyText, kind: oneOf(['binary', 'select', 'number', 'constraint']), hint: text, initial: labValue,
  min: opt(num()), max: opt(num()), step: opt(num()), unit: opt(text), options: opt(arr(text)),
  rule: opt(obj({ routeIds: arr(id), operator: oneOf(['min', 'max', 'equals', 'confirmed']), target: opt(num()) })),
}
const labSpec = obj(variableFields)
const reviewText = str({maxLength:2000})
const reviewFields = obj({
  topic:opt(reviewText), routes:opt(reviewText), lean:opt(reviewText), reason:opt(reviewText),
  limit:opt(reviewText), deadline:opt(reviewText), experience:opt(reviewText),
})
const reviewIds = arr(str({maxLength:150}), {maxItems:100})
const reviewComparison = obj({personal:reviewText, status:oneOf(['尚未确认', '符合', '存在差异']), relation:oneOf(['待核对', '支持', '反驳', '限定', '背景']), target:reviewText,
  difference:reviewText, basis:str({maxLength:40000})})
const reviewVariable = obj({ ...variableFields, draftId: id })
const reviewPatch = obj({
  fields:opt(reviewFields), claim:opt(nullable(obj({topic:reviewText,fields:reviewFields}))),
  premises:opt(arr(note,{maxItems:100})), confirmedPremises:opt(nullable(str({maxLength:32000}))),
  comparisons:opt(map(reviewComparison)), hiddenCandidates:opt(reviewIds), metricIds:opt(reviewIds),
  metricDraft:opt(map(nullable(num()))), stagedVariables:opt(arr(reviewVariable,{maxItems:8})),
})
export type ReviewPatch = Static<typeof reviewPatch>
// The archived result may carry display metadata from the release artwork. The
// Worker checks ownership, route membership and current variable values before freezing.
const frozenVariable = obj({id, label:text, kind:oneOf(['binary','number','select','constraint'])}, {open:true})
const verdict = obj({id, text, state:oneOf(['yes','no','unknown']), basis:text, context:text}, {open:true})
const lines = arr(text)
const frozenPlan = obj({
  route:note, subtitle:text, feasibility:text, signature:text, reasons:arr(verdict), satisfied:arr(verdict),
  unmet:arr(verdict), uncertain:arr(verdict), benefits:lines, risk:lines, scope:lines, verification:lines,
  next:lines, effects:lines, conditions:lines,
  checkpoints:arr(obj({id,kind:oneOf(['condition','risk','outlook']),label:text,state:oneOf(['yes','no','unknown']),text})),
})
const experiment = obj({seq:int({minimum:0,maximum:Number.MAX_SAFE_INTEGER}), matter:id, pin:nullable(id), snapshot:obj({
  routes:arr(note), variables:arr(frozenVariable), values:map(labValue), results:arr(frozenPlan),
})})
const judgment = obj({ stance:text, reasons:arr(note), conditions:arr(note), confidence:text, next:text,
  uncertainty:opt(str({maxLength:2000})), experiment:opt(nullable(experiment)) })
const snapshotName = str({ minLength: 1, maxLength: 100, pattern: '\\S' })

function command<const T extends ImplementedCommand, const P extends Record<string, Schema | ReturnType<typeof opt>>>(
  type: T, properties: P,
) {
  return obj({ ...properties, type: lit(type) })
}

const schemas = {
  start: command('start', {
    topic: str({ minLength: 1, maxLength: 500, pattern: '\\S' }), scenario,
    selectedProfileIds: opt(arr(id, { maxItems: 5 })), entry: opt(oneOf(['explore', 'lab'])), sampleId: opt(scenario),
  }),
  openDraft: command('openDraft', { id }),
  deleteDraft: command('deleteDraft', { id }),
  // A1.chat 的提问不带 slot（T-CHAT）；只有点清单缺项发起的指定追问带 slot。
  answer: command('answer', { slot: opt(slot), question: text, text, skip: bool() }),
  retractAnswer: command('retractAnswer', { slot }),
  undoAnswer: command('undoAnswer', {}),
  continueChat: command('continueChat', {}),
  askSlot: command('askSlot', { slot }),
  editClaim: command('editClaim', { text: nonEmptyText, changeType: oneOf(['wording', 'decision']) }),
  reframeTopic: command('reframeTopic', {}),
  detachProfile: command('detachProfile', { id }),
  carryToExplore: command('carryToExplore', {}),
  assist: union([
    command('assist',{ mode:oneOf(['fact','add','ask']),text:nonEmptyText,place:oneOf(['board','lab']),kind:opt(kind) }),
    command('assist',{ mode:lit('ask'),place:lit('lab'),text:nonEmptyText,routeId:id }),
    command('assist',{ mode:lit('effects'),conditionId:id }),
  ]),
  resolvePendingChange: command('resolvePendingChange', { id, decision: oneOf(['confirm', 'keep']) }),
  board: command('board', {}),
  clue: union([
    command('clue', { id, op: lit('edit'), text: nonEmptyText }),
    command('clue', { id, op: oneOf(['pick', 'accept', 'remove']), text: opt(text) }),
  ]),
  material: command('material', { text: nonEmptyText }),
  geoBegin: command('geoBegin', { index: layerIndex }),
  geoVisit: command('geoVisit', { index: layerIndex, excavated: opt(bool()) }),
  geoAnnotate: union([command('geoAnnotate', {
    key: nonEmptyText, status: opt(oneOf(['已认可', '有疑问', '待验证'])),
    notes: opt(arr(str({ maxLength: 500 }), { maxItems: 20 })), impact: opt(rating), control: opt(rating),
  }), command('geoAnnotate', {key:lit('decision-review'),review:reviewPatch})]),
  labCarry: command('labCarry', {}),
  setup: command('setup', membership),
  configure: command('configure', membership),
  labRoutes: command('labRoutes', { routeIds: arr(id) }),
  route: union([
    command('route', { op: lit('add'), ...routeFields }),
    command('route', { op: lit('rename'), id, ...routeFields }),
    command('route', { op: oneOf(['accept', 'reject', 'withdraw', 'lean']), id }),
    command('route', { op: lit('withdraw'), targets: arr(obj({ id, revision: int({ minimum: 1 }) }), { minItems: 1 }) }),
  ]),
  condition: union([
    command('condition', { op: oneOf(['accept', 'reject']), id }),
    command('condition', { op: lit('edit'), id, label: ledgerLabel(LEDGER_CONDITION_LABEL_MAX),
      values: tuple([ledgerLabel(LEDGER_CONDITION_VALUE_MAX), ledgerLabel(LEDGER_CONDITION_VALUE_MAX)]),
      detail: opt(str({maxLength:2000})) }),
  ]),
  conditionEffect: command('conditionEffect', { conditionId: id, routeId: id, value: choice,
    effect: oneOf(['favor', 'against', 'none']), note: opt(str({maxLength:LEDGER_EFFECT_NOTE_MAX})) }),
  labValue: command('labValue', { id, value: labValue }),
  labAdd: command('labAdd', { spec: labSpec }),
  labRemove: command('labRemove', { id }),
  labReset: command('labReset', {}),
  reason: union([
    command('reason', { id, op: oneOf(['link', 'remove']), condition: opt(id), value: opt(choice) }),
    command('reason', { id, op: lit('edit'), text: ledgerLabel(1000) }),
  ]),
  linkReason: command('linkReason', { reasonId: id, routeId: id }),
  useReference: command('useReference', { id, condition: id }),
  correct: command('correct', { condition: id, value: choice }),
  undo: command('undo', { id }),
  labSaveScenario: command('labSaveScenario', { name: snapshotName, base: opt(id) }),
  labArchive: command('labArchive', { name: nonEmptyText }),
  labUnarchive: command('labUnarchive', { id }),
  save: command('save', { judgment }),
  decline: command('decline', {}),
  reference: command('reference', { version: id }),
  revoke: command('revoke', { id }),
  deleteVersion: command('deleteVersion', { id }),
  deleteSeries: command('deleteSeries', { id }),
  profile: command('profile', { id: opt(id), slot, text: nonEmptyText }),
  profileSave: command('profileSave', { id: opt(id), text: nonEmptyText, category }),
  removeProfile: command('removeProfile', { id }),
  profileReflect: command('profileReflect', {
    id: opt(id), matter: opt(id), version: opt(id), text: nonEmptyText, topic: opt(text),
  }),
  profileRemoveReflection: command('profileRemoveReflection', { id }),
  profileClear: command('profileClear', {}),
} satisfies Record<ImplementedCommand, Schema>

type OnlineCommand = Static<(typeof schemas)[ImplementedCommand]>
export type CommandRequestInput = Omit<Static<typeof CommandRequestSchema>, 'command'> & { command: OnlineCommand }
type RejectedRequest = {
  ok: false
  status: 400 | 422
  error: ApiErrorBody<'INVALID_ARGUMENT' | 'RULE_VIOLATION'>
  errors: ValidationError[]
}
export type CommandRequestResult = Extract<ParseResult<CommandRequestInput>, { ok: true }> | RejectedRequest

const validators = new Map(Object.entries(schemas).map(([name, schema]) => [name, compile(schema)]))

function badRequest(errors: ValidationError[], details?: ApiErrorBody['details']): RejectedRequest {
  const field = errors[0]?.path.replace(/^\/command\//, '/').slice(1).replaceAll('/', '.') || 'command'
  return { ok: false, status: 400, error: { code: 'INVALID_ARGUMENT', message: '请求参数无效。', details: details ?? { field } }, errors }
}

const DENIED_MESSAGE: Partial<Record<string, string>> = {
  route_count: '岔路需要 2–3 条路线，请补齐后再开始比较。',
  condition_limit: '请选择 1–8 个条件后再开始比较。',
}

function denied(reason: 'offline_only' | 'frontend_only' | 'version_required' | 'route_count' | 'condition_limit', path: string): RejectedRequest {
  return {
    ok: false, status: 422, error: { code: 'RULE_VIOLATION', message: DENIED_MESSAGE[reason] ?? '该操作不符合使用条件。', details: { reason } },
    errors: [{ path, keyword: 'rule', message: reason }],
  }
}

/** 用于线上命令入口。归属、事务与幂等校验在调用方用权威状态完成。 */
export function validateCommandRequest(value: unknown): CommandRequestResult {
  const envelope = envelopeValidator.validate(value)
  if (!envelope.ok) return badRequest(envelope.errors)
  const { type } = envelope.value.command
  if (!Object.hasOwn(COMMAND_SPECS, type)) {
    return badRequest([{ path: '/command/type', keyword: 'enum', message: 'unknown command' }], { reason: 'unknown_command' })
  }
  const spec = COMMAND_SPECS[type as CommandName]
  if ('reject' in spec) return denied(spec.reject, '/command/type')
  const validator = validators.get(type)
  if (!validator) return badRequest([{ path: '/command/type', keyword: 'enum', message: 'command has no interface' }])
  if ((type === 'configure' || type === 'setup') && 'routes' in envelope.value.command) {
    return badRequest([{ path: '/command/routes', keyword: 'deprecated', message: 'use route command' }],
      { field: 'routes', reason: 'use_route_command' })
  }
  const result = validator.validate(envelope.value.command)
  if (!result.ok) return badRequest(result.errors.map(e => ({ ...e, path: '/command' + e.path })))

  const command: OnlineCommand = result.value
  const revision = envelope.value.expectedRevision
  const needsRevision = requiresRevision(command)
  if (needsRevision !== (revision !== undefined) || (['editClaim', 'reframeTopic'].includes(command.type) && revision === 0)) {
    const keyword = revision === undefined ? 'required' : 'revision'
    return badRequest([{ path: '/expectedRevision', keyword, message: 'invalid revision for command' }])
  }
  if (command.type === 'start' && command.sampleId !== undefined &&
    (command.sampleId !== command.scenario || command.topic !== scenarioGuides[command.sampleId].prompt)) {
    return badRequest([{ path: '/command/sampleId', keyword: 'sample', message: 'scenario or topic does not match sample' }])
  }
  if (command.type === 'configure' || command.type === 'setup' || command.type === 'labRoutes') {
    const { routeIds } = command
    if (routeIds.length < 2 || routeIds.length > LAB_ROUTE_LIMIT || new Set(routeIds).size !== routeIds.length)
      return denied('route_count', '/command/routeIds')
    if ('conditionIds' in command && (command.conditionIds.length > LAB_CONDITION_LIMIT ||
        new Set(command.conditionIds).size !== command.conditionIds.length))
      return denied('condition_limit', '/command/conditionIds')
  }
  if (command.type === 'geoAnnotate' && 'review' in command &&
    command.review.stagedVariables?.some(variable => !validNumberVariable(variable))) {
    return badRequest([{ path:'/command/review/stagedVariables', keyword:'range', message:'invalid number variable' }])
  }
  if (command.type === 'labAdd' && !validNumberVariable(command.spec)) {
    return badRequest([{ path:'/command/spec', keyword:'range', message:'invalid number variable' }])
  }
  if (command.type === 'profileReflect' && command.id === undefined && !command.version) {
    return denied('version_required', '/command/version')
  }
  return { ok: true, value: value as CommandRequestInput }
}

export function checkCommandRequest(value: unknown): value is CommandRequestInput {
  return validateCommandRequest(value).ok
}
