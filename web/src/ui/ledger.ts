import type { createElement, ReactNode, useEffect, useState } from 'react'
import type { ConditionEffect, LabEntry, LedgerRoute, TopicBasis } from '@prism/shared/domain/ledger'
import type { OfflineCondition, OfflineReason, RuleMatter } from '@prism/shared/domain/types'
import type { Command } from '../api/client'
import { defaultLabConditionIds, routeConditionSuggestions, type ConditionSuggestions } from '../api/conditionView'
import { elapsedSeconds, latestLine, listenForThinking, rethinkDue, thinkingStore } from './thinkingStore'

type Runtime = { React: {useState:typeof useState;useEffect:typeof useEffect;useRef?:<T>(value:T)=>{current:T}}; H:typeof createElement }
/** 路线名上限：后端允许 100 字，界面留 40 字，超出前提示，不再静默截断（UX-07）。 */
export const ROUTE_LABEL_MAX = 40
type Run = (command:Command,revision?:number)=>Promise<unknown>
type State = ConditionSuggestions & {
  id:string; seq:number; topicRevision?:number; topicBasis?:TopicBasis; routeLedger?:LedgerRoute[]; labEntry?:LabEntry
  geoV2?:RuleMatter['geoV2']
  labCandidates?:{id:string;kind:string;text:string}[]; conditions:OfflineCondition[]; clues:{picked:boolean;condition?:string;status:string;id?:string;text?:string;said?:string;revision?:number}[]; reasons:OfflineReason[]
}
const button = { type:'button' as const, className:'v2-secondary' }
const rowBtnStyle = { padding:'7px 14px', minHeight:'38px', lineHeight:1.35, fontFamily:'var(--font-sans)', fontSize:'13.5px', fontWeight:500 }
const actionBtnStyle = { padding:'9px 20px', minHeight:'44px', lineHeight:1.35, fontFamily:'var(--font-sans)', fontSize:'14px', fontWeight:600 }
const wrap = {display:'flex',flexWrap:'wrap' as const,gap:'8px',alignItems:'center'}
const card = {padding:'16px 18px',border:'1px solid var(--line, #dcd6c6)',borderRadius:'14px',background:'var(--surface, #fcfbf8)',marginBlock:'0.75rem'}
const subCard = {padding:'12px 14px',border:'1px solid var(--line, #e4dccb)',borderRadius:'10px',background:'var(--surface-cell, #fbfaf7)',marginBlock:'0.5rem'}
const effects = {favor:'有利',against:'不利',none:'无影响'} as const

export type TopicChangeType = Extract<Command,{type:'editClaim'}>['changeType']

export function TopicChangeChoices({H,value,onChange,disabled}: {
  H:Runtime['H']; value?:TopicChangeType; onChange:(value:TopicChangeType)=>void; disabled?:boolean
}) {
  return H('fieldset',{disabled,style:wrap},H('legend',null,'这次如何修改？'),
    ...([['wording','只是换个说法'],['decision','换了要决定的事']] as const).map(([mode,label])=>
      H('label',{key:mode},H('input',{type:'radio',name:'topic-change-type',checked:value===mode,
        onChange:()=>onChange(mode)}),label)))
}

export function TopicBasisBanner({H,matter,area,run,go}: {
  H:Runtime['H']; matter:State; area:'chat'|'board'|'lab'; run:Run; go?:(page:'chat')=>void
}) {
  const basis=matter.topicBasis
  const old=area==='board' ? basis?.boardBasedOnOldTopic : area==='lab' ? basis?.labBasedOnOldTopic : false
  if (!basis?.needsReframe && !old) return null
  return H('section',{style:card,role:'status'},
    old && H('strong',null,'基于旧题'),
    basis?.needsReframe && H('p',null,'题目已改，是否重新梳理？'),
    basis?.needsReframe && H('button',{...button,onClick:async()=>{
      if (await run({type:'reframeTopic'},matter.topicRevision)) go?.('chat')
    }},'重新梳理'))
}

