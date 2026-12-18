import type { ReactNode, ComponentType } from 'react'
import type { Snapshot } from './types'

export type Mode = 'normal' | 'readonly'
export type Progress = { type: string; requestId: string; [key: string]: unknown }
export type DecisionProps = {
  snapshot: Snapshot
  persisted: boolean
  mode: Mode
  isolated: boolean
  deleted: (status?: 'sealed' | 'deleted') => void
  recheckAccess: () => void
  command: <T = unknown>(kind: string, fields?: Record<string, unknown>, options?: { requestId?: string }) => Promise<T>
  refresh: () => Promise<Snapshot>
  pending: readonly { kind: string; requestId: string }[]
  progress: Record<string, Progress>
  openChat: (draft?: string) => void
  openMaterial: () => void
  openDecision: () => void
  openPrivacy: () => void
}
export type Features = Snapshot['features'] & { decisions: boolean }
export type AccessProps = {
  startSession: (invite?: string) => Promise<void>
  revision: number
  children: (mode: Mode, isolated: boolean, features?: Features) => ReactNode
}
export type Slots = {
  Decision?: ComponentType<DecisionProps>
  Privacy?: ComponentType<DecisionProps>
  Access?: ComponentType<AccessProps>
}
