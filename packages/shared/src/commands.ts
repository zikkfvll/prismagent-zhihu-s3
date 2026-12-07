// ---------------------------------------------------------------------------
// 命令（04 §4.10）
// ---------------------------------------------------------------------------

type Disposition = {
  channel: 'V' | 'M' | null
  reject?: 'offline_only' | 'frontend_only'
}

type CommandSpec = Disposition & {
  revision: 'always' | 'onEdit' | 'onReview' | 'onEffects' | 'never'
  added?: true // §4.10 中 v4 之后新增的命令
}

export const COMMAND_SPECS = {
  start: { channel: 'V', revision: 'never' },
  openDraft: { channel: 'V', revision: 'never', added: true },
  deleteDraft: { channel: 'V', revision: 'never' },
  answer: { channel: 'M', revision: 'never' },
  retractAnswer: { channel: 'M', revision: 'never' },
  undoAnswer: { channel: 'M', revision: 'never', added: true },
  continueChat: { channel: 'M', revision: 'never' },
  askSlot: { channel: 'M', revision: 'never' },
  // expectedRevision 取自主张编辑器打开时的 Matter.topicRevision。
  editClaim: { channel: 'M', revision: 'always' },
  reframeTopic: { channel: 'M', revision: 'always', added: true },
  detachProfile: { channel: 'M', revision: 'never' },
  carryToExplore: { channel: 'M', revision: 'never' },
  assist: { channel: 'M', revision: 'onEffects' },
  resolvePendingChange: { channel: 'M', revision: 'always', added: true },
  board: { channel: 'M', revision: 'never' },
  clue: { channel: 'M', revision: 'onEdit' },
  material: { channel: 'M', revision: 'never' },
  geoBegin: { channel: 'M', revision: 'never' },
  geoVisit: { channel: 'M', revision: 'never' },
  geoAnnotate: { channel: 'M', revision: 'onReview' },
  labCarry: { channel: 'M', revision: 'never' },
  setup: { channel: 'M', revision: 'always' },
  configure: { channel: 'M', revision: 'always' },
  route: { channel: 'M', revision: 'always', added: true },
  labRoutes: { channel: 'M', revision: 'always', added: true },
  condition: { channel: 'M', revision: 'always', added: true },
  conditionEffect: { channel: 'M', revision: 'always', added: true },
  labValue: { channel: 'M', revision: 'never' },
  labAdd: { channel: 'M', revision: 'never' },
  labRemove: { channel: 'M', revision: 'never' },
  labReset: { channel: 'M', revision: 'never' },
  reason: { channel: 'M', revision: 'always' },
  linkReason: { channel: 'M', revision: 'always', added: true },
  useReference: { channel: 'M', revision: 'never' },
  correct: { channel: 'M', revision: 'always' },
  undo: { channel: 'M', revision: 'always' },
  labSaveScenario: { channel: 'M', revision: 'never' },
  labArchive: { channel: 'M', revision: 'never' },
  labUnarchive: { channel: 'V', revision: 'never' },
  save: { channel: 'M', revision: 'never' },
  decline: { channel: 'M', revision: 'never' },
  reference: { channel: 'M', revision: 'never' },
  revoke: { channel: 'M', revision: 'never' },
  deleteVersion: { channel: 'V', revision: 'never' },
  deleteSeries: { channel: 'V', revision: 'never' },
  profile: { channel: 'V', revision: 'onEdit' },
  profileSave: { channel: 'V', revision: 'onEdit' },
  removeProfile: { channel: 'V', revision: 'never' },
  profileReflect: { channel: 'V', revision: 'onEdit' },
  profileRemoveReflection: { channel: 'V', revision: 'never' },
  profileClear: { channel: 'V', revision: 'never' },
  reset: { channel: 'V', reject: 'offline_only', revision: 'never' },
  profileImport: { channel: 'V', reject: 'offline_only', revision: 'never' },
  profileAppearance: { channel: null, reject: 'frontend_only', revision: 'never' },
  switch: { channel: null, revision: 'never' },
  pin: { channel: null, revision: 'never' },
  factText: { channel: null, revision: 'never' },
  addClue: { channel: null, revision: 'never' },
  addCondition: { channel: null, revision: 'never' },
  labFromBoard: { channel: null, revision: 'never' },
} as const satisfies Record<string, CommandSpec>

export type CommandName = keyof typeof COMMAND_SPECS
export type ImplementedCommand = {
  [K in CommandName]: (typeof COMMAND_SPECS)[K] extends { reject: string } | { channel: null } ? never : K
}[CommandName]

const commandNames = Object.keys(COMMAND_SPECS) as CommandName[]
const specs: Readonly<Record<CommandName, CommandSpec>> = COMMAND_SPECS

/** 通道与本地拦截原因；channel 为 null 且无 reject 的命令没有接口。 */
export const COMMAND_DISPOSITION = Object.fromEntries(commandNames.map(name => {
  const { channel, reject } = specs[name]
  return [name, reject ? { channel, reject } : { channel }]
})) as Readonly<Record<CommandName, Readonly<Disposition>>>

export const COMMANDS_IMPLEMENTED: readonly ImplementedCommand[] = commandNames.filter((name): name is ImplementedCommand =>
  specs[name].channel !== null && !specs[name].reject)
export const COMMANDS_VISITOR_SCOPE: readonly CommandName[] = commandNames.filter(name => specs[name].channel === 'V')
export const COMMANDS_MATTER_SCOPE: readonly ImplementedCommand[] = COMMANDS_IMPLEMENTED.filter(name => specs[name].channel === 'M')
export const COMMANDS_REJECTED_ONLINE: readonly CommandName[] = commandNames.filter(name => specs[name].reject === 'offline_only')
export const COMMANDS_BROWSER_ONLY: readonly CommandName[] = commandNames.filter(name => specs[name].reject === 'frontend_only')
export const COMMANDS_NO_INTERFACE: readonly CommandName[] = commandNames.filter(name => specs[name].channel === null && !specs[name].reject)

/** 无条件必填；条件命令须用 requiresRevision 检查实际操作。 */
export const REVISION_REQUIRED_COMMANDS: readonly CommandName[] = commandNames.filter(name => specs[name].revision === 'always')

export function requiresRevision<C extends { type: CommandName; op?: string; id?: string; key?: string; mode?: string; routeId?: string }>(command: C): boolean {
  const rule = specs[command.type].revision
  // 指定路线的提问绑定那一刻的实验结果；结果一变就要重新提问，不能沿用旧修订号。
  if (rule === 'onEffects') return command.mode === 'effects' || (command.mode === 'ask' && command.routeId !== undefined)
  if (rule === 'onReview') return command.key === 'decision-review'
  if (rule === 'onEdit') return command.type === 'clue' ? command.op === 'edit' : command.id !== undefined
  return rule === 'always'
}

const addedCount = commandNames.filter(name => specs[name].added).length
export const COMMAND_COUNTS = {
  original: commandNames.length - addedCount,
  added: addedCount,
  total: commandNames.length,
  exposed: COMMANDS_IMPLEMENTED.length,
  visitorScope: COMMANDS_VISITOR_SCOPE.length,
  visitorExposed: COMMANDS_IMPLEMENTED.filter(name => specs[name].channel === 'V').length,
  matterExposed: COMMANDS_MATTER_SCOPE.length,
} as const