export function RouteLedger({React,H,matter,run,entry=false,finish}: Runtime & {matter:State;run:Run;entry?:boolean;finish?:()=>void}) {
  const defaultRoutes = () => {
    const members = (matter.routeLedger ?? []).filter(route=>route.inLab && !route.basedOnOldTopic).map(route=>route.id)
    return members.length>=2 ? members : matter.labEntry?.routeIds ?? []
  }
  const [chosen,setChosen] = React.useState<string[]>(defaultRoutes)
  const [editing,edit] = React.useState<string>()
  const {ids:conditionIds,overflow} = defaultLabConditionIds(matter)
  const stagedCount = matter.geoV2?.annotations['decision-review']?.review?.stagedVariables?.length ?? 0
  const [label,setLabel] = React.useState('')
  const [busy,setBusy] = React.useState(false)
  const routes = (matter.routeLedger ?? []).filter(r=>r.status!=='withdrawn' && (!entry || !r.basedOnOldTopic))
  const accepted = routes.filter(r=>r.status==='accepted')
  const knownIds = React.useRef ? React.useRef<string[]>(accepted.map(r=>r.id)) : { current: accepted.map(r=>r.id) }
  React.useEffect(()=>{
    // 新加入的路线在不超过 3 条时自动勾选，第三条不会在「开始比较」时被漏掉（UX-07）。
    const fresh = accepted.map(r=>r.id).filter(id=>!knownIds.current.includes(id))
    knownIds.current = accepted.map(r=>r.id)
    setChosen(previous=>{
      const eligible = previous.filter(id=>accepted.some(r=>r.id===id))
      const base = eligible.length>=2 ? eligible : defaultRoutes()
      const next = [...base]
      for (const id of fresh) if (next.length<3 && !next.includes(id)) next.push(id)
      return next
    })
  },[matter.routeLedger])
  async function submitRoute() {
    if (!label.trim()) return
    const route = routes.find(r=>r.id===editing)
    setBusy(true)
    try {
      if (await run(route ? {type:'route',op:'rename',id:route.id,label} : {type:'route',op:'add',label},route?.revision ?? 0)) {
        edit(undefined);setLabel('')
      }
    } finally { setBusy(false) }
  }
  async function confirm() {
    setBusy(true)
    try {
      if (await run({type:'configure',routeIds:chosen,conditionIds},matter.seq)) finish?.()
    } finally { setBusy(false) }
  }
  if (!matter.routeLedger) return null
  return H('section',{style:card,'aria-label':'路线台账'},
    H(entry ? 'h2' : 'h3',{style:{margin:'0 0 12px',fontFamily:'var(--font-sans)',fontSize:entry ? '16px' : '15px',fontWeight:600,lineHeight:1.45,color:'var(--ink, #173e34)'}},
      entry ? '选择进入岔路的路线' : '可选路线'),
    entry && accepted.length<2 && H('p',{role:'status',style:{margin:'0 0 12px',fontSize:'14px',color:'var(--muted, #5c665f)',lineHeight:1.5}},
      accepted.length===1 ? '还差一条路，请补充一条。' : '请先补充两条路线。'),
    entry && accepted.length===0 && H('p',{style:{margin:'0 0 12px',fontSize:'13.5px',color:'var(--muted, #5c665f)',lineHeight:1.6}},
      '对话里还没有整理出路线。可以回到认知勘探，说说你在考虑哪几个选择，AI 会把路线带过来；也可以直接点「添加路线」。'),
    entry && accepted.length>3 && H('p',{style:{margin:'0 0 12px',fontSize:'14px',color:'var(--muted, #5c665f)',lineHeight:1.5}},
      '勾选 2–3 条路线参与比较。'),
    !entry && routes.some(route=>route.basedOnOldTopic) && H('button',{...button,style:{...rowBtnStyle,marginBottom:'10px'},onClick:()=>run({
      type:'route',op:'withdraw',targets:routes.filter(route=>route.basedOnOldTopic).map(({id,revision})=>({id,revision})),
    },matter.topicRevision)},'一键撤回旧路线'),
    routes.length>0 && H('div',{style:{display:'grid',gap:'2px'}},
      ...routes.map((route,index)=>H('div',{key:route.id,style:{
        display:'flex',alignItems:'center',justifyContent:'space-between',flexWrap:'wrap',gap:'8px 12px',
        padding:'10px 0',borderTop:index===0 ? 'none' : '1px solid var(--line-faint, #ece6d9)',
      }},
      H('div',{style:{display:'flex',alignItems:'center',gap:'10px',minWidth:0,flex:'1 1 8rem'}},
        entry && route.status==='accepted' && H('input',{type:'checkbox','aria-label':'选择 '+route.label,
          style:{width:'18px',height:'18px',minWidth:'18px',flex:'none',margin:0,accentColor:'var(--primary, #1f5a43)',cursor:'pointer'},
          checked:chosen.includes(route.id),disabled:!chosen.includes(route.id)&&chosen.length>=3,
          onChange:()=>setChosen(prev=>prev.includes(route.id) ? prev.filter(id=>id!==route.id) : [...prev,route.id])}),
        H('strong',{style:{fontFamily:'var(--font-sans)',fontSize:'15px',fontWeight:600,color:'var(--ink, #173e34)',overflowWrap:'anywhere'}},route.label),
        route.lean && H('small',{style:{padding:'2px 8px',borderRadius:'999px',background:'var(--primary-soft, #e2ece0)',color:'var(--primary, #1f5a43)',fontSize:'12px',fontWeight:600,whiteSpace:'nowrap'}},'当前倾向'),
        route.basedOnOldTopic && H('small',{style:{color:'var(--muted, #5c665f)',fontSize:'12px'}},'基于旧题'),
        !route.basedOnOldTopic && route.status==='candidate' && H('small',{style:{color:'var(--muted, #5c665f)',fontSize:'12px'}},'AI 候选')),
      H('div',{style:{display:'flex',alignItems:'center',gap:'8px',flexWrap:'wrap',flex:'none'}},
        !route.basedOnOldTopic && (route.status==='candidate'
          ? H('span',{style:wrap},
            H('button',{...button,style:rowBtnStyle,onClick:()=>run({type:'route',op:'accept',id:route.id},route.revision)},'加入'),
            H('button',{...button,style:rowBtnStyle,onClick:()=>run({type:'route',op:'reject',id:route.id},route.revision)},'不要'))
          : H('span',{style:wrap},
            !route.lean && H('button',{...button,style:rowBtnStyle,onClick:()=>run({type:'route',op:'lean',id:route.id},route.revision)},'设为倾向'),
            H('button',{...button,style:rowBtnStyle,onClick:()=>run({type:'route',op:'withdraw',id:route.id},route.revision)},'撤回'))),
        !route.basedOnOldTopic && H('button',{...button,style:rowBtnStyle,onClick:()=>{edit(route.id);setLabel(route.label)}},'改名'))))),
    editing!==undefined && H('form',{style:{
      display:'flex',flexWrap:'wrap',alignItems:'flex-end',gap:'10px',
      marginTop:'12px',paddingTop:'12px',borderTop:'1px dashed var(--line, #dcd6c6)',
    },onSubmit:(e:SubmitEvent)=>{e.preventDefault();void submitRoute()}},
    H('label',{style:{display:'grid',gap:'6px',flex:'1 1 12rem',minWidth:0,fontSize:'13.5px',color:'var(--ink-2, #36413b)'}},
      '路线短名',
      H('input',{value:label,maxLength:ROUTE_LABEL_MAX,required:true,style:{width:'100%',boxSizing:'border-box',minHeight:'42px',padding:'8px 12px',borderRadius:'10px'},
        onChange:(e:{target:HTMLInputElement})=>setLabel(e.target.value)}),
      label.length>=ROUTE_LABEL_MAX-8 && H('small',{style:{color:'var(--muted, #5c665f)',fontSize:'12px'}},`${label.length}/${ROUTE_LABEL_MAX} 字`)),
    H('div',{style:{display:'flex',gap:'8px',flexWrap:'wrap',alignItems:'center'}},
      H('button',{type:'submit',className:'primary',style:actionBtnStyle,disabled:busy},editing?'保存改名':'加入路线'),
      H('button',{...button,style:actionBtnStyle,onClick:()=>edit(undefined)},'取消'))),
    entry && conditionIds.length+stagedCount>0 && H('p',{style:{margin:'12px 0 0',fontSize:'13.5px',color:'var(--muted, #5c665f)',lineHeight:1.5}},
      `开始比较时会自动带入 ${conditionIds.length+stagedCount} 项变量。`,
      overflow>0 ? `实验室最多容纳 8 项，其余 ${overflow} 项可在移除不需要的变量后带入。` : ''),
    (editing===undefined || entry) && H('div',{style:{display:'flex',flexWrap:'wrap',gap:'10px',alignItems:'center',marginTop:'16px'}},
      editing===undefined && H('button',{...button,style:actionBtnStyle,onClick:()=>{edit('');setLabel('')}},'添加路线'),
      entry && H('button',{type:'button',className:'primary',style:actionBtnStyle,disabled:busy||chosen.length<2,onClick:confirm},'开始比较')))
}

