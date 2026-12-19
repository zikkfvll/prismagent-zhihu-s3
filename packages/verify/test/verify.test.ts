import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { runOverlapCheck } from '../eval/check-overlap.ts'
import { generatePerturbations } from '../eval/perturb.ts'
import { verifyClaim, verifyClaims, type Claim, type EvidenceSnapshot } from '../src/index.ts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const DEV_PATH = path.resolve(HERE, '..', 'data', 'dev.json')

test('来源、版本与原话定位复用 locateQuote 行为', () => {
  const snapshot: EvidenceSnapshot = {
    old: { sourceId: 'doc-1', version: 1, text: '旧规约定退票手续费为10元。' },
    cur: { sourceId: 'doc-1', version: 2, text: '新规约定退票手续费为20元，重复词重复词。' },
    bad: { sourceId: '', version: 0, text: '无效记录。' },
  }

  // 无引用 -> insufficient
  const noCite = verifyClaim({ id: 'c1', text: '退票手续费为20元。', cites: [] }, snapshot)
  assert.equal(noCite.verdict, 'insufficient')
  assert.equal(noCite.reason, 'no_citations')

  // 引用代号缺失
  const missing = verifyClaim({ id: 'c2', text: '退票手续费为20元。', cites: [{ ref: 'none', quote: '20元' }] }, snapshot)
  assert.equal(missing.verdict, 'insufficient')
  assert.equal(missing.reason, 'missing_source')

  // 快照中存在更高版本时，引用旧版必须标为 stale_version
  const stale = verifyClaim({ id: 'c3', text: '退票手续费为10元。', cites: [{ ref: 'old', quote: '退票手续费为10元' }] }, snapshot)
  assert.equal(stale.verdict, 'insufficient')
  assert.equal(stale.reason, 'stale_version')

  // 通过 options.currentVersions 指定当前版本
  const staleOpt = verifyClaim(
    { id: 'c3b', text: '退票手续费为20元。', cites: [{ ref: 'cur', quote: '退票手续费为20元' }] },
    snapshot,
    { currentVersions: { 'doc-1': 3 } },
  )
  assert.equal(staleOpt.verdict, 'insufficient')
  assert.equal(staleOpt.reason, 'stale_version')

  // 原话未找到
  const notFound = verifyClaim({ id: 'c4', text: '退票手续费为20元。', cites: [{ ref: 'cur', quote: '手续费二十元' }] }, snapshot)
  assert.equal(notFound.verdict, 'insufficient')
  assert.equal(notFound.reason, 'quote_not_found')

  // 原话多处命中（歧义）
  const ambiguous = verifyClaim({ id: 'c5', text: '退票手续费为20元。', cites: [{ ref: 'cur', quote: '重复词' }] }, snapshot)
  assert.equal(ambiguous.verdict, 'insufficient')
  assert.equal(ambiguous.reason, 'quote_ambiguous')

  // 非法 sourceId / version
  const badVer = verifyClaim({ id: 'c6', text: '无效记录。', cites: [{ ref: 'bad', quote: '无效记录' }] }, snapshot)
  assert.equal(badVer.verdict, 'insufficient')
  assert.equal(badVer.reason, 'invalid_source_version')

  // Map 形态快照且正确命中返回准确 UTF-16 区间
  const mapSnap = new Map(Object.entries(snapshot))
  const ok = verifyClaim({ id: 'c7', text: '退票手续费为20元。', cites: [{ ref: 'cur', quote: '退票手续费为20元' }] }, mapSnap)
  assert.equal(ok.verdict, 'supported')
  assert.equal(ok.evidenceSpan?.text, '退票手续费为20元')
  assert.equal(snapshot.cur.text.slice(ok.evidenceSpan!.start, ok.evidenceSpan!.end), '退票手续费为20元')
})

