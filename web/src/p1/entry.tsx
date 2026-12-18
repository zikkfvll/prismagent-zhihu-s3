import { setCompetitionReact } from '../ui/competitionReact'
import { App } from './App'
import './app.css'
import { Access } from './access/Access'
import { Decision } from './decision/Decision'
import { Privacy } from './decision/Privacy'
import './decision/decision.css'

// 发布页沿用桌面与手机定稿的同一个 React 实例。
export function mount(React: typeof import('react')) {
  setCompetitionReact(() => React)
  return <App Access={Access} Decision={Decision} Privacy={Privacy} />
}