export function ConditionLedger({React,H,matter,run,activeRoute}: Runtime & {matter:State;run:Run;activeRoute:string}) {
  const [editing,edit] = React.useState<{id:string;route:string;value:0|1;effect:ConditionEffect['effect'];note:string}>()
  const [editingCondition,editCondition] = React.useState<{id:string;label:string;values:[string,string];detail:string}>()
  const [busy,setBusy] = React.useState(false)
  const [openIds,setOpenIds] = React.useState<string[]>([])
  const toggleOpen = (id:string)=>setOpenIds(previous=>previous.includes(id) ? previous.filter(item=>item!==id) : [...previous,id])
  if (!matter.routeLedger) return null
  const routes = matter.routeLedger.filter(r=>r.status==='accepted' && r.inLab)
    .sort((a,b)=>Number(b.id===activeRoute)-Number(a.id===activeRoute))
  const suggestions = routeConditionSuggestions(matter,activeRoute)
  const pending = (matter.conditionSuggestions ?? []).filter(condition =>
    !condition.effects?.some(cell => routes.some(route => route.id===cell.route)))
  function renderCondition(condition: OfflineCondition) {
      const unlinked = pending.includes(condition)
      const candidate=condition.status==='candidate'
      const open=openIds.includes(condition.id)
      const bodyId='condition-body-'+condition.id
      return H('div',{key:condition.id,className:'condition-group','data-candidate':candidate ? 'true' : 'false'},
      H('button',{type:'button',className:'condition-head','aria-expanded':open,'aria-controls':bodyId,onClick:()=>toggleOpen(condition.id)},
        H('span',{className:'condition-title'},condition.label,
          'basedOnOldTopic' in condition && condition.basedOnOldTopic === true && H('small',{className:'condition-tag'},'基于旧题'),
          candidate && H('small',{className:'condition-tag condition-tag-ai'},unlinked ? '待评估' : 'AI 建议')),
        H('span',{className:'condition-toggle','aria-hidden':true},open ? '收起' : '展开',
          H('svg',{viewBox:'0 0 16 16',width:12,height:12,fill:'none',stroke:'currentColor',strokeWidth:1.7,strokeLinecap:'round',strokeLinejoin:'round'},
            H('path',{d:'M3.5 6 8 10.5 12.5 6'})))),
      H('div',{id:bodyId,className:'condition-body',hidden:!open},
      condition.detail && H('p',null,condition.detail),
      candidate && H('div',{style:wrap},H('span',null,condition.values.join(' / ')),
        H('button',{...button,onClick:()=>run({type:'condition',op:'accept',id:condition.id},condition.revision)},'确认并加入实验')),
      H('button',{...button,onClick:()=>editCondition({id:condition.id,label:condition.label,values:[...condition.values],detail:condition.detail ?? ''})},
        candidate ? '修改后加入' : '编辑条件'),
      editingCondition?.id===condition.id && H('form',{style:wrap,onSubmit:async(e:SubmitEvent)=>{
        e.preventDefault()
        if (await run({type:'condition',op:'edit',...editingCondition},condition.revision)) editCondition(undefined)
      }},
        H('label',null,'条件短名 ',H('input',{required:true,maxLength:12,value:editingCondition.label,onChange:(e:{target:HTMLInputElement})=>
          editCondition({...editingCondition,label:e.target.value})})),
        ...editingCondition.values.map((value,i)=>H('label',{key:i},'取值 '+(i+1)+' ',H('input',{required:true,maxLength:8,value,onChange:(e:{target:HTMLInputElement})=>{
          const values:[string,string]=[...editingCondition.values];values[i]=e.target.value;editCondition({...editingCondition,values})
        }}))),
        H('label',null,'判断原句 ',H('textarea',{value:editingCondition.detail,onChange:(e:{target:HTMLTextAreaElement})=>
          editCondition({...editingCondition,detail:e.target.value})})),
        H('button',{type:'submit',className:'primary'},candidate ? '保存并加入实验' : '保存条件'),
        H('button',{...button,onClick:()=>editCondition(undefined)},'取消')),
      (!candidate || unlinked) && routes.some(route=>[0,1].some(value=>!condition.effects?.some(cell=>cell.route===route.id && cell.value===value)))
        && H('div',null,H('p',null,unlinked ? '评估后，建议会出现在它影响的路线下。' :
          condition.effects?.length ? '部分路线的影响待补充。' : '还没有设定它对各条路的影响。'),
        H('button',{...button,disabled:busy,onClick:async()=>{
          setBusy(true);try {await run({type:'assist',mode:'effects',conditionId:condition.id},condition.revision)} finally {setBusy(false)}
        }},'让 AI 补全')),
      ...routes.map(route=>H('div',{key:route.id,style:{...subCard,overflowWrap:'anywhere'}},
        H('strong',null,route.label),
        ...([0,1] as const).map(value=>{
          const cell=condition.effects?.find(row=>row.route===route.id && row.value===value)
          return H('div',{key:value,style:wrap},H('span',null,condition.values[value]),
            candidate ? cell ? effects[cell.effect] : '影响待补充' :
              H('button',{...button,onClick:()=>edit({id:condition.id,route:route.id,value,effect:cell?.effect ?? 'none',note:cell?.note ?? ''})},
                cell?effects[cell.effect]:'设置影响'),
            cell?.note && H('span',null,cell.note))
        }))),
      editing?.id===condition.id && H('form',{style:wrap,onSubmit:async(e:SubmitEvent)=>{
        e.preventDefault()
        if (await run({type:'conditionEffect',conditionId:condition.id,routeId:editing.route,value:editing.value,effect:editing.effect,note:editing.note},
          condition.revision)) edit(undefined)
      }},
        H('label',null,'影响 ',H('select',{value:editing.effect,onChange:(e:{target:HTMLSelectElement})=>
          edit({...editing,effect:e.target.value as ConditionEffect['effect']})},
        ...Object.entries(effects).map(([value,text])=>H('option',{key:value,value},text)))),
        H('label',null,'理由 ',H('input',{value:editing.note,maxLength:40,onChange:(e:{target:HTMLInputElement})=>edit({...editing,note:e.target.value})})),
        H('button',{type:'submit',className:'primary'},'保存影响'),
        H('button',{...button,onClick:()=>edit(undefined)},'取消'))))
  }
  const label = routes.find(route=>route.id===activeRoute)?.label
  return H('section',{style:card,'aria-label':'条件和影响表'},
    H('h3',{style:{margin:'0 0 8px',fontFamily:'var(--font-sans)',fontSize:'15px',fontWeight:600,color:'var(--ink, #173e34)'}},label ? label+' · 条件与影响' : '条件与影响'),
    suggestions.length ? suggestions.map(renderCondition) : H('p',{style:{margin:0,fontSize:'14px',color:'var(--muted, #5c665f)'}},'这条路线暂无已关联的 AI 建议。'),
    pending.length>0 && H('details',{className:'lab-unassessed-suggestions'},H('summary',null,'待评估的条件（'+pending.length+' 项）'),pending.map(renderCondition)),
    matter.conditions.length>0 && H('div',null,H('h4',null,'已加入实验的条件'),matter.conditions.map(renderCondition)))
}

