// 只核对本轮原话。偏好词、说话人和选项必须出现在同一处，不能借别处的表态给另一条路线。
type Span = { start: number, end: number }
type Route = { ref: string, label: string }
type Lean = Span & { ref: string }

const sentence = /[。；;！!？?\n]/
const clause = /[，,。；;！!？?\n]/
const conditional = /如果|假如|假设|(?<!主)要是|万一|除非|的话|或许|也许|说不定|可能会/
const self = /^(?:但(?:是)?|不过|可(?:是)?|而)?(?:我(?:自己|本人|个人|们|和家人都)?|本人)/
const other = /^(?:但(?:是)?|不过|而)?(?:我(?:的)?|我们(?:的)?)?(?:他|她|家人|父母|爸|妈|哥|姐|弟|妹|孩子|老公|老婆|对象|男友|女友|朋友|同事|领导|主管|老师|别人|大家|你)/
export const ownSubject = (s: string) => self.test(s) && !other.test(s) && !/^我(?:们)?的/.test(s)
const speech = /(?:说|觉得|认为|建议|希望|主张|劝|表示|推荐|更想|倾向|偏好|偏向|更喜欢|更愿意)/
const objectionWords = /担心|害怕|最怕|顾虑|犹豫|纠结|缺点|坏处|前提|假设|(?<!主)要是|如果|万一|不确定|不清楚|没底|没把握|拿不准|能不能|会不会|是否|太贵|太累/
const contrast = /但是|不过|可是|然而|反而|相反|另一|另外|前提|[?？]|(?:^|[，,。；;])但/

function context(text: string, at: number) {
  const before = text.slice(0, at).split(sentence).at(-1)!
  const after = text.slice(at).split(sentence, 1)[0]
  return { before, body: before + after, question: /[？?]/.test(text[at + after.length] ?? '') }
}

