// 对话页进度面板（「我记住了什么」）顶部：用大白话说明 AI 现在了解你多少、还可以补充什么，以及何时能生成认知剖面。
// 口径（12/19 zly）：进度 = 系统对你的理解程度；到 60% 就能生成剖面，缺的部分在剖面里标「待补充」。
// 数据只用快照里现有的 progress（understanding / ready / blockers / missing，T2c 之后还有按维度的 dimensions）。
import type { createElement } from 'react'
import type { P1OnlineMatter, P1Progress } from '../api/p1Adapter.ts'

type R = { useState: <T>(v: T | (() => T)) => [T, (v: T | ((p: T) => T)) => void] }
type Props = { React: R; H: typeof createElement; matter: P1OnlineMatter; score?: number; go?: (page: 'chat' | 'board' | 'lab') => void; close?: () => void }

export const PROFILE_THRESHOLD = 60

/** 门槛代码 → 一句「还可以补充」的大白话；同一件事的多个代码只说一次。 */
const plain: [RegExp, string][] = [
  [/^(routes|claims)$/, '你在比较哪几个选择'],
  [/^lean$/, '你目前更倾向哪一个（没有倾向也可以直说）'],
  [/^(reason|evidence)(:|$)/, '每个选择各有什么理由'],
  [/^limit$/, '有什么不能突破的限制（钱、时间、家人）'],
  [/^deadline$/, '最晚什么时候要定下来'],
  [/^experience$/, '你有过哪些相关经历'],
  [/^assumptions?$/, '这个判断成立的一个关键前提'],
  [/^variables$/, '什么情况变了，你的选择就会跟着变'],
]

export function progressHints(progress: Pick<P1Progress, 'blockers' | 'missing'> | undefined) {
  const out: string[] = []
  for (const code of [...progress?.blockers ?? [], ...progress?.missing ?? []]) {
    const hit = plain.find(([re]) => re.test(code))?.[1]
    if (hit && !out.includes(hit)) out.push(hit)
  }
  return out
}

/** T2c 的按维度数据（字段名以后端为准，这里宽松读取）。 */
export function progressDimensions(progress: P1Progress | undefined) {
  return (progress?.dimensions ?? []).map(d => ({
    key: String(d.key ?? d.id ?? d.label ?? d.name ?? ''),
    label: String(d.label ?? d.name ?? d.key ?? d.id ?? ''),
    score: Math.max(0, Math.min(100, Math.round(Number(d.score) || 0))),
    known: (d.known ?? []).map(String).filter(Boolean),
    missing: (d.missing ?? d.next ?? []).map(String).filter(Boolean),
  })).filter(d => d.label)
}

export function BetaProgress({ H, matter, score, go, close }: Props) {
  const progress = matter.p1Progress
  const value = Math.round(score ?? progress?.understanding ?? matter.understanding ?? 0)
  const ready = value >= PROFILE_THRESHOLD
  const dims = progressDimensions(progress)
  const hints = progressHints(progress)
  const toBoard = () => { close?.(); go?.('board') }
  const focusInput = () => {
    close?.()
    requestAnimationFrame(() => (document.querySelector('textarea[aria-label="自己的回答"], .answer-paper textarea') as HTMLTextAreaElement | null)?.focus())
  }
  return H('section', { className: 'prism-progress-guide' + (ready ? ' is-ready' : ''), 'aria-label': '理解进度与下一步' },
    ready
      ? H('div', { className: 'prism-progress-ready' },
        H('p', null, H('strong', null, '已经大致了解你了'), '，继续补充会让剖面更完整。'),
        go && H('button', { type: 'button', className: 'primary sm', onClick: toBoard }, '生成认知剖面'))
      : H('p', { className: 'prism-progress-note' }, '聊到 ' + PROFILE_THRESHOLD + '% 就能生成认知剖面，还没聊到的部分会在剖面里标「待补充」。'),
    dims.length > 0
      ? H('ul', { className: 'prism-dimension-list', 'aria-label': '各方面的了解程度' }, dims.map(d =>
        H('li', { key: d.key },
          H('div', { className: 'prism-dimension-head' }, H('span', null, d.label), H('small', null, d.score + '%')),
          H('span', { className: 'prism-dimension-bar', 'aria-hidden': true }, H('i', { style: { width: d.score + '%' } })),
          d.known.length > 0 && H('small', null, '已了解：' + d.known.slice(0, 3).join('；')),
          d.missing.length > 0 && H('small', { className: 'prism-dimension-more' }, '还可以补充：' + d.missing.slice(0, 2).join('；')))))
      : hints.length > 0 && H('div', { className: 'prism-progress-more' },
        H('small', null, ready ? '还可以补充（可选）：' : '还可以补充：'),
        H('ul', null, hints.slice(0, 4).map(text => H('li', { key: text }, text)))),
    !ready && H('div', { className: 'prism-row' },
      H('button', { type: 'button', className: 'ghost sm', onClick: focusInput }, '去补充'),
      go && H('button', { type: 'button', className: 'ghost sm', onClick: toBoard }, '先看看剖面页')))
}

const HINT_KEY = 'prism.hint.memory-location'

/** 首次进入对话页的一次性轻提示：长期记忆和材料在哪里、不用手动填基本信息。关掉后记在本地，不再出现。 */
export function BetaMemoryHint({ React, H }: Pick<Props, 'React' | 'H'>) {
  const [hidden, setHidden] = React.useState(() => { try { return localStorage.getItem(HINT_KEY) === '1' } catch { return false } })
  if (hidden) return null
  const dismiss = () => { setHidden(true); try { localStorage.setItem(HINT_KEY, '1') } catch { /* 只在本次显示 */ } }
  return H('aside', { className: 'prism-memory-hint', role: 'note', 'aria-label': '长期记忆在哪里' },
    H('p', null, '长期记忆和材料在右上角进度条里查看、管理。不用填基本信息，聊过的会按你的授权记住。'),
    H('button', { type: 'button', className: 'text-link', onClick: dismiss }, '知道了'))
}

/** 个人中心里的说明：记忆不在这里，在对话页右上角进度面板。 */
export function MemoryWhereNote({ H }: Pick<Props, 'H'>) {
  return H('section', { className: 'v2-profile-data prism-memory-where' },
    H('h2', null, '长期记忆与材料'),
    H('p', null, '不需要在这里填写基本信息。聊天中说过的话，会按你的授权记住；长期记忆和材料在任一事项对话页右上角的进度条里，点开「我记住了什么」即可查看、授权、撤回或删除。'))
}