const thinkingIcon=(H:Runtime['H'])=>H('svg',{className:'prism-thinking-icon',viewBox:'0 0 16 16',width:14,height:14,'aria-hidden':true,
  fill:'none',stroke:'currentColor',strokeWidth:1.3,strokeLinejoin:'round'},
H('path',{d:'M8 1.6 9.6 6.4 14.4 8 9.6 9.6 8 14.4 6.4 9.6 1.6 8 6.4 6.4Z'}))

if (typeof window!=='undefined') listenForThinking()

/** 从本轮等待开始就使用同一行，收到思考后可展开查看；等待超过门槛时在行内提供「重新思考」。 */
export function Thinking({React,H,matterId,messageId,finished,pending,onRethink,rethinking}: Runtime & {
  matterId:string;messageId:string;finished?:boolean;pending?:boolean
  onRethink?:()=>void;rethinking?:boolean
}) {
  const [,render] = React.useState(0)
  const [open,setOpen] = React.useState(false)
  const [since] = React.useState(()=>Date.now())
  const [now,setNow] = React.useState(since)
  const canRethink = !!pending && !!onRethink
  const [sawPending,setSawPending] = React.useState(!!pending)
  if (pending && !sawPending) setSawPending(true)
  const entry = thinkingStore.get(matterId,messageId)
  const done = !pending && (!!finished || entry?.ms !== undefined)
  const id = 'prism-thinking-'+messageId
  React.useEffect(()=>{
    const off = thinkingStore.subscribe(()=>render(n=>n+1))
    render(n=>n+1)
    return off
  },[])
  React.useEffect(()=>{
    if (done || (!entry && !canRethink)) return
    setNow(Date.now())
    const timer = setInterval(()=>setNow(Date.now()),1000)
    return ()=>clearInterval(timer)
  },[!!entry,done,canRethink])
  const shown = entry ? entry.text.slice(0,entry.shown) : ''
  React.useEffect(()=>{
    const body = open ? document.getElementById(id) : null
    if (body && body.dataset.stick!=='off') body.scrollTop = body.scrollHeight
  },[open,shown.length])
  if (!entry && !sawPending) return null
  const canExpand = !!entry?.text.trim()
  const expanded = canExpand && open
  const seconds = entry && elapsedSeconds(entry,now,done)
  const line = latestLine(shown)
  return H('div',{className:'prism-thinking','data-state':done?'done':'running'},
    H('div',{className:'prism-thinking-row'},
      H('button',{type:'button',className:'prism-thinking-toggle',disabled:!canExpand,
        'aria-expanded':canExpand ? expanded : undefined,'aria-controls':canExpand ? id : undefined,onClick:()=>setOpen(!open)},
        thinkingIcon(H),H('span',{className:'prism-thinking-label',role:'status'},done?'思考':'正在想'),
        line && H('span',{className:'prism-thinking-sep','aria-hidden':true},'·'),
        line && H('span',{className:'prism-thinking-line'},H('span',null,line))),
      seconds !== undefined && H('small',{className:'prism-thinking-status'},seconds+' 秒'),
      pending && !done && onRethink && rethinkDue(since,now) && H('button',{type:'button',className:'prism-thinking-rethink',
        disabled:!!rethinking,onClick:onRethink},'重新思考')),
    expanded && H('div',{id,className:'prism-thinking-body',role:'region','aria-label':'思考内容',tabIndex:0,
      onScroll:(e:{currentTarget:HTMLElement})=>{
        const body = e.currentTarget
        body.dataset.stick = body.scrollHeight-body.scrollTop-body.clientHeight<24 ? 'on' : 'off'
      }},shown.trimEnd()))
}

