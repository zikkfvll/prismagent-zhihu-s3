import { registry, type SourceRef } from '@prism/tools/registry'
import type { ActionKind, Purpose, RunProfile, Scope, ToolScope } from './ports.ts'

interface SearchGrant {
  scope: Scope
  version: number
  expiresAtMs: number
  queries: readonly string[]
  platforms: readonly string[]
  readOriginal: boolean
}

// 策略还要表示未注册的检索能力。只有注册表中存在且获准的名字可以发给模型。
export interface PolicyContext extends Pick<ToolScope, 'role' | 'grantVersion'> {
  allowedTools: readonly string[]
  readableRefs: readonly string[]
  scope: Scope
  nowMs: number
  grant?: SearchGrant
  tools: readonly { name: string, kind: 'read' | 'search' | 'original' }[]
  remainingActions: number
  canAffordSearch: boolean
  canStartTask: boolean
  purposes: readonly Purpose[]
  denied: readonly Purpose[] // 同轮按用途记录，与检索词无关
  reopened: readonly Purpose[] // 仅由用户在拒绝后主动重提
  askable: readonly string[] // 本次上下文中未关闭、可问用户的疑问代号
  ready: boolean // 结构和五层原料均合格
  maxImpact: number
  suggestStop?: boolean // 有完整影响矩阵则以 §11.6 的净值为准；缺失时保留 §7.11 基线。
  continueRequested: boolean
}

function canRequest(ctx: PolicyContext, purpose: Purpose) {
  return ctx.purposes.includes(purpose) && (!ctx.denied.includes(purpose) || ctx.reopened.includes(purpose))
}

// 定义按版本固定。每次取当前上下文，保留稳定顺序，授权变化立即反映到目录。
export function allowedActions(profile: RunProfile, ctx: PolicyContext): ActionKind[] {
  if (ctx.role !== 'main' || !(ctx.remainingActions > 0)) return []
  const actions: ActionKind[] = []
  if (profile.mode === 'chat') actions.push('answer')
  if (ctx.askable.length) actions.push('ask_user')
  if (ctx.canStartTask && ctx.purposes.some(purpose => canRequest(ctx, purpose))) actions.push('request_permission')
  actions.push('propose')
  if (profile.mode === 'task') actions.push('plan', 'report')
  return actions
}

type Action =
  | { kind: Exclude<ActionKind, 'ask_user' | 'request_permission'> }
  | { kind: 'request_permission', purpose: Purpose }
  | { kind: 'ask_user', fills: string }
  | { kind: 'ask_user', choice: 'continue_or_generate' } // 由程序识别的固定问法

export function checkAction(profile: RunProfile, ctx: PolicyContext, action: Action) {
  if (!allowedActions(profile, ctx).includes(action.kind)) return 'action_denied'
  if (action.kind === 'request_permission' && !canRequest(ctx, action.purpose)) return 'purpose_denied'
  if (action.kind === 'ask_user') {
    const offer = ctx.ready && (ctx.suggestStop ?? ctx.maxImpact < 0.3) && !ctx.continueRequested
    if ('choice' in action) return offer ? null : 'not_askable'
    if (offer) return 'offer_generation'
    if (!ctx.askable.includes(action.fills)) return 'not_askable'
  }
  return null
}

function currentGrant(ctx: PolicyContext) {
  const { grant, scope } = ctx
  return grant && ctx.canAffordSearch && grant.version === ctx.grantVersion && grant.expiresAtMs > ctx.nowMs
    && grant.scope.userId === scope.userId && grant.scope.matterId === scope.matterId
    && grant.scope.topicRevision === scope.topicRevision ? grant : undefined
}

export function allowedTools(profile: RunProfile, ctx: PolicyContext): string[] {
  if (!(ctx.remainingActions > 0) || (profile.mode === 'chat' && ctx.role !== 'main')) return []
  const grant = currentGrant(ctx)
  return ctx.tools.filter(tool => {
    if (!ctx.allowedTools.includes(tool.name)) return false
    if (tool.kind === 'read') return true
    if (profile.mode === 'chat') return false
    if (!grant || !grant.platforms.length || !grant.queries.length) return false
    return tool.kind === 'search' || (tool.kind === 'original' && grant.readOriginal)
  }).map(tool => tool.name)
}

interface ToolIdentity { name: string, digest: string, resultVersion: number }
interface Invocation extends ToolIdentity { grantVersion: number, query?: string, platform?: string, ref?: string }

// 派发和使用结果前分别传入最新快照。参数摘要和结果版本由服务端生成。
export function checkTool(
  profile: RunProfile, ctx: PolicyContext, call: Invocation, phase: 'dispatch' | 'use',
  previous: readonly ToolIdentity[] = [],
) {
  if (!allowedTools(profile, ctx).includes(call.name)) return 'tool_denied'
  if (call.grantVersion !== ctx.grantVersion) return 'grant_changed'
  const tool = ctx.tools.find(t => t.name === call.name)
  if (tool?.kind !== 'read') {
    const grant = currentGrant(ctx)
    if (!grant || !call.platform || !grant.platforms.includes(call.platform)
      || !call.query || !grant.queries.includes(call.query)) return 'outside_grant'
    if (tool?.kind === 'original' && (!call.ref || !ctx.readableRefs.includes(call.ref))) return 'outside_grant'
  }
  if (phase === 'dispatch' && previous.some(p => p.name === call.name && p.digest === call.digest
    && p.resultVersion === call.resultVersion)) return 'repeated_tool'
  return null
}

// 只把已注册且符合当前策略的动作投影到 #7；未授权的材料不进入引用表。
export function toolScope(
  profile: RunProfile, ctx: PolicyContext, invocation: string, purpose: string, refs: readonly SourceRef[],
): ToolScope {
  const actions = allowedActions(profile, ctx)
  const reads = allowedTools(profile, ctx)
  return {
    mode: profile.mode, role: ctx.role, grantVersion: ctx.grantVersion, invocation, purpose,
    allowed: registry.map(entry => entry.name).filter(name =>
      name === 'read_source' || name === 'locate_quote' || name === 'search_materials'
        ? reads.includes(name) && (name !== 'search_materials' || profile.mode === 'chat' && ctx.role === 'main')
        : actions.includes(name)),
    readable: refs.filter(row => ctx.readableRefs.includes(row.ref)),
  }
}
