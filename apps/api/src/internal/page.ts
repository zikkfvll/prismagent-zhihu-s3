import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { failures, incidents, type evaluate, type Failure } from './slo.ts'
import type { Trace } from './query.ts'

const css = readFileSync(new URL('./traces.css',import.meta.url),'utf8')
const style = createHash('sha256').update(css).digest('base64')
export const policy = `default-src 'none'; script-src 'none'; style-src 'sha256-${style}'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'`
const escape = (s:string) => s.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;')
const money = (v:number|null) => v === null ? '—' : '¥'+(v/1e6).toFixed(6)
const time = (ms:number|null) => ms === null ? '—' : (ms/1000).toFixed(2)+' s'
const date = (ms:number) => new Date(ms+8*3600_000).toISOString().slice(5,19).replace('T',' ')
const id = (v:string|null) => v ? `<code title="${escape(v)}">${escape(v.slice(0,12))}</code>` : '—'
const labels = {latency:'可操作 P90',rejected:'首试业务拒绝',fallback:'程序兜底',cost:'费用 P90'}
const tags = (items:Failure[]) => items.map(k=>`<b class="${incidents.some(i=>i===k)?'red':'amber'}">${failures[k]}</b>`).join('')
function detail(r:Trace) {
  const cells = r.spans.map(s=>`<tr><td>${s.step} / ${s.attempt}${s.selected?' · 采用':''}</td>
    <td>${escape(s.code ?? '—')}</td><td>${time(s.closed===null ? null : s.closed-s.start)}</td>
    <td>${escape(s.state)}</td><td>${id(s.receipt)}</td><td>${money(s.reserved)}<br>${money(s.paid)}</td>
    <td>${s.inputs ?? '—'} / ${s.hits ?? '—'} / ${s.outputs ?? '—'}<br>${id(s.price)}</td></tr>`).join('')
  return `<details><summary><span>${date(r.at)}<small>${r.mode==='chat'?'对话':'任务'} · ${escape(r.status)}</small></span>
    <span>${id(r.matter)}<small>${id(r.trace)}</small></span><span>${tags(r.failures) || '无异常'}<small>${escape(r.reason ?? '')}</small></span>
    <span>${time(r.firstMs)}<small>${time(r.totalMs)}</small></span><span>${money(r.paid)}<small>${r.spans.length} 次尝试</small></span></summary>
    <section><dl><dt>事项 / 主题</dt><dd><a href="?matter=${r.matter}&amp;hours=168">${r.matter}</a> / ${r.topic}</dd>
    <dt>运行</dt><dd>${r.trace}</dd><dt>主体</dt><dd>${r.owner}</dd>
    <dt>展示摘要</dt><dd>${escape(r.kind ?? '—')} · ${r.chars ?? '—'} 字 · ${escape(r.display ?? '—')}</dd>
    <dt>疑问摘要</dt><dd>${escape(r.question ?? '—')}</dd><dt>疑问稳定键</dt><dd>${escape(r.askedKey ?? '—')}</dd>
    <dt>依据版本</dt><dd>${r.sources.map(s=>`${escape(s.kind)} · ${escape(s.id)} · v${escape(String(s.version))}`).join('<br>') || '—'}</dd></dl>
    <table><thead><tr><th>步骤 / 尝试</th><th>决策码</th><th>耗时</th><th>结算</th><th>回执摘要</th><th>预留 / 实付</th><th>未命中 / 命中 / 输出<br>价表摘要</th></tr></thead><tbody>${cells}</tbody></table></section></details>`
}

export function page(slo:ReturnType<typeof evaluate>,rows:Trace[],params:URLSearchParams,checked:number|null) {
  const {live:s,pinned,critical,current} = slo
  const options = (key:string,list:Record<string,string>) => Object.entries(list).map(([v,name])=>
    `<option value="${v}"${(params.get(key) ?? (key==='hours'?'24':''))===v?' selected':''}>${name}</option>`).join('')
  const ratio = (value:number) => s.n < 30 ? `${value} / ${s.n}` : `${(value*100/s.n).toFixed(1)}%`
  const tile = (key:keyof typeof labels,value:string,n:number,total:number,goal:string) =>
    `<article><span>${labels[key]}</span><strong>${value}</strong><small>目标 ≤ ${goal} · ${n} / ${total} 件</small></article>`
  const offset = Math.max(0,Math.trunc(Number(params.get('offset')) || 0))
  // 只回显查询命中的脱敏标识，不将输入的事项原值散布到页面和翻页链接。
  if (params.get('matter')) params.set('matter',rows[0]?.matter ?? '')
  function link(label:string,next:number) {
    const query = new URLSearchParams(params); query.set('offset',String(next))
    return `<a href="?${escape(query.toString())}">${label}</a>`
  }
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
    <title>运行追踪 · PrismAgent</title><style>${css}</style></head><body><main>
    <header><span>PrismAgent　/　内部监控</span><span>北京时间 · ${checked ? '巡检 '+date(checked) : '等待巡检'}　<a href="">刷新</a></span></header>
    <h1>运行追踪</h1>
    ${critical.map(c=>`<aside class="red">立即复核　${failures[c.type]} · <a href="?failure=${c.type}">${c.count} 轮</a></aside>`).join('')}
    ${pinned.length?`<aside class="amber">连续两窗超标　${pinned.map(k=>labels[k]).join('、')} · 截至 ${date(current.end)}</aside>`:''}
    <h2>近 24 小时 <small>普通对话 ${s.n} 轮 · 全部事项</small></h2>
    <div class="metrics">${tile('latency',s.n && s.latency===null?'未交付':time(s.latency),s.slow,s.n,'10 s')}
    ${tile('rejected',ratio(s.rejected),s.rejected,s.n,'5%')}${tile('fallback',ratio(s.fallback),s.fallback,s.n,'5%')}
    ${tile('cost',money(s.cost),s.expensive,s.paidCount,'¥0.04')}</div>
    <p>${s.n<30?'未满 30 轮，暂不按比例告警。':''}每 5 分钟检查一次，连续两窗超标置顶。超时和兜底计入未达标，待核费用不计入费用分位数。 <a href="?failure=any">查看异常</a></p>
    <h2>逐轮明细 <small>${rows.length} 条 · 展开查看依据与回执</small></h2>
    <form><label>事项<input name="matter" value="${escape(params.get('matter') ?? '')}" placeholder="事项 ID 或完整摘要" maxlength="64"></label>
    <label>时间<select name="hours">${options('hours',{1:'近 1 小时',6:'近 6 小时',24:'近 24 小时',72:'近 3 天',168:'近 7 天'})}</select></label>
    <label>失败类型<select name="failure">${options('failure',{'':'全部类型',any:'仅看异常',...failures})}</select></label><button>筛选</button><a href="/internal/traces">重置</a></form>
    <div class="list"><div class="head"><span>结束时间 / 状态</span><span>事项 / 运行</span><span>异常 / 结束码</span><span>首字 / 整轮</span><span>已付 / 尝试</span></div>
    ${rows.slice(offset,offset+50).map(detail).join('') || '<p>没有符合条件的运行记录。</p>'}</div>
    <footer>${offset ? link('上一页',Math.max(0,offset-50)) : ''} ${offset+50<rows.length?link('下一页',offset+50):''}　仅展示脱敏摘要 · 保留 7 天</footer>
    </main></body></html>`
}
