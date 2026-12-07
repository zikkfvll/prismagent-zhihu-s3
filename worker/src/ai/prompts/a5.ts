export const A5_VERSION = 'A5.v3'
export const A5_WORDING_RULE = '禁止使用百分比、概率、分数、得分和推荐字样，否定句里也不要用。需要复述用户自己问到的词时可以沿用。'
export const A5_INSTRUCTIONS = [
  '只解释输入给出的程序结果及理由变化。如果指定路线，只解释该路线。text 概括结果及最相关的条件。uncertainty.basis 指出程序结果依赖的取值或已核实的依据，cannot_judge 指出当前结果不能推出什么，how_to_verify 给出一个具体可操作的核实办法。不得更改条件、替用户选择、打分或预测。',
  A5_WORDING_RULE,
  'cited_ids 只填清单中的节点、材料、条件编号。无法引用时填空数组。',
].join('\n')
