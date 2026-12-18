import type { Board, DecisionCommand, DecisionReceipt, Plan } from '../../../../packages/contracts/src/decision'

type Fields<T> = T extends unknown ? Omit<T, 'requestId' | 'expectedVersion' | 'topic'> : never
export type Command = Fields<DecisionCommand>
export type Send = (command: Command) => Promise<DecisionReceipt | undefined>
export type RequestPlan =
  | { purpose: 'profile' | 'research' }
  | { purpose: 'experiment'; scenarioId: string }
  | { purpose: 'changes'; comparisonId: string }
export type Controls = {
  send: Send
  blocked: boolean
  readonly: boolean
  version: number
  canRun: boolean
  plan: (request: RequestPlan) => void
}
export const purposes = {
  profile: '生成认知剖面', research: '核对材料', experiment: '解释试算', changes: '解释版本变化',
} satisfies Record<Plan['purpose'], string>
export const effects = { favor: '有利', against: '不利', none: '无影响' }
export const bits = [0, 1] as const
export const readOnlyBoard = (board: Board) =>
  !!board.readOnly || board.layers.some(layer => layer.nodes.some(node => !node.basisKind))
export const withCheck = <T>(values: T[], value: T, checked: boolean) =>
  checked ? [...values, value] : values.filter(item => item !== value)