/** 用消息 ID 固定思考行，问题定稿后在它下面显示；rethink 交给等待中的那一行。 */
export function withThinking({React,H,matterId,message,node,rethink}: Runtime & {
  matterId:string;message:{id:string;kind:string;done?:boolean};node:ReactNode
  rethink?:{onRethink:()=>void;rethinking?:boolean}
}) {
  const pending = message.done === false && (message.kind === 'question' || message.kind === 'limit')
  return H('div',{key:message.id,className:'prism-thinking-group'},
    H(Thinking,{React,H,matterId,messageId:message.id,finished:message.done,pending,...(pending && rethink ? rethink : {})}),pending ? null : node)
}

export function LedgerReasonEdit({React,H,reason,run}:Runtime & {
  reason:{id:string;text:string;revision?:number;node?:boolean};run:Run
}){
  const [text,setText]=React.useState<string>()
  if (!reason.revision) return null
  if (text===undefined) return H('button',{...button,onClick:()=>setText(reason.text)},'改写理由')
  return H('form',{style:wrap,onSubmit:async(e:SubmitEvent)=>{
    e.preventDefault()
    if (!text.trim()) return
    const cmd:Command=reason.node ? {type:'clue',op:'edit',id:reason.id,text} : {type:'reason',op:'edit',id:reason.id,text}
    if (await run(cmd,reason.revision)) setText(undefined)
  }},
  H('label',null,'理由 ',H('textarea',{required:true,maxLength:1000,value:text,rows:3,
    onChange:(e:{target:HTMLTextAreaElement})=>setText(e.target.value)})),
  H('button',{type:'submit',className:'primary'},'保存理由'),
  H('button',{...button,onClick:()=>setText(undefined)},'取消'))
}

