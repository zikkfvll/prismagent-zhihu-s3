// /api/p1 的公开投影。这里不接收模型的工具参数、原始输出或任何凭据。
export type Message = { id: string; version: number; text: string }
export type Span = { start: number; end: number; quote: string }
export type Citation = Span & {
  ref: string; kind: 'message' | 'memory' | 'source'; messageId: string; version: number; allowed: true; local?: boolean
}
export type Tier = 'quick' | 'standard' | 'deep'
export type Permission = { reason: string } & (
  | { purpose: 'start_task'; task: { goal: string; plan: string[]; tier: Tier } }
  | { purpose: 'search'; search: { queries: string[]; platforms: string[] } }
  | { purpose: 'read_history'; history: { versions: string[] } }
  | { purpose: 'use_memory'; memory: { items: string[] } }
)
export type Answer = {
  requestId: string; runId: string; source: 'model' | 'program'; question?: string; citations: Citation[]
  reply: { name: 'request_permission'; args: Permission }
    | { name: 'answer'; args: { text: string; cites: string[]; next?: { label: string; command: string }[] } }
}
export type Rights = { excerpt: boolean; retain: boolean; recommend: boolean; cite: boolean; crossDomain: false }
export type Memory = {
  id: string; revision: number; scope: { matterId: string; topic: number }; sourceId: string; sourceVersion: number
  subject: string; slot: string; unit: string; polarity: 'positive' | 'negative'
  validFrom: number | null; validTo: number | null
  exactSpan: Span; shared: boolean; endUncertain: boolean; conflicts?: string[]
}
type Question = { question: string; why: string; options: { text: string; exclusive: boolean }[]; multi: boolean }
export type Task = {
  runId: string; runVersion: number; plan: string[]; steps: number; tier: Tier; funding: 'personal' | 'team'
  status: 'running' | 'paused' | 'done' | 'partial' | 'cancelled' | 'stale' | 'migration_required'
  budget: { limit: number; reserved: number; pending: number; settled: number }
  pause?: { action: 'ask_user'; payload: Question } | { action: 'request_permission'; payload: Permission }
  report?: { summary: string; findings: { text: string; cites: string[]; confidence: string }[]; open_questions: string[] }
  progress?: { step: number; actions: string[]; changeReason?: string }[]
  diffFields?: string[]
}
export type Snapshot = {
  matterId: string; version: number; topic: number; messages: Message[]; answers: Answer[]
  features: { memory: boolean; retrieval: boolean; taskMode: boolean }
  memories: Memory[]; rights: Rights; consentVersion: number; materials: { id: string; version: number }[]
  revokedMaterials?: { id: string; version: number }[]
  boundaries: { targetObjectKey: string; targetRevision: number; action: string; quote: string }[]
  activeTask: Task | null; tasks: Task[]; extensions?: Record<string, unknown>
}