// 即便模型只摘出引号内的第一人称也要查看外面的说话人。
export function reported(text: string, start: number, end: number) {
  const { before } = context(text, start)
  const part = before + text.slice(start, end)
  if (/[“「『"]/.test(part)) return true
  const pieces = part.split(/[，,]/).map(p => p.replace(/^(?:主要是因为|主要是|因为|毕竟|听说)/,''))
  const last = pieces.at(-1)!.trim()
  if (other.test(last) && speech.test(last)) return true
  if (ownSubject(last)) return false
  // 本人重新表态后，不沿用上一分句的说话人。
  const own = pieces.findLastIndex(p => ownSubject(p) && speech.test(p))
  return pieces.slice(own + 1).some(p => /(?:说|觉得|认为|建议|希望|主张|劝|表示|推荐)[：:]?$/.test(p) && !/^我(?:自己)?(?:说|觉得|认为)/.test(p) ||
    other.test(p) && speech.test(p))
}

// 用句首结构限定本人或省略主语的表态，避免在“他希望我选…”等句子里搜到“我选”。
const prefix = /^(?:但(?:是)?|不过|可(?:是)?|而|那|所以)?(?:想了想|想来想去)?(?:我(?:自己|本人|个人|们|和家人都)?|本人)?(?:目前|现在|暂时|其实|心里|个人|确实|还是|比较|有点|已经|更|最|就|是|又|真的)*/
const preference = /^(?:倾向(?:于)?|偏向|偏好|喜欢|宁可|宁愿|愿意|想选|想|偏|打算|决定|改选|改成|选(?:择)?|定下)/
function statement(text: string, start: number, end: number, none: boolean) {
  for (const piece of text.matchAll(/[^，,。；;！!？?\n]+/g)) {
    const at = piece.index + piece[0].length - piece[0].trimStart().length, line = piece[0].trim()
    if (at >= end || at + line.length <= start) continue
    const head = prefix.exec(line)![0]
    const rest = line.slice(head.length)
    const hit = preference.exec(rest)?.[0]
    if (!none && !hit && !(head.includes('还是') && (/吧$/.test(rest) || /^(?:先|暂时)?不/.test(rest)))) continue
    const { before, question } = context(text, at)
    if (question || /[吗么呢]$/.test(line) || /[“「『"]/.test(before + line)) continue
    if (conditional.test(before + line) && !/^(?:如果|假如|要是)(?:现在)?(?:只能|非要|必须)选一个[，,]$/.test(before)) continue
    if (/(?:说|表示|建议|劝|问)[：:]?[，,]$/.test(before)) continue
    if (before && !self.test(line) && reported(text, at, at + line.length)) continue
    if (none) {
      if (start > at + head.length || end <= at + head.length) continue
      if (/^(?:(?:没(?:有)?|暂无|无|并无)(?:什么|明显|明确|特别)?(?:倾向|偏向|偏好)|不偏向任何一方|(?:还)?(?:没想好|没想清楚|没定|没决定|拿不定主意)|动摇了|哪个都行|都可以)(?:了|啊|吧|选哪(?:个|边|条))?$/.test(rest)) return { target:'' }
      continue
    }
    if (hit && /^(?:想|愿意|喜欢|偏)$/.test(hit) && !/(?:比较|更|最|还是|心里|有点|我偏)/.test(head + hit)) continue
    const target = rest.slice(hit?.length ?? 0).replace(/^(?:选(?:择)?|去选|走)/,'').replace(/[了吧啊的]+$/,'').trim()
    if (!target || /^(?:是|哪个|哪条|谁|什么|怎么|是否|一下|之前|前再|因素|权|项|不一定|不确定|再想|再看|听|知道|问|看看)|要不要|该不该|还是|或者|的话|的(?:好处|优点|优势|理由|条件|问题)/.test(target)) continue
    // 要引用表态所在位置，不能只引同一句的条件或另一选项。
    const boundary = at + head.length + (hit?.length ?? 0)
    if (boundary >= end || boundary <= start) continue
    return { target }
  }
}
export const statesLean = (text: string, start: number, end: number) => !!statement(text,start,end,false)
export const statesNoLean = (text: string, start: number, end: number) => !!statement(text,start,end,true)

const normalize = (s: string) => s.trim().replace(/(?<=年|月|天|周|日)就(?=.)/,'').replace(/^(?:目前|现在|暂时|先|暂|选择)+/,'').replace(/[了吧啊的。]+$/,'')
const negative = (s: string) => /不|别|放弃|拒绝|取消/.test(normalize(s))
/** 文字改口只允许唯一同向匹配。不能拿共用的动词或地点替用户选路线。 */
export function routeNamed<T extends { label: string }>(text: string, routes: readonly T[]): T | undefined {
  const value = normalize(text)
  if (!value || /还是|或者|以及|[、，,]/.test(value)) return
  const exact = routes.filter(r => normalize(r.label) === value)
  if (exact.length) return exact.length === 1 ? exact[0] : undefined
  const fit = routes.filter(r => {
    const label = normalize(r.label)
    return value.length >= 2 && label.length >= 2 && negative(label) === negative(value) &&
      (label.includes(value) || value === '去' + label || value === label + '试试')
  })
  return fit.length === 1 ? fit[0] : undefined
}

export function matchesLean(text: string, span: Span, routes: readonly Route[], ref: string) {
  const target = statement(text,span.start,span.end,false)?.target
  if (!target) return false
  const match = routeNamed(target,routes)
  if (match) return match.ref === ref
  // 模型已给有效代号时，允许省略动作词或路线名的后半截，禁止任取几个相同的字匹配。
  const word = normalize(target).replace(/^去(?=..)/,'').replace(/试试$/,'')
  // 趋向补语可以省略代词。动词和来去方向都须相同，若有多个目的地则拒绝消歧。
  const motion = /^(.{1,2}?)过([来去])$/.exec(word)
  const hits = routes.filter(r => {
    const label = normalize(r.label)
    const sameMotion = motion && label.replace(/^(.{1,2}?)[他她它]们?(?=[来去])/,'$1').startsWith(motion[1]+motion[2])
    return !!word && negative(label) === negative(word) &&
      (sameMotion || label.startsWith(word) || word.length >= 2 && label.endsWith(word))
  })
  return hits.length === 1 && hits[0].ref === ref
}

export function objection(text: string, start: number, end: number) {
  const { before, question } = context(text,start)
  const part = before.split(clause).at(-1)! + text.slice(start,end)
  return question || objectionWords.test(part) || /^(?:我)?怕|两边|两者|两条都|都一样|假如/.test(part)
}

export function reasonSubject(text: string, start: number) {
  return /^([^，,。？?]{1,20}?)(?:的)?(?:好处|优势|优点|理由|吸引我的地方)/.exec(context(text,start).body)?.[1]
}

/** 只看同句点名的路线，或紧连表态的原因。上一问的省略回复由调用方单独检查。 */
export function reasonRoute(text: string, reason: Span, routes: readonly Route[], lean?: Lean, proposed?: string) {
  if (reported(text,reason.start,reason.end) || objection(text,reason.start,reason.end)) return
  const sentenceBody = context(text,reason.start).body
  const body = lean && lean.start <= reason.start ? text.slice(lean.start,reason.end) : sentenceBody
  // 先扣除长标签，保留在别处独立出现的短标签，如“不扩”和“扩”。
  const named = routes.filter(r => {
    let rest = body
    for (const other of routes) if (other.label !== r.label && other.label.includes(r.label))
      rest = rest.replaceAll(other.label,'')
    return rest.includes(r.label)
  })
  if (named.length > 1 || named.length && lean && named[0].ref !== lean.ref) return
  if (!lean) {
    if (contrast.test(body) || /如果|假如|(?<!主)要是|假设|两者|两边|两个方案/.test(body)) return
    if (named.length && !negative(named[0].label) && body.includes('不' + named[0].label)) return
    const subject = reasonSubject(text,reason.start)
    const explicit = subject && routeNamed(subject,routes)
    if (explicit && (!named.length || named[0].ref === explicit.ref)) return explicit.ref
    // 口语常省去路线前面的修饰。仅在模型也指定该路线、主语是唯一同向简称时保留待确认归属。
    if (!named.length && proposed) {
      const short = /^([^，,。？！?]{2,12}?)(?:大概|大约|还)?(?:能|可以)/.exec(body)?.[1]
      const route = short && routeNamed(short,routes)
      if (short && route && route.ref === proposed && route.label.endsWith(short)) return proposed
    }
    return named[0]?.ref
  }
  const from = Math.min(lean.start,reason.start), to = Math.max(lean.end,reason.end)
  // 表态引文可包含整句。只去掉末尾的句界，保留表态和理由之间的句界。
  const between = text.slice(from,to).trimEnd().replace(/[。；;！!]$/,'')
  const linked = between.replace(/[。；;]\s*(?:原因是|理由是|主要是|因为)/,'')
  if (contrast.test(linked) || /[。；;！!\n]/.test(linked)) return
  if (reason.end <= lean.start && !/因为|所以|原因|为了/.test(between)) return
  return lean.ref
}

/** 仅补紧跟本人表态的显式原因，引文稍后仍须通过唯一定位。 */
export function statedReason(text: string, lean: Span) {
  const match = /(?:主要是因为|因为|主要是|理由是|原因是|毕竟|图个|为的是)([^。！!？?；;\n]+)/.exec(text.slice(lean.start))
  if (!match) return
  const start = lean.start + match.index
  if (start - lean.end > 12 || contrast.test(text.slice(lean.start,start))) return
  const quote = match[0].split(/[，,](?=但|不过|可是|前提|如果|只是|另)/)[0].trim()
  const value = quote.slice(match[0].length-match[1].length).trim()
  if (value.length < 2 || value.length > 80 || objection(text,start,start+quote.length) || reported(text,start,start+quote.length)) return
  return { text:value, quote }
}