export function LedgerNotebookReasons({React,H,matter,run}:Runtime & {
  matter:State;run:Run
}){
  const reasons=matter.reasons.filter(reason=>reason.source==='user')
  const clues=matter.clues.filter(clue=>clue.status!=='不相关' && clue.said==='理由' && clue.id && clue.text)
  const choices=matter.routeLedger?.filter(route=>route.status==='accepted' && !route.basedOnOldTopic) ?? []
  const rows=[...reasons,...(reasons.length ? [] : clues.map(c=>({id:c.id!,text:c.text!,revision:c.revision,node:true})))]
  if (!matter.routeLedger || !rows.length) return null
  return H('section',{style:card,'aria-label':'我的理由'},H('h3',null,'我的理由'),...rows.map(reason=>{
    const suggestedId='suggestedRouteId' in reason ? reason.suggestedRouteId : undefined
    const suggested=choices.find(route=>route.id===suggestedId)
    const link=(routeId:string)=>run({type:'linkReason',reasonId:reason.id,routeId},reason.revision)
    const old='basedOnOldTopic' in reason && reason.basedOnOldTopic
    return H('div',{key:reason.id},H('p',null,reason.text),old ? H('small',null,'基于旧题') :
      H(LedgerReasonEdit,{React,H,reason,run}),
      !old && suggested && H('div',{style:wrap},H('span',null,'归到 '+suggested.label+'？'),
        H('button',{...button,onClick:()=>link(suggested.id)},'是'),
        ...choices.filter(route=>route.id!==suggested.id).map(route=>
          H('button',{...button,key:route.id,onClick:()=>link(route.id)},'改到 '+route.label))))
  }))
}