test('数字、单位、换算、相邻句与比较方向核查', () => {
  const snap: EvidenceSnapshot = {
    s1: {
      sourceId: 'd-num',
      version: 1,
      text: '租期满半个月可免押金。单次延长时长不超过30分钟，超时按每小时五十元计费。',
    },
  }

  // 中文数字与单位换算（半小时=30分钟，五十元=50元），且覆盖相邻前一句
  const ok = verifyClaim(
    {
      id: 'n1',
      text: '单次延长时长不超过半小时，超时按每小时50元计费。',
      cites: [{ ref: 's1', quote: '单次延长时长不超过30分钟，超时按每小时五十元计费' }],
    },
    snap,
  )
  assert.equal(ok.verdict, 'supported')

  // 数值不一致
  const diffNum = verifyClaim(
    {
      id: 'n2',
      text: '单次延长时长不超过60分钟，超时按每小时50元计费。',
      cites: [{ ref: 's1', quote: '单次延长时长不超过30分钟，超时按每小时五十元计费' }],
    },
    snap,
  )
  assert.equal(diffNum.verdict, 'contradicted')
  assert.equal(diffNum.reason, 'number_mismatch')
  assert.ok(diffNum.claimSpan?.text.includes('60分钟'))

  // 单位不一致（30分钟 vs 30小时）
  const diffUnit = verifyClaim(
    {
      id: 'n3',
      text: '单次延长时长不超过30小时，超时按每小时50元计费。',
      cites: [{ ref: 's1', quote: '单次延长时长不超过30分钟，超时按每小时五十元计费' }],
    },
    snap,
  )
  assert.equal(diffUnit.verdict, 'contradicted')
  assert.equal(diffUnit.reason, 'unit_mismatch')

  // 比较方向翻转（不超过 vs 不少于）
  const diffDir = verifyClaim(
    {
      id: 'n4',
      text: '单次延长时长不少于30分钟，超时按每小时50元计费。',
      cites: [{ ref: 's1', quote: '单次延长时长不超过30分钟，超时按每小时五十元计费' }],
    },
    snap,
  )
  assert.equal(diffDir.verdict, 'contradicted')
  assert.equal(diffDir.reason, 'comparator_mismatch')

  // 凭空引入未在原文出现的数量 -> insufficient
  const invented = verifyClaim(
    {
      id: 'n5',
      text: '单次延长时长不超过30分钟，并赠送3次免费券。',
      cites: [{ ref: 's1', quote: '单次延长时长不超过30分钟' }],
    },
    snap,
  )
  assert.equal(invented.verdict, 'insufficient')
})

test('时间、星期、时段与限定词防放宽（含字面包含陷阱）', () => {
  const snap: EvidenceSnapshot = {
    s1: {
      sourceId: 'd-time',
      version: 1,
      text: '试营公告：该项目仅在首周三天到岗培训，截至8月15日提交材料，工作日早9点至晚6点受理咨询。',
    },
  }

  // 典型字面陷阱：「首周三天」包含「周三」，但绝不支持「每周三」
  const trap = verifyClaim(
    {
      id: 't1',
      text: '该项目每周三到岗培训。',
      cites: [{ ref: 's1', quote: '周三' }],
    },
    snap,
  )
  assert.equal(trap.verdict, 'contradicted')
  assert.ok(trap.reasons.includes('time_mismatch') || trap.reasons.includes('scope_weakened'))

  // 等价 24 小时制（早9点至晚6点 == 9点至18点）与保留限定词应判支持
  const ok = verifyClaim(
    {
      id: 't2',
      text: '该项目仅在首周三天到岗培训，截至8月15日提交材料，工作日9点至18点受理咨询。',
      cites: [{ ref: 's1', quote: '该项目仅在首周三天到岗培训，截至8月15日提交材料，工作日早9点至晚6点受理咨询' }],
    },
    snap,
  )
  assert.equal(ok.verdict, 'supported')

  // 丢掉截至并放宽为全年随时
  const weakened = verifyClaim(
    {
      id: 't3',
      text: '该项目全年随时提交材料，工作日9点至18点受理咨询。',
      cites: [{ ref: 's1', quote: '截至8月15日提交材料，工作日早9点至晚6点受理咨询' }],
    },
    snap,
  )
  assert.equal(weakened.verdict, 'contradicted')
  assert.equal(weakened.reason, 'scope_weakened')

  // 截止方向翻转（8月15日前 vs 8月15日起）
  const flipBoundary = verifyClaim(
    {
      id: 't4',
      text: '该项目仅在首周三天到岗培训，自8月15日起提交材料。',
      cites: [{ ref: 's1', quote: '该项目仅在首周三天到岗培训，截至8月15日提交材料' }],
    },
    snap,
  )
  assert.equal(flipBoundary.verdict, 'contradicted')
  assert.equal(flipBoundary.reason, 'time_mismatch')
})

test('否定极性、双重否定、定语否定与截断否定核查', () => {
  const snap: EvidenceSnapshot = {
    s1: {
      sourceId: 'd-neg',
      version: 1,
      text: '场馆守则：未满岁幼童不得单独入池，办理续卡无需缴纳押金，储物柜押金由场馆暂管而非直接扣除。',
    },
  }

  // 原文含定语「未满」与谓语「不得」，应准确保持否定极性
  const ok = verifyClaim(
    {
      id: 'g1',
      text: '未满岁幼童不得单独入池，办理续卡无需缴纳押金。',
      cites: [{ ref: 's1', quote: '未满岁幼童不得单独入池，办理续卡无需缴纳押金' }],
    },
    snap,
  )
  assert.equal(ok.verdict, 'supported')

  // 翻转否定（不得 -> 可以）
  const flip1 = verifyClaim(
    {
      id: 'g2',
      text: '未满岁幼童可以单独入池，办理续卡无需缴纳押金。',
      cites: [{ ref: 's1', quote: '未满岁幼童不得单独入池，办理续卡无需缴纳押金' }],
    },
    snap,
  )
  assert.equal(flip1.verdict, 'contradicted')
  assert.equal(flip1.reason, 'polarity_mismatch')

  // 翻转豁免（无需 -> 必须）
  const flip2 = verifyClaim(
    {
      id: 'g3',
      text: '办理续卡必须缴纳押金。',
      cites: [{ ref: 's1', quote: '办理续卡无需缴纳押金' }],
    },
    snap,
  )
  assert.equal(flip2.verdict, 'contradicted')
  assert.equal(flip2.reason, 'polarity_mismatch')

  // 引文截掉前面的「而非」
  const clippedNeg = verifyClaim(
    {
      id: 'g4',
      text: '储物柜押金由场馆直接扣除。',
      cites: [{ ref: 's1', quote: '直接扣除' }],
    },
    snap,
  )
  assert.equal(clippedNeg.verdict, 'contradicted')
  assert.equal(clippedNeg.reason, 'polarity_mismatch')
})

