// 内测版隐藏新后端还没有的功能入口：不删代码、不改定稿美术稿，只按开关给入口加 data-prism-beta-hidden。
// 开关来自 /api/p1/access 的 features（服务端 FEATURE_*）与本构建的默认值（见 api/p1Flags.ts）。
import { getBetaFlags, subscribeBetaFlags, type BetaFlags } from '../api/p1Flags.ts'

export type HideRule = { flag: keyof BetaFlags; selector: string; text?: RegExp; label: string }

/** 每条规则对应一个缺口功能；flag 为 false 时隐藏。text 匹配按钮的完整可见文字。 */
export const hideRules: HideRule[] = [
  { flag: 'decisions', selector: 'button', text: /^(岔路实验室|认知时间机器|时间机器)$/, label: '岔路实验室、认知时间机器入口' },
  { flag: 'decisions', selector: '.mode-fork', label: '首页「认知岔路」模式' },
  { flag: 'personalApi', selector: '.personal-model', label: '个人 API 与免费次数' },
  { flag: 'profile', selector: '.v2-profile-tab', text: /^认知档案$/, label: '长期认知档案页签' },
  { flag: 'profile', selector: '.v2-profile-directory', label: '长期认知档案' },
  { flag: 'reframe', selector: 'button', text: /^改写原始主张$/, label: '改写主张（换题）' },
  { flag: 'routeEdit', selector: 'button', text: /^添加路线$/, label: '手动添加路线' },
  { flag: 'routeEdit', selector: 'section[aria-label="路线台账"] button, section[aria-label="路线台账"] form', label: '路线台账的加入、不要、改名、设倾向、撤回' },
  { flag: 'routeEdit', selector: 'section[aria-label="我的理由"] button', label: '理由归到路线' },
  { flag: 'retract', selector: 'button', text: /^撤回这项$/, label: '撤回已记下的一项' },
  { flag: 'profile', selector: 'button', text: /^存为我的个人资料$/, label: '存为长期个人资料' },
]

const ATTR = 'data-prism-beta-hidden'

export function applyBetaHiding(root: ParentNode, flags: BetaFlags = getBetaFlags()) {
  for (const rule of hideRules) {
    const off = !flags[rule.flag]
    for (const element of root.querySelectorAll<HTMLElement>(rule.selector)) {
      if (rule.text && !rule.text.test(element.textContent?.trim() ?? '')) continue
      if (rule.flag === 'routeEdit' && flags.decisions && element.closest('.v2-lab-setup')) {
        element.removeAttribute(ATTR)
        continue
      }
      if (off) element.setAttribute(ATTR, '')
      else element.removeAttribute(ATTR)
    }
  }
  // 档案页签被隐藏时，默认停在仍可用的「个性化设置」。
  if (!flags.profile) {
    const tabs = [...root.querySelectorAll<HTMLElement>('.v2-profile-tab')]
    const hiddenActive = tabs.some(tab => tab.hasAttribute(ATTR) && tab.getAttribute('aria-current') === 'page')
    const fallback = tabs.find(tab => !tab.hasAttribute(ATTR))
    if (hiddenActive && fallback) fallback.click()
  }
}

/** 挂一次即可：DOM 变化或开关变化时重算。返回卸载函数。 */
export function installBetaHiding(doc: Document = document) {
  let queued = false
  const run = () => { queued = false; applyBetaHiding(doc) }
  const schedule = () => { if (!queued) { queued = true; queueMicrotask(run) } }
  const observer = new MutationObserver(schedule)
  observer.observe(doc.body, { subtree: true, childList: true, characterData: true })
  const off = subscribeBetaFlags(schedule)
  run()
  return () => { observer.disconnect(); off() }
}
