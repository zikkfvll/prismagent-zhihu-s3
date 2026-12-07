// Compile the approved single-file artwork into Pages assets. The archive itself stays byte-for-byte intact.
import { createHash } from 'node:crypto'
import { readFile, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { build } from 'vite'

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

export function connect(ui, adapter, mobile = false) {
  ui = wireEvidenceComparison(ui)
  const profileExperimentsStart = ui.indexOf('function PrismExperimentContents(')
  const profileExperimentsEnd = ui.indexOf('function hn(', profileExperimentsStart)
  if (profileExperimentsStart < 0 || profileExperimentsEnd < 0) throw Error('Unexpected profile experiment integration point')
  ui = ui.slice(0, profileExperimentsStart) + ui.slice(profileExperimentsEnd)
  const edits = [
    ['{api:Wt}', '{api:competition}'],
    ...boardWaitEdits(mobile),
    ...ledgerDialogueEdits(mobile),
    ['    if(await run({type:"labCarry"}))go("lab");',
     '    if(matter.labEntry?.mode!=="auto"&&!matter.labReady){go("lab");return}if(await run({type:"labCarry"}))go("lab");'],
    ['const reply=matter.messages.find(message=>message.role==="ai"&&!message.done);\n  const last=matter.messages.at(-1);',
     'const last=matter.messages.at(-1);\n  const reply=last?.role==="ai"&&last.done===false&&matter.generating?last:null;'],
    ['  function renderMessage(message) {\n    if(message.role==="user")',
     '  function renderMessage(message) {\n    const node=renderMessageBody(message);\n    return message.role==="user"?node:withThinking({React:y,H,matterId:matter.id,message,node,active:message===reply});\n  }\n  function renderMessageBody(message) {\n    if(message.role==="user")'],
    ['H(`p`,null,e.text),H(Cr,{text:`关联条件`',
     'H(`p`,null,e.text),H(LedgerReasonEdit,{React:y,H,reason:e,run:command=>n(command)}),H(Cr,{text:`关联条件`'],
    ['H(PrismPhase4Console,{rule:weekRule',
     'H(ConditionLedger,{React:y,H,matter:e,run:command=>n(command)}),H(PrismPhase4Console,{rule:weekRule'],
    ...(mobile ? [] : [
      ['adjust,adjustLabel,compare,inspect,explore,assistant,',
       'adjust,adjustLabel,suggestions,compare,inspect,explore,assistant,'],
      ['H(LabReading,{adjustLabel,',
       'H(LabReading,{adjustLabel,suggestions:e.conditionSuggestions?.length?e.conditionSuggestions.length+" 条 AI 建议":"",'],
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
     'E=T&&s.page==="board"&&!hasCurrentBoard(T)&&!T.topicBasis?.boardBasedOnOldTopic?"chat":s.page??(T?xi(T):"chat")'],
    ['await n({type:`carryToExplore`})&&i(e.cursor||e.generating?`board`:`chat`)',
     'await n({type:`carryToExplore`})&&i(hasCurrentBoard(e)?`board`:`chat`)'],
    ['let r=await e.execute(t,n)', `const revision=commandRevision(t,${mobile ? 'T??timeMatter' : 'T'},viewState());let r=await e.execute(t,n,revision);if(["labAdd","labValue","route","configure","setup","labRoutes","condition","conditionEffect"].includes(t.type)&&r.seq)await waitForMatterSeq(()=>g.current.matter,n,r.seq);if(t.type==="geoAnnotate"&&t.key==="decision-review")await waitForReview(()=>g.current.matter,n,revision+1)`],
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
    ['ready&&(selected.length||question&&text.trim())', 'ready&&(limit?cardItems.some(item=>item.text===selected[0]):selected.length||question&&text.trim())'],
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
    ['eligible&&(!limit||milestone!==null)&&H("div"', 'matter.messages.slice().reverse().find(message=>!message.via)?.retry&&H("button",{className:"pill",onClick:()=>run({type:"continueChat"})},"重试本轮"),ready&&active?.kind==="complete"&&!eligible&&H("button",{className:"pill",onClick:()=>run({type:"askSlot",slot:missing[0]?.slot??"reason"})},"继续补充"),eligible&&!limit&&H("div"'],
    ['scenario.questions.filter(question=>!known[question.slot])', 'missingCoreSlots(known).map(slot=>({slot}))'],
    ['if(!ready||score<60||matter.cursor||matter.generating', 'if(!canGenerate||limit||existingBoard){setMilestone(null);return}\n    if(!ready||matter.generating'],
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
    ['PrismLabSnapshot(t,n.scenarios[t.scenario])', 'PrismLabSnapshot(t,labGuide(n.scenarios[t.scenario],t.labCandidates,t.topic))'],
    ['H("button",{onClick:()=>{e();if(saved)i("saved")}},saved?"查看历史判断":"返回")', 'H("button",{onClick:async()=>{if(saved){e();i("saved")}else if(await r({type:"decline"})){e();i("drafts")}}},saved?"查看历史判断":"不保存，返回草稿")'],
    ['close:()=>setAssistantOpen(false)},H(vi,{place:"lab"})','close:()=>setAssistantOpen(false)},H(vi,{place:"lab"}),H("details",null,H("summary",null,"纠正或补充事实"),H(CompetitionFacts,{matter:e,run:n}))'],

    mobile
      ? ['const timeMatter=O===`time`?t?.state.matters.find(item=>item.id===s.timeOrigin?.id):undefined;',
         'const timeMatter=O===`time`&&w.m?.id===s.timeOrigin?.id?w.m:undefined;']
      : ['e===`time`?D({id:null,page:null,layer:null,workspace:`time`})', 'e===`time`?(T?f({kind:"history",tab:"saved"}):D({id:null,page:null,layer:null,workspace:`time`}))'],
    ['function ReviewBlind({matter,data,items,materials,openEvidence,onBack,continueTo})','function ReviewBlind({matter,data,items,materials,openEvidence,onBack,continueTo,annotations,annotate})'],
    ['H(ReviewBlind,{matter,data,items,materials,openEvidence,...navigation})','H(ReviewBlind,{matter,data,items,materials,openEvidence,annotations,annotate,...navigation})'],
    ["H('p',null,'入选理由 · '+reason),", 'H("p",null,"入选理由 · "+reason), ...items.filter(node=>node.kind==="可能没想到"&&node.status!=="不相关"&&(node.id===item.id||item.source&&item.materials[0]?.from?.some(source=>source.id===node.id))).map(node=>H(an,{key:node.id,item:node,layerIndex:3,entry:annotations?.["3:"+node.id],annotate})),'],
    ...(mobile ? [
      ['question?"输入你的回答…"', 'question?(cardItems.length?"也可以写下你的回答或补充":"写下你的回答")'],
      ['const {view,home,navigate}=x();', 'const {m:currentMatter,home,navigate}=x();'],
      ['chatLayout?H("div",{className:"mobile-bar-status"},children):\n      H("div",{className:"mobile-bar-status"},actions??(view.demo?H("small",null,"演示"):null))',
       'H("div",{className:"mobile-bar-status"},chatLayout?children:actions,currentMatter?.modelMode==="replay"&&H("small",{title:exampleNotice},"示例 · 预先生成"))'],
    ] : [
      ['ready&&cardItems.length?"输入你自己的回答，或留空以使用选中的选项":"输入你的回答…"', 'cardItems.length?"也可以写下你的回答或补充":"写下你的回答"'],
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
  return `import {ModelSettings,createCompetitionClient,observeWorkspace,commandRevision,labGuide,uid,onlineDataPanel,useExperimentRecords,waitForReview,waitForMatterSeq,exampleWeeks,filterQuestionOptions,boardLimitText,canGenerateBoard,hasCurrentBoard,missingCoreSlots,progress,isPending,layerOf,pendingSlotOf,evidenceRelation,evidenceLimitation,EVIDENCE_FOLD,EvidenceComparison,savedEvidenceComparison,BoardWaitLayer,lockedLayers,LOCK_HINT,presentLabConditions,RouteLedger,ConditionLedger,LedgerCompareTable,LedgerNotebookReasons,LedgerReasonEdit,TopicBasisBanner,TopicChangeChoices,duplicateScenarioNotice,withThinking,V2LabPlans} from "./${adapter}";\nconst competition=createCompetitionClient();
function filteredReviewData(matter) {
  const data=matter.geoV2?.annotations?.[reviewKey]?.review ?? {};
  if(!data.premises?.length) return data;
  const pending=new Set(matter.clues.filter(isPending).map(item=>item.id));
  return {...data,premises:data.premises.filter(row=>!pending.has(row.id)&&!isPending(row))};
}
const exampleNotice="本事项使用预先生成的示例回答";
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

export async function buildCompetitionPages(root, output) {
  const original = await readFile(join(root,'web/artwork/PrismAgent-电脑版-V2.1.html'))
  if (digest(original) !== approved) throw Error('Unrecognized competition design')
  const dir = join(output,'v21')
  await mkdir(dir,{recursive:true})
  const bundle = await build({configFile:false,root:join(root,'web'),logLevel:'error',
    define:{'process.env.NODE_ENV':'"production"'},
    build:{target:'safari16.4',lib:{entry:join(root,'web/src/api/competition.ts'),formats:['es'],fileName:'adapter'},write:false,minify:true}})
  const assets = new Map()
  function put(bytes, ext) {
    const name = digest(bytes).slice(0,20)+'.'+ext
    assets.set(name,bytes)
    return name
  }
  const chunks = (Array.isArray(bundle) ? bundle[0] : bundle).output
  const adapter = put(chunks.find(chunk=>chunk.type==='chunk'&&chunk.isEntry).code,'js')
  const desktop = compileArtwork(original.toString(), put)
  const mobileDir = join(root, 'web/artwork/mobile')
  let mobileSource = await readFile(join(mobileDir, 'index.html'), 'utf8')
  for (const [id, file] of [['prism-danqing-dialogue', 'dialogue.css'], ['prism-danqing-type', 'typography.css']]) {
    const css = await readFile(join(mobileDir, file), 'utf8')
    mobileSource = replaceOnce(mobileSource, '<link id="'+id+'" rel="stylesheet" href="./'+file+'">',
      '<style id="'+id+'">'+css+'</style>')
  }
  const mobile = compileArtwork(mobileSource, put)
  const loader = put(await readFile(join(root, 'scripts/competition-home.js')), 'js')
  const comparisonCss = put(await readFile(join(root, 'web/src/ui/evidenceComparison.css')), 'css')
  const labSummaryCss = put(await readFile(join(root, 'web/src/ui/labSummary.css')), 'css')
  const labActionsCss = put(await readFile(join(root, 'web/src/ui/labActions.css')), 'css')
  const thinkingCss = put(await readFile(join(root, 'web/src/ui/thinking.css')), 'css')
  const template = (name, design) => {
    const module = put(connect(design.ui, adapter, name === 'mobile'), 'js')
    const head = /<head>([\s\S]*?)<\/head>/.exec(design.html)[1].replace('<!-- competition module -->', moduleTag(module))
    const body = /<body>([\s\S]*?)<\/body>/.exec(design.html)[1]
    return '<template id="'+name+'-head">'+head+'<link rel="stylesheet" href="./v21/'+comparisonCss+'">'+
      '<link rel="stylesheet" href="./v21/'+labSummaryCss+'">'+
      '<link rel="stylesheet" href="./v21/'+labActionsCss+'">'+
      '<link rel="stylesheet" href="./v21/'+thinkingCss+'"></template>'+
      '<template id="'+name+'-body">'+body+'</template>'
  }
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
<script>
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
</script>
</body></html>`
  await writeFile(join(output, 'index.html'), home)
  for(const [name,bytes] of assets){
    if(Buffer.byteLength(bytes)>25*1024*1024) throw Error('Pages asset exceeds 25 MiB: '+name)
    await writeFile(join(dir,name),bytes)
  }
}

const moduleTag = name => '<script type="module" src="./v21/'+name+'"></script>'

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
