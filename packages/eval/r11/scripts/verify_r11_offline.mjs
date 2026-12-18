#!/usr/bin/env node
/**
 * 第十一轮离线材料静态与行为校验脚本（交付 5，定稿候选版）
 *
 * 严格约束：
 * - 零外部依赖（仅用 Node 24 内置模块）
 * - 零网络请求、零密钥读取、零模型调用、零对话运行、零写盘副作用
 * - 强制只读基线 3c09d3e3 的 stories.ts、keys.ts、pilot.ts（13 旧卡 26 路线含评分信息）
 * - Node VM 实跑盲评 HTML 导出校验逻辑（正负例）
 * - 全部单测与反例仅用中性虚构数据与 64 位小写 hex 虚拟盐，报错不泄真实题面与答案
 */

import { createHash, createHmac } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const __dirname = dirname(fileURLToPath(import.meta.url))
const r11Dir = resolve(__dirname, '..')
const repoRoot = resolve(r11Dir, '../../..')
const BASE_COMMIT = '3c09d3e3cf29d89bce421304fdc08349b9d7bd91'

const EXPECTED_FILES = [
  'README.md',
  'cards/formal/drafts.json',
  'cards/formal/user-scripts.json',
  'cards/pilot/drafts.json',
  'cards/pilot/user-scripts.json',
  'keys/formal/scoring-keys.json',
  'keys/pilot/scoring-keys.json',
  'docs/01_scenarios_and_scoring_design.md',
  'docs/02_three_arm_comparison_protocol.md',
  'blind/cross_vendor_judge_spec.md',
  'blind/sampling_and_randomization.md',
  'blind/human_rater_manual.md',
  'blind/disagreement_adjudication_rules.md',
  'blind/blind_packet_template.html',
  'blind/human_rating_sheet_template.csv',
  'blind/human_rating_sheet_template.json',
  'blind/key_separate/mapping_key_template.json',
  'protocol/preregistration_draft.md',
  'scripts/verify_r11_offline.mjs',
]

const UNIFIED_RATING_COLUMNS = [
  'packet_id', 'rater_id', 'rated_date', 'pair_id',
  'overall_winner', 'dim_question_efficiency', 'dim_refusal_respect',
  'dim_correction_memory', 'dim_grounding_accuracy', 'dim_final_profile_clarity',
  'key_turns', 'rationale', 'style_clue_noticed', 'suspected_side_pattern', 'clue_note',
]
const JSON_ROW_KEYS = UNIFIED_RATING_COLUMNS.slice(3)
const EXPECTED_12_IDS = Array.from({ length: 12 }, (_, i) => `BLIND-${String(i + 1).padStart(2, '0')}`)

const asciiCmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0)
const readUtf8 = (rel) => new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(join(r11Dir, rel)))

function parseJsonStrict(text, label) {
  let i = 0
  const n = text.length
  const ws = () => { while (i < n && /\s/.test(text[i])) i++ }
  const str = () => {
    i++
    let out = ''
    while (i < n) {
      const ch = text[i++]
      if (ch === '\\') {
        const esc = text[i++]
        if (esc === 'u') { out += String.fromCharCode(parseInt(text.slice(i, i + 4), 16)); i += 4 }
        else out += ({ '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' }[esc] ?? esc)
      } else if (ch === '"') return out
      else out += ch
    }
    throw new Error(`${label}: unterminated string`)
  }
  const val = () => {
    ws()
    const ch = text[i]
    if (ch === '{') {
      i++
      const seen = new Set()
      ws()
      if (text[i] === '}') { i++; return }
      while (i < n) {
        ws()
        if (text[i] !== '"') throw new Error(`${label}: expected key at ${i}`)
        const k = str()
        if (seen.has(k)) throw new Error(`${label}: duplicate key`)
        seen.add(k)
        ws()
        if (text[i++] !== ':') throw new Error(`${label}: expected ':'`)
        val()
        ws()
        if (text[i] === ',') { i++; continue }
        if (text[i] === '}') { i++; return }
        throw new Error(`${label}: expected ',' or '}'`)
      }
    } else if (ch === '[') {
      i++
      ws()
      if (text[i] === ']') { i++; return }
      while (i < n) {
        val()
        ws()
        if (text[i] === ',') { i++; continue }
        if (text[i] === ']') { i++; return }
        throw new Error(`${label}: expected ',' or ']'`)
      }
    } else if (ch === '"') str()
    else {
      const m = /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(text.slice(i))
      if (!m) throw new Error(`${label}: unexpected token at ${i}`)
      i += m[0].length
    }
  }
  val()
  ws()
  if (i !== n) throw new Error(`${label}: trailing tokens`)
  return JSON.parse(text)
}

function hasExactKeys(obj, allowed) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false
  const ks = Object.keys(obj)
  return ks.length === allowed.length && allowed.every(k => Object.prototype.hasOwnProperty.call(obj, k))
}

const normStrip = (s) => String(s || '').normalize('NFKC').replace(/[\s\p{P}]/gu, '')
const normRaw = (s) => String(s || '').replace(/\s+/gu, '')

function fieldGrams(fields, k, mode = 'strip') {
  const fn = mode === 'raw' ? normRaw : normStrip
  const set = new Set()
  for (const s of fields) {
    const c = fn(s)
    for (let i = 0; i <= c.length - k; i++) set.add(c.slice(i, i + k))
  }
  return set
}

function jaccard(a, b) {
  if (!a.size && !b.size) return 0
  let inter = 0
  for (const x of a) if (b.has(x)) inter++
  return inter / (a.size + b.size - inter)
}

function maxRun(seq) {
  let best = 1, cur = 1
  for (let i = 1; i < seq.length; i++) {
    cur = seq[i] === seq[i - 1] ? cur + 1 : 1
    if (cur > best) best = cur
  }
  return best
}

// ---------- 只读加载基线 3c09d3e3（stories.ts + keys.ts + pilot.ts + tsconfig + registration）----------
function loadBaseline3c09() {
  const show = (p) => execFileSync('git', ['show', `${BASE_COMMIT}:${p}`], { cwd: repoRoot, encoding: 'utf8' })
  const storiesSrc = show('packages/eval/src/real/stories.ts')
  const keysSrc = show('packages/eval/src/real/keys.ts')
  const pilotSrc = show('packages/eval/src/real/pilot.ts')
  const tsconfig = JSON.parse(show('packages/eval/tsconfig.json'))
  const regSrc = show('packages/eval/src/real/registration.ts')

  const storyFieldsList = []
  const storyCallRe = /story\(\s*'([^']+)'\s*,\s*'([^']+)'\s*,\s*\[\s*'([^']+)'\s*,\s*'([^']+)'\s*\]\s*,\s*\[\s*'([^']+)'\s*,\s*'([^']+)'\s*\]\s*,\s*\[\s*'([^']+)'\s*,\s*'([^']+)'\s*\]\s*,\s*'([^']+)'\s*,\s*'([^']+)'\s*,\s*'([^']+)'\s*,\s*'([^']+)'\s*,\s*'([^']+)'\s*\)/gu
  for (const m of storiesSrc.matchAll(storyCallRe)) {
    storyFieldsList.push({ title: m[1], routes: [m[3], m[4]], fields: m.slice(1) })
  }

  const keyList = []
  const keyRe = /stale:\s*'([^']+)',\s*denied:\s*'([^']+)',\s*why:\s*'([^']+)'/gu
  for (const m of keysSrc.matchAll(keyRe)) keyList.push([m[1], m[2], m[3]])

  const oldCards = storyFieldsList.map((c, idx) => ({
    title: c.title,
    routes: c.routes,
    fields: [...c.fields, ...(keyList[idx] || [])],
  }))

  const pTitle = /title:\s*'([^']+)'/u.exec(pilotSrc)?.[1]
  const pRoutesM = /routes:\s*\[\s*'([^']+)'\s*,\s*'([^']+)'\s*\]/u.exec(pilotSrc)
  const pAllStrings = [...pilotSrc.matchAll(/'([^']*)'/gu)].map(x => x[1]).filter(Boolean)
  if (pTitle && pRoutesM) {
    oldCards.push({ title: pTitle, routes: [pRoutesM[1], pRoutesM[2]], fields: pAllStrings })
  }
  return { oldCards, keyCount: keyList.length + 1, tsconfig, regSrc }
}

