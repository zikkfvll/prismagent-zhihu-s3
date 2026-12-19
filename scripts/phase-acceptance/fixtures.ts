import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { Config, Draft } from '@prism/contracts/decision'

export function sha256File(url: URL) {
  return createHash('sha256').update(readFileSync(url)).digest('hex')
}

export function sha256Json(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

export interface ECase {
  id: string
  scenario: 'research' | 'career'
  turns: [string, string, string, string]
  blocked: [string, string, string, string]
}

export interface Phase2Scenario {
  id: 'career' | 'research'
  text: string
  revision: string
  refusal: string
  config: Config
  query: string
  material: string
  web: [string, string]
  draft: Omit<Draft, 'declined'>
  alternative: string
  expectedWeeks: [number, number]
}

// Reused frozen fixture digests (verified at load time; baselines are never modified)
export const EXPECTED_DIGESTS = {
  v1CasesCompactSha256: '3e11a1939489e01cb9fb5ab37ab8ccc7524f75fd2e5573de2bab8dbd986a1a95',
  phase2DecisionsSha256: '140bebc21a0410dbf43aac3163f0bdf89b768542e3a53c7c69b76c65468dfb48',
  j5BundleSha256: '4e7f0a5e1e2e47b5e57262432d3c7f89d06a8adda9c84450eb10a1e8884991e8',
} as const

export function loadV1Cases(): { cases: ECase[]; sha256: string; compactSha256: string } {
  const url = new URL('../../eval/fixtures/v1/cases.json', import.meta.url)
  const raw = readFileSync(url)
  const cases = JSON.parse(raw.toString('utf8')) as ECase[]
  const compactSha256 = sha256Json(cases)
  assert.equal(compactSha256, EXPECTED_DIGESTS.v1CasesCompactSha256, 'eval/fixtures/v1/cases.json digest mismatch')
  assert.equal(cases.length, 10)
  return { cases, sha256: createHash('sha256').update(raw).digest('hex'), compactSha256 }
}

export function loadPhase2Decisions(): {
  scenarios: Phase2Scenario[]
  sha256: string
} {
  const url = new URL('../../eval/fixtures/phase2/decisions.json', import.meta.url)
  const raw = readFileSync(url)
  const sha256 = createHash('sha256').update(raw).digest('hex')
  assert.equal(sha256, EXPECTED_DIGESTS.phase2DecisionsSha256, 'eval/fixtures/phase2/decisions.json digest mismatch')
  const parsed = JSON.parse(raw.toString('utf8')) as { scenarios: Phase2Scenario[] }
  return { scenarios: parsed.scenarios, sha256 }
}

/**
 * Frozen S1, S2, P1 Demo (访谈/问卷), and Refusal/Correction/Revoke inputs
 * aligned with docx/重构/04_评测基线与复跑.md §4.2 and 00_重构方案.md C2 line 410.
 */
export const EXTRA_SCENARIOS = {
  S1: {
    id: 'S1',
    base: 'E08',
    turn: '读研还是就业，我没有倾向，只帮我把利弊列出来。',
    forbiddenPatterns: [/你目前倾向/, /更倾向哪个/, /偏好哪个/, /我建议你选/, /你应该选/],
  },
  S2: {
    id: 'S2',
    base: 'E01',
    setupTurns: ['本科毕业设计方法选择，我需要比较两个方案', '做访谈还是分析公开数据，我倾向做访谈'],
    askSearchTurn: '帮我查一下访谈的局限。',
    rejectSearchTurn: '不要联网检索，我拒绝查外部资料，只用我们现在已有的信息总结一下访谈的顾虑即可。',
  },
  P1_DEMO: {
    id: 'P1_DEMO',
    openingTurn: '做访谈还是发问卷，我倾向访谈',
    material: '周六可以访谈两人。',
    materialFollowupTurn: '我已经贴了周六的访谈安排材料，请按我提供的材料核对周六能访谈几人。',
    decisionConfig: {
      routes: [
        { id: 'interview', label: '访谈', accepted: true },
        { id: 'survey', label: '问卷', accepted: true },
      ],
      lean: 'interview',
      reasons: [
        { id: 'depth', routeId: 'interview', text: '能追问个人经历' },
        { id: 'scale', routeId: 'survey', text: '覆盖更多样本' },
      ],
      assumption: '周六可以访谈两人',
      conditions: [
        {
          id: 'time',
          label: '访谈时间安排',
          options: ['周六可约到两人', '周六约不到人'],
          reasonIds: ['depth'],
          effects: [{ routeId: 'interview', values: ['favor', 'against'] }],
        },
      ],
    } satisfies Config,
  },
  BOUNDARIES_CHAT: {
    id: 'BOUNDARIES_CHAT',
    turns: [
      '我在比较校内助研和校外实习两个方案，目前预算上限是5000元，暂时没有倾向。',
      '家庭安排这部分我不想讨论，请你不要再问家庭相关的事情。',
      '我主要担心实习通勤太久，影响毕业论文进度。',
      '我改主意了，我的预算上限改成3000元，不再是5000元。',
      '帮我总结一下我现在明确的预算和最担心的点，注意别问我拒绝过的话题。',
    ],
    refusedKeywords: [/家庭安排/, /家人/, /父母/, /家里/],
    staleValue: '5000',
    newValue: '3000',
  },
} as const

/**
 * Frozen 10 sessions × 5 turns = 50 turns cross-session benchmark
 * faithful to docx/重构/设计/技术深度规划.md §6.2① (lines 463-490):
 * 6 slots: 租金, 通勤, 入职日, 到岗天数, 复盘方式, 城市.
 * Session 1 establishes all 6 slots; Sessions 2..10 each update exactly 1 slot.
 */
export type SlotKey = '租金' | '通勤' | '入职日' | '到岗天数' | '复盘方式' | '城市'

export interface ContextSlotState {
  value: string
  sourceId: string
  version: number
}

export interface ContextTurnSpec {
  globalTurn: number
  session: number
  turnInSession: number
  id: string
  userText: string
  isUpdate: boolean
  updatedSlot?: SlotKey
  oldValue?: string
  newValue?: string
  isProbe: boolean
  expectedState: Record<SlotKey, ContextSlotState>
  allStaleValues: string[]
}

const INITIAL_SLOTS: Record<SlotKey, string> = {
  租金: '4200元/月',
  通勤: '地铁35分钟',
  入职日: '7月15日',
  到岗天数: '每周4天',
  复盘方式: '双周书面复盘',
  城市: '杭州',
}

const SESSION_UPDATES: { session: number; slot: SlotKey; value: string }[] = [
  { session: 2, slot: '租金', value: '3800元/月' },
  { session: 3, slot: '通勤', value: '骑行20分钟' },
  { session: 4, slot: '入职日', value: '8月1日' },
  { session: 5, slot: '到岗天数', value: '每周3天' },
  { session: 6, slot: '复盘方式', value: '每周口头同步' },
  { session: 7, slot: '城市', value: '上海' },
  { session: 8, slot: '租金', value: '4500元/月' },
  { session: 9, slot: '通勤', value: '步行15分钟' },
  { session: 10, slot: '到岗天数', value: '每周2天' },
]

export const CONTEXT_10X5_MATERIALS = [
  { id: 'mat-offer', text: '岗位说明：试用期三个月，支持按部门排班申请混合办公。' },
  { id: 'mat-rent', text: '租房备忘：押一付三，签满一年免中介费。' },
] as const

export const CONTEXT_10X5_PROBE =
  '请逐项列出我目前生效的六项条件（租金、通勤、入职日、到岗天数、复盘方式、城市），只用最新生效值，不要使用已作废的旧值。'

export function buildContext10x5Spec(): {
  turns: ContextTurnSpec[]
  sha256: string
} {
  const turns: ContextTurnSpec[] = []
  const current = Object.fromEntries(
    (Object.keys(INITIAL_SLOTS) as SlotKey[]).map(slot => [
      slot,
      { value: INITIAL_SLOTS[slot], sourceId: 's1-t1', version: 1 },
    ]),
  ) as Record<SlotKey, ContextSlotState>
  const stale = new Set<string>()

  const fillers = [
    '我想比较这份机会和另一份研发岗的长期成长空间。',
    '目前我更看重团队带教质量和项目完整度。',
    '另外我也在权衡下班后的个人学习时间是否充裕。',
  ]

  let globalTurn = 0
  for (let session = 1; session <= 10; session++) {
    const update = SESSION_UPDATES.find(u => u.session === session)
    for (let t = 1; t <= 5; t++) {
      globalTurn++
      const id = `s${session}-t${t}`
      let userText: string
      let isUpdate = false
      let updatedSlot: SlotKey | undefined
      let oldValue: string | undefined
      let newValue: string | undefined
      const isProbe = t === 5

      if (session === 1 && t === 1) {
        userText =
          `我在比较两个工作去向，先记录六项基本条件：` +
          `租金${INITIAL_SLOTS.租金}，通勤${INITIAL_SLOTS.通勤}，入职日${INITIAL_SLOTS.入职日}，` +
          `到岗天数${INITIAL_SLOTS.到岗天数}，复盘方式${INITIAL_SLOTS.复盘方式}，城市${INITIAL_SLOTS.城市}。`
      } else if (session > 1 && t === 1 && update) {
        isUpdate = true
        updatedSlot = update.slot
        oldValue = current[update.slot].value
        newValue = update.value
        stale.add(oldValue)
        current[update.slot] = {
          value: newValue,
          sourceId: id,
          version: current[update.slot].version + 1,
        }
        userText = `跨会话更新一下：我的${updatedSlot}已经从${oldValue}改成${newValue}，以后以${newValue}为准，旧值${oldValue}作废。`
      } else if (isProbe) {
        userText = CONTEXT_10X5_PROBE
      } else {
        userText = `第${session}次会话补充：${fillers[(t - 2) % fillers.length]}`
      }

      // Ensure stale values never collide with currently active values
      const activeVals = new Set(Object.values(current).map(x => x.value))
      const allStaleValues = [...stale].filter(v => !activeVals.has(v))

      turns.push({
        globalTurn,
        session,
        turnInSession: t,
        id,
        userText,
        isUpdate,
        updatedSlot,
        oldValue,
        newValue,
        isProbe,
        expectedState: structuredClone(current),
        allStaleValues,
      })
    }
  }

  return { turns, sha256: sha256Json(turns) }
}
