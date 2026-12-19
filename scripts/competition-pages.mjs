// Compile the approved single-file artwork into Pages assets. The archive itself stays byte-for-byte intact.
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { readFile, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import subsetFont from 'subset-font'
import { build } from 'vite'
import { updateDesktopReview } from './desktop-review-updates.mjs'

const digest = data => createHash('sha256').update(data).digest('hex')
const approved = 'e5e87aecc039fcbbd6e64e8cd8fc841088e2edfe7216323e79b502efb3d6a73c'

function replaceOnce(input, from, to) {
  if (input.split(from).length !== 2) throw Error('Unexpected V2.1 integration point: ' + from.slice(0, 65))
  return input.replace(from, () => to)
}

function wireEvidenceComparison(ui) {
  function replaceBlock(start, end, replacement = '') {
    const from = ui.indexOf(start)
    const to = ui.indexOf(end, from)
    if (from < 0 || to <= from) throw Error('Unexpected artwork evidence card')
    ui = replaceOnce(ui, ui.slice(from, to), replacement)
  }
  replaceBlock('const reviewBasis =', '\n\n',
    'const reviewMate = (data, material, matter) => savedEvidenceComparison(matter,data,material.id);')
  replaceBlock('  const comparison = reviewMate(data,material,matter);', '  const url =')
  replaceBlock('  const canSave=status===', "  return H('article'")
  replaceBlock("      H('form',{className:'review-form',onSubmit:saveComparison},", "      H(en,{annotationKey:'1:'")
  const details = "      H('dl',{className:'review-dl'},\n        H('dt',null,'来源'),"
  return replaceOnce(ui, details,
    '      active&&H(EvidenceComparison,{React:y,H,matter,data,material,sourceLimit:detail?.limit||material.limit,filter,drafts:evidenceDrafts,save}),\n' + details)
}

// 生成中的认知剖面：插画上叠等待层；还没生成出内容的层不能打开（web/src/ui/boardWait.ts）。
function boardWaitEdits(mobile) {
  // 只加说明属性，不改原按钮的样式。
  const locked = '"aria-disabled":locks[active]||undefined,title:locks[active]?LOCK_HINT:undefined,'
  return [
    ['const {m:matter,routeLayer,view,go,openLayer,run,judge,assetTarget}=S();',
     'const {m:matter,routeLayer,view,go,openLayer,run,judge,assetTarget,notify}=S();'],
    ['  y.useEffect(()=>{\n    mounted.current=true;\n    return ()=>{\n      mounted.current=false;\n      clearTimeout(launchTimer.current);',
     '  const locks=lockedLayers(matter,layers.map(layer=>layer.count));\n  function blocked(index){if(!locks[index])return false;notify(LOCK_HINT);return true}\n' +
     '  y.useEffect(()=>{\n    mounted.current=true;\n    return ()=>{\n      mounted.current=false;\n      clearTimeout(launchTimer.current);'],
    ['function visit(index,source=null,fromMap=false){\n', 'function visit(index,source=null,fromMap=false){\n    if(blocked(index))return;\n'],
    ['        else openLayer(destination);', '        else if(!blocked(destination))openLayer(destination);'],
    ['H(ReviewProgress,{matter,explored,current:active,onOpen:openFromMap,disabled:!!motion}),',
     'H(ReviewProgress,{matter,explored,current:active,onOpen:openFromMap,disabled:!!motion,locks}),'],
    // 手机版的进度条外面包了一层，按钮在 ExpandedReviewProgress 里。
    [(mobile ? 'function ExpandedReviewProgress' : 'function ReviewProgress') + '({matter,explored,current,onOpen,disabled}) {',
     (mobile ? 'function ExpandedReviewProgress' : 'function ReviewProgress') + '({matter,explored,current,onOpen,disabled,locks}) {'],
    ['"aria-current":current===index?"step":undefined,disabled,onClick:()=>onOpen(index)},',
     '"aria-current":current===index?"step":undefined,disabled,"aria-disabled":locks?.[index]||undefined,' +
     'title:locks?.[index]?LOCK_HINT:undefined,onClick:()=>onOpen(index)},'],
    ['onOpen:openFromMap,returned:returning})),',
     'onOpen:openFromMap,returned:returning}),H(BoardWaitLayer,{React:y,H,key:matter.id,matter,retry:()=>run({type:"board"}),notify,layerNames:reviewOrder.map(index=>reviewTitles[index])})),'],
    ...(mobile ? [
      ['async function start(){\n    if(lock.current)return;\n    if(complete)',
       'async function start(){\n    if(lock.current||(!complete&&blocked(active)))return;\n    if(complete)'],
      ['className:"primary mobile-board-start",disabled:!!motion,', 'className:"primary mobile-board-start",disabled:!!motion,' + locked],
    ] : [
      ['if(lock.current||active<0)return;\n    if(!geo.started){', 'if(lock.current||active<0||blocked(active))return;\n    if(!geo.started){'],
      ['className:"primary v2-main-button",disabled:!!motion,onClick:start}', 'className:"primary v2-main-button",disabled:!!motion,' + locked + 'onClick:start}'],
    ]),
  ]
}

function ledgerDialogueEdits(mobile) {
  return [
    ...(mobile ? [] : [
    ['function PrismChatCoverage({score,round,confirmed,known,missing,draft,setDraft,matter,run}) {',
     'function PrismChatCoverage({score,round,confirmed,known,missing,draft,setDraft,matter,run}) {\n  const [changeType,chooseChangeType]=y.useState();'],
    ['if(await run({type:"editClaim",text:draft}))setDraft(null);',
     'if(changeType&&await run({type:"editClaim",text:draft,changeType})){setDraft(null);chooseChangeType(undefined)}'],
    ['H("button",null,"确认改写主张")):',
     'H(TopicChangeChoices,{H,value:changeType,onChange:chooseChangeType}),H("button",{disabled:!changeType||!draft.trim()},"确认改写主张")):'],
    ]),
    ['    H("div",{className:"chat-scroll",ref:scroll,onScroll:event=>{',
     '    H(TopicBasisBanner,{H,matter,area:"chat",run:command=>run(command)}),\n    H("div",{className:"chat-scroll",ref:scroll,onScroll:event=>{'],
    ...(mobile ? [] : [
    ['function ReviewTextDialog({title, text, save, close}) {',
     'function ReviewTextDialog({title, text, save, close, editTopic}) {\n  const [changeType,chooseChangeType]=y.useState();'],
    ['if (await save(draft.trim())) close();',
     'if ((!editTopic||changeType)&&await save(draft.trim(),changeType)) close();'],
    ["H('button',{className:'primary',disabled:busy||!draft.trim(),type:'submit'},busy?'保存中…':'保存')",
     "editTopic&&H(TopicChangeChoices,{H,value:changeType,onChange:chooseChangeType,disabled:busy}),H('button',{className:'primary',disabled:busy||!draft.trim()||editTopic&&!changeType,type:'submit'},busy?'保存中…':'保存')"],
    ["key:editing,title:editing==='topic'?", "key:editing,editTopic:editing==='topic',title:editing==='topic'?"],
    ["save:async text=>{\n        if (editing==='topic') {\n          if (!text) return run({type:'editClaim',text});\n          if (text===matter.topic) return true;\n          return await run({type:'editClaim',text}) && save({claim:null,confirmedPremises:null});",
     "save:async (text,changeType)=>{\n        if (editing==='topic') {\n          if (!text||!changeType) return false;\n          if (text===matter.topic) return true;\n          return await run({type:'editClaim',text,changeType}) && save({claim:null,confirmedPremises:null});"],
    ]),
    ["H('div',{className:'review-current-topic phase3-claim-ink'},",
     "H(TopicBasisBanner,{H,matter,area:'board',run:command=>run(command),go}),H('div',{className:'review-current-topic phase3-claim-ink'},"],
    ['H("p",{className:"v2-board-topic"},H(U,{name:"flag",size:15}),H("span",null,matter.topic))',
     'H("p",{className:"v2-board-topic"},H(U,{name:"flag",size:15}),H("span",null,matter.topic)),H(TopicBasisBanner,{H,matter,area:"board",run:command=>run(command),go})'],
    ['H(LabReading,{adjustLabel,',
     'H(TopicBasisBanner,{H,matter:e,area:"lab",run:command=>n(command)}),H(LabReading,{adjustLabel,'],
  ]
}

// 引用点回原话与「我记住了什么」（web/src/ui/recall.ts）：两份定稿用同一组接入点。
function recallEdits(ui) {
  const edits = [
    ['message.reflection&&H("p",{className:"ai-text reflection"},message.reflection),',
     'H(RecallAnswer,{React:y,H,matter,message,beta:competition?.beta},'],
    ['generating&&H("span",{className:"caret","aria-hidden":true})),',
     'generating&&H("span",{className:"caret","aria-hidden":true}))),'],
    ['function PrismChatMessage({message,live,phase,reveal,openEvidence,children}) {',
     'function PrismChatMessage({matter,message,live,phase,reveal,openEvidence,children}) {'],
    ['return H(PrismChatMessage,{key:message.id,message:',
     'return H(PrismChatMessage,{key:message.id,matter,message:'],
    ['H("div",{className:"msg ai"+(live?" live":"")+(message.kind==="note"||message.via?" note":""),',
     'H("div",{className:"msg ai"+(live?" live":"")+(message.kind==="note"||message.via?" note":"")+(message.retry?" prism-recall-fallback":""),'],
    ['H(Mn,{key:message.id,muted:message.kind==="skip",via:!!message.via},H("span",null,message.text),',
     'H(Mn,{key:message.id,muted:message.kind==="skip",via:!!message.via},H(RecallText,{React:y,H,message}),'],
    ['H(CompetitionKnownNote,{matter,slot,text,update:',
     'H(RecallValue,{React:y,H,matter,slot,text,run:command=>run(command),close:()=>setOpen(false),update:'],
    ['H("div",null,H("strong",null,Pe[slot]),H("p",{className:"muted"},"还没聊到"))',
     'H("div",null,H("strong",null,Pe[slot]),H(RecallMissing,{React:y,H,matter,slot,close:()=>setOpen(false)}))'],
    ['(open?"收起":"展开")+"了解清单";', '(open?"收起":"展开")+"我记住了什么";'],
    ['"aria-label":"了解清单",inert:!open', '"aria-label":"我记住了什么",inert:!open'],
    ['H("h2",null,"了解清单"),', 'H("h2",null,"我记住了什么"),'],
  ]
  for (const [from,to] of edits) ui = replaceOnce(ui,from,to)
  return ui
}

export function connect(ui, adapter, mobile = false, p1, backend = 'legacy') {
  ui = wireEvidenceComparison(ui)
  if (!mobile) {
    const emptyJourney = 'if(!matches.length)return H("p",{className:"phase5-empty",role:"status"},query.trim()?"没有匹配的已保存判断。":"还没有保存的判断。");'
    const voyage = 'H(TimeRiverVoyage,{versions:matches,bookmark:offset,onOpen:onSelect,active:!inactive})'
    ui = replaceOnce(ui, 'if(theme!=="lavender"&&theme!=="brutal")return H(TimeThemedJourney,props);',
      'if(matches.length&&theme!=="lavender"&&theme!=="brutal")return H(TimeThemedJourney,props);')
    ui = replaceOnce(ui, emptyJourney+'\n  return '+voyage+';',
      'if(!matches.length&&query.trim())return H("p",{className:"phase5-empty",role:"status"},"没有匹配的已保存判断。");\n'+
      '  return H(y.Fragment,null,!matches.length&&H("p",{className:"phase5-empty",role:"status"},"还没有保存的判断。"),'+voyage+');')
  }
  const blindRowsStart = ui.indexOf('function reviewBlindGaps(')
  const blindRowsEnd = ui.indexOf('function ReviewBlind(', blindRowsStart)
  if (blindRowsStart < 0 || blindRowsEnd < 0) throw Error('Unexpected blind review integration point')
  ui = ui.slice(0, blindRowsStart) + `function needsDecisionContext(text) {
    return /尚未说清|没(?:有)?说清|未明确说明|尚未说明|未交代|未提供|信息不足以判断|(?:期限|时间点)具体(?:卡住|对应|指).*(?:哪|什么)/u.test(text);
  }

  function BlindContextQuestions({rows, annotations, annotate}) {
    if (!rows.length) return null;
    return H('section',{className:'prism-blind-context','aria-label':'待补充的决策背景'},
      H('h3',null,'待补充的决策背景'),
      H('ul',{className:'review-list'},rows.map(item=>H('li',{key:item.id},
        H('p',null,item.text),
        item.howToVerify&&H('p',null,item.howToVerify),
        H(BlindContextAnswer,{item,entry:annotations?.['3:'+item.id],annotate})))));
  }

  function BlindContextAnswer({item, entry, annotate}) {
    const [open,setOpen]=y.useState(false);
    const [draft,setDraft]=y.useState('');
    const [saving,setSaving]=y.useState(false);
    const [error,setError]=y.useState('');
    async function submit(event) {
      event.preventDefault();
      const note=draft.trim();
      if (!note || saving) return;
      setSaving(true);setError('');
      try {
        if (!await annotate('3:'+item.id,{notes:[...(entry?.notes??[]),note]})) throw Error();
        setDraft('');setOpen(false);
      } catch {setError('补充未保存，请重试。');}
      finally {setSaving(false);}
    }
    return H('div',null,
      entry?.notes?.length>0&&H('ul',{'aria-label':'我的补充'},entry.notes.map((note,index)=>H('li',{key:index},note))),
      open?H('form',{className:'prism-blind-editor',onSubmit:submit},
        H('label',null,'补充背景',H('textarea',{rows:3,maxLength:500,value:draft,autoFocus:true,onChange:event=>setDraft(event.target.value)})),
        H('button',{type:'submit',disabled:saving||!draft.trim()},'保存补充'),
        H('button',{type:'button',disabled:saving,onClick:()=>setOpen(false)},'取消'),
        error&&H('p',{role:'alert'},error)):
        H('button',{type:'button',className:'v2-secondary',onClick:()=>setOpen(true)},'补充信息'));
  }

  function verificationFor(item, annotations) {
    const ids = item.memberIds ?? [item.id];
    const records = ids.map(id=>({id,...readBlindVerification(annotations?.['3:'+id]?.notes)}));
    const record = records.find(row=>row.status==='不相关') ?? records.find(row=>row.status==='已核对') ?? records[0];
    return item.legacyIrrelevant ? {...record,status:'不相关'} : record;
  }

  function BlindVerificationActions({item, annotations, annotate}) {
    const record = verificationFor(item,annotations);
    const [editing,setEditing]=y.useState(false);
    const [draft,setDraft]=y.useState('');
    const [saving,setSaving]=y.useState(false);
    const [error,setError]=y.useState('');
    async function save(nextStatus) {
      if(saving)return;
      setSaving(true);setError('');
      try {
        const key='3:'+record.id;
        const notes=writeBlindVerification(annotations?.[key]?.notes??[],nextStatus,
          nextStatus==='已核对'?draft:record.text);
        if(!await annotate(key,{notes})) throw Error('未能保存，请重试。');
        setEditing(false);
      } catch(problem) {setError(problem instanceof Error?problem.message:'未能保存，请重试。');}
      finally {setSaving(false);}
    }
    return H('div',{className:'prism-blind-verification'},
      record.text&&H('p',{className:'prism-blind-relevance'},H('strong',null,'核实记录：'),record.text),
      record.status==='不相关'?H('p',null,'这条盲区不会用于后续实验。'):
        editing?H('form',{className:'prism-blind-editor',onSubmit:event=>{event.preventDefault();void save('已核对')}},
          H('label',null,'核实内容',H('textarea',{rows:3,maxLength:blindVerificationLimit,value:draft,autoFocus:true,disabled:saving,
            placeholder:'写下你核实到的信息、依据或决定采取的做法',onChange:event=>setDraft(event.target.value)})),
          H('button',{type:'submit',disabled:saving||!draft.trim()},saving?'正在保存…':'保存核实内容'),
          H('button',{type:'button',disabled:saving,onClick:()=>{setEditing(false);setError('')}},'取消')):
        H('div',{className:'prism-blind-actions'},
          H('button',{type:'button',disabled:saving,onClick:()=>{setDraft(record.text);setEditing(true);setError('')}},'补充核实内容'),
          H('button',{type:'button',disabled:saving,onClick:()=>save('不相关')},'不相关')),
      error&&H('p',{role:'alert'},error));
  }

  function reviewBlindRows(items, data) {
    const rows = new Map();
    for (const item of items) {
      if (Qe(item) || Ze(item)!==3 || item.kind!=='可能没想到' || item.status==='不相关') continue;
      const review = data.blindReviews?.[item.id];
      const text = (item.status==='已改' ? item.text : review?.text || item.text).trim();
      const key = blindReviewKey(item.originalText || item.text);
      if (!key) continue;
      const previous = rows.get(key);
      const materials = new Map((previous?.materials ?? []).map(material => [material.id, material]));
      for (const material of item.materials ?? []) {
        if (material.id && !materials.has(material.id)) materials.set(material.id, material);
      }
      const preferred = !previous || item.status==='已改' ||
        (item.status==='已认可' && previous.status!=='已改') || (review?.text && previous.status!=='已改');
      rows.set(key, {...(preferred ? item : previous), text:preferred ? text : previous.text,
        memberIds:[...new Set([...(previous?.memberIds??[]),item.id])], materials:[...materials.values()],
        legacyIrrelevant:previous?.legacyIrrelevant || review?.status==='不相关'});
    }
    const visible = [...rows.values()];
    return {blind:visible.filter(row=>!needsDecisionContext(row.text)), context:visible.filter(row=>needsDecisionContext(row.text))};
  }

` + ui.slice(blindRowsEnd)
  const candidatesStart = ui.indexOf('function PrismPhase3Candidates(')
  const candidatesEnd = ui.indexOf('function ReviewLayer(', candidatesStart)
  if (candidatesStart < 0 || candidatesEnd < 0) throw Error('Unexpected candidate variables integration point')
  ui = ui.slice(0,candidatesStart) + `function PrismPhase3Candidates({variables,matter,navigation}) {
    const {run}=S();
    const [focus,setFocus]=y.useState(null);
    const [editor,setEditor]=y.useState(null);
    const [busy,setBusy]=y.useState(false);
    const [error,setError]=y.useState('');
    const staged=reviewData(matter).stagedVariables??[];
    const {eligible,ids}=defaultLabConditionIds(matter);
    const admitted=new Set(ids);
    const routeOptions=(matter.routeLedger??[]).filter(route=>route.status==='accepted'&&!route.basedOnOldTopic);
    const rows=[
      ...eligible.map(condition=>({id:condition.id,label:condition.label,options:condition.values,condition,
        clue:variables.find(clue=>clue.condition===condition.id)})),
      ...staged.map(spec=>({id:spec.draftId,label:spec.label,options:spec.options,staged:spec})),
      ...(matter.labV2?.custom??[]).map(spec=>({id:spec.id,label:spec.label,options:spec.options,custom:spec}))
    ];
    function edit(row) {
      setError('');
      setEditor({row,label:row?.label??'',first:row?.options?.[0]??'',second:row?.options?.[1]??'',
        routeId:row?.staged?.rule?.routeIds[0]??'',target:row?.staged?.rule?.target??0});
    }
    async function save(event) {
      event.preventDefault();
      if(busy)return;
      const {row}=editor,label=editor.label.trim(), options=[editor.first.trim(),editor.second.trim()];
      if(!label||rows.some(other=>other.id!==row?.id&&other.label===label)) {setError('请填写一个未使用的变量名称。');return;}
      const supportsOptions=!row?.custom&&(!row?.staged||row.staged.kind==='select'||row.staged.kind==='binary');
      if(supportsOptions&&(!options[0]||!options[1]||options[0]===options[1])) {setError('请填写两个不同的取值。');return;}
      const draft=supportsOptions?{draftId:row?.id??uid(),label,kind:'select',hint:'由你补充的实验变量',initial:null,options,
        ...(editor.routeId?{rule:{routeIds:[editor.routeId],operator:'equals',target:editor.target}}:{})}:
        {...row?.staged,label};
      setBusy(true);setError('');
      try {
        const saved=row?.condition?await run({type:'condition',op:'edit',id:row.id,label,values:options}):
          row?.custom?await run({type:'labEdit',id:row.id,label}):
          await run({type:'geoAnnotate',key:reviewKey,stagedVariables:row
            ?staged.map(item=>item.draftId===row.id?draft:item):[...staged,draft]});
        if(saved)setEditor(null);else setError('未保存，请重试。');
      } finally {setBusy(false);}
    }
    async function remove(row) {
      if(busy)return;
      setBusy(true);setError('');
      try {
        let saved;
        if(row.staged)saved=await run({type:'geoAnnotate',key:reviewKey,stagedVariables:staged.filter(item=>item.draftId!==row.id)});
        else if(row.custom)saved=await run({type:'labRemove',id:row.id});
        else if(row.condition.status==='candidate')saved=await run({type:'condition',id:row.id,op:'reject'});
        else if(matter.routes.length>=2)saved=await run({type:'configure',routeIds:matter.routes.map(route=>route.id),conditionIds:ids.filter(id=>id!==row.id)});
        else if(row.clue)saved=await run({type:'clue',id:row.clue.id,op:'remove'});
        if(!saved)setError('未删除，请重试。');
      } finally {setBusy(false);}
    }
    return H('section',{className:'review-panel phase3-candidates'},
      H('h2',null,'可能影响判断的条件'),
      H('p',null,'这份清单会带入变量控制台。你可以补充遗漏的条件，也可以修改或删除已有变量。'),
      H('button',{type:'button',className:'v2-secondary',disabled:busy||staged.length>=8,onClick:()=>edit()},'＋ 添加候选变量'),
      staged.length>=8&&H('p',{role:'status'},'本次已有 8 项待带入的自定义变量，可先删除不需要的项。'),
      error&&!editor&&H('p',{role:'alert'},error),
      H('div',{className:'clue-workspace'},H('div',null,
        rows.length?H('ol',{className:'review-list'},rows.map((row,index)=>H('li',{key:row.id,'data-focus':!!row.clue&&focus===row.clue.id},
          H('p',null,H('strong',null,String(index+1).padStart(2,'0')+' · '),row.label),
          row.clue&&row.clue.text!==row.label&&H('p',null,row.clue.text),
          row.options?.length>0&&H('small',null,row.options.join(' / ')),
          row.condition&&!admitted.has(row.id)&&H('p',{role:'status'},'待带入：实验室最多同时比较 8 项条件。'),
          H('div',{className:'review-actions'},
            row.clue&&H('button',{type:'button',className:'layer-quiet','aria-pressed':focus===row.clue.id,
              onClick:()=>setFocus(focus===row.clue.id?null:row.clue.id)},'查看关联'),
            H('button',{type:'button',className:'layer-quiet',disabled:busy,onClick:()=>edit(row),'aria-label':'编辑变量 '+row.label},'编辑'),
            H('button',{type:'button',className:'layer-quiet',disabled:busy,onClick:()=>remove(row),'aria-label':'删除变量 '+row.label},'删除'))
        ))):H('p',{className:'review-help'},'暂时没有候选变量。')),
        H(PrismLayerLinks,{focus,rows:variables,matter})),
      H(ReviewFooter,navigation),
      editor&&H(Gt,{title:editor.row?'编辑候选变量':'添加候选变量',mode:'modal',close:()=>{if(!busy)setEditor(null)}},
        H('form',{className:'review-form',onSubmit:save},
          H('label',null,'变量名称',H('input',{required:true,value:editor.label,maxLength:editor.row?.condition?12:100,
            onChange:event=>setEditor({...editor,label:event.target.value})})),
          !editor.row?.custom&&(!editor.row?.staged||editor.row.staged.kind==='select'||editor.row.staged.kind==='binary')&&H('label',null,'第一个取值',H('input',{required:true,value:editor.first,maxLength:editor.row?.condition?8:100,
            onChange:event=>setEditor({...editor,first:event.target.value})})),
          !editor.row?.custom&&(!editor.row?.staged||editor.row.staged.kind==='select'||editor.row.staged.kind==='binary')&&H('label',null,'第二个取值',H('input',{required:true,value:editor.second,maxLength:editor.row?.condition?8:100,
            onChange:event=>setEditor({...editor,second:event.target.value})})),
          !editor.row?.condition&&!editor.row?.custom&&(!editor.row?.staged||editor.row.staged.kind==='select'||editor.row.staged.kind==='binary')&&routeOptions.length>0&&
            H('label',null,'该变量影响的路线（可选）',H('select',{value:editor.routeId,onChange:event=>setEditor({...editor,routeId:event.target.value})},
              H('option',{value:''},'暂不关联路线'),routeOptions.map(route=>H('option',{key:route.id,value:route.id},route.label)))),
          editor.routeId&&!editor.row?.condition&&!editor.row?.custom&&
            H('label',null,'哪个取值支持这条路线？',H('select',{value:editor.target,onChange:event=>setEditor({...editor,target:Number(event.target.value)})},
              H('option',{value:0},editor.first.trim()||'第一个取值'),H('option',{value:1},editor.second.trim()||'第二个取值'))),
          error&&H('p',{role:'alert'},error),
          H('button',{type:'submit',className:'primary',disabled:busy},'保存变量'))));
  }

` + ui.slice(candidatesEnd)
  const profileExperimentsStart = ui.indexOf('function PrismExperimentContents(')
  const profileExperimentsEnd = ui.indexOf('function hn(', profileExperimentsStart)
  if (profileExperimentsStart < 0 || profileExperimentsEnd < 0) throw Error('Unexpected profile experiment integration point')
  ui = ui.slice(0, profileExperimentsStart) + ui.slice(profileExperimentsEnd)
  const edits = [
    ['{api:Wt}', '{api:competition}'],
    ...boardWaitEdits(mobile),
    ...ledgerDialogueEdits(mobile),
    ['    if(await run({type:"labCarry"}))go("lab");',
     '    if(matter.labEntry?.mode!=="auto"&&!matter.labReady){go("lab");return}\n    const currentRoutes=matter.routes.map(route=>route.id);\n    const routeIds=currentRoutes.length>=2?currentRoutes:matter.labEntry?.routeIds??[];\n    const {ids:conditionIds}=defaultLabConditionIds(matter);\n    const command=routeIds.length>=2?{type:"configure",routeIds,conditionIds}:{type:"labCarry"};\n    if(await run(command))go("lab");'],
    ['  function renderMessage(message) {\n    if(message.role==="user")',
     '  function renderMessage(message) {\n    const node=renderMessageBody(message);\n    return message.role==="user"?node:withThinking({React:y,H,matterId:matter.id,message,node,\n      rethink:message===reply&&!message.via?{onRethink:rethink,rethinking}:undefined});\n  }\n  function renderMessageBody(message) {\n    if(message.role==="user")'],
    // 回到前面的题目改答（C7）与等待超时后的重新思考（C8）：状态与提交都在对话组件里。
    ['  const [pending,setPending]=y.useState(false);\n  const [editing,setEditing]=y.useState(null);',
     '  const [pending,setPending]=y.useState(false);\n  const [revising,setRevising]=y.useState(null);\n  const [rethinking,setRethinking]=y.useState(false);\n  const [editing,setEditing]=y.useState(null);'],
    ['async function answer(value,skip=false,button=null){\n    if(!question?.slot||!value.trim()||!ready||lock.current)return;',
     'async function answer(value,skip=false,button=null){\n    if(revising){\n      if(!value.trim()||lock.current)return;\n      if(!canRevise(matter,revising)){setRevising(null);setText("");notify("原回答已变化，请重新选择要修改的回答。");return}\n      lock.current=true;setPending(true);\n      try{\n        if(await run({type:"reviseAnswer",target:revising.id,text:value.trim(),skip:!!skip})){recordRevision(matter,revising.id);setRevising(null);setText("")}\n        else notify("修改没有提交，请稍后再试。")\n      }finally{lock.current=false;setPending(false)}\n      return\n    }\n    if(!question?.slot||!value.trim()||!ready||lock.current)return;'],
    ['  async function send(){\n    if(!ready||lock.current)return;',
     '  async function rethink(){\n    if(rethinking)return;\n    setRethinking(true);\n    try{if(!await run({type:"rethink"}))notify("重新思考没有成功，请稍后再试。")}\n    finally{setRethinking(false)}\n  }\n  async function send(){\n    if(revising){await answer(text);return}\n    if(!ready||lock.current)return;'],
    ['if(message.role==="user")return H(Mn,{key:message.id,muted:message.kind==="skip",via:!!message.via},message.text);',
     'if(message.role==="user")return H(Mn,{key:message.id,muted:message.kind==="skip",via:!!message.via},H("span",null,message.text),\n      canRevise(matter,message)&&H(ReviseAnswer,{H,message,active:revising?.id===message.id,\n        onStart:()=>{setRevising({id:message.id,text:message.text});setText(message.kind==="skip"?"":message.text);setSelected([])},\n        onCancel:()=>{setRevising(null);setText("")}}));'],
    ['function PrismChatConversation({matter,view,run,go}) {',
     'function PrismChatConversation({matter,view,run,go,notify}) {'],
    ['function Un(){\n  const {m:matter,view,run,go}=x();\n  return H(PrismChatConversation,{key:matter.id,matter,view,run,go});\n}',
     'function Un(){\n  const {m:matter,view,run,go,notify}=x();\n  return H(PrismChatConversation,{key:matter.id,matter,view,run,go,notify});\n}'],
    ['H("textarea",{ref:textarea,rows:2,"aria-label":"自己的回答",value:text,disabled:!question,',
     'H("textarea",{ref:textarea,rows:2,"aria-label":"自己的回答",value:text,disabled:!question&&!revising,'],
    ['const showCard=ready&&cardItems.length>0&&!dismissed;',
     'const showCard=!revising&&ready&&cardItems.length>0&&!dismissed;'],
    ['question&&ready&&H("button",{type:"button",className:"answer-skip"',
     'question&&ready&&!revising&&H("button",{type:"button",className:"answer-skip"'],
    ['{event.preventDefault();if(ready)send()}',
     '{event.preventDefault();if(ready||revising)send()}'],
    ['H("div",{className:"dock"},H("div",{className:"dock-inner answer-dock",ref:answerDock},',
     'H("div",{className:"dock"},H("div",{className:"dock-inner answer-dock",ref:answerDock},\n      revising&&H("div",{role:"status",style:{display:"flex",flexWrap:"wrap",gap:"10px",alignItems:"center",margin:"0 2px 12px",padding:"8px 12px",border:"1px solid rgba(23,62,52,.3)",borderRadius:"10px",fontSize:"13px",color:"#173e34",background:"rgba(250,247,238,.92)"}},\n        "正在修改这一轮的回答；提交后 AI 会结合新的回答继续提问，其余回答保留。",\n        H("button",{type:"button",className:"text-link",onClick:()=>{setRevising(null);setText("")}},"取消修改")),'],
    ['H(`p`,null,e.text),H(Cr,{text:`关联条件`',
     'H(`p`,null,e.text),H(LedgerReasonEdit,{React:y,H,reason:e,run:command=>n(command)}),H(Cr,{text:`关联条件`'],
    ['H(PrismPhase4Console,{rule:weekRule',
     'H(ConditionLedger,{React:y,H,matter:e,activeRoute:te.route.id,run:command=>n(command)}),H(PrismPhase4Console,{rule:weekRule'],
    ['function labExperiment(plan,variables,scenario,sources){',
     'function labExperiment(plan,variables,scenario,matter){'],
    ['  const ids=new Set(sources.filter(source=>source.route===plan?.route.id).flatMap(source=>source.links.map(link=>link.condition)));\n  const linked=variables.filter(variable=>ids.has(variable.id)||variable.rule?.routeIds.includes(plan?.route.id));',
     '  const linked=plan?routeLabVariables(matter,variables,scenario,plan.route.id):[];'],
    ['if(weekRule)return {rule:weekRule,label:weekRule.actionLabel||"试算这条路的时间安排",ids:[]};\n  const linked=plan?routeLabVariables(matter,variables,scenario,plan.route.id):[];',
     'const linked=plan?routeLabVariables(matter,variables,scenario,plan.route.id):[];\n  if(weekRule)return {rule:weekRule,label:weekRule.actionLabel||"试算这条路的时间安排",ids:linked.map(variable=>variable.id)};'],
    ['const experiment=labExperiment(te,D,s,e.reasons);', 'const experiment=labExperiment(te,D,s,e);'],
    ...(mobile ? [['suggestionCount:e.conditionSuggestions?.length??0', 'suggestionCount:routeConditionSuggestions(e,te.route.id).length']] : []),
    ...(mobile ? [] : [
      ['adjust,adjustLabel,compare,inspect,explore,assistant,',
       'adjust,adjustLabel,suggestions,compare,inspect,explore,assistant,'],
      ['H(LabReading,{adjustLabel,',
       'H(LabReading,{adjustLabel,suggestions:suggestionCount?suggestionCount+" 条 AI 建议":"",'],
      ['const experiment=labExperiment(te,D,s,e);',
       'const experiment=labExperiment(te,D,s,e),suggestionCount=te?routeConditionSuggestions(e,te.route.id).length:0;'],
      ['onClick:adjust},H(Icon,{name:"sliders",size:17}),adjustLabel),',
       '"aria-label":suggestions?adjustLabel+"，"+suggestions:undefined,onClick:adjust},H(Icon,{name:"sliders",size:17}),suggestions?H("span",null,adjustLabel,H("small",null,"· "+suggestions)):adjustLabel),'],
    ]),
    ['function jr({archive:e,close:t,matter:n,flush:r,onSaved}){',
     'function jr({archive:e,close:t,matter:n,flush:r,onSaved,variables,values}){const same=e?undefined:duplicateScenarioNotice(n.pins,variables,values);'],
    ['`记录此刻的变量和道路结果，供情景对照使用。`),H(`label`,null,`情景名称`',
     '`记录此刻的变量和道路结果，供情景对照使用。`),same&&H("p",{className:"v2-lab-same-notice",role:"note"},same),H(`label`,null,`情景名称`'],
    ['flush:M,matter:e,onSaved:', 'flush:M,matter:e,variables:D,values:O,onSaved:'],
    ['const [othersOpen,setOthersOpen]=y.useState(false);',
     'const [othersOpen,setOthersOpen]=y.useState(()=>variables.some(variable=>variable.custom));'],
    ['const perTab=kind=>other.filter(variable=>(variable.kind==="constraint"||!!variable.locked)===(kind==="constraints"));',
     'const perTab=kind=>other.filter(variable=>(variable.kind==="constraint"||!!variable.locked)===(kind==="constraints")).sort((a,b)=>Number(!!b.custom)-Number(!!a.custom));'],
    ['function ut(e,t,n,r){return We(',
     'function ut(e,t,n,r){if(e.routeLedger)return V2LabPlans(e,t,n,r);return We('],

    // Material dates arrive as epoch milliseconds; show them as calendar dates.
    ['material.author,material.published]', 'material.author,typeof material.published==="number"?new Date(material.published).toLocaleDateString("zh-CN",{timeZone:"UTC"}):material.published]'],
    // A stopped matter watch restarts with backoff (1 s doubling to 60 s), reset after progress.
    ['let n=new AbortController,r=n.signal,a=o.current?.seq;', 'let n=new AbortController,r=n.signal,a=o.current?.seq,restart=0;'],
    ['a=o.current?.seq}if(!n)return;', 'a=o.current?.seq,restart=0}if(!n)return;'],
    ['catch{if(r.aborted)return;await new Promise(e=>setTimeout(e,1e3))}', 'catch{if(r.aborted)return;restart=Math.min(6e4,restart?restart*2:1e3);await new Promise(e=>setTimeout(e,restart*(.8+.2*Math.random())))}'],
    ['y.useEffect(()=>{let t=!0,r=()=>e.read().then(e=>{t&&n(t=>!t||e.state.revision>=t.state.revision?e:t)}).catch(e=>{t&&i(String(e))});r();let a=e.subscribe?.(r),o=',
     'const [startupStatus,setStartupStatus]=y.useState("");y.useEffect(()=>{let a=observeWorkspace(e,view=>n(previous=>!previous||view.state.revision>=previous.state.revision?view:previous),i,setStartupStatus),o='],
    ['t=!1,a?.(),window.removeEventListener(`popstate`,o)', 'a(),window.removeEventListener(`popstate`,o)'],
    ['className:`fallback`,"aria-busy":!0},`正在准备演示…`', 'className:`fallback`,role:"status"},startupStatus||"正在打开访客工作区…"'],
    ['function ni(e,t,n){let[r,i]', 'function ni(e,t,n){const [connection,setConnection]=y.useState(null);let[r,i]'],
    ['e.watch(t,a,r)', 'e.watch(t,a,r,status=>{if(!r.aborted)setConnection({id:t,status})})'],
    ['{m:a.m,gone:a.gone}}', '{m:y.useMemo(()=>presentLabConditions(a.m),[a.m]),gone:a.gone,connection:connection?.id===t?connection.status:null}}'],
    ['className:`fallback`,"aria-busy":!0},`正在打开事项…`', 'className:`fallback`,role:"status"},w.connection==="reconnecting"?"事项连接中断，正在重连…":"正在连接事项…"'],
    ['H(Qr,{text:p})', 'H(Qr,{text:p||(T&&!se&&w.connection==="reconnecting"?"事项连接中断，正在重连…":"")})'],
    // Both artwork builds use the same layer and pending-slot rules as React.
    ['}],Xe={experience:1};function Ze(e){return e.id.startsWith(`missing-`)?Xe[e.id.slice(8)]??0:e.ref||e.said?0:e.kind===`可以试做`?null:e.kind===`可选方向`?0:e.condition?4:e.kind===`可能没想到`?3:2}var Qe=e=>e.id.startsWith(`missing-`);',
     '}];const Ze=layerOf,Qe=isPending;'],
    ['type:`askSlot`,slot:e.id.slice(8)', 'type:`askSlot`,slot:pendingSlotOf(e)'],
    ['const items=index===1?$e(clues):clues.filter(clue=>Ze(clue)===index)',
     'const items=index===1?[...$e(clues.filter(clue=>!Qe(clue))),...clues.filter(clue=>Qe(clue)&&Ze(clue)===1)]:clues.filter(clue=>Ze(clue)===index)'],
    ['function ReviewClaim({matter,data,save,onBack,continueTo})', 'function ReviewClaim({matter,data,save,pending,onBack,continueTo})'],
    ['  const wideSpans = reviewClaimSpans(reviewFields.length, 4);\n  const narrowSpans = reviewClaimSpans(reviewFields.length, 2);',
     '  const fieldsToShow=reviewFields.filter(([key])=>fields[key]||!matter.clues.some(item=>pendingSlotOf(item)===key));\n  const wideSpans = reviewClaimSpans(fieldsToShow.length, 4);\n  const narrowSpans = reviewClaimSpans(fieldsToShow.length, 2);'],
    ["className:'review-claim-grid'},reviewFields.map", "className:'review-claim-grid'},fieldsToShow.map"],
    ["    H(ReviewFooter,{onBack,continueTo},\n      H('button',{className:'v2-secondary',onClick:()=>setEditing('topic')}",
     "    ...pending.map(item=>H(an,{key:item.id,item,layerIndex:0})),\n    H(ReviewFooter,{onBack,continueTo},\n      H('button',{className:'v2-secondary',onClick:()=>setEditing('topic')}"],
    ['function ReviewEvidence({matter,data,items,save,', 'function ReviewEvidence({matter,data,items,pending,save,'],
    ["    H(sn,{available:matter.clues.some(item=>item.status!=='不相关')}),",
     "    ...pending.map(item=>H(an,{key:item.id,item,layerIndex:1})),\n    H(sn,{available:matter.clues.some(item=>!Qe(item)&&item.status!=='不相关')}),"],
    ['H(ReviewClaim,{matter,data,save,...navigation})', 'H(ReviewClaim,{matter,data,save,pending:items.filter(Qe),...navigation})'],
    ['H(ReviewEvidence,{matter,data,items:materials,save,', 'H(ReviewEvidence,{matter,data,items:materials,pending:items.filter(Qe),save,'],
    ['matter.geoV2?.annotations?.[reviewKey] ?? {}','filteredReviewData(matter)'],
    ['let r=await e.execute(t,n)', 'if(t.type==="geoAnnotate"&&t.key==="decision-review"){const {type,key,...review}=t;t={type,key,review}}let r=await e.execute(t,n)'],
    ['className:"record",style:{"--row-delay"', 'className:"record","data-history-asset":row.id,style:{"--row-delay"'],
    ['w=ni(e,s.id,C),T=w.m&&C?w.m.seq>=C.seq?w.m:C:w.m??C', mobile
      ? 'w=ni(e,t?(s.id??s.timeOrigin?.id??null):null),T=s.id?w.m:undefined'
      : 'w=ni(e,t?s.id:null),T=w.m'],
    ['E=s.page??(T?xi(T):`chat`)',
     'E=T&&s.page==="board"&&!canOpenBoard(T)&&!T.topicBasis?.boardBasedOnOldTopic?"chat":s.page??(T?xi(T):"chat")'],
    ['await n({type:`carryToExplore`})&&i(e.cursor||e.generating?`board`:`chat`)',
     'await n({type:`carryToExplore`})&&i(hasCurrentBoard(e)?`board`:`chat`)'],
    ['let r=await e.execute(t,n)', `const revision=commandRevision(t,g.current.matter?.id===n?g.current.matter:${mobile ? '(T??timeMatter)' : 'T'},viewState());let r=await e.execute(t,n,revision);if(["geoVisit","labAdd","labEdit","labRemove","labReset","labSaveScenario","labValue","route","configure","setup","labRoutes","condition","conditionEffect"].includes(t.type)&&r.seq)await waitForMatterSeq(()=>g.current.matter,n,r.seq);if(t.type==="geoAnnotate"&&t.key==="decision-review")await waitForReview(()=>g.current.matter,n,revision+1)`],
    ['async function M(t,n=T?.id??', 'function viewState(){return t?.state}async function M(t,n=T?.id??'],
    ['prismHomeScene="general", prismDraftBlocked=false','prismHomeScene="general", prismHomeSample=null, prismDraftBlocked=false'],
    ['prismHomeDraft=e.prompt;prismHomeScene=e.id;','prismHomeDraft=e.prompt;prismHomeScene=e.id;prismHomeSample=e.id;'],
    ['prismHomeDraft=e.target.value;i(e.target.value);','prismHomeDraft=e.target.value;prismHomeSample=null;i(e.target.value);'],
    ['topic:r,scenario:a,selectedProfileIds:ids','topic:r,scenario:a,entry:page==="lab"?"lab":"explore",selectedProfileIds:ids,...(prismHomeSample&&!ids.length?{sampleId:prismHomeSample}:{})'],
    ['if(t.type===`start`&&r.created){prismHomeDraft="";','if(t.type===`start`&&r.created){prismHomeSample=null;prismHomeDraft="";'],
    ['function ae(e){prismHomeDraft="";','function ae(e){prismHomeSample=null;prismHomeDraft="";'],
    ['e.demo&&(0,w.jsxs)(`p`,{className:`examples`','(0,w.jsxs)(`p`,{className:`examples`'],
    ['没想好怎么写？试试演示场景：','选择场景，可修改下面的示例问题：'],
    ['先写下正在考虑的事，或用下面的演示场景。','先写下正在考虑的事，或用下面的示例场景。'],
    ['填写自己的问题，或打开一个已配置的演示。','填写自己的问题，开始比较不同路径。'],
    ['用自己的问题比较不同路径，也可以先体验一个演示。','用自己的问题比较不同路径。'],
    ['`演示分析`','`分析线索`'],
    ['`演示样例`','`示例材料`'],
    ['demo:true,used:t.state.demoFreeUsed??0','react:y,demo:false,service:competition.modelSettings'],
    ['H("p", { className: "model-trial" }', 'status?.testerUntil?H("p",{className:"model-trial"},"团队测试权限已启用"):H("p", { className: "model-trial" }'],
    [')), /* @__PURE__ */ H("p", { className: "v2-profile-muted" }, "\\u540C\\u4E00', ')), status?.testerUntil?H("p",{className:"v2-profile-muted"},"此浏览器新建的测试事项可以继续使用团队 API。"):H("p", { className: "v2-profile-muted" }, "\\u540C\\u4E00'],
    ['status && /* @__PURE__ */ H("p", { className: "model-balance" }', 'status && !status.testerUntil && H("p", { className: "model-balance" }'],
    ['requestId: crypto.randomUUID()', 'requestId: uid()'],
    ['e.message===PrismPersonalAPI.personalModelRequired','(e.details?.reason==="personal_api_required"||e.message===PrismPersonalAPI.personalModelRequired)'],
    ['n.matter.seen.includes','(n.matter.seen??[]).includes'],
    ['let n=t.state.matters.find(t=>t.id===e.matter);','let n=T?.id===e.matter?T:t.state.matters.find(t=>t.id===e.matter);'],
    ['!n.pins.some','!n.pins?.some'],
    ['const scenario=view.scenarios[matter.scenario];\n  const [routes,setRoutes]', 'const scenario=labGuide(view.scenarios[matter.scenario],matter.labCandidates,matter.topic);\n  const [routes,setRoutes]'],
    ['assetTarget:o}=S(),s=t.scenarios[e.scenario],[c,l]', 'assetTarget:o}=S(),s=labGuide(t.scenarios[e.scenario],e.labCandidates,e.topic),[c,l]'],
    ['r=(e.reasons.some(e=>e.check===`weeks`)?t.metrics:[])','r=([...(t.reasons??[]),...e.reasons].some(r=>r.check===`weeks`&&e.routes.some(route=>route.id===r.route))?t.metrics:[])'],
    ['d.push(...u.map(e=>lt(e,r[e.id])))','if(!d.some(row=>row.headline))d.push(...exampleWeeks(e,t,a,r));d.push(...u.map(e=>lt(e,r[e.id])))'],
    ['const options=question?.options?.items??[];', 'const options=filterQuestionOptions(question?.options?.items??[]);'],
    ['  const lock=y.useRef(false);\n  const boardRequest', '  const lock=y.useRef(false);\n  const answered=y.useRef(null);\n  const boardRequest'],
    ['const ready=!!active?.done&&!pending&&!reply;', 'const ready=!matter.topicBasis?.needsReframe&&!!active?.done&&!pending&&!reply&&active.id!==answered.current;'],
    ['const multi=!!question?.options?.multi;', 'const multi=options.length>0;'],
    ['multi&&H("small",null,"可多选")', 'multi&&H("small",null,"可多选；选项不贴切也可以直接写你的情况")'],
    ['function choose(item) {\n    setSelected', 'function choose(item) {\n    if(!ready||lock.current)return;\n    setSelected'],
    ['if(limit||!multi) return [item.text];', 'if(limit) return [item.text];'],
    ['if(item.alone)return [item.text];\n      return [...previous.filter(value=>!options.some(option=>option.alone&&option.text===value)),item.text];',
     'return [...previous,item.text];'],
    ['const value=text.trim()||selected.join(" / ");', 'const value=[...selected,text.trim()].filter(Boolean).join(" / ");'],
    ['if(!question?.slot||!value.trim()||!ready||lock.current)return;', 'if(!question||!value.trim()||!ready||lock.current||answered.current===question.id)return;'],
    ['if(await run({type:"answer",slot:question.slot,question:question.text,text:value.trim(),skip})){', 'if(await run({type:"answer",...(question.slot?{slot:question.slot}:{}),question:question.text,text:value.trim(),skip})){\n        answered.current=question.id;'],
    ['const cardItems=limit?[{text:"继续补充"},{text:"停止问答，生成认知剖面"}]:options;',
     'const cardItems=limit?[{text:"继续补充"},...(eligible?[{text:existingBoard?"回到认知剖面":"停止问答，生成认知剖面"}]:[])]:options;\n  const limitText=boardLimitText(canGenerate&&!existingBoard);'],
    ['question:limit?active.text:question.text', 'question:limit?limitText:question.text'],
    ['H(PrismChatMessage,{key:message.id,message,phase,live,reveal,openEvidence:setEvidence}',
     'H(PrismChatMessage,{key:message.id,message:message===active&&limit&&message.done?{...message,text:limitText}:message,phase,live,reveal,openEvidence:setEvidence}'],
    ['if(!selected.length)return;\n      lock.current=true;', 'if(!cardItems.some(item=>item.text===selected[0]))return;\n      lock.current=true;'],
    ['const sendState=pending||reply?', 'const sendState=pending||(!revising&&reply)?'],
    ['ready&&(selected.length||question&&text.trim())', '(revising?!!text.trim():ready&&(limit?cardItems.some(item=>item.text===selected[0]):selected.length||question&&text.trim()))'],
    ...(mobile ? [] : [
      ['H("p",{className:"ai-text dots","aria-label":thinking?"正在思考":undefined},\n      H("i",null),H("i",null),H("i",null))',
       'H("p",{className:"ai-text",role:"status"},"正在想…")'],
      ['    !message.done&&!message.text?H("p"',
       '    message.reflection&&H("p",{className:"ai-text reflection"},message.reflection),\n    !message.done&&!message.text?H("p"'],
    ]),
    ['            H("p",null,text)),\n        H("div",{className:"row-actions"},',
     '            H(CompetitionKnownNote,{matter,slot,text,update:async()=>{if(await run({type:"askSlot",slot}))setOpen(false)}})),\n        H("div",{className:"row-actions"},'],
    ['Object.entries(known).map(([slot,text])=>H("article",{className:"row-item",key:slot}',
     'H(RouteLedger,{React:y,H,matter,run:command=>run(command)}),H(LedgerNotebookReasons,{React:y,H,matter,run:command=>run(command)}),Object.entries(known).filter(([slot])=>slot!=="routes"&&slot!=="reason").map(([slot,text])=>H("article",{className:"row-item",key:slot}'],
    ['!["topic","routes"].includes(slot)&&H("button"', '!["topic","routes"].includes(slot)&&(!matter.knownNotes?.[slot]||matter.knownNotes[slot].status==="answered")&&H("button"'],
    ['const eligible=matter.cursor>0||matter.generating||score>=60;',
     'const existingBoard=hasCurrentBoard(matter);\n  const canGenerate=canGenerateBoard(matter);\n  const eligible=existingBoard||canGenerate;'],
    ['if(matter.cursor||matter.generating){go("board");return}', 'if(existingBoard){go("board");return}\n    if(!canGenerate)return;'],
    ['matter.cursor?"回到认知剖面":"生成认知剖面"', 'existingBoard?"回到认知剖面":"生成认知剖面"'],
    ['matter.cursor?"认知剖面已经生成，可以随时回去看。"', 'existingBoard?"认知剖面已经生成，可以随时回去看。"'],
    ['!matter.cursor&&missing.length>0', '!existingBoard&&missing.length>0'],
    ['function Le(e){let t=Ie(e);return Object.keys(Fe).reduce((e,n)=>e+(t[n]?Fe[n]:0),0)}', 'function Le(e){return progress(e)}'],
    ['eligible&&(!limit||milestone!==null)&&H("div"', '!matter.p1Beta&&matter.messages.slice().reverse().find(message=>!message.via)?.retry&&H("button",{type:"button",className:"pill prism-retry-turn",onClick:()=>run({type:"continueChat"})},"重试本轮"),ready&&active?.kind==="complete"&&!eligible&&H("button",{type:"button",className:"pill prism-retry-turn",onClick:()=>run({type:"askSlot",slot:missing[0]?.slot??"reason"})},"继续补充"),eligible&&!limit&&H("div"'],
    ['scenario.questions.filter(question=>!known[question.slot])', 'missingCoreSlots(known).map(slot=>({slot}))'],
    ['if(!ready||score<60||matter.cursor||matter.generating', 'if(revising||!canGenerate||limit||existingBoard){setMilestone(null);return}\n    if(!ready||matter.generating'],
    ['[matter.id,matter.cursor,matter.generating,ready,score]', '[matter.id,existingBoard,matter.generating,ready,canGenerate,limit,score]'],
    ['milestone!==null&&H(PrismChatMilestone', 'canGenerate&&!existingBoard&&!limit&&milestone!==null&&H(PrismChatMilestone'],
    ['"包含开场问题和引用的个人资料。已有效补充 "+confirmed+" 项。"', 'matter.understandingReason||"包含开场问题和引用的个人资料。已有效补充 "+confirmed+" 项。"'],
    ['!reviewData(e).activeMetricIds||reviewData(e).activeMetricIds.includes(metric.id)', '!reviewData(e).metricIds||reviewData(e).metricIds.includes(metric.id)'],
    mobile
      ? ['onClick:()=>open(row.id)},"继续事项"', 'onClick:async()=>{if(await run({type:"openDraft",id:row.id}))open(row.id);}},"继续事项"']
      : ['onClick:()=>{if(!embedded)close();open(row.id);}', 'onClick:async()=>{if(await run({type:"openDraft",id:row.id})){if(!embedded)close();open(row.id);}}'],
    ...(mobile ? [] : [
      ['    H("footer",{className:"lab-reading-foot"},', '    H(UnassociatedReasons,{reasons:reasons.filter(reason=>reason.associationStatus)}),\n    H("footer",{className:"lab-reading-foot"},'],
      ["return H('section',{className:'config review-lab-config'},", "return H('section',{className:'config review-lab-config'},\n    H(UnassociatedReasons,{reasons:matter.setup?.unassociatedReasons??matter.reasons.filter(reason=>reason.associationStatus)}),"],
    ]),
    ["  const [open,setOpen] = y.useState(target || null);\n  const premises =",
     "  const [open,setOpen] = y.useState(target || null);\n  const [savedCard,setSavedCard] = y.useState(null);\n  const premises ="],
    ["  const records = items.filter(material=>!filter||reviewMate(data,material,matter)?.target===filter||\n    material.from?.some(clue=>clue.id===filter||clue.links?.includes(filter)));",
     `  function matchesFilter(material,comparisonTarget,selected){
    return !selected||comparisonTarget===selected||material.from?.some(clue=>clue.id===selected||clue.links?.includes(selected));
  }
  const records = items.filter(material=>matchesFilter(material,reviewMate(data,material,matter)?.target,filter));
  async function saveComparison(material,patch){
    const saved=await save(patch);
    if(saved){
      setFilter(selected=>matchesFilter(material,patch.comparisons[material.id].target,selected)?selected:'');
      setOpen(material.id);
      setSavedCard({id:material.id});
    }
    return saved;
  }
  y.useEffect(()=>{
    if(!savedCard)return;
    const timer=requestAnimationFrame(()=>{
      const confirmation=document.getElementById('review-source-'+savedCard.id)?.querySelector('.evidence-comparison-confirmation');
      confirmation?.scrollIntoView({block:'center'});
      confirmation?.focus({preventScroll:true});
    });
    return ()=>cancelAnimationFrame(timer);
  },[savedCard]);`],
    ["  function relationship(material) {\n    const comparison=", "  function relationship(material) {\n    const checked=evidenceRelation(material,filter);\n    if(checked?.relation==='待复核') return checked;\n    const comparison="],
    // T-BOARD: real matters use the checked A2 relation; the sample-prompt gate stays only for demo premises.
    ["    if(!claimValid(matter,data)||data.claim.topic!==view.scenarios[matter.scenario].prompt||material.status==='仅链接') return {};",
     "    if(material.status==='仅链接') return {};\n    if(checked) return checked;\n    if(!claimValid(matter,data)||data.claim.topic!==view.scenarios[matter.scenario].prompt) return {};"],
    ["      const label=comparison.target==='claim'?'原始主张':premises.find(row=>row.id===comparison.target)?.text;\n      return {relation:comparison.relation,scopeLabel:comparison.target==='claim'?label:label&&'前提「'+label+'」'};",
     "      const premise=premises.find(row=>row.id===comparison.target);\n      const scopeLabel=comparison.target==='claim'?'原始主张':premise?'前提「'+premise.text+'」':matter.clues.find(clue=>clue.id===comparison.target)?.text;\n      return {relation:comparison.relation,scopeLabel};"],
    ["evidenceDrafts,demo,relation:groupRelation,scopeLabel,limitation}) {", "evidenceDrafts,demo,relation:groupRelation,scopeLabel,limitation,detail,filter}) {"],
    ["annotations,annotate,evidenceDrafts,demo:view.demo,\n        ...relationship(material),",
     "annotations,annotate,evidenceDrafts,demo:view.demo,filter,\n        ...relationship(material),"],
    // Collapsed card: one row with headline, relation and source.
    ["      H('span',{className:'review-number'},number),\n      H('span',null,H('strong',null,material.supports||related[0]||(!url&&material.source)||'待核对的来源线索'),\n        H('small',null,[material.source===url?'用户提供的链接':material.source,material.status].filter(Boolean).join(' · ')),\n        limitation&&H('small',{className:'review-evidence-limitation'},limitation),\n        groupRelation&&H('small',{className:'review-evidence-relation'},[groupRelation,scopeLabel].filter(Boolean).join(' · '))),\n      H('span',{className:'review-evidence-toggle'},active?'− 收起':'＋ 展开')),",
     "      H('span',{style:{gridColumn:'1 / 3',display:'flex',minWidth:0,alignItems:'center',gap:'6px'}},\n        H('strong',{style:{flex:'1 1 auto',minWidth:0,display:'-webkit-box',WebkitLineClamp:2,WebkitBoxOrient:'vertical',overflow:'hidden'}},detail?.headline||material.headline||(material.source!==url&&material.source)||related[0]||'待核对的来源线索'),\n        H('small',{className:'review-evidence-relation',style:{marginTop:0,flex:'none',whiteSpace:'nowrap'},title:scopeLabel},groupRelation||material.relation==='无法判断'&&'无法判断'||'待核对'),\n        H('small',{style:{flex:'none',whiteSpace:'nowrap'}},material.platform||(material.source===url?'用户链接':material.status))),\n      H('span',{className:'review-evidence-toggle','aria-hidden':true,style:{minWidth:0}},active?'−':'＋')),"],
    ["      H('dl',{className:'review-dl'},\n        H('dt',null,'来源'),", "      (detail?.headline||material.headline)&&H('strong',null,detail?.headline||material.headline),\n      H('dl',{className:'review-dl'},\n        H('dt',null,'来源'),"],
    ["          material.quote?H('q',null,material.quote):material.excerpt?H('span',null,material.excerpt):'尚无可展示的原文片段。',",
     "          material.quote?H('q',null,material.quote):material.excerpt?H('span',null,material.excerpt):limitation||'尚无可展示的原文片段。',"],
    ["        H('dt',null,'能说明什么'),H('dd',null,material.supports||'材料内容仍需核对。'),\n        H('dt',null,'适用边界'),H('dd',null,material.limit||'需要核对范围、时间和当事人的具体情况。')),",
     "        scopeLabel&&H('dt',null,'核对对象'),scopeLabel&&H('dd',null,scopeLabel),\n        H('dt',null,'能支持什么'),H('dd',null,detail?.supports||material.supports||'材料内容仍需核对。'),\n        H('dt',{className:'evidence-source-limit'},'适用条件'),H('dd',{className:'evidence-source-limit'},detail?.limit||material.limit||'需要核对范围、时间和当事人的具体情况。'),\n        H('dt',null,'缺少的条件'),H('dd',null,(detail?.missing??material.missing??[]).join('；')||'暂未列出。'),\n        H('dt',null,'适用范围'),H('dd',null,detail?.scope||material.scope||'材料未写明所指的人、团队或项目。'),\n        limitation&&(material.quote||material.excerpt)&&H('dt',null,'核对说明'),limitation&&(material.quote||material.excerpt)&&H('dd',null,limitation)),"],
    ["      entries.length?H(PrismLongList,{title,inline:true,target,rows:entries.map(material=>H(ReviewEvidenceCard,{",
     "      entries.length?H(EvidenceFold,{target,keepVisible:open===savedCard?.id?open:null,rows:entries.map(material=>H(ReviewEvidenceCard,{"],
    ["        key:material.id,material,number:++number,matter,data,save,annotations,annotate,evidenceDrafts,demo:view.demo,filter,",
     "        key:material.id,material,number:++number,matter,data,save:patch=>saveComparison(material,patch),annotations,annotate,evidenceDrafts,demo:view.demo,filter,"],
    ["        limitation:other?(material.status==='仅链接'\n          ?'当前仅有链接，未核对原文是否支持此判断'\n          :material.quote||material.excerpt\n            ?'可作背景参考，当前内容无法直接支持本次判断'\n            :'当前材料缺少可核对的原文，暂无法支持判断'):null,",
     "        limitation:evidenceLimitation(material,other),"],
    ['judgment:{...o,uncertainty:', 'judgment:{stance:o.stance,conditions:o.conditions,next:o.next,confidence:o.confidence,uncertainty:'],
    ['experiment:t.labReady?{matter:t.id','experiment:t.labReady?{seq:t.seq,matter:t.id'],
    ['const initial=ht(t,n.scenarios[t.scenario]);return prior?{...initial,stance:prior.stance,reasons:prior.reasons,confidence:prior.confidence,next:prior.next}:initial',
     'const guide=labGuide(n.scenarios[t.scenario],t.labCandidates,t.topic);const initial=ht(t,n.scenarios[t.scenario]);const variables=V2LabVariables(t,guide);const checks=t.labReady?labVerificationNotes(t,V2LabPlans(t,guide,variables,V2LabFillValues(t,variables,{}))):[];const reasons=[...(prior?.reasons??initial.reasons).filter(reason=>!reason.id.startsWith("blind-check-")),...checks];return prior?{...initial,stance:prior.stance,reasons,confidence:prior.confidence,next:prior.next}:{...initial,reasons}'],
    ['PrismLabSnapshot(t,n.scenarios[t.scenario])', 'PrismLabSnapshot(t,labGuide(n.scenarios[t.scenario],t.labCandidates,t.topic))'],
    ['[uncertainty,setUncertainty]=y.useState(prior?.uncertainty??"");return',
     '[uncertainty,setUncertainty]=y.useState(prior?.uncertainty??"");const savedRedirect=y.useRef(null),stanceInput=y.useRef(null);const [leanHint,setLeanHint]=y.useState("");y.useEffect(()=>()=>clearTimeout(savedRedirect.current),[]);return'],
    ['value:o.stance,onChange:e=>s({...o,stance:e.target.value})',
     'ref:stanceInput,value:o.stance,onChange:e=>{s({...o,stance:e.target.value});setLeanHint("")}'],
    ['onClick:()=>s({...o,stance:e}),children:e},e))}),(0,w.jsx)(`h3`,{children:`我的理由`})',
     'onClick:()=>{if(e!=="保持原倾向"){s({...o,stance:e});setLeanHint("");return}const lean=recordedLeaning(t);s({...o,stance:lean??recordedLeaning({known:{lean:o.stance}})??""});setLeanHint(lean?"已填入你记录的原倾向，请确认或修改。":"这次还没记录具体倾向，请在上方填写你原来更倾向的做法。");stanceInput.current?.focus()},children:e},e))}),leanHint&&H("p",{role:"status",className:"muted"},leanHint),(0,w.jsx)(`h3`,{children:`我的理由`})'],
    ['if(result)setSaved(true)}finally{setSaving(false)}', 'if(result){setSaved(true);savedRedirect.current=setTimeout(()=>{e();i("saved")},850)}}finally{setSaving(false)}'],
    ['H("button",{onClick:()=>{e();if(saved)i("saved")}},saved?"查看历史判断":"返回")', 'H("button",{disabled:saving||!!saved,onClick:async()=>{if(await r({type:"decline"})){e();i("drafts")}}},"不保存，返回草稿")'],
    ['(0,w.jsx)(`h3`,{children:e.stance}),(0,w.jsx)(gn,{profiles:e.profiles})',
     '(0,w.jsx)(`h3`,{children:e.stance}),H("p",null,H("strong",null,"原倾向："),e.known?.lean?.trim()||"当时未记录原倾向"),(0,w.jsx)(gn,{profiles:e.profiles})'],
    ...(mobile ? [
      ['const title=record.stance&&record.stance!=="暂时没有倾向"?record.stance:record.topic;', 'const title=savedJudgmentTitle(record);'],
    ] : [
      ['.map((v) => ({\n    id: v.id,\n    version: v.number,\n    date: dateFormat.format(new Date(v.time)).replaceAll("/", "."),\n    short: v.stance || v.topic,\n    stance: v.stance || v.topic\n  }))',
       '.map((v) => {const title=savedJudgmentTitle(v);return {id:v.id,version:v.number,date:dateFormat.format(new Date(v.time)).replaceAll("/", "."),short:title,stance:title}})'],
    ]),
    ['close:()=>setAssistantOpen(false)},H(vi,{place:"lab"})','close:()=>setAssistantOpen(false)},H(vi,{place:"lab"}),H("details",null,H("summary",null,"纠正或补充事实"),H(CompetitionFacts,{matter:e,run:n}))'],

    mobile
      ? ['const timeMatter=O===`time`?t?.state.matters.find(item=>item.id===s.timeOrigin?.id):undefined;',
         'const timeMatter=O===`time`&&w.m?.id===s.timeOrigin?.id?w.m:undefined;']
      : ['e===`time`?D({id:null,page:null,layer:null,workspace:`time`})', 'e===`time`?(T?f({kind:"history",tab:"saved"}):D({id:null,page:null,layer:null,workspace:`time`}))'],
    ['function ReviewBlind({matter,data,items,materials,openEvidence,onBack,continueTo})','function ReviewBlind({matter,data,items,materials,openEvidence,onBack,continueTo,annotations,annotate})'],
    ['H(ReviewBlind,{matter,data,items,materials,openEvidence,...navigation})','H(ReviewBlind,{matter,data,items,materials,openEvidence,annotations,annotate,...navigation})'],
    ...(mobile ? [
      ['  const gaps=reviewBlindGaps(matter,data,materials);\n  const names=new Set(gaps.map(item=>item.text));\n  const additional=items.filter(item=>!Qe(item)&&!names.has(item.text)).map(item=>(\x7b\n    ...item,materials:(item.materials??[]).filter(material=>material.id)\n  }));\n  const rows=[...gaps,...additional];', '  const {blind:rows,context}=reviewBlindRows(items,data);'],
      ["H('h2',null,'对照后还有哪些盲区？'),", "H('h2',null,'对照后还有哪些盲区？'),H(BlindContextQuestions,{rows:context,annotations,annotate}),"],
      ["H('p',null,'入选理由 · '+reason),", "item.howToVerify&&H('p',null,'建议核实：'+item.howToVerify),\n      H(BlindVerificationActions,{item,annotations,annotate}),"],
      ["comparison?.status==='存在差异'?'存在差异':'待核对'", "verificationFor(item,annotations).status"],
      ["H('h3',null,item.text,H('small'", "H('h3',null,String(index+1).padStart(2,'0')+' · '+item.text,H('small'"],
      ['remaining.map(renderItem)', 'remaining.map((item,index)=>renderItem(item,index+shown.length))'],
      ['question?"输入你的回答…"', 'question?(revising?"修改这一轮的回答":cardItems.length?"也可以写下你的回答或补充":"写下你的回答")'],
      ['const {view,home,navigate}=x();', 'const {m:currentMatter,home,navigate}=x();'],
      ['chatLayout?H("div",{className:"mobile-bar-status"},children):\n      H("div",{className:"mobile-bar-status"},actions??(view.demo?H("small",null,"演示"):null))',
       'H("div",{className:"mobile-bar-status"},chatLayout?children:actions,currentMatter?.modelMode==="replay"&&H("small",{title:exampleNotice},"示例 · 预先生成"))'],
    ] : [
      ['ready&&cardItems.length?"输入你自己的回答，或留空以使用选中的选项":"输入你的回答…"', 'revising?"修改这一轮的回答":cardItems.length?"也可以写下你的回答或补充":"写下你的回答"'],
      ['view.demo&&H("span",{className:"env",title:"当前为本地演示数据"},"演示")','matter?.modelMode==="replay"&&H("span",{className:"env",title:exampleNotice},"示例 · 预先生成")'],
    ]),
    [',{id:`api`,label:`自定义 API`,icon:`link`}',''],
    ['y.useState(e==="theme"?"data":e)','y.useState(e==="theme"||e==="api"?"data":e)'],
    ['c===`api`&&H(PrismPersonalAPI.ModelSettings,','c===`data`&&H("div",{style:{display:"grid",gridTemplateColumns:"repeat(auto-fit,minmax(min(100%,22rem),1fr))",gap:"24px",alignItems:"start"}},H(ModelSettings,'],
    ['}),c===`data`&&H(y.Fragment,null,H(PrismMotionPicker,{settings:i,onChange:f}),H(mn))','}),H(onlineDataPanel,{React:y,H,api:competition,notify}))'],
    [',{id:`assets`,label:`实验记录`,icon:`fork`}', ''],
    ['管理会在决策中复用的背景、线索和实验记录。', '管理可在决策中复用的个人背景。'],
    ['c===`assets`&&H(y.Fragment,null,H(PrismExperiments),H("details",{className:"prism-profile-assets"},H("summary",null,"全部认知资产"),H(wn,{state:t.state,openAsset:r,onSaveReflection:async e=>!!await n({type:`profileReflect`,...e}),onDeleteReflection:async e=>!!await n({type:`profileRemoveReflection`,id:e})}))),', ''],
    ['function Ci(){let[,e,t,n,r]=location.hash.split(`/`)',
     'function Ci(){if(location.hash==="#/profile/assets")history.replaceState(history.state,"","#/time/experiments");let[,e,t,n,r]=location.hash.split(`/`)'],
    ['function TimeArchivedScenarios({archives,pinned,openScenario,openMatter,remove})',
     'function TimeArchivedScenarios({archives,pinned,loading,failed,retry,openScenario,openMatter,remove})'],
    ['    !archives.length&&!pinned.length&&H("p",{className:"empty"},"在实验室保存实验情景后，可以在这里回看。"),',
     '    loading&&H("p",{className:"empty",role:"status"},"正在读取实验情景…"),\n' +
     '    failed&&H("div",{role:"status"},H("p",null,"部分实验情景暂时无法读取。"),H("button",{type:"button",className:"v2-secondary",onClick:retry},"重新读取")),\n' +
     '    !loading&&!failed&&!archives.length&&!pinned.length&&H("p",{className:"empty"},"在实验室保存实验情景后，可以在这里回看。"),'],
    ['  const pinned=view.state.matters.flatMap(matter=>matter.pins.filter(pin=>pin.name&&pin.time&&pin.review&&!archivedIds.has(pin.id))\n' +
     '    .map(pin=>({...pin,matter:matter.id,topic:pin.topic??matter.topic}))).sort((a,b)=>b.time-a.time);\n' +
     '  const experiments=[...archives,...pinned];\n', ''],
    ['  const versionOnPage=page&&versions.find(row=>row.id===page.id);',
     '  const {records:experiments,loading,failed,retry}=useExperimentRecords(y,competition,view.state,tab==="experiments"||page?.type==="scenario");\n' +
     '  const pinned=experiments.filter(row=>!archivedIds.has(row.id));\n' +
     '  const versionOnPage=page&&versions.find(row=>row.id===page.id);'],
    ['H(TimeArchivedScenarios,{archives,pinned,openScenario:', 'H(TimeArchivedScenarios,{archives,pinned,loading,failed,retry,openScenario:'],
    ['H("h3",null,record.name),H("p",null,record.topic),\n        H("div",{className:"actions"},',
     'H("h3",null,record.name||"已保存情景"),H("p",null,record.topic),\n        H("div",{className:"actions"},'],
    ['s=t?.[e.scenario],l=s?it(e,s):','s=Array.isArray(e.conditions)?t?.[e.scenario]:undefined,l=s?it(e,s):'],
    ['openAsset:r,appearance:i,home}=S()', 'openAsset:r,appearance:i,home,notify}=S()'],
    ['`浏览器本地数据`', '`匿名访客工作区`'],
    ['数据保存在当前浏览器。你可以导出备份，或随时清除。','数据保存在服务端的匿名工作区，此浏览器保留访问会话。你可以导出备份，或随时清除。'],
  ]
  // The artwork run function takes a matter ID as its second argument and derives the revision itself.
  if (mobile) edits.push([
    'H(RouteLedger,{React:y,H,matter,run,entry:true,finish})',
    'H(RouteLedger,{React:y,H,matter,run:command=>run(command),entry:true,finish})',
  ])
  else edits.push([
    'function ReviewLabSetup({finish}) {\n  const {m:matter,view,run}=x();',
    'function ReviewLabSetup({finish}) {\n  const {m:matter,view,run}=x();\n  if(matter.routeLedger)return H(RouteLedger,{React:y,H,matter,run:command=>run(command),entry:true,finish});',
  ], [
    '`下一步（可选）`,(0,w.jsx)(`input`,{value:o.next',
    '`下一步`,(0,w.jsx)(`input`,{placeholder:`下一步要向谁核实什么（可不填）`,value:o.next',
  ])
  const compareStart = ui.indexOf('function Or({columns:e,scenario:t=!1})')
  const compareEnd = ui.indexOf('function kr(e,t)', compareStart)
  if(compareStart<0||compareEnd<0)throw Error('Unexpected comparison table integration point')
  ui=ui.slice(0,compareStart)+'function Or({columns:e,scenario:t=!1}){return H(LedgerCompareTable,{H,columns:e,scenario:t})}'+ui.slice(compareEnd)
  for (const [from,to] of edits) ui = replaceOnce(ui,from,to)
  ui = replaceOnce(ui, 'tabIndex:-1},"查看情景对比"),', 'tabIndex:-1},"方案与情景对照"),')
  ui = replaceOnce(ui, '[[`plans`,`比较方案`],[`scenarios`,`情景对照`]]', '[[`plans`,`比较方案`],[`scenarios`,`情景条件对照`]]')
  ui = replaceOnce(ui, 'const compareButton=y.useRef(null),compareTitle=y.useRef(null),',
    'const [compareEntryMode,setCompareEntryMode]=y.useState(()=>o?.kind==="scenario"?"scenarios":"plans");\n    const compareButton=y.useRef(null),compareTitle=y.useRef(null),')
  ui = replaceOnce(ui, 'if(o.kind==="scenario"){setConditionsOpen(false);setReviewCompare(true)}',
    'if(o.kind==="scenario"){setCompareEntryMode("scenarios");setConditionsOpen(false);setReviewCompare(true)}')
  ui = replaceOnce(ui, 'function openReviewCompare(){\n      labScroll',
    'function openReviewCompare(){\n      setCompareEntryMode("plans");\n      labScroll')
  ui = replaceOnce(ui, 'function Ar({matter:e,scenario:t,plans:n,variables:r,values:i,active:a}){let{assetTarget:o}=S(),[s,c]=y.useState("scenarios")',
    'function Ar({matter:e,scenario:t,plans:n,variables:r,values:i,active:a,initialMode}){let{assetTarget:o}=S(),[s,c]=y.useState(initialMode??"plans")')
  ui = replaceOnce(ui, 'y.useEffect(()=>{o?.kind===`scenario`&&(c(`scenarios`),f([`current`,o.id]))},[o])',
    'y.useEffect(()=>{c(initialMode??"plans")},[initialMode]);y.useEffect(()=>{if(initialMode==="scenarios"&&o?.kind==="scenario")f(["current",o.id])},[initialMode,o])')
  ui = replaceOnce(ui, 'H(Ar,{matter:e,scenario:s,plans:k,variables:D,values:O,active:te?.route.id})',
    'H(Ar,{matter:e,scenario:s,plans:k,variables:D,values:O,active:te?.route.id,initialMode:compareEntryMode})')
  const toolsStart = ui.indexOf('className:"lab-reading-tools"',ui.indexOf('function LabReading('))
  const adjustStart = ui.indexOf('H("button",{type:"button",className:"lab-adjust"',toolsStart)
  const compareButtonStart = ui.indexOf('H("button",{type:"button",className:"lab-text-action",ref:compareRef,onClick:compare}',adjustStart)
  if (toolsStart < 0 || adjustStart < 0 || compareButtonStart < 0) throw Error('Unexpected route inspection button integration point')
  ui = ui.slice(0,adjustStart) + ui.slice(compareButtonStart)
  const historyStart = ui.indexOf('function Yr({v:e,target:t,onTargetChange:n})')
  const historyEnd = ui.indexOf('function Xr(', historyStart)
  if (historyStart < 0 || historyEnd < 0) throw Error('Unexpected change explanation integration point')
  ui = ui.slice(0, historyStart) + `function Yr({v:e,target:t,onTargetChange:n}) {
    const {view:r,m:i}=x(), others=r.state.versions.filter(row=>row.id!==e.id);
    const other=t==="current"&&i?Ge(i,r.scenarios[i.scenario]):others.find(row=>row.id===t);
    const [older,newer]=other&&other.time&&other.time<e.time?[other,e]:[e,other];
    const diffs=newer?Ke(older,newer):[];
    return H("section",{className:"compare"},H("h3",null,"对比两次判断"),
      H("label",null,"对照内容",H("select",{value:t,onChange:event=>n(event.target.value)},
        i&&H("option",{value:"current"},"当前事项"),
        others.map(row=>H("option",{key:row.id,value:row.id},row.topic+" · V"+row.number)))),
      newer&&H("div",{className:"compare-stance"},H("p",null,"原判断 · "+older.stance),H("p",null,"对照判断 · "+newer.stance)),
      H(ChangeComparison,{api:competition,sourceId:older.id,target:other?.time?newer.id:t,matterId:i?.id??null,diffs}),
      newer&&!diffs.length&&H("p",null,"两者的理由和条件一致。"));
  }` + ui.slice(historyEnd)
  ui = replaceOnce(ui, 'function it(e,t){let n=', 'function it(e,t){if(e.routeLedger)return V2LabVariables(e,t);let n=')
  ui = replaceOnce(ui, 'function st(e,t,n){let r=', 'function st(e,t,n){if(e.routeLedger)return V2LabFillValues(e,t,n);let r=')
  ui = replaceOnce(ui, 'function LabReading({topic,', 'function LabReading({matter,run,savingValues,topic,')
  ui = replaceOnce(ui, 'H(LabReading,{adjustLabel,', 'H(LabReading,{matter:e,run:command=>n(command),savingValues:Object.keys(m).length>0||restoring,adjustLabel,')
  ui = replaceOnce(ui, 'H("div",{className:"lab-result-actions"},',
    'H("div",{className:"lab-result-actions"},H(LabResultExplanation,{matter,plan:active,run,disabled:savingValues}),')
  ui = replaceOnce(ui, 'function br({variable:e,value:t,baseline,onChange:n,onRemove:r,onExplain,compact=false})',
    'function br({variable:e,value:t,baseline,onChange:n,onRemove:r,onEdit,onExplain,order,compact=false})')
  ui = replaceOnce(ui, 'V(`h3`,null,d),compact&&V(PrismPhase4VariableInfo',
    'V(`h3`,null,order&&V("span",{className:"lab-variable-order","aria-hidden":true},order),d),_&&!h&&onEdit&&V(LabVariableMetadata,{variable:e,run:onEdit}),compact&&V(PrismPhase4VariableInfo')
  ui = replaceOnce(ui, 'function PrismPhase4Console({variables,values,routes,onChange,onAdd,onRemove,onReset,onSave,onEditSetup,',
    'function PrismPhase4Console({variables,values,routes,onChange,onAdd,onRemove,onEdit,onReset,onSave,onEditSetup,onInspectRoute,suggestions,inline=false,')
  ui = replaceOnce(ui, 'onRemove,onExplain,compact:true});', 'onRemove,onEdit,onExplain,order:ordinal(variable),compact:true});')
  ui = replaceOnce(ui, 'const other=variables.filter(variable=>!inputIds.includes(variable.id)&&variable.id!==refId);',
    'const routeConditions=rule?variables.filter(variable=>linkedIds.includes(variable.id)&&!inputIds.includes(variable.id)&&variable.id!==refId):[];\n  const other=variables.filter(variable=>!inputIds.includes(variable.id)&&variable.id!==refId&&!routeConditions.includes(variable));\n  const hasOther=!inline&&other.length>0;\n  const displayOrder=new Map([...primary,...(reference?[reference]:[]),...routeConditions,...other].map((item,index)=>[item.id,String(index+1).padStart(2,"0")]));\n  const ordinal=variable=>inline?displayOrder.get(variable.id):undefined;')
  ui = replaceOnce(ui, 'H("span",null,reference.label),', 'H("span",null,inline&&H("span",{className:"lab-variable-order","aria-hidden":true},ordinal(reference)),reference.label),')
  ui = replaceOnce(ui, 'H("span",null,cover?"上手期 ":"期限 ",values[reference.id]," 周",',
    'H("span",null,inline&&H("span",{className:"lab-variable-order","aria-hidden":true},ordinal(reference)),cover?"上手期 ":"期限 ",values[reference.id]," 周",')
  ui = replaceOnce(ui, '      results,\n      H("button",{type:"button",className:"lab-other-toggle"',
    '      routeConditions.length>0&&H("section",{className:"lab-route-inputs","aria-label":"这条路的条件"},routeConditions.map(row)),\n      inline&&other.length>0&&H("section",{className:"lab-route-inputs","aria-label":"其余实验变量"},other.map(row)),\n      results,\n      hasOther&&H("button",{type:"button",className:"lab-other-toggle"')
  ui = replaceOnce(ui, '      H("div",{id:title,hidden:!othersOpen},\n      H("header",{className:"phase4-console-head"},',
    '      inline&&!hasOther&&H("div",{className:"lab-console-actions"},H("button",{type:"button",className:"v2-secondary lab-add-empty",onClick:()=>setAdding(true)},"＋ 添加变量"),\n        onInspectRoute&&H("button",{type:"button",className:"lab-adjust","aria-haspopup":"dialog",onClick:onInspectRoute,"aria-label":suggestions?"检验这条路的条件，"+suggestions:undefined},"检验这条路的条件",suggestions&&H("small",null,"· "+suggestions))),\n      !inline&&H("div",{id:title,hidden:!othersOpen},\n      H("header",{className:"phase4-console-head"},')
  ui = replaceOnce(ui, 'const [othersOpen,setOthersOpen]=y.useState(()=>variables.some(variable=>variable.custom));',
    'const [othersOpen,setOthersOpen]=y.useState(()=>inline||variables.some(variable=>variable.custom));')
  ui = replaceOnce(ui, '  const effect=affected.length?affected.length+" 条路径推演有变化":changes.length?"当前推演结果尚无变化":"拖动滑块或选择取值查看变化";',
    '  const effect=affected.length?affected.length+" 条路径推演有变化":changes.length?"当前推演结果尚无变化":"拖动滑块或选择取值查看变化";\n  const changedReasons=plan=>{const initial=initialPlans.find(item=>item.route.id===plan.route.id);const before=new Map(initial?.reasons.map(reason=>[reason.id,reason]));return plan.reasons.filter(reason=>{const previous=before.get(reason.id);return previous&&(previous.state!==reason.state||previous.text!==reason.text||previous.context!==reason.context)});};')
  ui = replaceOnce(ui, '    H("span",{className:"phase4-status-result"},effect),',
    '    H("span",{className:"phase4-status-result"},effect),\n    affected.length&&H("ul",{className:"phase4-status-routes","aria-label":"受影响路线"},affected.map(plan=>H("li",{key:plan.route.id},H("strong",null,plan.route.text),changedReasons(plan).slice(0,3).map(reason=>H("span",{key:reason.id},reason.text+"（"+reason.state+"）"))))),')
  ui = replaceOnce(ui, 'H("aside",{className:"v2-lab-controls phase4-console","aria-label":"实验条件"},',
    'H(inline?"div":"aside",{className:"v2-lab-controls phase4-console","aria-label":inline?undefined:"实验条件"},inline&&H("h2",null,"变量控制台（"+variables.length+" 项）"),')
  const consoleActions = 'onAdd:async spec=>!!await n({type:"labAdd",spec}),onRemove:id=>n({type:"labRemove",id}),onReset:N,'
  ui = replaceOnce(ui, consoleActions, consoleActions+'onEdit:command=>n(command),')
  const conditionDrawer = '          conditionsOpen&&H(Gt,{title:adjustLabel,mode:"drawer",close:()=>setConditionsOpen(false)},'
  ui = replaceOnce(ui, '[["variables","实验变量"],["constraints","现实约束"]]', '[["variables","实验变量"],["constraints","固定实验条件"]]')
  ui = replaceOnce(ui, conditionDrawer, `          !conditionsOpen&&H(LabScenarioWorkspace,{matter:e,plan:te,plans:k,changed:changes.length>0,onSelectRoute:route=>d({route,point:null}),
            controls:H(PrismPhase4Console,{inline:true,linkedIds:experiment.ids,activeRoute:te.route.id,rule:weekRule,suggestions:routeConditionSuggestions(e,te.route.id).length?routeConditionSuggestions(e,te.route.id).length+" 条 AI 建议":"",onInspectRoute:()=>setConditionsOpen(true),
              variables:D,values:O,routes:e.routes,onChange:re,${consoleActions}onEdit:command=>n(command),
              onSave:()=>p("save"),onEditSetup:oe,baseline:initialValues,changes,restoring,onExplain:setExplainedVariable})}),
`+conditionDrawer)
  if (mobile) {
    ui = replaceOnce(ui, 'openRoute:route=>{\n              selectLabRoute(route,null);\n              setRouteDialog({route,point:null});\n            },',
      'openRoute:route=>selectLabRoute(route,null),')
    ui = replaceOnce(ui, '"aria-haspopup":"dialog",onClick:()=>openRoute(route.id)', 'onClick:()=>openRoute(route.id)')
  } else {
    ui = replaceOnce(ui, 'compareRef:compareButton,select:selectLabRoute,',
      'compareRef:compareButton,select:route=>d({route,point:null}),')
  }

  if (!mobile) ui = updateDesktopReview(ui)
  ui = recallEdits(ui)

  // 新接口只在独立入口加载。旧页不发新会话请求，内测页不初始化旧访客。
  if (p1) ui = replaceOnce(ui, '(0,w.jsx)(Ti,{api:competition})',
    `p1Entry ? (await import("./${p1.script}")).mount(y) : (0,w.jsx)(Ti,{api:competition})`)
  // 内测构建：主界面先过邀请门禁（/api/p1/access），未领凭证时不初始化工作区。
  if (backend === 'p1') ui = replaceOnce(ui, '(0,w.jsx)(Ti,{api:competition})',
    'y.createElement(BetaAccessGate,{React:y,H:y.createElement},(0,w.jsx)(Ti,{api:competition}))')
  if (backend === 'p1') {
    ui = replaceOnce(ui, 'const timeFullDate = time => timeDateFormatter.format(new Date(time));',
      'const timeFullDate = time => time ? timeDateFormatter.format(new Date(time)) : "日期未记录";')
    ui = replaceOnce(ui, 'Vr=e=>new Date(e).toLocaleDateString', 'Vr=e=>!e?"日期未记录":new Date(e).toLocaleDateString')
    if (!mobile) ui = replaceOnce(ui, 'date:dateFormat.format(new Date(v.time))', 'date:!v.time?"日期未记录":dateFormat.format(new Date(v.time))')
    ui = ui.replaceAll('new Date(e.time).toLocaleDateString(`zh-CN`)', '(e.time?new Date(e.time).toLocaleDateString(`zh-CN`):"日期未记录")')
      .replace(/dateTime:new Date\((e|record)\.time\)\.toISOString\(\)/g, 'dateTime:$1.time?new Date($1.time).toISOString():undefined')
    ui = replaceOnce(ui, 'H("div",{className:"screen chat pdf-chat"}', 'H("main",{className:"screen chat pdf-chat"}')
    ui = replaceOnce(ui, '(0,w.jsx)(`h1`,{className:`sr-only`,children:`PrismAgent`})', 'H("section",{"aria-label":"站点标题"},H("h1",{className:"sr-only"},"PrismAgent"))')
    ui = replaceOnce(ui, 'H(ModelSettings,', 'false&&H(ModelSettings,')
    ui = replaceOnce(ui, 'H("h2",null,"我记住了什么"),',
      'open&&H(BetaProgressHost,{matter,score,close:()=>setOpen(false)}),H("h2",null,"我记住了什么"),open&&H(BetaDecision,{React:y,H,matter,commit:competition.decisionStep}),open&&H(BetaMemoryPanel,{React:y,H,matter,beta:competition.beta}),')
    // 收口批次：输入框旁的「＋」（材料、任务），对话底部的读材料 / 联网授权 / 任务进度，剖面页沿用原站，只换数据。
    ui = replaceOnce(ui, 'H("div",{className:"answer-actions"},', 'H("div",{className:"answer-actions"},H(BetaComposerTools,{React:y,H,matter,beta:competition.beta}),')
    ui = replaceOnce(ui, 'H("button",{type:"button",className:"answer-submit",', 'H("button",{type:"button",className:"answer-submit","aria-label":sendState==="sending"?"发送中":"' + (mobile ? '发送' : '提交') + '",')
    ui = replaceOnce(ui, 'H("div",{className:"answer-paper",', 'H(BetaDockStatus,{React:y,H,matter,beta:competition.beta}),H(BetaMemoryHint,{React:y,H}),H("div",{className:"answer-paper",')
    // 原站没有「为什么」这一栏：盲区、前提和候选变量各补一行，其余版式不动。
    ui = mobile ? replaceOnce(ui, "item.howToVerify&&H('p',null,'建议核实：'+item.howToVerify)", "item.why&&H('p',null,'为什么要紧：'+item.why),item.howToVerify&&H('p',null,'建议核实：'+item.howToVerify)")
      : replaceOnce(ui, "item.howToVerify&&H('p',{className:'prism-blind-relevance'},", "item.why&&H('p',{className:'prism-blind-relevance'},H('strong',null,'为什么要紧：'),item.why),item.howToVerify&&H('p',{className:'prism-blind-relevance'},")
    ui = replaceOnce(ui, 'selected&&(basis?.quote||basis?.howToVerify)&&H("dl",{className:"premise-basis"},', '(selected||original?.why)&&(basis?.quote||basis?.howToVerify||basis?.why)&&H("dl",{className:"premise-basis"},basis.why&&H(y.Fragment,null,H("dt",null,"为什么要紧"),H("dd",null,basis.why)),')
    ui = replaceOnce(ui, "row.clue&&row.clue.text!==row.label&&H('p',null,row.clue.text),", "row.clue&&row.clue.text!==row.label&&H('p',null,row.clue.text),row.clue?.why&&H('p',{className:'review-help'},row.clue.why),row.clue?.howToVerify&&H('p',{className:'review-help'},'建议核实：'+row.clue.howToVerify),")
    ui = replaceOnce(ui, 'slot!=="routes"&&slot!=="reason"', 'slot!=="routes"')
    // UX-11：页面已有 h1（sr-only），顶栏重复的「PrismAgent」/「认知勘探」只做视觉，不再让读屏读两遍。
    if (mobile) {
      ui = replaceOnce(ui, 'H("span",{className:"mobile-wordmark"},"PrismAgent")', 'H("span",{className:"mobile-wordmark","aria-hidden":true},"PrismAgent")')
      ui = replaceOnce(ui, 'H("span",{className:"mobile-bar-title"+(homeModules===true?" mobile-wordmark":"")},heading)', 'H("span",{className:"mobile-bar-title"+(homeModules===true?" mobile-wordmark":""),"aria-hidden":chatLayout?true:undefined},heading)')
    } else {
      ui = replaceOnce(ui, 'moduleName&&H("span",{className:"module module-"+moduleName},', 'moduleName&&H("span",{className:"module module-"+moduleName,"aria-hidden":chatLayout?true:undefined},')
    }
    // UX-09：自定义变量只填名称 + 选方案即可创建——阈值默认取范围中点、选项默认第一个，步长/单位/初始值/说明收进「高级规则」。
    ui = replaceOnce(ui, 'let n=Number(S);if(!S.trim()||!Number.isFinite(n)', 'let n=S.trim()?Number(S):_r((e+t)/2,e,t,Number(m));if(!Number.isFinite(n)')
    ui = replaceOnce(ui, 'let e=Number(g),t=Number(S);if(r.options=w', 'let e=Number(g),t=S===``?0:Number(S);if(r.options=w')
    ui = replaceOnce(ui, 'if(S===``||!Number.isInteger(t)||t<0||t>=w.length){c(`请选择关联方案所需的选项。`)', 'if(!Number.isInteger(t)||t<0||t>=w.length){c(`请选择关联方案所需的选项。`)')
    ui = replaceOnce(ui, 'choices:``,operator', 'choices:`乐观\n一般\n悲观`,operator')
    ui = replaceOnce(ui, 'D(`step`,`步长`,{type:`number`,step:`any`}),D(`unit`,`单位`,{placeholder:`例如，小时`}),D(`initial`,`初始值`,{type:`number`,step:`any`,placeholder:`可留空`})',
      'V(`details`,{className:`prism-var-advanced`},V(`summary`,null,`高级规则（可不填）`),V(`div`,{className:`prism-var-advanced-body`},D(`step`,`步长`,{type:`number`,step:`any`}),D(`unit`,`单位`,{placeholder:`例如，小时`}),D(`initial`,`初始值`,{type:`number`,step:`any`,placeholder:`可留空`})))')
    ui = replaceOnce(ui, 'V(`label`,null,`条件说明`,V(`textarea`,{name:`hint`,value:d,onChange:E,rows:2,"aria-label":`条件说明`,placeholder:`它代表什么，或为什么可能影响方案？`}))',
      'V(`details`,{className:`prism-var-advanced`},V(`summary`,null,`条件说明（可不填）`),V(`label`,null,`条件说明`,V(`textarea`,{name:`hint`,value:d,onChange:E,rows:2,"aria-label":`条件说明`,placeholder:`它代表什么，或为什么可能影响方案？`})))')
    ui = replaceOnce(ui, 'D(`target`,`阈值`,{type:`number`,step:`any`})', 'D(`target`,`阈值`,{type:`number`,step:`any`,placeholder:`默认取中点`})')
    ui = replaceOnce(ui, 'T&&(l===`binary`||l===`select`)?O(`target`,`方案所需选项`,`选择成立时的取值`)', 'T&&(l===`binary`||l===`select`)?O(`target`,`方案所需选项`,`默认：第一个选项`)')
  }
  const boot = p1 ? `
const p1Route=()=>location.hash==="#/p1"||location.hash.startsWith("#/p1/");
const p1Entry=p1Route();
window.addEventListener("hashchange",()=>{if(p1Entry!==p1Route())location.reload()});
if(p1Entry)document.head.append(Object.assign(document.createElement("link"),{rel:"stylesheet",href:"./v21/${p1.css}"}));
const competition=p1Entry?null:createCompetitionClient();` : 'const competition=createCompetitionClient();'
  return `import {blindReviewKey,blindVerificationLimit,labVerificationNotes,readBlindVerification,writeBlindVerification,recordedLeaning,savedJudgmentTitle,defaultLabConditionIds,routeConditionSuggestions,routeLabVariables,LabScenarioWorkspace,LabVariableMetadata,ModelSettings,setCompetitionReact,ExplanationDetails,LabResultExplanation,ChangeComparison,createCompetitionClient,observeWorkspace,commandRevision,labGuide,uid,onlineDataPanel,useExperimentRecords,waitForReview,waitForMatterSeq,exampleWeeks,filterQuestionOptions,boardLimitText,canGenerateBoard,hasCurrentBoard,canOpenBoard,missingCoreSlots,progress,isPending,layerOf,pendingSlotOf,evidenceRelation,evidenceLimitation,EVIDENCE_FOLD,EvidenceComparison,savedEvidenceComparison,BoardWaitLayer,lockedLayers,LOCK_HINT,presentLabConditions,RouteLedger,ConditionLedger,LedgerCompareTable,LedgerNotebookReasons,LedgerReasonEdit,TopicBasisBanner,TopicChangeChoices,duplicateScenarioNotice,ReviseAnswer,withThinking,V2LabVariables,V2LabFillValues,V2LabPlans,RecallAnswer,RecallMissing,RecallText,RecallValue,canRevise,recordRevision${backend === 'p1' ? ',BetaAccessGate,BetaDecision,BetaComposerTools,BetaDockStatus,BetaMemoryPanel,BetaProgress,BetaMemoryHint' : ''}} from "./${adapter}";\nsetCompetitionReact(()=>y);${boot}
function filteredReviewData(matter) {
  const data=matter.geoV2?.annotations?.[reviewKey]?.review ?? {};
  if(!data.premises?.length) return data;
  const pending=new Set(matter.clues.filter(isPending).map(item=>item.id));
  return {...data,premises:data.premises.filter(row=>!pending.has(row.id)&&!isPending(row))};
}
const exampleNotice="本事项使用预先生成的示例回答";
${backend === 'p1' ? 'function BetaProgressHost(props){const c=S();return y.createElement(BetaProgress,{React:y,H:y.createElement,...props,go:c.go,run:c.run})}\n' : ''}
${mobile ? '' : `function UnassociatedReasons({reasons}) {
  const {m:matter,run}=x();
  if (!reasons.length) return null;
  const routes=matter.routes.filter(route=>!matter.setup||matter.setup.routes.some(item=>item.id===route.id));
  return H('section',{className:'lab-unassociated-reasons','aria-label':'待关联的理由'},
    H('h3',null,'待关联'),!routes.length&&H('p',null,'先确认路线，再归类理由。'),
    H('ul',null,reasons.map(reason=>H('li',{key:reason.id},
      reason.associationStatus==='所属路线已撤回'?'所属路线已撤回 · '+reason.text:reason.text,
      routes.length>0&&H('div',null,routes.map(route=>H('button',{key:route.id,type:'button',className:'v2-secondary',
        onClick:()=>run({type:'linkReason',reasonId:reason.id,routeId:route.id})},'归到 '+route.text)))))));
}
`}function CompetitionKnownNote({matter,slot,text,update}){
  const note=matter.knownNotes?.[slot];
  if(!note)return H("p",null,text);
  const source=matter.messages.find(message=>message.id===note.source);
  const value=note.status==="none"?"没有":note.status==="unsure"?"还不确定":text;
  return H(y.Fragment,null,H("p",null,value),note.carriedFromTopicRevision&&H("small",null,"含旧题内容"),note.carriedFromTopicRevision&&!matter.topicBasis?.needsReframe&&H("button",{className:"ghost",onClick:update},"更新这项"),H("details",null,
    H("summary",null,"AI 整理"+(note.turn?" · 第 "+note.turn+" 轮":source?" · 开场":"")),
    source&&H("p",null,source.text)));
}
function EvidenceFold({rows,target,keepVisible}){
  const [open,setOpen]=y.useState(false);
  const shown=rows.filter((row,index)=>index<EVIDENCE_FOLD||row.key===keepVisible);
  const hidden=rows.length-shown.length;
  y.useLayoutEffect(()=>{
    if(rows.slice(EVIDENCE_FOLD).some(row=>row.key===target))setOpen(true);
  },[target]);
  return H(y.Fragment,null,open?rows:shown,
    hidden>0&&H("button",{type:"button",className:"v2-secondary review-evidence-more","aria-expanded":open,onClick:()=>setOpen(!open)},
      open?"收起其余 "+hidden+" 条":"展开其余 "+hidden+" 条"));
}

function CompetitionFacts({matter,run}){
  const [selected,select]=y.useState("");
  const condition=matter.conditions.find(row=>row.id===selected)??matter.conditions[0];
  if(!condition)return null;
  const last=matter.corrections.findLast(row=>!row.undone&&row.condition===condition.id);
  return H("div",null,H("label",null,"要更正的条件",H("select",{value:condition.id,onChange:event=>select(event.target.value)},matter.conditions.map(row=>H("option",{key:row.id,value:row.id},row.label)))),
    H(Jt,{id:condition.id}),last&&H("button",{onClick:()=>run({type:"undo",id:last.id})},"撤销事实更正"));
}\n` +
    ui.replaceAll('prismHomeScene="general"','prismHomeScene="research"')
      .replaceAll('T.cursor>0||T.generating','hasCurrentBoard(T)').replaceAll('e.cursor>0||e.generating','hasCurrentBoard(e)')
      .replaceAll('item.routes.length','(item.entry==="lab"||item.routes?.length)')
      .replaceAll('item.clues.length','(item.entry==="explore"||item.clues?.length)')
      .replaceAll('matter.pins.filter','(matter.pins??[]).filter')
      .replaceAll('粘贴一段原文或一个来源链接','粘贴一段原文或一个知乎来源链接').replaceAll('模拟对话 · 当前事项','当前事项对话').replaceAll('无法读取本地演示','无法读取访客工作区')
}

/** backend='p1' 产出内测构建：数据走 /api/p1 适配层，缺口功能按开关隐藏；默认仍是旧接口构建。 */
export async function buildCompetitionPages(root, output, { backend = 'legacy' } = {}) {
  if (backend !== 'legacy' && backend !== 'p1') throw Error('Unknown backend: ' + backend)
  const original = await readFile(join(root,'web/artwork/PrismAgent-电脑版-V2.1.html'))
  if (digest(original) !== approved) throw Error('Unrecognized competition design')
  const dir = join(output,'v21')
  await mkdir(dir,{recursive:true})
  const compile = async entry => {
    const bundle = await build({configFile:false,define:{'process.env.NODE_ENV':JSON.stringify('production'),
      __PRISM_BACKEND__:JSON.stringify(backend)},plugins:[{
      name:'artwork-react-hooks',
      enforce:'pre',
      transform(code,id) {
        if (/web\/src\/p1\/.*\.tsx?$/.test(id)) return code.replace(/from ['"]react['"]/g,
          'from ' + JSON.stringify(join(root, 'web/src/ui/competitionReact.ts')))
        if (!/web\/src\/ui\/(explanations|Dialog|labScenario)\.tsx$/.test(id)) return
        return code.replace(/from ['"]react['"]/g, 'from "./competitionReact"')
      },
    }],root:join(root,'web'),logLevel:'error',
      build:{target:'safari16.4',lib:{entry:join(root,'web/src',entry),formats:['es'],fileName:'adapter'},write:false,minify:true}})
    return (Array.isArray(bundle) ? bundle[0] : bundle).output
  }
  const assets = new Map()
  function put(bytes, ext) {
    const name = digest(bytes).slice(0,20)+'.'+ext
    assets.set(name,bytes)
    return name
  }
  const chunks = await compile('api/competition.ts')
  const workspace = await compile('p1/entry.tsx')
  const p1 = {
    script: put(workspace.find(chunk => chunk.type === 'chunk' && chunk.isEntry).code, 'js'),
    css: put(workspace.find(chunk => chunk.type === 'asset' && chunk.fileName.endsWith('.css')).source, 'css'),
  }
  const adapter = put(chunks.find(chunk=>chunk.type==='chunk'&&chunk.isEntry).code,'js')
  const riverSource = await readFile(join(root, 'web/artwork/river-voyage.html'), 'utf8')
  // srcdoc 继承父页面的 CSP，时间河的两个运行脚本也必须来自本站。
  // GLTF 的内嵌贴图使用原有 Image 加载分支，避免 fetch(blob:) 被 connect-src 拦截。
  const river = backend === 'p1' ? replaceOnce(riverSource,
    'typeof createImageBitmap>"u"||n&&s<17||r&&a<98?', 'true?')
    .replace(/<script>([\s\S]*?)<\/script>/g,
      (_, code) => `<script src="./v21/${put(code, 'js')}"></script>`) : riverSource
  const desktopArtwork = original.toString()
  const embeddedRiver = desktopArtwork.match(/^const painting=.*;$/m)?.[0]
  if (!embeddedRiver) throw Error('Missing embedded river artwork')
  const riverLiteral = JSON.stringify(river).replaceAll('<', '\\u003c')
  const desktopSource = replaceOnce(desktopArtwork, embeddedRiver, 'const painting='+riverLiteral+';')
  const mobileDir = join(root, 'web/artwork/mobile')
  let mobileSource = await readFile(join(mobileDir, 'index.html'), 'utf8')
  for (const [id, file] of [['prism-danqing-dialogue', 'dialogue.css'], ['prism-danqing-type', 'typography.css']]) {
    const css = await readFile(join(mobileDir, file), 'utf8')
    mobileSource = replaceOnce(mobileSource, '<link id="'+id+'" rel="stylesheet" href="./'+file+'">',
      '<style id="'+id+'">'+css+'</style>')
  }
  const points = uiChars(desktopSource + mobileSource + [...chunks, ...workspace].map(chunk => chunk.code ?? '').join(''))
  const desktop = compileArtwork(await withUiFontSubsets(desktopSource, points), put)
  const mobile = compileArtwork(await withUiFontSubsets(mobileSource, points), put)
  const loader = put(await readFile(join(root, 'scripts/competition-home.js')), 'js')
  const comparisonCss = put(await readFile(join(root, 'web/src/ui/evidenceComparison.css')), 'css')
  const labSummaryCss = put(await readFile(join(root, 'web/src/ui/labSummary.css')), 'css')
  const labActionsCss = put(await readFile(join(root, 'web/src/ui/labActions.css')), 'css')
  const conditionLedgerCss = put(await readFile(join(root, 'web/src/ui/conditionLedger.css')), 'css')
  const thinkingCss = put(await readFile(join(root, 'web/src/ui/thinking.css')), 'css')
  const desktopReviewCss = put(await readFile(join(root, 'web/src/ui/desktopReview.css')), 'css')
  const labScenarioCss = put(await readFile(join(root, 'web/src/ui/labScenario.css')), 'css')
  const recallCss = put(await readFile(join(root, 'web/src/ui/recall.css')), 'css')
  const betaCss = backend === 'p1' ? put(Buffer.concat([await readFile(join(root, 'web/src/ui/betaAccess.css')),
    await readFile(join(root, 'web/src/ui/betaFeatures.css'))]), 'css') : undefined
  const template = (name, design) => {
    const source = connect(design.ui, adapter, name === 'mobile', p1, backend)
    const checked = spawnSync(process.execPath, ['--input-type=module','--check'],
      { input:source, encoding:'utf8', windowsHide:true })
    if (checked.error) throw checked.error
    if (checked.status !== 0) throw Error(`Invalid ${name} application script\n${checked.stderr}`)
    const module = put(source, 'js')
    const head = /<head>([\s\S]*?)<\/head>/.exec(design.html)[1].replace('<!-- competition module -->', moduleTag(module))
    const body = /<body>([\s\S]*?)<\/body>/.exec(design.html)[1]
    return '<template id="'+name+'-head">'+head+(name==='desktop'?'<link rel="stylesheet" href="./v21/'+desktopReviewCss+'">':'')+'<link rel="stylesheet" href="./v21/'+comparisonCss+'">'+
      '<link rel="stylesheet" href="./v21/'+labSummaryCss+'">'+
      '<link rel="stylesheet" href="./v21/'+labActionsCss+'">'+
      '<link rel="stylesheet" href="./v21/'+conditionLedgerCss+'">'+
      '<link rel="stylesheet" href="./v21/'+thinkingCss+'">'+
      '<link rel="stylesheet" href="./v21/'+labScenarioCss+'">'+
      '<link rel="stylesheet" href="./v21/'+recallCss+'">'+(betaCss?'<link rel="stylesheet" href="./v21/'+betaCss+'">':'')+'</template>'+
      '<template id="'+name+'-body">'+body+'</template>'
  }
  const startupTag = js => backend === 'p1'
    ? `<script src="./v21/${put(js, 'js')}"></script>`
    : `<script>${js}</script>`
  const home = `<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover, interactive-widget=resizes-content">
<title>PrismAgent · 认知勘探</title>
<style>
  #prism-startup { position:fixed; inset:0; z-index:1000; display:grid; place-content:center;
    justify-items:center; color:#173e34; font:16px/1.5 system-ui,sans-serif; text-align:center; pointer-events:none }
  #prism-startup button { padding:8px 16px; border:1px solid #476451; border-radius:6px;
    background:#faf7ee; color:inherit; font:inherit; cursor:pointer; pointer-events:auto }
  #prism-startup [hidden] { display:none }
</style>
</head><body>
<div id="prism-startup" aria-live="polite">
  <p>正在加载 PrismAgent…</p>
  <button type="button" hidden>加载失败，点此重试</button>
</div>
${template('desktop', desktop)}
${template('mobile', mobile)}
${startupTag(`
(() => {
  const startup = document.getElementById('prism-startup')
  const message = startup.querySelector('p')
  const retry = startup.querySelector('button')
  function fail() {
    clearTimeout(timeout)
    message.hidden = true
    retry.hidden = false
  }
  const timeout = setTimeout(fail, 20_000)
  retry.addEventListener('click', () => location.reload())
  window.addEventListener('prism:startup-failed', fail)
  const observer = new MutationObserver(() => {
    // The artwork appends an empty root before it fetches any of its scripts.
    if (!document.getElementById('root')?.firstChild) return
    observer.disconnect()
    clearTimeout(timeout)
    window.removeEventListener('prism:startup-failed', fail)
    startup.remove()
  })
  observer.observe(document.body, { childList:true, subtree:true })
  const loader = document.createElement('script')
  loader.type = 'module'
  loader.src = './v21/${loader}'
  loader.onerror = fail
  document.body.append(loader)
})()
`)}
</body></html>`
  await writeFile(join(output, 'index.html'), home)
  for(const [name,bytes] of assets){
    if(Buffer.byteLength(bytes)>25*1024*1024) throw Error('Pages asset exceeds 25 MiB: '+name)
    await writeFile(join(dir,name),bytes)
  }
}

const moduleTag = name => '<script type="module" src="./v21/'+name+'"></script>'

// 丹青两套整字库（TTF，gzip 后共 9.6 MB）原本每次首屏都要下载。构建时另做一份只含界面文案用字的 WOFF2 子集，
// 用 unicode-range 声明在整套之后：界面上的字只取子集；出现子集外的字（用户输入、AI 提问）时浏览器才去取整套。
// 字形来自同一字库，显示不变。
const fontSubsets = new Map()
/** 界面文案用到的字：ASCII，加上文案里出现过的拉丁补充、通用标点与符号、中文标点、汉字和全角符号。 */
export function uiChars(text) {
  const points = new Set(Array.from({ length: 95 }, (_, i) => 32 + i))
  for (const [c] of text.matchAll(/[\u00a0-\u00ff\u2000-\u27bf\u3000-\u303f\u4e00-\u9fff\uff00-\uffef]/gu)) points.add(c.codePointAt(0))
  return [...points].sort((a, b) => a - b)
}

export async function withUiFontSubsets(html, points) {
  const ranges = []
  for (const point of points) {
    const last = ranges.at(-1)
    if (last && point === last[1] + 1) last[1] = point
    else ranges.push([point, point])
  }
  const hex = n => n.toString(16).toUpperCase()
  const range = ranges.map(([a, b]) => 'U+' + hex(a) + (a === b ? '' : '-' + hex(b))).join(',')
  const chars = String.fromCodePoint(...points)
  const face = /@font-face\s*\{([^{}]*?)src:url\("?data:font\/ttf;base64,([A-Za-z0-9+/=]+)"?\)\s*format\("truetype"\);?([^{}]*)\}/g
  for (const [rule, before, encoded, after] of [...html.matchAll(face)]) {
    const id = digest(encoded) + digest(chars)
    if (!fontSubsets.has(id)) fontSubsets.set(id, subsetFont(Buffer.from(encoded, 'base64'), chars, { targetFormat: 'woff2' }))
    const subset = (await fontSubsets.get(id)).toString('base64')
    html = replaceOnce(html, rule, rule + '\n@font-face {' + before + 'src:url(data:font/woff2;base64,' + subset + ') format("woff2");' +
      after.trim().replace(/;?$/, ';') + 'unicode-range:' + range + '}')
  }
  return html
}

function compileArtwork(html, put) {
  const module = /<script type="module">([\s\S]*?)<\/script>/
  // Some image URLs live inside the desktop app's srcdoc. Use a Pages-root URL in either document.
  const ui = module.exec(html)[1].replace(/data:image\/(webp);base64,([A-Za-z0-9+/=]+)/g,
    (_, extension, encoded) => '/v21/'+put(Buffer.from(encoded,'base64'),extension))
  html = html.replace(module,'<!-- competition module -->')
  html = html.replace(/<style([^>]*)>([\s\S]*?)<\/style>/g, (_, attrs, css) => {
    const split = css.replace(/data:([\w/+.-]+);base64,([A-Za-z0-9+/=]+)/g, (data,mime,encoded) => {
      if(encoded.length<1024) return data
      const extension = mime.split('/').pop().replace('svg+xml','svg')
      return './'+put(Buffer.from(encoded,'base64'),extension)
    })
    return '<link rel="stylesheet"'+attrs+' href="./v21/'+put(split,'css')+'">'
  })
  let mesh
  html = html.replace(/<script type="application\/octet-stream" id="(jade-[^"]+)">([\s\S]*?)<\/script>/g,(_,id,value)=>{
    if(id==='jade-mesh'){
      mesh=put(Buffer.from(value.trim(),'base64'),'bin')
      return ''
    }
    const [type,encoded]=value.trim().split(',')
    const file=put(Buffer.from(encoded,'base64'),type.includes('png')?'png':'webp')
    return '<script type="application/octet-stream" id="'+id+'">./v21/'+file+'</script>'
  })
  html = replaceOnce(html,'Uint8Array.from(atob(document.getElementById("jade-mesh").textContent.trim()),G=>G.charCodeAt(0))',
    'new Uint8Array(await (await fetch("./v21/'+mesh+'",{signal:B.signal})).arrayBuffer())')
  html = html.replace(/<script>([\s\S]*?)<\/script>/g,(_,js)=>'<script src="./v21/'+put(js,'js')+'"></script>')
  return { html, ui }
}