type ComparePlan = Record<string,unknown>
type CompareColumn = {id:string;name:string;inputs?:unknown;plan?:ComparePlan}
const compareFields = [
  ['现况','feasibility'],['条件对路线的影响','effects'],['当前成立的条件','satisfied'],['尚未满足的条件','unmet'],
  ['潜在收益','benefits'],['风险和代价','risk'],['适用范围','scope'],['不确定因素','verification'],['下一步验证行动','next'],
] as const

function comparisonText(value:unknown):string[] {
  if (typeof value==='string' && value.trim()) return [value.trim()]
  if (!Array.isArray(value)) return []
  return value.flatMap(v=>{
    const text=typeof v==='string' ? v : (v as {text?:unknown} | null)?.text
    return typeof text==='string' && text.trim() ? [text.trim()] : []
  }).filter(text=>!['暂无记录','待补充该方案的潜在收益。','缺少已确认的实际风险资料。','还没有与方案关联的条件。'].includes(text))
}

export function duplicateScenarioNotice(
  pins: {name?: string; controlValues?: Record<string, unknown>}[],
  variables: {id: string}[],
  values: Record<string, unknown>,
) {
  const key = (source: Record<string, unknown>) => JSON.stringify(variables.map(variable => source[variable.id] ?? null))
  const current = key(values)
  const duplicate = pins.find(pin => pin.controlValues && key(pin.controlValues) === current)
  return duplicate && `当前变量与「${duplicate.name || '已保存情景'}」相同。可以先调整变量再保存。`
}