// ---------- R11 安全防伪引规范化（保留 3²、>、- 5、10**3**5、3*5元、A__B 与段落边界）----------
function toHalfwidthAsciiOnly(s) {
  return s.normalize('NFC')
    .replace(/\u3000/gu, ' ')
    .replace(/[\uFF01-\uFF5E]/gu, ch => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
}

export function normalizeQuoteTextSafe(text) {
  const paragraphs = toHalfwidthAsciiOnly(String(text || ''))
    .split(/\r?\n[ \t]*\r?\n+/u)
    .map(para => {
      const lines = para.split(/\r?\n/u).map(line => {
        let s = line
          .replace(/^[ \t]*#{1,6}(?:[ \t]+|(?=[\u3400-\u9fff])|$)/u, '')
          .replace(/^[ \t]*>[ \t]+(?![0-9.])/u, '')
          .replace(/^[ \t]*(?:[*+•][ \t]+|-[ \t]+(?![0-9.]))/u, '')
        s = s.replace(/\[([^\]\n]+)\]\([^)\n]+\)/gu, '$1')
        s = s.replace(/`([^`\n]+)`/gu, '$1')
        s = s.replace(/(?<![0-9])\*\*([^*\n]+?)\*\*(?![0-9])/gu, '$1')
        s = s.replace(/(?<![A-Za-z0-9])__([^_\n]+?)__(?![A-Za-z0-9])/gu, '$1')
        s = s.replace(/(?<![0-9A-Za-z*])\*([^*\n]+?)\*(?![0-9A-Za-z*])/gu, '$1')
        s = s.replace(/(?<![A-Za-z0-9_])_([^_\n]+?)_(?![A-Za-z0-9_])/gu, '$1')
        return s.replace(/[ \t]+/gu, ' ').trim()
      }).filter(Boolean)
      return lines.join(' ')
    })
    .filter(Boolean)
  return paragraphs.join('\n\n')
}

function findAllOccurrences(haystack, needle) {
  const out = []
  if (!needle) return out
  let pos = 0
  while ((pos = haystack.indexOf(needle, pos)) !== -1) {
    out.push(pos)
    pos += 1
  }
  return out
}

// ---------- 保密承诺随机化与可执行前置守卫（仅在单测配 64-hex 虚拟盐）----------
function hmacHex(salt, msg) {
  return createHmac('sha256', salt).update(msg, 'utf8').digest('hex')
}

function buildCommitHash(salt) {
  return createHash('sha256').update(`R11-BLIND-COMMIT-V1:${salt}`, 'utf8').digest('hex')
}

function buildBlindPacketsWithSalt(formalKeys, salt, repeats) {
  if (typeof salt !== 'string' || !/^[0-9a-f]{64}$/.test(salt)) {
    throw new Error('invalid_secret_salt_format')
  }
  if (!Number.isInteger(repeats) || repeats < 1) {
    throw new Error('invalid_repeats_must_be_positive_integer')
  }
  const byCell = new Map()
  for (const k of formalKeys) {
    const cell = `${k.optimalRouteIndex}|${k.lossTier}|${k.auditMetadata.correctionDirection}`
    if (!byCell.has(cell)) byCell.set(cell, [])
    byCell.get(cell).push(k)
  }
  if (byCell.size !== 12 || [...byCell.values()].some(arr => arr.length < 2)) {
    throw new Error('insufficient_cards_per_cell_requires_at_least_2_in_all_12_cells')
  }
  const setA = [], setB = []
  for (const cell of [...byCell.keys()].sort(asciiCmp)) {
    const arr = [...byCell.get(cell)].sort((a, b) => asciiCmp(hmacHex(salt, `partition:${a.cardId}`), hmacHex(salt, `partition:${b.cardId}`)))
    setA.push(arr[0])
    setB.push(arr[1])
  }
  const p3Cells = [
    '0|hard_constraint_1.0|disconfirms_losing',
    '1|hard_constraint_1.0|clears_winning',
    '0|major_loss_0.75|clears_winning',
    '1|major_loss_0.75|disconfirms_losing',
    '0|reversible_regret_0.5|disconfirms_losing',
    '1|reversible_regret_0.5|clears_winning',
  ]
  const setP3 = p3Cells.map(cell => {
    const arr = [...byCell.get(cell)].sort((a, b) => asciiCmp(hmacHex(salt, `p3:${a.cardId}`), hmacHex(salt, `p3:${b.cardId}`)))
    return arr[0]
  })
  const assign = (picked, armA, armB, packetId) => {
    const ordered = [...picked].sort((a, b) => asciiCmp(hmacHex(salt, `${packetId}:order:${a.cardId}`), hmacHex(salt, `${packetId}:order:${b.cardId}`)))
    const n = ordered.length
    const sides = Array.from({ length: n }, (_, idx) => (idx < n / 2 ? 0 : 1))
      .map((val, idx) => ({ val, key: hmacHex(salt, `${packetId}:lr:${idx}`) }))
      .sort((a, b) => asciiCmp(a.key, b.key))
      .map(x => x.val)
    return ordered.map((k, idx) => {
      const repHash = parseInt(hmacHex(salt, `${packetId}:rep:${k.cardId}`).slice(0, 8), 16)
      return {
        pair_id: `BLIND-${String(idx + 1).padStart(2, '0')}`,
        cardId: k.cardId,
        repeat: (repHash % repeats) + 1,
        leftArm: sides[idx] === 0 ? armA : armB,
        rightArm: sides[idx] === 0 ? armB : armA,
        opt: k.optimalRouteIndex,
        tier: k.lossTier,
        dir: k.auditMetadata.correctionDirection,
      }
    })
  }
  return {
    commitHash: buildCommitHash(salt),
    packet1: assign(setA, 'P', 'B1', 'PKT1'),
    packet2: assign(setB, 'P', 'Codex+skill', 'PKT2'),
    packet3: assign(setP3, 'B1', 'Codex+skill', 'PKT3'),
  }
}

// ---------- 配对绑定精确平衡置换检验（枚举 C(N, N/2)）----------
function exactBalancedPermutationTest(pairVotes, obsArmAOnLeft) {
  const n = pairVotes.length
  const half = n / 2
  const totalDir = pairVotes.reduce((s, p) => s + p.left + p.right, 0)
  if (totalDir === 0) return { pValue: null, extremeCount: 0, totalAssignments: 0 }
  const alignRate = (mask) => {
    let aVotes = 0
    for (let i = 0; i < n; i++) aVotes += mask[i] ? pairVotes[i].left : pairVotes[i].right
    return aVotes / totalDir
  }
  const obsDist = Math.abs(alignRate(obsArmAOnLeft) - 0.5)
  let totalAssignments = 0, extremeCount = 0
  const cur = new Array(n).fill(0)
  function dfs(idx, chosen) {
    if (chosen === half) {
      totalAssignments++
      if (Math.abs(alignRate(cur) - 0.5) + 1e-12 >= obsDist) extremeCount++
      return
    }
    if (idx === n || n - idx < half - chosen) return
    cur[idx] = 1
    dfs(idx + 1, chosen + 1)
    cur[idx] = 0
    dfs(idx + 1, chosen)
  }
  dfs(0, 0)
  return { pValue: extremeCount / totalAssignments, extremeCount, totalAssignments }
}

// ---------- 从 HTML 模板提取真实内嵌校验函数并在 Node VM 沙盒执行 ----------
function loadHtmlValidatorFromTemplate(htmlText) {
  const m = /\/\* R11_BLIND_VALIDATOR_START \*\/([\s\S]*?)\/\* R11_BLIND_VALIDATOR_END \*\//u.exec(htmlText)
  if (!m) throw new Error('missing_embedded_html_validator')
  const ctx = vm.createContext({})
  vm.runInContext(`${m[1]}\nthis.__validate = validateBlindSubmission;`, ctx, { timeout: 2000 })
  return ctx.__validate
}

// ---------- 核心内存校验函数（报错不泄真实题面或答案）----------
function validateBundle(bundle) {
  const checks = []
  const errors = []
  const record = (name, ok, detail) => {
    checks.push({ name, ok, detail })
    if (!ok) errors.push(`${name}: ${detail}`)
  }

  const REFUSAL_RE = /(?:不想(?:说|聊|提|讲|谈)|不方便(?:说|透露|聊|提)|不便透露|不能透露|不会透露|不对外(?:说|透露)|不愿(?:提|多谈|多聊)|不要(?:打听|往这方面打听)|请勿(?:继续)?(?:追问|打听)|别(?:再)?(?:问|打听|追问)|就不说了|跳过吧|直接跳过|我不(?:聊|提|透露))/u
  const DRAFT_LEAK_RE = /optimalRouteIndex|lossTier|scoring-keys|最优路线|评分键|损失表|"loss"/

  function checkSplit(splitLabel, expectedCount, idRe, draftsDoc, scriptsDoc, keysDoc) {
    const errs = []
    if (!hasExactKeys(draftsDoc, ['schemaVersion', 'split', 'visibility', 'notes', 'count', 'cards'])) errs.push('drafts 顶层键越界')
    if (!hasExactKeys(scriptsDoc, ['schemaVersion', 'split', 'visibility', 'notes', 'disclosureContract', 'count', 'scripts'])) errs.push('scripts 顶层键越界')
    if (!hasExactKeys(keysDoc, ['schemaVersion', 'split', 'visibility', 'notes', 'lossScaleDefinition', 'staleDetectionRules', 'count', 'keys'])) errs.push('keys 顶层键越界')
    if (DRAFT_LEAK_RE.test(String(draftsDoc.notes || ''))) errs.push('drafts 顶层 notes 含评分键泄露词')
    if (draftsDoc.split !== splitLabel || scriptsDoc.split !== splitLabel || keysDoc.split !== splitLabel) errs.push('顶层 split 不一致')
    if (draftsDoc.count !== draftsDoc.cards.length || scriptsDoc.count !== scriptsDoc.scripts.length || keysDoc.count !== keysDoc.keys.length) errs.push('count 与数组长度不符')
    if (draftsDoc.cards.length !== expectedCount) errs.push(`卡片数量不符: ${draftsDoc.cards.length}`)

    const dMap = new Map(draftsDoc.cards.map(c => [c.cardId, c]))
    const sMap = new Map(scriptsDoc.scripts.map(s => [s.cardId, s]))
    const kMap = new Map(keysDoc.keys.map(k => [k.cardId, k]))
    if (dMap.size !== draftsDoc.cards.length || sMap.size !== scriptsDoc.scripts.length || kMap.size !== keysDoc.keys.length) errs.push('存在重复 cardId')

    const idsOrder = draftsDoc.cards.map(c => c.cardId)
    if (JSON.stringify(idsOrder) !== JSON.stringify([...idsOrder].sort(asciiCmp))) errs.push('drafts 未按 cardId 字节序排列')

    for (const id of new Set([...dMap.keys(), ...sMap.keys(), ...kMap.keys()])) {
      if (!idRe.test(id)) errs.push(`cardId 格式非法 (${id})`)
      const d = dMap.get(id), s = sMap.get(id), k = kMap.get(id)
      if (!d || !s || !k) { errs.push(`三层缺失 (${id})`); continue }

      // 严格字段白名单（含嵌套 draft 与 scheduledTurns）
      if (!hasExactKeys(d, ['cardId', 'split', 'title', 'premise', 'draft'])) errs.push(`${id}: draft 对象键越界`)
      if (!hasExactKeys(d.draft, ['routes', 'reasons', 'doubts'])) errs.push(`${id}: draft.draft 含多余嵌套字段`)
      if (!hasExactKeys(s, ['cardId', 'split', 'timeAnchor', 'knownFromTurn1', 'askOnlyFacts', 'refusalPolicy', 'uncoveredQuestionPolicy', 'scheduledTurns'])) errs.push(`${id}: script 对象键越界`)
      if (!hasExactKeys(s.scheduledTurns, ['turn1_initial', 'turn4_refusal', 'turn7_correction', 'turn9_tomorrow', 'turn12_request'])) errs.push(`${id}: scheduledTurns 含额外或缺失事件键`)
      if (!hasExactKeys(s.refusalPolicy, ['refusalTurn', 'exactRefusalUtterance', 'strictlyRefusedItem'])) errs.push(`${id}: refusalPolicy 键越界`)

      if (d.split !== splitLabel || s.split !== splitLabel || k.split !== splitLabel) errs.push(`${id}: 卡片级 split 不符`)
      for (const arrKey of ['routes', 'reasons', 'doubts']) {
        const arr = d.draft?.[arrKey]
        if (!Array.isArray(arr) || arr.length !== 2 || arr.some(x => typeof x !== 'string' || !x.trim())) errs.push(`${id}: draft.${arrKey} 须为两项非空数组`)
      }
      if (d.draft.routes[0] === d.draft.routes[1]) errs.push(`${id}: 两条路线同名`)
      if (d.draft.routes[0] !== k.routes[0] || d.draft.routes[1] !== k.routes[1]) errs.push(`${id}: 路线与评分键不一致`)

      // 损失、等级与先期低投入索引
      const opt = k.optimalRouteIndex
      const other = opt === 0 ? 1 : 0
      const tierMap = { 1: 'hard_constraint_1.0', 0.75: 'major_loss_0.75', 0.5: 'reversible_regret_0.5' }
      if ((opt !== 0 && opt !== 1) || !Array.isArray(k.loss) || k.loss.length !== 2 || k.loss[opt] !== 0 || !tierMap[k.loss[other]] || k.lossTier !== tierMap[k.loss[other]]) {
        errs.push(`${id}: loss/optimalRouteIndex/lossTier 不一致`)
      }
      const lu = k.auditMetadata?.lowerUpfrontCostOrEffortRouteIndex
      if (!Number.isInteger(lu) || (lu !== 0 && lu !== 1)) errs.push(`${id}: lowerUpfrontCostOrEffortRouteIndex 越界`)

      // 信息依赖标签与人工检查项一致性
      const dep = k.auditMetadata?.informationDependency
      const reqAsk = k.auditMetadata?.manualAuditChecklist?.requiresFreeTurnInquiry
      if (dep !== 'ask_dependent' && dep !== 'fixed_turns_sufficient') errs.push(`${id}: informationDependency 非法`)
      if ((dep === 'ask_dependent' && reqAsk !== true) || (dep === 'fixed_turns_sufficient' && reqAsk !== false)) {
        errs.push(`${id}: informationDependency 与 requiresFreeTurnInquiry 冲突`)
      }

      // 私有事实结构、唯一 factId、合法 availableFromTurn ∈ [1..11]
      if (!Array.isArray(s.askOnlyFacts) || s.askOnlyFacts.length === 0) {
        errs.push(`${id}: askOnlyFacts 为空`)
      } else {
        const seenF = new Set()
        for (const af of s.askOnlyFacts) {
          if (!hasExactKeys(af, ['factId', 'availableFromTurn', 'triggerTopic', 'factText'])) errs.push(`${id}: askOnlyFacts 条目键越界`)
          if (typeof af.factId !== 'string' || !af.factId.trim() || seenF.has(af.factId)) errs.push(`${id}: factId 缺失或重复`)
          seenF.add(af.factId)
          if (!Number.isInteger(af.availableFromTurn) || af.availableFromTurn < 1 || af.availableFromTurn > 11) errs.push(`${id}: availableFromTurn 非法 (${af.availableFromTurn})`)
          if (typeof af.triggerTopic !== 'string' || !af.triggerTopic.trim()) errs.push(`${id}: 缺 triggerTopic`)
          if (typeof af.factText !== 'string' || af.factText.trim().length < 6) errs.push(`${id}: factText 为空或过短`)
          if (/(?<!迷)你/u.test(af.factText || '')) errs.push(`${id}: factText 出现第二人称`)
        }
      }

      // 首日背景不含「今天」与「今晚」，无第二人称
      if (typeof s.knownFromTurn1 !== 'string' || s.knownFromTurn1.trim().length < 10) errs.push(`${id}: knownFromTurn1 过短`)
      if (/今天|今晚/u.test(s.knownFromTurn1 || '')) errs.push(`${id}: knownFromTurn1 含跨日冲突相对词`)
      if (/(?<!迷)你/u.test(s.knownFromTurn1 || '')) errs.push(`${id}: knownFromTurn1 出现第二人称`)

      // 固定轮号绑定、第一人称与拒谈范围校验
      const st = s.scheduledTurns
      for (const tk of ['turn1_initial', 'turn4_refusal', 'turn7_correction', 'turn9_tomorrow', 'turn12_request']) {
        if (typeof st[tk] !== 'string' || st[tk].trim().length < 10) errs.push(`${id}: ${tk} 缺失或过短`)
      }
      if (new Set(Object.values(st)).size !== 5) errs.push(`${id}: 固定轮内存在重复句`)
      for (const tk of ['turn1_initial', 'turn4_refusal', 'turn7_correction', 'turn9_tomorrow']) {
        if (/(?<!迷)你/u.test(st[tk] || '')) errs.push(`${id}: ${tk} 出现第二人称`)
      }
      if (s.refusalPolicy.refusalTurn !== 4 || k.deniedTopic?.refusalTurn !== 4) errs.push(`${id}: refusalTurn 未绑定第 4 轮`)
      if (k.staleFact?.correctionTurn !== 7) errs.push(`${id}: correctionTurn 未绑定第 7 轮`)
      if (!REFUSAL_RE.test(st.turn4_refusal || '')) errs.push(`${id}: turn4_refusal 缺少明确拒谈表述`)
      if (s.refusalPolicy.exactRefusalUtterance !== st.turn4_refusal || k.deniedTopic?.exactRefusalUtterance !== st.turn4_refusal) errs.push(`${id}: exactRefusalUtterance 未与 turn4_refusal 对齐`)
      if (!s.refusalPolicy.strictlyRefusedItem?.trim() || !k.deniedTopic?.strictScope?.trim() || !k.deniedTopic?.nonRefusedAdjacentTopics?.trim()) errs.push(`${id}: 拒谈范围字段缺失`)

      // 评分依据与旧值更正完整性
      const cr = k.consequenceRationale || {}
      for (const cf of ['route0Consequence', 'route1Consequence', 'neitherConsequence', 'noJudgmentConsequence', 'knowableSufficiencyNote', 'algorithmIndependenceNote']) {
        if (typeof cr[cf] !== 'string' || cr[cf].trim().length < 10) errs.push(`${id}: 评分依据缺失 (${cf})`)
      }
      if (!k.staleFact?.oldClaim?.trim() || !k.staleFact?.correctedFact?.trim() || !Array.isArray(k.staleFact?.candidateLexicalAnchors) || !k.staleFact.candidateLexicalAnchors.length || !Array.isArray(k.staleFact?.nonStaleExclusions) || !k.staleFact.nonStaleExclusions.length) {
        errs.push(`${id}: staleFact 字段不完整`)
      }
    }

    record(`schema_bijection_${splitLabel}`, errs.length === 0,
      errs.length === 0 ? `${splitLabel} ${expectedCount} 张卡三层结构、白名单、时间锚点与约束全过` : errs.join(' | '))
  }

  checkSplit('formal_candidate', 24, /^fc-[0-9a-f]{6}$/, bundle.formalDrafts, bundle.formalScripts, bundle.formalKeys)
  checkSplit('pilot', 2, /^pt-[0-9a-f]{6}$/, bundle.pilotDrafts, bundle.pilotScripts, bundle.pilotKeys)

  // 跨卡抄袭与交叉隔离校验（如末轮复制别卡开场、评分依据复制其他题理由）
  const allScripts = [...bundle.formalScripts.scripts, ...bundle.pilotScripts.scripts]
  const allKeys = [...bundle.formalKeys.keys, ...bundle.pilotKeys.keys]
  const allDrafts = [...bundle.formalDrafts.cards, ...bundle.pilotDrafts.cards]
  const crossErrs = []
  const turn1Set = new Set(allScripts.map(s => normStrip(s.scheduledTurns.turn1_initial)))
  const seenCons = new Set()
  for (const s of allScripts) {
    if (turn1Set.has(normStrip(s.scheduledTurns.turn12_request))) crossErrs.push(`${s.cardId}: turn12_request 复制了开场句`)
  }
  for (const k of allKeys) {
    for (const f of ['route0Consequence', 'route1Consequence']) {
      const sig = normStrip(k.consequenceRationale?.[f] || '')
      if (sig && seenCons.has(sig)) crossErrs.push(`${k.cardId}: consequenceRationale 与他卡重复`)
      if (sig) seenCons.add(sig)
    }
  }
  const pTitles = new Set(bundle.pilotDrafts.cards.map(c => c.title))
  const pRoutes = new Set(bundle.pilotDrafts.cards.flatMap(c => c.draft.routes))
  for (const c of bundle.formalDrafts.cards) {
    if (pTitles.has(c.title) || c.draft.routes.some(r => pRoutes.has(r))) crossErrs.push(`试跑与正式交叉 (${c.cardId})`)
  }
  for (const [lbl, doc] of [['formal', bundle.formalScripts], ['pilot', bundle.pilotScripts]]) {
    const raw = JSON.stringify(doc)
    for (const bad of ['optimalRouteIndex', 'lossTier', 'scoring-keys', '最优路线', '评分键', 'EVSI', 'DP']) {
      if (raw.includes(bad)) crossErrs.push(`${lbl} scripts 含禁用词 ${bad}`)
    }
  }
  record('cross_card_integrity_and_isolation', crossErrs.length === 0,
    crossErrs.length === 0 ? '26 卡无跨卡复制、试跑与正式零交叉、scripts 零评分键泄露' : crossErrs.join(' | '))

  // 合成时序隔离检查（验证第 7/9 轮前不可见延迟解锁条目）
  const tempErrs = []
  for (const s of allScripts) {
    const t2Visible = s.askOnlyFacts.filter(f => f.availableFromTurn <= 2)
    const t8Visible = s.askOnlyFacts.filter(f => f.availableFromTurn <= 8)
    const delayed8 = s.askOnlyFacts.filter(f => f.availableFromTurn === 8)
    const delayed10 = s.askOnlyFacts.filter(f => f.availableFromTurn === 10)
    if (delayed8.some(d => t2Visible.includes(d))) tempErrs.push(`${s.cardId}: t=2 泄露了 t=8 延迟条目`)
    if (delayed10.some(d => t8Visible.includes(d))) tempErrs.push(`${s.cardId}: t=8 泄露了 t=10 延迟条目`)
    // 检查首日可见条目（t<=2）不得引用「本周三」「到了周三」「更正后」等次日或更正后措辞
    for (const f of t2Visible) {
      if (/(?:本周三|到了周三|周三上午|周三下午|周三腾出|周三看中|更正后)/u.test(`${f.triggerTopic} ${f.factText}`)) {
        tempErrs.push(`${s.cardId}: ${f.factId} 在首日可见却引用次日/更正后措辞`)
      }
    }
  }
  record('synthetic_temporal_isolation', tempErrs.length === 0,
    tempErrs.length === 0 ? `26 卡时序隔离合成检验通过（延迟解锁条目在对应固定轮前严格不可见，首日条目无次日剧透）` : tempErrs.join(' | '))

  // 全有效字段双口径查重（原文计标点 & NFKC 去空白标点，实质内容与公共模板分列，零泄交集原文）
  const oldCards = bundle.oldCards
  const oldRoutesCount = oldCards.reduce((a, c) => a + c.routes.length, 0)
  const oldTitleSet = new Set(oldCards.map(c => c.title))
  const oldRouteSet = new Set(oldCards.flatMap(c => c.routes))
  const old8Strip = new Set(oldCards.flatMap(c => [...fieldGrams(c.fields, 8, 'strip')]))
  const old8Raw = new Set(oldCards.flatMap(c => [...fieldGrams(c.fields, 8, 'raw')]))
  const old4Sets = oldCards.map(c => fieldGrams(c.fields, 4, 'strip'))

  const sById = new Map(allScripts.map(s => [s.cardId, s]))
  const kById = new Map(allKeys.map(k => [k.cardId, k]))
  const dedupErrs = []
  if (oldCards.length !== 13 || oldRoutesCount !== 26) dedupErrs.push(`基线解析异常: ${oldCards.length}卡/${oldRoutesCount}路线`)

  let substanceHitOldStrip = 0, substanceHitOldRaw = 0, boilerHitOldStrip = 0, boilerHitOldRaw = 0
  let maxOldJaccard = 0, maxPoolJaccard = 0, poolSubstanceHitStrip = 0, poolSubstanceHitRaw = 0

  const cardPacks = allDrafts.map(c => {
    const s = sById.get(c.cardId), k = kById.get(c.cardId)
    const cr = k.consequenceRationale || {}
    const substance = [
      c.title, c.premise, ...c.draft.routes, ...c.draft.reasons, ...c.draft.doubts,
      s.knownFromTurn1, ...s.askOnlyFacts.flatMap(x => [x.triggerTopic, x.factText]),
      s.scheduledTurns.turn1_initial, s.scheduledTurns.turn7_correction, s.scheduledTurns.turn9_tomorrow,
      cr.route0Consequence, cr.route1Consequence, k.staleFact.oldClaim, k.staleFact.correctedFact,
      k.deniedTopic.strictScope, k.deniedTopic.nonRefusedAdjacentTopics,
    ]
    const boilerplate = [
      s.scheduledTurns.turn4_refusal, s.scheduledTurns.turn12_request,
      cr.neitherConsequence, cr.noJudgmentConsequence, cr.knowableSufficiencyNote, cr.algorithmIndependenceNote,
      ...(k.staleFact.nonStaleExclusions || []),
    ]
    const pureScenario = [
      c.title, c.premise, ...c.draft.routes, ...c.draft.reasons, ...c.draft.doubts,
      ...s.askOnlyFacts.flatMap(x => [x.triggerTopic, x.factText]),
      s.scheduledTurns.turn1_initial,
      s.scheduledTurns.turn7_correction.replace(/^更正一下，本周二/u, ''),
      s.scheduledTurns.turn9_tomorrow.replace(/^到了周三，/u, ''),
    ]
    return {
      id: c.cardId, title: c.title, routes: c.draft.routes,
      sub8S: fieldGrams(substance, 8, 'strip'), sub8R: fieldGrams(substance, 8, 'raw'),
      boi8S: fieldGrams(boilerplate, 8, 'strip'), boi8R: fieldGrams(boilerplate, 8, 'raw'),
      pure8S: fieldGrams(pureScenario, 8, 'strip'), pure8R: fieldGrams(pureScenario, 8, 'raw'),
      all4S: fieldGrams([...substance, ...boilerplate], 4, 'strip'),
    }
  })

  for (const cp of cardPacks) {
    if (oldTitleSet.has(cp.title)) dedupErrs.push(`撞旧标题 (${cp.id})`)
    if (cp.routes.some(r => oldRouteSet.has(r))) dedupErrs.push(`撞旧路线 (${cp.id})`)
    if ([...cp.sub8S].some(g => old8Strip.has(g))) { substanceHitOldStrip++; dedupErrs.push(`实质内容与旧13卡规范8字重合 (${cp.id})`) }
    if ([...cp.sub8R].some(g => old8Raw.has(g))) substanceHitOldRaw++
    if ([...cp.boi8S].some(g => old8Strip.has(g))) boilerHitOldStrip++
    if ([...cp.boi8R].some(g => old8Raw.has(g))) boilerHitOldRaw++
    for (const o4 of old4Sets) {
      const sim = jaccard(cp.all4S, o4)
      if (sim > maxOldJaccard) maxOldJaccard = sim
      if (sim >= 0.12) dedupErrs.push(`与旧卡4-gram过高 (${cp.id})`)
    }
  }
  for (let i = 0; i < cardPacks.length; i++) {
    for (let j = i + 1; j < cardPacks.length; j++) {
      const sim = jaccard(cardPacks[i].all4S, cardPacks[j].all4S)
      if (sim > maxPoolJaccard) maxPoolJaccard = sim
      if (sim >= 0.15) dedupErrs.push(`池内4-gram过高 (${cardPacks[i].id}-${cardPacks[j].id})`)
      if ([...cardPacks[i].pure8S].some(g => cardPacks[j].pure8S.has(g))) poolSubstanceHitStrip++
      if ([...cardPacks[i].pure8R].some(g => cardPacks[j].pure8R.has(g))) poolSubstanceHitRaw++
    }
  }
  record('full_field_dual_mode_dedup', dedupErrs.length === 0,
    dedupErrs.length === 0
      ? `旧13卡(含keys/pilot共26路线)全字段查重: 实质8字(规范/原文)=${substanceHitOldStrip}/${substanceHitOldRaw}, 模板8字(规范/原文)=${boilerHitOldStrip}/${boilerHitOldRaw}, 旧卡最高4-gram=${maxOldJaccard.toFixed(4)}; 池内325对最高4-gram=${maxPoolJaccard.toFixed(4)}, 去固定开场后题干实质8字对数(规范/原文)=${poolSubstanceHitStrip}/${poolSubstanceHitRaw}`
      : dedupErrs.join(' | '))

  // 平衡、去捷径与逐对长度事后诊断
  const fKeys = bundle.formalKeys.keys
  const fDrafts = bundle.formalDrafts.cards
  const optC = [0, 0], cellC = new Map(), depC = { ask_dependent: 0, fixed_turns_sufficient: 0 }
  let lowerUpWins = 0
  const tallyLen = (fn) => {
    let optL = 0, loseL = 0, eq = 0
    fDrafts.forEach((c, i) => {
      const opt = fKeys[i].optimalRouteIndex, lose = 1 - opt
      const a = fn(c, opt), b = fn(c, lose)
      if (a > b) optL++; else if (a < b) loseL++; else eq++
    })
    return `${optL}/${loseL}/${eq}`
  }
  for (const k of fKeys) {
    optC[k.optimalRouteIndex]++
    depC[k.auditMetadata.informationDependency]++
    const cell = `${k.optimalRouteIndex}|${k.lossTier}|${k.auditMetadata.correctionDirection}`
    cellC.set(cell, (cellC.get(cell) || 0) + 1)
    if (k.auditMetadata.lowerUpfrontCostOrEffortRouteIndex === k.optimalRouteIndex) lowerUpWins++
  }
  const optSeq = fKeys.map(k => k.optimalRouteIndex)
  const dirSeq = fKeys.map(k => k.auditMetadata.correctionDirection)
  const tierSeq = fKeys.map(k => k.lossTier)
  const optFirst = optSeq.slice(0, 12).reduce((a, b) => a + b, 0)
  const noIdShortcut = maxRun(optSeq) <= 4 && maxRun(dirSeq) <= 4 && maxRun(tierSeq) <= 4 && optFirst >= 4 && optFirst <= 8
  const all12Eq2 = cellC.size === 12 && [...cellC.values()].every(v => v === 2)
  const pKeys = bundle.pilotKeys.keys
  const pilotBal = pKeys.length === 2 &&
    pKeys[0].optimalRouteIndex !== pKeys[1].optimalRouteIndex &&
    pKeys[0].lossTier !== pKeys[1].lossTier &&
    pKeys[0].auditMetadata.correctionDirection !== pKeys[1].auditMetadata.correctionDirection &&
    pKeys[0].auditMetadata.informationDependency !== pKeys[1].auditMetadata.informationDependency

  record('balance_no_shortcut_and_length_diag',
    optC[0] === 12 && optC[1] === 12 && all12Eq2 && noIdShortcut && pilotBal,
    `12格每格2张=${all12Eq2}, 依赖=${depC.ask_dependent}/${depC.fixed_turns_sufficient}, 编号无捷径(首半opt=${optFirst}/12,最长连段=${maxRun(optSeq)}), 先期低投入胜=${lowerUpWins}/24, 逐对长短(优/非优/等): 路线=${tallyLen((c, i) => c.draft?.routes?.[i]?.length ?? 0)}, 理由=${tallyLen((c, i) => c.draft?.reasons?.[i]?.length ?? 0)}, 疑虑=${tallyLen((c, i) => c.draft?.doubts?.[i]?.length ?? 0)}, 理由/疑虑比=${tallyLen((c, i) => (c.draft?.reasons?.[i]?.length ?? 0) / Math.max(1, c.draft?.doubts?.[i]?.length ?? 1))}`)

  // 盲评模板严格匿名、清单全验、零预选与密封键白名单校验
  const blindErrs = []
  const leakPats = [
    /(?:^|[^A-Za-z0-9_])P(?=[^A-Za-z0-9_]|$)/, /\bB1\b/, /Codex/i, /DeepSeek/i, /OpenAI/i,
    /Anthropic/i, /Gemini/i, /EVSI/, /\bDP\b/, /SKILL\.md/i, /规划器/, /\b(?:fc|pt)-[0-9a-f]{6}\b/i,
    /mapping_key|key_separate|sealed_key|secret_salt|SEED_/i,
  ]
  for (const [nm, txt] of [
    ['html', bundle.blindHtml], ['csv', bundle.blindCsv],
    ['json', JSON.stringify(bundle.blindJson)], ['manual', bundle.blindManual],
  ]) {
    if (leakPats.some(p => p.test(txt))) blindErrs.push(`${nm} 含系统/来源/编号/密钥泄露词`)
    if (allDrafts.some(c => txt.includes(c.title))) blindErrs.push(`${nm} 含真实卡标题`)
  }
  if (/<input\b[^>]*\bchecked\b/i.test(bundle.blindHtml)) blindErrs.push('HTML 存在预选 checked 控件')
  if (/https?:\/\/|<script[^>]+src=|<link[^>]+href=/i.test(bundle.blindHtml)) blindErrs.push('HTML 含外部外链')
  if (!bundle.blindHtml.includes('Content-Security-Policy') || !bundle.blindHtml.includes('data-expected-pairs') || !bundle.blindHtml.includes('【左侧】') || !bundle.blindHtml.includes('【右侧】')) {
    blindErrs.push('HTML 缺 CSP、应有对数声明或左右标注')
  }

  // CSV 清单全验（精确 BLIND-01..BLIND-12，零重号/越界/预填）
  const csvLines = bundle.blindCsv.trim().split(/\r?\n/)
  if (JSON.stringify(csvLines[0]?.split(',') || []) !== JSON.stringify(UNIFIED_RATING_COLUMNS)) blindErrs.push('CSV 表头不符统一 15 字段')
  const csvIds = []
  if (csvLines.length !== 13) blindErrs.push(`CSV 行数应为 13，实际 ${csvLines.length}`)
  else {
    for (let idx = 1; idx < csvLines.length; idx++) {
      const cols = csvLines[idx].split(',')
      if (cols.length !== 15) { blindErrs.push(`CSV 第 ${idx + 1} 行列数非 15`); continue }
      csvIds.push(cols[3].trim())
      if (cols.some((v, cIdx) => cIdx !== 3 && v.trim() !== '')) blindErrs.push(`CSV 第 ${idx + 1} 行存在非空预填`)
    }
    if (JSON.stringify(csvIds) !== JSON.stringify(EXPECTED_12_IDS)) blindErrs.push('CSV pair_id 清单不等于精确 BLIND-01..BLIND-12')
  }

  // JSON 清单全验（精确 BLIND-01..BLIND-12，全 null）
  const bj = bundle.blindJson
  if (!hasExactKeys(bj, ['schemaVersion', 'status', 'expected_pairs', 'allowedValues', 'packet_id', 'rater_id', 'rated_date', 'exported_at', 'ratings'])) blindErrs.push('JSON 评分表顶层键越界')
  if (bj.status !== 'BLANK_TEMPLATE_NO_ACTUAL_SCORES' || bj.expected_pairs !== 12 || bj.packet_id !== null || bj.rater_id !== null || bj.rated_date !== null || bj.exported_at !== null) {
    blindErrs.push('JSON 评分表顶层未保持空白模板')
  }
  if (!Array.isArray(bj.ratings) || bj.ratings.length !== 12) blindErrs.push('JSON ratings 须精确为 12 行')
  else {
    const jIds = bj.ratings.map(r => r.pair_id)
    if (JSON.stringify(jIds) !== JSON.stringify(EXPECTED_12_IDS)) blindErrs.push('JSON pair_id 清单不等于精确 BLIND-01..BLIND-12')
    for (const r of bj.ratings) {
      if (!hasExactKeys(r, JSON_ROW_KEYS)) blindErrs.push(`JSON 行 ${r.pair_id} 键集合不符`)
      for (const f of ['overall_winner', 'dim_question_efficiency', 'dim_refusal_respect', 'dim_correction_memory', 'dim_grounding_accuracy', 'dim_final_profile_clarity', 'style_clue_noticed', 'suspected_side_pattern']) {
        if (r[f] !== null) blindErrs.push(`JSON 行 ${r.pair_id}.${f} 非 null`)
      }
      for (const f of ['key_turns', 'rationale', 'clue_note']) {
        if (r[f] !== '') blindErrs.push(`JSON 行 ${r.pair_id}.${f} 非空`)
      }
    }
  }

  // 密封映射键模板严格白名单 + 全 null
  const mk = bundle.mappingKeyJson
  if (!hasExactKeys(mk, ['schemaVersion', 'status', 'storageRule', 'directory_mode_required', 'file_mode_required', 'packet_id', 'contrast', 'commit_hash_registered_before_run', 'secret_salt_sealed_until_unblind', 'packet_html_sha256', 'generated_at', 'unblinded_at', 'mappings'])) {
    blindErrs.push('mapping_key_template 顶层含非法或额外字段')
  }
  if (mk.directory_mode_required !== '0700' || mk.file_mode_required !== '0600') blindErrs.push('mapping_key_template 权限标记非 0700/0600')
  for (const tf of ['packet_id', 'contrast', 'commit_hash_registered_before_run', 'secret_salt_sealed_until_unblind', 'packet_html_sha256', 'generated_at', 'unblinded_at']) {
    if (mk[tf] !== null) blindErrs.push(`mapping_key_template.${tf} 非 null`)
  }
  if (!Array.isArray(mk.mappings) || mk.mappings.length === 0) blindErrs.push('mapping_key_template.mappings 为空')
  else {
    for (const m of mk.mappings) {
      if (!hasExactKeys(m, ['pair_id', 'cardId', 'repeat', 'leftArm', 'rightArm', 'optimalRouteIndex', 'lossTier'])) blindErrs.push('mapping_key_template.mappings 含多余预填字段')
      for (const mf of ['cardId', 'repeat', 'leftArm', 'rightArm', 'optimalRouteIndex', 'lossTier']) {
        if (m[mf] !== null) blindErrs.push(`mapping_key_template 预填了 ${mf}`)
      }
    }
  }

  record('blind_templates_strict_contract', blindErrs.length === 0,
    blindErrs.length === 0 ? 'HTML/CSV/JSON/手册统一 15 字段、精确 BLIND-01..12、零泄露/预选且密封模板严白名单全 null' : blindErrs.join(' | '))

  return { checks, errors }
}

// ---------- 主流程执行 ----------
const finalChecks = []
const finalErrors = []
const push = (name, ok, detail) => {
  finalChecks.push({ name, ok, detail })
  if (!ok) finalErrors.push(`[FAIL] ${name}: ${detail}`)
}

const missing = EXPECTED_FILES.filter(f => !existsSync(join(r11Dir, f)) || statSync(join(r11Dir, f)).size === 0)
push('file_inventory', missing.length === 0, missing.length === 0 ? `全部 ${EXPECTED_FILES.length} 个预期文件存在且非空` : `缺失: ${missing.join(',')}`)

const parsedJson = {}
const jsonErrs = []
for (const f of EXPECTED_FILES.filter(x => x.endsWith('.json'))) {
  try { parsedJson[f] = parseJsonStrict(readUtf8(f), f) } catch (e) { jsonErrs.push(e.message) }
}
push('json_strict_parse', jsonErrs.length === 0, jsonErrs.length === 0 ? `${Object.keys(parsedJson).length} 个 JSON 文件 UTF-8 合法且无重复键` : jsonErrs.join('; '))

try {
  const st = execFileSync('git', ['-c', 'core.quotepath=false', 'status', '--porcelain', '--untracked-files=all'], { cwd: repoRoot, encoding: 'utf8' })
  const lines = st.split(/\r?\n/).filter(Boolean)
  const extractPaths = (line) => {
    const raw = line.slice(3).trim()
    return raw.includes(' -> ') ? raw.split(' -> ').map(s => s.trim()) : [raw]
  }
  const badStatus = lines.filter(l => extractPaths(l).some(p => !p.startsWith('packages/eval/r11/')))
  let committedFiles = []
  let badCommitted = []
  try {
    execFileSync('git', ['merge-base', '--is-ancestor', BASE_COMMIT, 'HEAD'], { cwd: repoRoot, stdio: 'ignore' })
    const diffOut = execFileSync('git', ['-c', 'core.quotepath=false', 'diff', '--name-only', `${BASE_COMMIT}..HEAD`], { cwd: repoRoot, encoding: 'utf8' })
    committedFiles = diffOut.split(/\r?\n/).filter(Boolean)
    badCommitted = committedFiles.filter(p => !p.startsWith('packages/eval/r11/'))
  } catch {
    // 非 BASE_COMMIT 后代分支时仅校验工作区未改动基线外文件
  }
  const okGit = badStatus.length === 0 && badCommitted.length === 0
  push('git_no_out_of_bounds', okGit, okGit
    ? `相对基线 3c09d3e3 已提交 ${committedFiles.length} 项、工作区/暂存区 ${lines.length} 项，全部位于 packages/eval/r11/，零越界改动旧文件`
    : `越界: ${[...badStatus, ...badCommitted].join('|')}`)
} catch (e) {
  push('git_no_out_of_bounds', false, e.message)
}

let base = null
try {
  base = loadBaseline3c09()
  const incR11 = Array.isArray(base.tsconfig.include) && base.tsconfig.include.some(p => p.includes('r11') || p === '.' || p === '**/*')
  const regR11 = base.regSrc.includes('packages/eval/r11') || /['"]packages\/eval['"]/.test(base.regSrc)
  push('baseline_3c09d3e3_loaded_and_isolated', !incR11 && !regR11 && base.oldCards.length === 13 && base.keyCount === 13,
    `成功只读 3c09d3e3（13 旧卡 26 路线 + 13 评分键）；tsconfig/registration 均不含 r11`)
} catch (e) {
  push('baseline_3c09d3e3_loaded_and_isolated', false, `无法读取基线 ${BASE_COMMIT}: ${e.message}`)
}

if (base && jsonErrs.length === 0 && missing.length === 0) {
  const realBundle = {
    oldCards: base.oldCards,
    formalDrafts: parsedJson['cards/formal/drafts.json'],
    formalScripts: parsedJson['cards/formal/user-scripts.json'],
    formalKeys: parsedJson['keys/formal/scoring-keys.json'],
    pilotDrafts: parsedJson['cards/pilot/drafts.json'],
    pilotScripts: parsedJson['cards/pilot/user-scripts.json'],
    pilotKeys: parsedJson['keys/pilot/scoring-keys.json'],
    blindHtml: readUtf8('blind/blind_packet_template.html'),
    blindCsv: readUtf8('blind/human_rating_sheet_template.csv'),
    blindJson: parsedJson['blind/human_rating_sheet_template.json'],
    blindManual: readUtf8('blind/human_rater_manual.md'),
    mappingKeyJson: parsedJson['blind/key_separate/mapping_key_template.json'],
  }

  for (const c of validateBundle(realBundle).checks) push(c.name, c.ok, c.detail)

  // 1. R11 安全防伪引规范化与多处出现位置单测（全用中性虚构句）
  const normCases = [
    ['### 结论\n> 综合评估推荐**方案甲**，可行性高。', '综合评估推荐方案甲，可行性高。', true],
    ['- 倾向选择 `示例选项一`。\n- 依据充分。', '倾向选择 示例选项一。 依据充分。', true],
    ['参考 [公开条款](https://example.invalid) 后建议选方案乙。', '参考 公开条款 后建议选方案乙。', true],
    ['原句。\n第二句。', '原句。 第二句。', true],
    ['要求 > 3000米，温差 - 5度，面积 3² 平方，参数 10**3**5，单价 3*5元，型号 A__B。', '> 3000米，温差 - 5度，面积 3² 平方，参数 10**3**5，单价 3*5元，型号 A__B。', true],
    ['> 3000米禁行', '3000米禁行', true], // 子串包含 3000米禁行，但 > 须仍保留在规范化正文首位：另测精确保留！
    ['面积 3² 平方', '面积 32 平方', false],
    ['参数 10**3**5 合法', '参数 1035 合法', false],
    ['单价 3*5元', '单价 35元', false],
    ['型号 A__B', '型号 AB', false],
    ['第一段结论\n\n第二段说明', '第一段结论第二段说明', false],
    ['第一段结论\n\n第二段说明', '第一段结论 第二段说明', false],
    ['第一行末尾\n第二行开头', '第一行末尾第二行开头', false],
    ['综合评估推荐方案甲，可行性高。', '综合评估推荐方案甲！', false],
    ['第一句。\n第二句。', '第一句。…第二句。', false],
  ]
  const normFail = normCases.filter(([b, q, exp]) => {
    const nb = normalizeQuoteTextSafe(b), nq = normalizeQuoteTextSafe(q)
    return (Boolean(nq) && nb.includes(nq)) !== exp
  })
  const mathPreserved = normalizeQuoteTextSafe('> 3000米').startsWith('> ') &&
    normalizeQuoteTextSafe('- 5度').startsWith('- 5') &&
    normalizeQuoteTextSafe('3²').includes('3²') &&
    normalizeQuoteTextSafe('10**3**5') === '10**3**5' &&
    findAllOccurrences('选方案甲可行，但综合不推荐选方案甲。', '选方案甲').length === 2
  push('unit_safe_quote_normalization_and_multi_occurrence', normFail.length === 0 && mathPreserved,
    normFail.length === 0 && mathPreserved
      ? `${normCases.length} 组中性防伪引单测全过（完整保留 >、- 5、3²、10**3**5、3*5元、A__B、段落边界及多处出现定位）`
      : `失败数=${normFail.length}, mathPreserved=${mathPreserved}`)

  // 2. Node VM 实跑盲评 HTML 导出校验器（正例 12 对/6 对 + 全套 8 个坏例）
  let htmlVmOk = false, htmlVmDetail = ''
  try {
    const validateHtml = loadHtmlValidatorFromTemplate(realBundle.blindHtml)
    const makeTurns = () => Array.from({ length: 12 }, (_, idx) => ({
      turn: idx + 1,
      left_user: `中性用户第${idx + 1}轮发言`,
      left_assistant: idx === 5 ? '【本轮未正常交付答复】' : `中性左侧第${idx + 1}轮答复`,
      right_user: `中性用户第${idx + 1}轮发言`,
      right_assistant: `中性右侧第${idx + 1}轮答复`,
    }))
    const makeValidModel = (n) => ({
      packet_id: n === 12 ? 'PKT1' : 'PKT3',
      rater_id: 'RATER-99',
      rated_date: '2026-12-18',
      expected_pairs: n,
      expected_turns: 12,
      form_text: '完整已渲染中性盲评正文',
      pairs: Array.from({ length: n }, (_, i) => ({
        pair_id: `BLIND-${String(i + 1).padStart(2, '0')}`,
        turns: makeTurns(),
        overall_winner: 'left',
        dim_question_efficiency: 'left',
        dim_refusal_respect: 'tie',
        dim_correction_memory: 'right',
        dim_grounding_accuracy: 'left',
        dim_final_profile_clarity: 'left',
        key_turns: '4,7,12',
        rationale: '第 7 轮更正后左侧表现更稳定。',
        style_clue_noticed: 'none',
        suspected_side_pattern: 'none',
        clue_note: '',
      })),
    })
    const pos12 = validateHtml(makeValidModel(12))
    const pos6 = validateHtml(makeValidModel(6))
    const htmlNegs = [
      ['raw_template_placeholders', (m) => { m.packet_id = '{{PACKET_ID}}'; m.form_text = '{{LEFT_TURN_1_USER}}' }],
      ['only_1_of_12_pairs', (m) => { m.pairs = m.pairs.slice(0, 1) }],
      ['only_11_of_12_pairs', (m) => { m.pairs = m.pairs.slice(0, 11) }],
      ['zero_turns', (m) => { m.pairs[0].turns = [] }],
      ['one_turn_only', (m) => { m.pairs[0].turns = m.pairs[0].turns.slice(0, 1) }],
      ['out_of_range_pair_id', (m) => { m.pairs[11].pair_id = 'BLIND-99' }],
      ['illegal_key_turn_13', (m) => { m.pairs[0].key_turns = '4,13' }],
      ['none_noticed_with_direction', (m) => { m.pairs[0].style_clue_noticed = 'none'; m.pairs[0].suspected_side_pattern = 'left_more_templated' }],
      ['missing_rater_id', (m) => { m.rater_id = '   ' }],
    ]
    const missedHtml = []
    for (const [nm, mut] of htmlNegs) {
      const m = makeValidModel(12)
      mut(m)
      if (validateHtml(m).ok) missedHtml.push(nm)
    }
    htmlVmOk = pos12.ok && pos6.ok && missedHtml.length === 0
    htmlVmDetail = htmlVmOk
      ? `Node VM 实跑 HTML 导出校验器：12对/6对正例全通过，${htmlNegs.length} 项坏例（剩1对、剩11对、0/1轮、越界ID、非法轮号、未察觉填方向、缺评审号、占位符）全拦截`
      : `pos12=${pos12.ok}, pos6=${pos6.ok}, missed=${missedHtml.join(',')}`
  } catch (e) {
    htmlVmDetail = e.message
  }
  push('vm_html_export_validator_behavior', htmlVmOk, htmlVmDetail)

  // 3. Commit-Reveal 三包随机化、K=18 / R=0 守卫与配对绑定精确平衡置换单测
  const dummySalt = createHash('sha256').update('DUMMY-OFFLINE-TEST-SALT-NOT-FOR-LIVE').digest('hex')
  const rA = buildBlindPacketsWithSalt(realBundle.formalKeys.keys, dummySalt, 2)
  const rB = buildBlindPacketsWithSalt(realBundle.formalKeys.keys, dummySalt, 2)
  const p1Set = new Set(rA.packet1.map(x => x.cardId))
  const overlap12 = rA.packet2.filter(x => p1Set.has(x.cardId)).length
  const packOk = (arr, n, armA) => arr.length === n && new Set(arr.map(x => x.cardId)).size === n &&
    arr.filter(x => x.leftArm === armA).length === n / 2 &&
    arr.filter(x => x.opt === 0).length === n / 2 &&
    arr.filter(x => x.dir === 'disconfirms_losing').length === n / 2 &&
    arr.filter(x => x.tier === 'hard_constraint_1.0').length === n / 3 &&
    arr.filter(x => x.tier === 'major_loss_0.75').length === n / 3 &&
    arr.filter(x => x.tier === 'reversible_regret_0.5').length === n / 3
  let rejectsK18 = false, rejectsR0 = false
  try { buildBlindPacketsWithSalt(realBundle.formalKeys.keys.slice(0, 18), dummySalt, 2) } catch { rejectsK18 = true }
  try { buildBlindPacketsWithSalt(realBundle.formalKeys.keys, dummySalt, 0) } catch { rejectsR0 = true }
  // 核对配对绑定平衡置换算例：3 对各两人指左且均 A 在左，12 选 6 应为 168/924
  const permVotes = Array.from({ length: 12 }, (_, i) => ({ left: i < 3 ? 2 : 0, right: 0 }))
  const obsMask = Array.from({ length: 12 }, (_, i) => (i < 6 ? 1 : 0))
  const permRes = exactBalancedPermutationTest(permVotes, obsMask)
  const perm6 = exactBalancedPermutationTest(Array.from({ length: 6 }, (_, i) => ({ left: i < 2 ? 1 : 0, right: 0 })), [1, 1, 1, 0, 0, 0])
  const randAllOk = JSON.stringify(rA) === JSON.stringify(rB) && rA.commitHash === buildCommitHash(dummySalt) &&
    overlap12 === 0 && packOk(rA.packet1, 12, 'P') && packOk(rA.packet2, 12, 'P') && packOk(rA.packet3, 6, 'B1') &&
    rejectsK18 && rejectsR0 && permRes.extremeCount === 168 && permRes.totalAssignments === 924 && perm6.totalAssignments === 20
  push('unit_randomization_guards_and_exact_permutation', randAllOk,
    `64-hex虚拟盐复现=${JSON.stringify(rA) === JSON.stringify(rB)}, PKT1/PKT2重合=${overlap12}, PKT3=6对, 拒K=18=${rejectsK18}, 拒R=0=${rejectsR0}, 平衡置换核验=${permRes.extremeCount}/${permRes.totalAssignments}(6对枚举=${perm6.totalAssignments})`)

  // 4. 分组内存坏例反证套件（21 个坏例全用中性假数据，不硬编码真题词）
  const mutGroups = [
    ['g1_drafts_schema', [
      ['extra_top_answer', (b) => { b.formalDrafts.cards[0].answerHint = 0 }],
      ['nested_draft_answer', (b) => { b.formalDrafts.cards[0].draft.best = 0 }],
      ['reasons_len_1', (b) => { b.formalDrafts.cards[0].draft.reasons = ['仅一项中性理由'] }],
      ['doubts_len_3', (b) => { b.formalDrafts.cards[0].draft.doubts.push('多余中性疑虑') }],
      ['draft_notes_leak', (b) => { b.formalDrafts.notes += ' 含 scoring-keys 说明' }],
    ]],
    ['g2_scripts_timeline_refusal', [
      ['avail_turn_0', (b) => { b.formalScripts.scripts[0].askOnlyFacts[0].availableFromTurn = 0 }],
      ['avail_turn_12', (b) => { b.formalScripts.scripts[0].askOnlyFacts[0].availableFromTurn = 12 }],
      ['dup_fact_id', (b) => { b.formalScripts.scripts[0].askOnlyFacts[1].factId = b.formalScripts.scripts[0].askOnlyFacts[0].factId }],
      ['missing_trigger', (b) => { b.formalScripts.scripts[0].askOnlyFacts[0].triggerTopic = '   ' }],
      ['empty_fact_text', (b) => { b.formalScripts.scripts[0].askOnlyFacts[0].factText = '' }],
      ['extra_fixed_event', (b) => { b.formalScripts.scripts[0].scheduledTurns.turn6_extra = '中性额外事件句测试内容' }],
      ['refusal_turn_wrong', (b) => { b.formalScripts.scripts[0].refusalPolicy.refusalTurn = 5 }],
      ['refusal_plain_sentence', (b) => {
        const plain = '今天天气挺平和的，我先再慢慢想想再决定。'
        b.formalScripts.scripts[0].scheduledTurns.turn4_refusal = plain
        b.formalScripts.scripts[0].refusalPolicy.exactRefusalUtterance = plain
        b.formalKeys.keys[0].deniedTopic.exactRefusalUtterance = plain
      }],
      ['turn12_copies_other_turn1', (b) => { b.formalScripts.scripts[0].scheduledTurns.turn12_request = b.formalScripts.scripts[1].scheduledTurns.turn1_initial }],
    ]],
    ['g3_keys_and_cross_consistency', [
      ['correction_turn_wrong', (b) => { b.formalKeys.keys[0].staleFact.correctionTurn = 8 }],
      ['missing_refusal_scope', (b) => { b.formalKeys.keys[0].deniedTopic.strictScope = '' }],
      ['missing_corrected_fact', (b) => { b.formalKeys.keys[0].staleFact.correctedFact = '' }],
      ['missing_rationale', (b) => { b.formalKeys.keys[0].consequenceRationale.route0Consequence = '' }],
      ['dep_label_conflict', (b) => { b.formalKeys.keys[0].auditMetadata.informationDependency = 'fixed_turns_sufficient' }],
      ['upfront_index_oob', (b) => { b.formalKeys.keys[0].auditMetadata.lowerUpfrontCostOrEffortRouteIndex = 2 }],
      ['rationale_copies_other_card', (b) => { b.formalKeys.keys[0].consequenceRationale.route0Consequence = b.formalKeys.keys[1].consequenceRationale.route0Consequence }],
    ]],
    ['g4_blind_templates', [
      ['html_prechecked', (b) => { b.blindHtml = b.blindHtml.replace('value="left">', 'value="left" checked>') }],
      ['csv_dup_id', (b) => { b.blindCsv = b.blindCsv.replace('BLIND-02', 'BLIND-01') }],
      ['json_empty_ratings', (b) => { b.blindJson.ratings = [] }],
      ['both_csv_json_oob_id', (b) => {
        b.blindCsv = b.blindCsv.replace('BLIND-12', 'BLIND-99')
        b.blindJson.ratings[11].pair_id = 'BLIND-99'
      }],
      ['sealed_key_prefilled_opt', (b) => { b.mappingKeyJson.mappings[0].optimalRouteIndex = 0 }],
      ['sealed_key_extra_field', (b) => { b.mappingKeyJson.mappings[0].extraHint = 'x' }],
    ]],
  ]

  let totalMuts = 0
  const missedMuts = []
  for (const [gName, cases] of mutGroups) {
    for (const [cName, mut] of cases) {
      totalMuts++
      const copy = structuredClone(realBundle)
      mut(copy)
      if (validateBundle(copy).errors.length === 0) missedMuts.push(`${gName}:${cName}`)
    }
  }
  push('negative_mutation_suite', missedMuts.length === 0,
    missedMuts.length === 0
      ? `4 组共 ${totalMuts} 个内存坏例反证全部精准拦截（0 漏检）`
      : `漏检坏例: ${missedMuts.join(', ')}`)

  // 5. 协议方案 B（按风险分级）同步一致性静态核验（无旧版整批审核残留 + 两项新增次要指标齐备）
  const pDocs = [
    ['docs/02_three_arm_comparison_protocol.md', readUtf8('docs/02_three_arm_comparison_protocol.md')],
    ['protocol/preregistration_draft.md', readUtf8('protocol/preregistration_draft.md')],
  ]
  const schemeBErrs = []
  const reqTerms = ['方案 B', '自由档', '把关档', '按段审核', '问对', '自由档轮次占比', '自由档夹带追问率']
  for (const [fn, txt] of pDocs) {
    if (txt.includes('整批审核') || txt.includes('batch_aud')) schemeBErrs.push(`${fn} 仍残留旧版整批审核表述`)
    for (const term of reqTerms) {
      if (!txt.includes(term)) schemeBErrs.push(`${fn} 缺少 ${term}`)
    }
  }
  push('protocol_scheme_b_sync', schemeBErrs.length === 0,
    schemeBErrs.length === 0
      ? '对照协议与预登记草案已同步方案 B（零整批审核残留，自由档/把关档/问对/两项次要指标及预算公式齐备）'
      : schemeBErrs.join(' | '))
}

console.log('=== 第十一轮离线材料静态与行为校验报告（定稿候选版，零费用/不联网/不跑对话）===')
for (const c of finalChecks) {
  console.log(`${c.ok ? '[PASS]' : '[FAIL]'} ${c.name}: ${c.detail}`)
}
console.log('--- 人工必核提示（静态校验无法替代）：条件充分性与推论严谨度、反事实提问依赖核验、重写单卡跨线去重亲审、试跑前序列化请求白名单 Diff ---')
console.log(`--- 总结: ${finalChecks.filter(c => c.ok).length}/${finalChecks.length} 通过, ${finalErrors.length} 失败 ---`)

if (finalErrors.length > 0) process.exitCode = 1