test('个人偏好识别为 non_factual 且不误伤第一人称事实陈述', () => {
  const snap: EvidenceSnapshot = {
    s1: { sourceId: 'd-pref', version: 1, text: '报名通知：参与者需在5月10日前完成线上确认，押金不超过100元。' },
  }
  const claims: Claim[] = [
    { id: 'p1', text: '我喜欢安静一点的办公环境，不太在意通勤多花十分钟。', cites: [] },
    { id: 'p2', text: '对我来说长期发展比短期补贴更重要。', cites: [] },
    { id: 'p3', text: '我更看重团队沟通氛围是否透明。', cites: [] },
    // 第一人称事实陈述，非偏好
    { id: 'f1', text: '我在5月10日前完成了线上确认，押金不超过100元。', cites: [{ ref: 's1', quote: '在5月10日前完成线上确认，押金不超过100元' }] },
  ]
  const res = verifyClaims(claims, snap)
  assert.equal(res[0]!.verdict, 'non_factual')
  assert.equal(res[0]!.reason, 'personal_preference')
  assert.equal(res[1]!.verdict, 'non_factual')
  assert.equal(res[2]!.verdict, 'non_factual')
  assert.equal(res[3]!.verdict, 'supported')
})

test('拿不准时不默认给 supported，不修改入参且开发集扰动可全量生成', () => {
  const snap: EvidenceSnapshot = {
    s1: { sourceId: 'd-anc', version: 1, text: '通知：自习区每日八点至二十二点开放，须刷门禁卡入内。' },
  }
  const unbacked: Claim = {
    id: 'u1',
    text: '自习区每日八点至二十二点开放，并且为读者免费配发降噪耳机与护眼台灯。',
    cites: [{ ref: 's1', quote: '自习区每日八点至二十二点开放' }],
  }
  const before = JSON.stringify({ unbacked, snap })
  const r = verifyClaim(unbacked, snap)
  assert.equal(r.verdict, 'insufficient')
  assert.equal(r.reason, 'unanchored_claim')
  assert.equal(JSON.stringify({ unbacked, snap }), before)

  // 开发集扰动生成完整性检查
  const dev = JSON.parse(fs.readFileSync(DEV_PATH, 'utf8')) as {
    materials: { claims: (Claim & { category: string })[] }[]
  }
  let generated = 0
  for (const m of dev.materials) {
    const sup = m.claims.find(c => c.category === 'supported')!
    const perts = generatePerturbations(sup)
    assert.equal(perts.length, 4)
    generated += perts.length
  }
  assert.equal(generated, 72)
})

test('测试集 SHA-256 完整且与本包源码及其他留出集 8 字中文重叠为 0', () => {
  const report = runOverlapCheck()
  assert.equal(report.sha256Verified, true)
  assert.equal(report.passed, true)
  for (const t of report.targets) {
    assert.equal(t.rawOverlap.length, 0, `raw overlap in ${t.name}: ${t.rawOverlap.join(', ')}`)
    assert.equal(t.strippedOverlap.length, 0, `stripped overlap in ${t.name}: ${t.strippedOverlap.join(', ')}`)
  }
})

test('两数差值/合计与低重叠极性不误报 contradicted（拿不准给 insufficient）', () => {
  const snap = {
    s1: { sourceId: 'doc-diff', version: 1, text: '方案甲年薪62万元，方案乙年薪48万元，通勤35分钟。' },
  }
  const diff = verifyClaim(
    { id: 'd1', text: '方案甲与方案乙年薪相差14万元。', cites: [{ ref: 's1', quote: '方案甲年薪62万元，方案乙年薪48万元' }] },
    snap,
  )
  assert.equal(diff.verdict, 'supported')

  const noCue = verifyClaim(
    { id: 'd2', text: '方案甲涉及14万元。', cites: [{ ref: 's1', quote: '方案甲年薪62万元，方案乙年薪48万元' }] },
    snap,
  )
  assert.equal(noCue.verdict, 'insufficient')

  const hedge = verifyClaim(
    { id: 'd3', text: '方案乙通勤35分钟，不太久。', cites: [{ ref: 's1', quote: '方案乙年薪48万元，通勤35分钟' }] },
    snap,
  )
  assert.equal(hedge.verdict, 'supported')
})