export function LedgerCompareTable({H,columns,scenario}:Pick<Runtime,'H'> & {columns:CompareColumn[];scenario:boolean}){
  const fields = scenario ? [['变量取值','inputs'],...compareFields] : compareFields
  const seen=columns.map(()=>new Set<string>())
  const rows=fields.flatMap(([label,field])=>{
    const cells=columns.map((column,i)=>{
      const strings=comparisonText(field==='inputs' ? column.inputs : column.plan?.[field])
      return [...new Set(strings)].filter(text=>{
        if (seen[i].has(text)) return false
        seen[i].add(text)
        return true
      })
    })
    if (cells.every(cell=>!cell.length)) return []
    const first=JSON.stringify(cells[0])
    const same=scenario && cells.length>1 && cells.every(cell=>JSON.stringify(cell)===first)
    return [{label,field,cells,same}]
  })
  function list(lines:string[]){
    if (lines.length<2) return lines[0]
    return H('ul',null,...lines.map(line=>H('li',{key:line},line)))
  }
  const allSame=scenario && rows.length>0 && rows.every(row=>row.same)
  const table=H('div',{className:'v2-lab-table-wrap',tabIndex:0,'aria-label':scenario?'实验情景横向对照':'方案横向对照'},
    H('table',{className:'v2-lab-table'},H('thead',null,H('tr',null,H('th',{scope:'col'},'比较维度'),
      ...columns.map(c=>H('th',{key:c.id,scope:'col'},c.name)))),
    H('tbody',null,...rows.map(row=>H('tr',{key:row.field},H('th',{scope:'row'},row.label),
      ...(row.same?[H('td',{key:'shared',colSpan:columns.length},
        H('span',{className:'v2-lab-same'},'各情景相同'),list(row.cells[0]))]
        : row.cells.map((cell,i)=>H('td',{key:columns[i].id},list(cell)))))))))
  if (!allSame) return table
  return H('div',null,
    H('p',{className:'v2-lab-same-notice',role:'note'},'所选情景的变量和结果完全相同。调整变量后再保存，才能看到差异。'),
    table)
}
