// 实验室分析里的模板句：去掉机器味的空格、重复句号。

/** 把推演依据写成一句通顺的话：自设取值写「基于本次设定的「X」」，其余沿用「依赖本次设定的 A 为 B」。 */
export function basisSentence(context: string) {
  const text = context.trim().replace(/[。；，\s]+$/u, '')
  if (!text) return ''
  if (text.startsWith('本次设定为')) return `这一判断基于本次设定的${text.slice(5)}。`
  if (text === '本次尚未设定取值') return '这一判断需要先为这一项设定取值。'
  return `这一判断依赖本次设定的${text.replaceAll(' · ', '为').replaceAll(' / ', '，以及')}。`
}
