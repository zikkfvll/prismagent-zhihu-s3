/**
 * 每种命令一个样例，供 tests/commands.mjs 做 JSON 往返自检，也可作为后端接口文档的请求体示例。
 * 本文件只引入类型，Node 可以直接运行。新增命令时，下面的 MissingSamples 会在类型检查时报出缺的样例。
 */
import type { Command } from './client'
import type { Condition, Workspace } from '../domain/types'

const routes = [
  { id: 'survey', text: '做问卷，直接收集同学的回答' },
  { id: 'public', text: '用公开数据回答已有问题' },
]
const conditions: Condition[] = [
  { id: 'access', label: '样本渠道', values: ['已有招募渠道', '尚无招募渠道'], verified: null },
  { id: 'fields', label: '数据字段', values: ['关键字段齐全', '关键字段缺失'], verified: 0 },
]
const backup: Workspace = {
  revision: 3,
  matters: [],
  profiles: [{ id: 'p1', text: '每周只能投入两个晚上', category: 'constraints', created: 1, updated: 2 }],
  versions: [
    {
      id: 'v1',
      number: 1,
      matter: 'm1',
      topic: '上一次研究练习',
      time: 1764000000000,
      stance: '先用公开样本做一次小分析',
      reasons: [{ id: 'r1', text: '可以先测试字段和研究问题是否匹配' }],
      conditions: [{ id: 'c1', text: '能够取得字段说明' }],
      confidence: '中',
      next: '打开样本核对字段',
      clues: [],
      pins: [],
      profiles: [],
      known: { topic: '上一次研究练习' },
    },
  ],
  reflections: [
    { id: 'f1', matter: 'm1', version: 'v1', topic: '上一次研究练习', text: '字段口径比预想复杂', created: 1, updated: 2 },
  ],
  experiments: [],
  appearance: { preset: 'lavender', accent: '', opacity: 22, blur: 8, motion: true, backgroundId: null },
}

export const commandSamples = [
  { type: 'start', topic: '我在问卷和公开数据两个选题间犹豫', scenario: 'research', selectedProfileIds: ['p1'] },
  { type: 'geoBegin', index: 0 },
  { type: 'geoVisit', index: 1, excavated: true },
  { type: 'geoAnnotate', key: '3:blind-1', status: '已认可' },
  { type: 'geoAnnotate', key: '3:blind-1', notes: ['带教人可能在我转岗前就换组', '再问一次组长'] },
  { type: 'geoAnnotate', key: '4:access', impact: 3, control: 1 },
  { type: 'profileSave', id: 'p1', text: '每周只能投入两个晚上', category: 'constraints' },
  { type: 'profileAppearance', patch: { preset: 'forest', motion: false, backgroundId: null } },
  { type: 'profileReflect', matter: 'm1', version: 'v1', text: '字段口径比预想复杂', topic: '上一次研究练习' },
  { type: 'profileRemoveReflection', id: 'f1' },
  { type: 'profileImport', state: backup },
  { type: 'profileClear' },
  { type: 'labCarry' },
  { type:'route',op:'add',label:'公开数据' },
  { type:'route',op:'rename',id:'n1',label:'使用公开数据' },
  { type:'labRoutes',routeIds:['n0','n1'] },
  { type:'condition',op:'edit',id:'access',label:'样本渠道',values:['已联系','未联系'] },
  { type:'conditionEffect',conditionId:'access',routeId:'n0',value:1,effect:'against',note:'还需招募样本。' },
  { type:'assist',mode:'effects',conditionId:'access' },
  { type: 'labValue', id: 'metric/collect', value: 3 },
  { type: 'labValue', id: 'access', value: null },
  { type: 'labValue', id: 'custom/budget', value: '不超过两千元' },
  {
    type: 'labAdd',
    spec: {
      label: '每周可投入',
      kind: 'number',
      hint: '能用在这件事上的小时数',
      initial: 6,
      min: 0,
      max: 20,
      step: 1,
      unit: '小时',
      rule: { routeIds: ['survey'], operator: 'min', target: 5 },
    },
  },
  { type: 'labAdd', spec: { label: '导师意见', kind: 'select', hint: '', initial: 0, options: ['支持', '反对', '未表态'] } },
  { type: 'labRemove', id: 'custom/budget' },
  { type: 'labReset' },
  { type: 'labSaveScenario', name: '验收情景' },
  { type: 'labArchive', name: '验收情景' },
  { type: 'labUnarchive', id: 'e1' },
  { type: 'answer', slot: 'lean', question: '此刻，你稍微倾向哪条路？', text: '做问卷', skip: false },
  { type: 'retractAnswer', slot: 'lean' },
  { type: 'undoAnswer' },
  { type: 'continueChat' },
  { type: 'board' },
  { type: 'carryToExplore' },
  { type: 'assist', mode: 'add', text: '导师下周出差', place: 'board', kind: '可能原因' },
  { type: 'assist', mode: 'ask', text: '请解释这条路线的结果。', place: 'lab', routeId: 'a' },
  { type: 'reset' },
  { type: 'askSlot', slot: 'experience' },
  { type: 'clue', id: 'n3', op: 'edit', text: '能联系到同学，未必能覆盖目标人群' },
  { type: 'addClue', text: '问卷可能需要伦理审批', kind: '可能没想到' },
  { type: 'addCondition', text: '伦理审批' },
  { type: 'material', text: 'https://www.zhihu.com/question/1' },
  { type: 'labFromBoard' },
  { type: 'reframeTopic' },
  { type: 'editClaim', changeType: 'wording', text: '我在问卷和公开数据两个选题间犹豫，八周后交初稿' },
  { type: 'setup', routes, conditions },
  { type: 'configure', routes, conditions },
  {type:'configure',routeIds:['n0','n1'],conditionIds:['access']},
  { type: 'switch', values: { access: 1, fields: 0 }, metrics: { collect: 3, analyze: null } },
  { type: 'reason', id: 'r1', op: 'link', condition: 'access', value: 0 },
  { type: 'linkReason', reasonId: 'r1', routeId: 'n1' },
  { type: 'factText', text: '我已核实，现在没有招募渠道' },
  { type: 'pin', base: 'pin-1' },
  { type: 'correct', condition: 'access', value: 1 },
  { type: 'undo', id: 'c1' },
  {
    type: 'save',
    judgment: {
      stance: '先验证招募条件，再确定选题',
      reasons: [{ id: 'r1', text: '我想先验证招募条件' }],
      conditions: [{ id: 'c1', text: '样本渠道 · 尚无招募渠道（已核实）' }],
      confidence: '中',
      next: '找三位同学试填',
    },
  },
  { type: 'decline' },
  { type: 'reference', version: 'v1' },
  { type: 'revoke', id: 'ref-1' },
  { type: 'useReference', id: 'ref-1', condition: 'c1' },
  { type: 'profile', slot: 'limit', text: '每周可投入两个晚上', id: 'p2' },
  { type: 'removeProfile', id: 'p2' },
  { type: 'detachProfile', id: 'p1' },
  { type: 'deleteVersion', id: 'v1' },
  { type: 'deleteSeries', id: 'm1' },
  { type: 'deleteDraft', id: 'm1' },
] as const satisfies readonly Command[]

/** 每种命令都要有样例：缺哪种，这里就不是 never，类型检查报错 */
type MissingSamples = Exclude<Command['type'], (typeof commandSamples)[number]['type']>
export const everyCommandHasSample: [MissingSamples] extends [never] ? true : MissingSamples = true
