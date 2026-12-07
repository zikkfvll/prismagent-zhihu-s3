/**
 * 个人中心：长期档案、认知资产、个性化设置、数据管理。
 * 来源：队友 v2 修改版（docx/prd/椰椰稿/prismagent-v2(1).html）中直接写入打包文件的代码，2026-11-26 迁入源码。
 * 仍是 createElement 写法、未加类型；后续逐步改成 TSX。
 */
import * as l from 'react'
import type { RuleMatter } from '@prism/shared/domain/types'
import { isFullMatter, type ClientView } from '../api/client'
import type { GeoAnnotation } from '../domain/types'
import { load as ct } from '../api/local'
import { LAYERS as ye, isPending as F, layerOf as xe, materialsOf as I } from '../features/strata'
import { Dialog as ue } from '../ui/Dialog'
import { useV2Session as E } from '../ui/context'
import { v2VariableRatings } from './detail'
import { V2LabValues, V2LabVariableText, V2LabVariables } from './labState'
import { V2ProfileBackupData, V2ProfileBackupImport, V2ProfileCategories, V2ProfileCategory, V2ProfileCategoryLabel, V2ProfileClearBackgrounds, V2ProfileMediaSequence, V2ProfileSuggestions } from './profileState'
import { V2El, V2Glyph } from './workspace'

import { ModelSettings } from './ModelSettings'

export const V2ProfileTabs=[
  {id:"profile",label:"认知档案",icon:"person"},
  {id:"data",label:"个性化设置",icon:"document"},
];

export function V2ProfileEditor({profile,category,close}: any) {
  const {run}=E();
  const [form,setForm]=l.useState({
    category:profile?V2ProfileCategory(profile).id:category||"background",
    text:profile?.text??"",
  });
  const [busy,setBusy]=l.useState(false);
  const selected=V2ProfileCategories.find((item: any)=>item.id===form.category)??V2ProfileCategories[0];
  async function save(event: any) {
    event.preventDefault();
    if (busy||!form.text.trim()) return;
    setBusy(true);
    try {
      if (await run({type:"profileSave",id:profile?.id,...form},profile?.revision)) close();
    } finally {setBusy(false);}
  }
  return V2El(ue,{title:profile?"编辑长期资料":"新增长期资料",close},
    V2El("form",{className:"v2-profile-edit-form",onSubmit:save},
      V2El("label",null,"资料类别",V2El("select",{value:form.category,onChange:(event: any)=>setForm({...form,category:event.target.value})},
        V2ProfileCategories.map((item: any)=>V2El("option",{key:item.id,value:item.id},item.name)))),
      V2El("label",null,"资料内容",V2El("textarea",{value:form.text,autoFocus:true,rows:4,maxLength:1800,
        placeholder:selected.example,onChange:(event: any)=>setForm({...form,text:event.target.value}),required:true})),
      V2El("p",{className:"v2-profile-muted"},"开始新决策时，你可以决定是否引用这条资料。"),
      V2El("div",{className:"v2-profile-form-actions"},
        V2El("button",{type:"button",className:"v2-secondary",onClick:close},"取消"),
        V2El("button",{type:"submit",className:"primary v2-main-button",disabled:busy||!form.text.trim()},"保存资料"))));
}

export function V2ProfileDirectory({profiles}: any) {
  const {run}=E();
  const [category,setCategory]=l.useState("all");
  const [editor,setEditor]=l.useState<any>(null);
  const [deleteEntry,setDeleteEntry]=l.useState<any>(null);
  const [busy,setBusy]=l.useState(false);
  const displayed=category==="all"?profiles:profiles.filter((profile: any)=>V2ProfileCategory(profile).id===category);
  const groups=V2ProfileCategories.map((group: any)=>({...group,entries:displayed.filter((entry: any)=>V2ProfileCategory(entry).id===group.id)}))
    .filter((group: any)=>group.entries.length);
  return V2El("section",{className:"v2-profile-directory","aria-labelledby":"v2-profile-directory-title"},
    V2El("header",{className:"v2-profile-panel-header"},
      V2El("div",null,V2El("h2",{id:"v2-profile-directory-title"},"长期档案"),
        V2El("p",{className:"v2-profile-muted"},"资料均可选。每次开始决策时，你可以确认哪些条目适用于当前问题。")),
      V2El("button",{className:"primary v2-main-button",onClick:()=>setEditor({})},V2El(V2Glyph,{name:"plus",size:17}),"新增资料")),
    V2El("div",{className:"v2-profile-directory-tools"},
      V2El("label",null,"筛选资料类别",V2El("select",{value:category,onChange:(event: any)=>setCategory(event.target.value)},
        V2El("option",{value:"all"},"全部类别"),
        V2ProfileCategories.map((item: any)=>V2El("option",{key:item.id,value:item.id},item.name)))),
      V2El("p",null,displayed.length+" 条资料")),
    groups.length===0?V2El("div",{className:"v2-profile-empty"},
      V2El("div",{className:"v2-profile-empty-icon"},V2El(V2Glyph,{name:"person",size:24})),
      V2El("h3",null,profiles.length?"该类别暂无资料":"从一条愿意让 Agent 参考的资料开始"),
      V2El("p",null,profiles.length?"可新增该类别的资料，或切换类别浏览。":"例如，你常用的研究方法、可投入的时间，或在转岗时看重的条件。"),
      category!=="all"&&V2El("button",{className:"v2-secondary",onClick:()=>setEditor({})},"新增此类资料")):
      V2El("div",{className:"v2-profile-groups"},groups.map((group: any)=>V2El("section",{key:group.id,className:"v2-profile-group"},
        V2El("h3",null,group.name),
        V2El("div",null,group.entries.map((entry: any)=>V2El("article",{"data-profile-id":entry.id,className:"v2-profile-entry",key:entry.id},
          V2El("div",null,V2El("p",null,entry.text),entry.updated&&V2El("time",{dateTime:new Date(entry.updated).toISOString()},
            "更新于 "+new Date(entry.updated).toLocaleDateString("zh-CN"))),
          V2El("div",{className:"v2-profile-row-actions"},
            V2El("button",{className:"v2-plain",onClick:()=>setEditor({profile:entry})},"编辑资料"),
            V2El("button",{className:"v2-plain v2-profile-delete",onClick:()=>setDeleteEntry(entry)},"删除资料")))))))),
    editor&&V2El(V2ProfileEditor,{profile:editor.profile,category:category==="all"?null:category,close:()=>setEditor(null)}),
    deleteEntry&&V2El(ue,{title:"删除长期资料？",close:()=>setDeleteEntry(null)},
      V2El("div",{className:"v2-profile-confirm-body"},
        V2El("blockquote",null,deleteEntry.text),
        V2El("p",{className:"v2-profile-muted"},"此资料将从今后的引用选项中移除，已经保存的决策仍可回看引用时的内容。"),
        V2El("div",{className:"v2-profile-form-actions"},
          V2El("button",{className:"v2-secondary",onClick:()=>setDeleteEntry(null)},"取消"),
          V2El("button",{className:"danger v2-main-button",disabled:busy,onClick:async()=>{
            setBusy(true);
            try {if(await run({type:"removeProfile",id:deleteEntry.id}))setDeleteEntry(null);}
            finally {setBusy(false);}
          }},"确认删除")))));
}

export function V2ProfileStartDialog({profiles,topic,close,proceed}: any) {
  const recommended=V2ProfileSuggestions(profiles,topic);
  const [selected,setSelected]=l.useState(recommended);
  const [more,setMore]=l.useState(!recommended.length);
  const [busy,setBusy]=l.useState(false);
  const visible=more?[...profiles].sort((a: any,b: any)=>Number(recommended.includes(b.id))-Number(recommended.includes(a.id))):
    profiles.filter((profile: any)=>recommended.includes(profile.id));
  async function finish(ids: any) {
    if(busy)return;
    setBusy(true);
    try {if(!await proceed(ids))setBusy(false);}
    catch {setBusy(false);}
  }
  return V2El(ue,{title:"选择本次引用的资料",close},
    V2El("div",{className:"v2-profile-start"},
      V2El("p",{className:"v2-profile-start-topic"},topic),
      V2El("p",{className:"v2-profile-muted"},recommended.length?
        "下列建议来自主题与档案文字的匹配。你可以取消，或添加其他条目。":
        "当前主题没有明显相关的资料。你可以直接开始，或手动选择。"),
      V2El("fieldset",{className:"v2-profile-start-options"},
        V2El("legend",null,"本次使用 "+selected.length+" 条"),
        visible.map((profile: any)=>V2El("label",{key:profile.id},
          V2El("input",{type:"checkbox",checked:selected.includes(profile.id),disabled:busy,onChange:()=>setSelected((list: any)=>
            list.includes(profile.id)?list.filter((id: any)=>id!==profile.id):[...list,profile.id])}),
          V2El("span",null,V2El("small",null,V2ProfileCategoryLabel(profile),recommended.includes(profile.id)?" · 主题相关":""),
            V2El("span",null,profile.text))))),
      !more&&profiles.length>recommended.length&&V2El("button",{className:"v2-plain",onClick:()=>setMore(true)},"查看全部档案"),
      V2El("div",{className:"v2-profile-form-actions"},
        selected.length>0&&V2El("button",{className:"v2-secondary",disabled:busy,onClick:()=>finish([])},"不引用，直接开始"),
        V2El("button",{className:"primary v2-main-button",disabled:busy,onClick:()=>finish(selected)},selected.length?"确认引用并开始":"直接开始"))));
}

export function V2ProfileReferences({compact=false}: any) {
  const {m:matter,run,navigate}=E();
  if (!matter?.profiles.length) return null;
  return V2El("details",{className:"v2-profile-references"+(compact?" is-compact":""),open:compact?undefined:true},
    V2El("summary",null,"本次引用的个人背景",V2El("span",null,matter.profiles.length+" 条")),
    V2El("ul",null,matter.profiles.map((entry: any)=>V2El("li",{key:entry.id},
      V2El("small",null,V2ProfileCategoryLabel(entry)),V2El("p",null,entry.text),
      V2El("button",{className:"v2-plain",onClick:()=>run({type:"detachProfile",id:entry.id})},"取消本次引用")))),
    V2El("button",{className:"v2-plain",onClick:()=>navigate("profile")},"管理长期档案"));
}

export function V2ProfileData() {
  const {view,api,run,notify,resetProfileRoute}=E();
  const clearLabel = view.demo ? "清除本地数据" : "删除我的全部在线数据";
  const [staged,setStaged]=l.useState<any>(null);
  const [clear,setClear]=l.useState(false);
  const [busy,setBusy]=l.useState(false);
  const input=l.useRef<any>(null);

  async function read(event: any) {
    const file=event.currentTarget.files?.[0];
    event.currentTarget.value="";
    if (!file) return;
    if (file.size>18*1024*1024) {notify("备份文件超过 18 MB，无法在本地安全导入。");return;}
    setBusy(true);
    try {
      setStaged({...V2ProfileBackupImport(await file.text()),filename:file.name});
    } catch(error: any) {
      notify(error instanceof SyntaxError?"无法读取这份 JSON 备份。":error.message);
    } finally {setBusy(false);}
  }
  async function exportBackup() {
    setBusy(true);
    try {
      const backup = view.demo ? await V2ProfileMediaSequence(V2ProfileBackupData) : await api.exportWorkspace?.();
      if (!backup) throw Error("暂时无法导出在线数据。");
      const address=URL.createObjectURL(new Blob([JSON.stringify(backup,null,2)],{type:"application/json"}));
      const link=document.createElement("a");
      link.href=address;
      link.download=(view.demo?"prismagent-backup-":"prismagent-export-")+new Date().toISOString().slice(0,10)+".json";
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(()=>URL.revokeObjectURL(address),1200);
      notify(view.demo?"已生成本地备份":"已导出在线数据");
    } catch(error: any) {notify(error.message||String(error));}
    finally {setBusy(false);}
  }
  async function importBackup() {
    if (!staged||busy) return;
    setBusy(true);
    try {
      await V2ProfileMediaSequence(async()=>{
        const result=await run({type:"profileImport",state:staged.state});
        if (!result) return;
        setStaged(null);
        resetProfileRoute(result.message);
      });
    } catch(error: any) {notify(error.message||String(error));}
    finally {setBusy(false);}
  }
  async function clearData() {
    if (busy) return;
    setBusy(true);
    try {
      if (!view.demo) {
        if (!api.clearOnlineWorkspace) throw Error("暂时无法删除在线数据。");
        await api.clearOnlineWorkspace();
        window.location.reload();
        return;
      }
      await V2ProfileMediaSequence(async()=>{
        const hadBackground=Boolean((await ct()).appearance?.backgroundId);
        const result = await run({type:"profileClear"});
        if (!result) return;
        let message = result.message;
        for (const key of ["prism.expanded","prism.warned"]) sessionStorage.removeItem(key);
        if (globalThis.indexedDB) {
          await V2ProfileClearBackgrounds().catch(()=>{
            if (hadBackground) message = "记录已清除。当前浏览器的背景图片存储需要手动清理。";
          });
        }
        setClear(false);
        resetProfileRoute(message);
      });
    } catch(error: any) {notify(error.message||String(error));}
    finally {setBusy(false);}
  }

  return V2El("section",{className:"v2-profile-data","aria-labelledby":"v2-profile-data-title"},
    V2El("header",{className:"v2-profile-panel-header"},V2El("div",null,V2El("h2",{id:"v2-profile-data-title"},"数据管理"),
      V2El("p",{className:"v2-profile-muted"},view.demo?"档案、决策和设置保存在当前浏览器。这是本地演示，装置间迁移请使用备份文件。":"服务端按当前访客身份保存数据。你可以下载记录或删除整个在线工作区。"))),
    V2El("div",{className:"v2-profile-storage-meter"},
      V2El("div",null,V2El("strong",null,view.state.profiles.length),V2El("span",null,"条长期档案")),
      V2El("div",null,V2El("strong",null,view.state.matters.length),V2El("span",null,"个决策事项")),
      V2El("div",null,V2El("strong",null,(view.state.reflections??[]).length),V2El("span",null,"条反思"))),
    V2El("div",{className:"v2-profile-data-rows"},
      V2El("section",{className:"v2-profile-data-row"},
        V2El("div",null,V2El("h3",null,view.demo?"导出备份":"导出在线数据"),V2El("p",null,view.demo?"下载 JSON 文件，包含长期资料、决策、情景、反思和动效偏好。":"下载当前访客的决策、档案、情景和反思记录（JSON）。")),
        V2El("button",{className:"v2-secondary",disabled:busy,onClick:exportBackup},"导出数据")),
      view.demo&&V2El("section",{className:"v2-profile-data-row"},
        V2El("div",null,V2El("h3",null,"导入备份"),V2El("p",null,"选择本地备份。确认后，备份会替换当前浏览器中的 PrismAgent 数据。")),
        V2El("input",{ref:input,className:"sr-only",tabIndex:-1,type:"file",accept:".json,application/json","aria-label":"选择导入备份",onChange:read}),
        V2El("button",{className:"v2-secondary",disabled:busy,onClick:()=>input.current?.click()},"导入数据")),
      V2El("section",{className:"v2-profile-data-row v2-profile-danger-row"},
        V2El("div",null,V2El("h3",null,clearLabel),V2El("p",null,view.demo?"删除个人档案、决策、实验和个性化设置，恢复到初始演示内容。":"永久删除当前访客的在线记录和个人 API 配置。")),
        V2El("button",{className:"v2-secondary v2-profile-delete",disabled:busy,onClick:()=>setClear(true)},clearLabel))),
    staged&&V2El(ue,{title:"确认导入备份？",close:()=>{if(!busy)setStaged(null);}},
      V2El("div",{className:"v2-profile-confirm-body"},
        V2El("p",null,staged.filename),
        V2El("p",{className:"v2-profile-muted"},staged.state.profiles.length+" 条资料 · "+staged.state.matters.length+" 个决策 · "+staged.state.versions.length+" 条已保存判断"),
        V2El("p",null,"确认后将替换当前浏览器中的 PrismAgent 数据。"),
        V2El("div",{className:"v2-profile-form-actions"},
          V2El("button",{className:"v2-secondary",disabled:busy,onClick:()=>setStaged(null)},"取消"),
          V2El("button",{className:"primary v2-main-button",disabled:busy,onClick:importBackup},"确认导入")))),
    clear&&V2El(ue,{title:view.demo?"确定清除本地数据？":"确定删除全部在线数据？",close:()=>{if(!busy)setClear(false);}},
      V2El("div",{className:"v2-profile-confirm-body"},
        V2El("p",null,view.demo?"此操作将删除本地个人资料、决策与实验记录、反思和设置。":"将永久删除此访客的在线决策、档案、实验、反思及个人 API 密钥，并结束当前访客会话。"),
        V2El("p",{className:"v2-profile-muted"},view.demo?"已导出的备份文件可以重新导入。":"删除后无法通过本站恢复这些记录。"),
        V2El("div",{className:"v2-profile-form-actions"},
          V2El("button",{className:"v2-secondary",disabled:busy,onClick:()=>setClear(false)},"取消"),
          V2El("button",{className:"danger v2-main-button",disabled:busy,onClick:clearData},view.demo?"确认清除":"确认永久删除")))));
}

export function V2ProfileCenter({initialTab="profile"}: any) {
  const {view,appearance,setMotionLevel,api,resumeDraft}=E();
  const [tab,setTab]=l.useState(initialTab==="profile"||initialTab==="assets"?"profile":"data");
  const profileCount=view.state.profiles.length;
  const assetCount=view.state.versions.length;
  return V2El("main",{className:"v2-profile-center",id:"v2-main","aria-labelledby":"v2-profile-title"},
    V2El("header",{className:"v2-profile-head"},
      V2El("div",null,V2El("p",{className:"v2-section-tag"},V2El(V2Glyph,{name:"person",size:18}),"我的空间"),
        V2El("h1",{id:"v2-profile-title"},"个人中心"),
        V2El("p",null,"管理可在决策中复用的个人背景。")),
      V2El("div",{className:"v2-profile-overview","aria-label":"个人中心概览"},
        V2El("span",null,V2El("strong",null,profileCount),"条档案"),
        V2El("span",null,V2El("strong",null,assetCount),"条已保存判断"),
        V2El("small",null,view.demo?"浏览器本地数据":"当前访客的在线数据"))),
    V2El("div",{className:"v2-profile-workspace"},
      V2El("aside",{className:"v2-profile-side"},
        V2El("nav",{"aria-label":"个人中心导航"},V2ProfileTabs.map((item: any)=>
          V2El("button",{key:item.id,className:"v2-profile-tab",type:"button","aria-current":tab===item.id?"page":undefined,
            onClick:()=>setTab(item.id)},V2El(V2Glyph,{name:item.icon,size:18}),V2El("span",null,item.label)))),
        V2El("p",null,view.demo?"数据保存在当前浏览器。你可以导出备份，或随时清除。":"决策记录保存在服务端，可在数据管理中导出。")),
      V2El("div",{className:"v2-profile-panel","data-profile-tab":tab},
        tab==="profile"&&V2El(V2ProfileDirectory,{profiles:view.state.profiles}),
        tab==="data"&&V2El(l.Fragment,null,
          V2El(ModelSettings,{demo:view.demo,used:view.demo?view.state.demoFreeUsed:0,service:api.modelSettings,resumeDraft}),
          V2El(V2MotionPicker,{level:appearance.motionLevel,onChange:setMotionLevel}),
          V2El(V2ProfileData)))));
}

export function V2SavedProfileContext({profiles}: any) {
  if (!profiles?.length) return null;
  return V2El("details",{className:"v2-profile-saved-context"},
    V2El("summary",null,"当时引用的个人背景"),
    V2El("ul",null,profiles.map((profile: any)=>V2El("li",{key:profile.id},V2ProfileCategoryLabel(profile)+" · "+profile.text))));
}

export function V2ProfileLegacyShortcut() {
  const {navigate}=E();
  return V2El("p",{className:"v2-profile-muted"},"长期档案统一在个人中心管理。 ",
    V2El("button",{className:"v2-secondary",onClick:()=>navigate("profile")},"打开个人中心"));
}

export function V2ProfileScrollTarget(element: any) {
  if (!element) return;
  element.classList.add("v2-profile-target-highlight");
  element.setAttribute("tabindex","-1");
  element.scrollIntoView({block:"center",behavior:V2ProfileMotionReduced()?"auto":"smooth"});
  element.focus({preventScroll:true});
  setTimeout(()=>element.classList.remove("v2-profile-target-highlight"),1800);
}

export const V2AssetKinds = [
  {id:"decision",label:"决策记录",icon:"document",empty:"形成判断并存入认知时间机器后，决策记录会显示在这里。"},
  {id:"clue",label:"认知线索",icon:"strata",empty:"在认知勘探中认可、修订、标记或补充的线索会显示在这里。"},
  {id:"variable",label:"重要变量",icon:"flag",empty:"在勘探中选入岔路、评估候选变量，或在实验室设置条件后可在这里找到。"},
  {id:"scenario",label:"实验情景",icon:"fork",empty:"在岔路实验室保存情景或存入时间机器后，可以在这里回看实验。"},
  {id:"reflection",label:"个人反思",icon:"bubble",empty:"关联一项决策，记下后来发生的事、判断变化或值得保留的经验。"},
];

export const v2AssetDate = new Intl.DateTimeFormat("zh-CN",{year:"numeric",month:"short",day:"numeric"});

export function V2AssetTimestamp(value: any) {
  const number=typeof value==="number"?value:Date.parse(value);
  return Number.isFinite(number)&&Number.isFinite(new Date(number).getTime())?number:0;
}

export function V2CollectProfileAssets(state: ClientView['state'],scenarios: ClientView['scenarios'],current?:RuleMatter) {
  const directory=state.matters;
  const matters: RuleMatter[]=directory.filter(isFullMatter);
  if (current && !matters.some(matter=>matter.id===current.id)) matters.push(current);
  const versions=[...(state.versions??[])].sort((a: any,b: any)=>V2AssetTimestamp(b.time)-V2AssetTimestamp(a.time));
  const books=Object.fromEntries(V2AssetKinds.map((kind: any)=>[kind.id,new Map()]));
  const matterById=new Map(directory.map(matter=>[matter.id,matter]));
  const versionById=new Map(versions.map((version: any)=>[version.id,version]));
  const newestVersionByMatter=new Map([...versions].reverse().map((version: any)=>[version.matter,version]));
  function put(kind: any,key: any,asset: any) {
    if (!books[kind].has(key)) books[kind].set(key,{...asset,kind,key});
  }
  function scenario(pin: any,index: any,matter: any,context: any,{archive=false,version}: any={}) {
    const time=V2AssetTimestamp(pin.time)||V2AssetTimestamp(version?.time);
    put("scenario",matter+"/"+pin.id,{
      id:pin.id,matter,version:version?.id,archived:archive,title:pin.name||"已固定情景 "+(index+1),
      context:pin.topic||context,time,
      status:archive?"时间机器存档":version?"历史快照":"实验室保存",
      summary:(pin.variables??pin.conditions??[]).map((variable: any)=>variable.label).filter(Boolean).join("、"),
      sortAt:time,
    });
  }

  for (const version of versions) {
    const time=V2AssetTimestamp(version.time);
    put("decision",version.id,{
      id:version.id,matter:version.matter,title:version.topic,summary:version.stance,time,sortAt:time,
      status:version.matter==="sample-history"?"演示记录":"已保存判断",
      context:version.number?"版本 "+version.number:"",
      searchable:[...(version.reasons??[]),...(version.conditions??[])].map((item: any)=>item.text).join(" "),
    });
  }

  for (const matter of matters) {
    const {id,topic}=matter;
    const sortAt=V2AssetTimestamp(matter.updated);
    const clues=(matter.clues??[]).filter((clue: any)=>!F(clue)&&clue.status!=="不相关");
    const annotations: Record<string, GeoAnnotation>=matter.geoV2?.annotations??{};
    const preset=scenarios?.[matter.scenario];
    const variables=preset?V2LabVariables(matter,preset):[...(matter.conditions??[]),...(matter.labV2?.custom??[])];
    const values=preset?V2LabValues(matter,variables):matter.values??{};
    const variablesById=new Map(variables.map((variable: any)=>[variable.id,variable]));

    for (const clue of clues) {
      const layer=xe(clue);
      const entry=annotations[layer+":"+clue.id];
      const notes=entry?.notes??[];
      if (entry?.status||notes.length||["已认可","已改"].includes(clue.status)) {
        const related=layer==null?clues.find((candidate: any)=>xe(candidate)!=null&&
          ((clue.links??[]).includes(candidate.id)||(candidate.links??[]).includes(clue.id)||
            (clue.materials??[]).some((material: any)=>(candidate.materials??[]).some((other: any)=>other.id===material.id)))):null;
        put("clue",id+"/"+clue.id,{
          id:clue.id,matter:id,layer:layer??(related?xe(related):3),targetId:related?.id??clue.id,
          context:topic,title:clue.text,status:entry?.status||(clue.status==="已改"?"已修订":clue.status),sortAt,
          summary:notes.at(-1)??"",searchable:notes.join(" "),
        });
      }
      if ((clue.picked&&["可能原因","可能没想到"].includes(clue.kind)) || layer===4&&(entry?.impact||entry?.control)) {
        const variableId=clue.condition??clue.id;
        if (variablesById.has(variableId)) continue;
        const ratings=[entry?.impact?v2VariableRatings.impact[1][entry.impact]:null,entry?.control?v2VariableRatings.control[1][entry.control]:null];
        put("variable",id+"/"+variableId,{
          id:variableId,matter:id,layer,targetId:clue.id,context:topic,title:clue.text,sortAt,
          status:clue.picked?"已选入岔路":"已评估",summary:ratings.filter(Boolean).join(" · "),
        });
      }
    }

    for (const item of I(clues)) {
      const entry=annotations["1:"+item.id];
      const isSample=/^(research|career)-m\d+$/.test(item.id)||item.author?.startsWith("样例：");
      if (isSample&&!entry?.status&&!entry?.notes?.length) continue;
      put("clue",id+"/"+item.id,{
        id:item.id,matter:id,layer:1,targetId:item.id,context:topic,title:item.source||"证据材料",sortAt,
        status:entry?.status??(isSample?"示例材料":"由你补充"),summary:entry?.notes?.at(-1)??item.supports??"",
        searchable:[item.source,item.supports,item.limit,item.quote,...(entry?.notes??[])].filter(Boolean).join(" "),
      });
    }

    for (const [key,note] of Object.entries(annotations)) {
      const match=/^([0-4]):layer$/.exec(key);
      if (!match||!note?.status&&!note?.notes?.length) continue;
      const layer=Number(match[1]);
      put("clue",id+"/"+key,{
        id:key,matter:id,layer,targetId:"layer",context:topic,title:ye[layer].name+"层笔记",sortAt,
        status:note.status||"已补充",summary:note.notes?.at(-1)??"",searchable:note.notes?.join(" ")??"",
      });
    }

    for (const variable of variables) {
      const value=values[variable.id];
      if (!variable.custom&&variable.kind==="number"&&(value==null||variable.locked)) continue;
      put("variable",id+"/"+variable.id,{
        id:variable.id,matter:id,layer:null,context:topic,title:variable.label,sortAt,
        status:variable.custom?"自定义变量":variable.verified!=null?"已核实":"实验室条件",
        summary:variable.kind?V2LabVariableText(variable,value):variable.values?.[value]??"",
        searchable:variable.hint??"",
      });
    }
  }

  (state.experiments??[]).forEach((pin: any,index: any)=>scenario(pin,index,pin.matter,pin.topic,{archive:true}));
  for (const matter of matters) {
    (matter.pins??[]).forEach((pin: any,index: any)=>scenario(pin,index,matter.id,matter.topic));
  }
  for (const version of versions) {
    const time=V2AssetTimestamp(version.time);
    for (const clue of version.clues??[]) {
      put("clue",version.matter+"/"+clue.id,{
        id:clue.id,matter:version.matter,version:version.id,layer:null,context:version.topic,title:clue.text,
        time,sortAt:time,status:"历史快照",
      });
    }
    for (const condition of version.conditions??[]) {
      if (!condition.text) continue;
      put("variable",version.matter+"/"+condition.id,{
        id:condition.id,matter:version.matter,version:version.id,layer:null,context:version.topic,title:condition.text,
        time,sortAt:time,status:"判断条件",
      });
    }
    (version.pins??[]).forEach((pin: any,index: any)=>scenario(pin,index,version.matter,version.topic,{version}));
  }

  for (const reflection of state.reflections??[]) {
    const target=versionById.get(reflection.version)??matterById.get(reflection.matter)??newestVersionByMatter.get(reflection.matter);
    const context=reflection.topic??target?.topic??"已移除的决策";
    const time=V2AssetTimestamp(reflection.updated)||V2AssetTimestamp(reflection.created);
    put("reflection",reflection.id,{
      ...reflection,title:context,summary:reflection.text,context:target?.number?"关联版本 "+target.number:"",
      time,sortAt:time,reflection,searchable:context,
    });
  }
  return Object.values(books).flatMap((book: any)=>[...book.values()]);
}

export function V2AssetReflectionEditor({entry,choices,onClose,onSave}: any) {
  const editor=l.useRef<any>(null);
  const [target,setTarget]=l.useState(entry?.version?"version:"+entry.version:entry?.matter?"matter:"+entry.matter:"");
  const [text,setText]=l.useState(entry?.text??"");
  const [saving,setSaving]=l.useState(false);
  const [failed,setFailed]=l.useState(false);
  const matching=choices.find((choice: any)=>choice.id===target);
  const staleTarget=Boolean(target&&!matching);
  l.useEffect(()=>{editor.current?.focus();},[]);
  async function save(event: any) {
    event.preventDefault();
    if (saving||!target||!text.trim()) return;
    setSaving(true);
    setFailed(false);
    try {
      const payload=matching?{matter:matching.matter,version:matching.version,topic:matching.topic}:
        {matter:entry.matter,version:entry.version,topic:entry.topic};
      if (await onSave({id:entry?.id,...payload,text:text.trim()},entry?.revision)) onClose(true);
      else setFailed(true);
    } catch { setFailed(true); }
    finally { setSaving(false); }
  }

  return V2El("form",{className:"v2-asset-reflection-form",onSubmit:save},
    V2El("div",{className:"v2-asset-reflection-head"},
      V2El("h3",null,entry?"编辑反思":"追加反思"),
      V2El("button",{className:"v2-plain",disabled:saving,type:"button",onClick:()=>onClose(false)},"取消")),
    V2El("label",null,"关联判断版本",V2El("select",{ref:entry?null:editor,value:target,required:true,disabled:saving||Boolean(entry),onChange:(event: any)=>setTarget(event.target.value)},
      V2El("option",{value:""},"选择一个已保存版本"),
      staleTarget&&V2El("option",{value:target},entry?.topic||"原关联决策已移除"),
      choices.map((choice: any)=>V2El("option",{value:choice.id,key:choice.id},choice.label)))),
    V2El("label",null,"反思内容",V2El("textarea",{ref:entry?editor:null,value:text,rows:4,maxLength:6000,required:true,disabled:saving,
      placeholder:"什么发生了变化？下次遇到类似决定时，有哪件事值得先核实？",
      onChange:(event: any)=>setText(event.target.value)})),
    V2El("div",{className:"v2-asset-reflection-actions"},
      failed&&V2El("p",{role:"alert"},"反思未保存，请检查关联决策后重试。"),
      V2El("button",{className:"primary v2-main-button",type:"submit",disabled:saving||!target||!text.trim()},saving?"保存中":"保存反思")));
}

export function V2ProfileAssets({state,openAsset,onSaveReflection,onDeleteReflection}: any) {
  const {view,m}=E();
  const [kind,setKind]=l.useState("all");
  const [query,setQuery]=l.useState("");
  const [editor,setEditor]=l.useState<any>(null);
  const [openReflection,setOpenReflection]=l.useState<any>(null);
  const [removing,setRemoving]=l.useState<any>(null);
  const [deleting,setDeleting]=l.useState(false);
  const [deleteFailed,setDeleteFailed]=l.useState(false);
  const reflectionStart=l.useRef<any>(null);
  const searchInput=l.useRef<any>(null);
  const headingId=l.useId();
  const all=l.useMemo(()=>V2CollectProfileAssets(state,view.scenarios,m),[state,view.scenarios,m]);
  const assetKinds=V2AssetKinds.filter(item=>item.id!=="scenario");
  const sorted=all.filter(asset=>asset.kind!=="scenario").sort((a: any,b: any)=>(b.sortAt??0)-(a.sortAt??0));
  const words=query.trim().normalize("NFKC").toLocaleLowerCase("zh-CN").split(/\s+/).filter(Boolean);
  const matching=sorted.filter((asset: any)=>{
    if(kind!=="all"&&asset.kind!==kind) return false;
    const text=[asset.title,asset.context,asset.status,asset.summary,asset.searchable].filter(Boolean).join(" ").normalize("NFKC").toLocaleLowerCase("zh-CN");
    return words.every((word: any)=>text.includes(word));
  });
  const choices=(state.versions??[]).map((version: any)=>({
      id:"version:"+version.id,matter:version.matter,version:version.id,topic:version.topic,
      label:version.topic+(version.number?" · 版本 "+version.number:""),
    }));
  const active=assetKinds.find((item: any)=>item.id===kind);
  const visibleGroups=(active?[active]:assetKinds).map((group: any)=>({ ...group,items:matching.filter((item: any)=>item.kind===group.id) }));
  function beginReflection(entry: any=null) {
    setKind("reflection");
    setQuery("");
    setOpenReflection(entry?.id??null);
    setEditor({entry});
  }
  function closeEditor() {
    setEditor(null);
    window.requestAnimationFrame(()=>reflectionStart.current?.focus({preventScroll:true}));
  }
  async function confirmDelete() {
    if(deleting||!removing) return;
    setDeleting(true);
    setDeleteFailed(false);
    try {
      if (await onDeleteReflection(removing.id)) {
        setRemoving(null);
        setOpenReflection(null);
      } else setDeleteFailed(true);
    } catch { setDeleteFailed(true); }
    finally { setDeleting(false); }
  }
  return V2El("section",{className:"v2-assets","aria-labelledby":headingId},
    V2El("header",{className:"v2-assets-header"},
      V2El("div",null,V2El("h2",{id:headingId},"我的认知资产"),
        V2El("p",null,"查找你在决策和勘探中留下的记录。")),
      V2El("button",{className:"primary v2-main-button",ref:reflectionStart,onClick:()=>beginReflection(),disabled:!choices.length},
        V2El(V2Glyph,{name:"plus",size:16}),"追加反思")),
    V2El("div",{className:"v2-assets-toolbar"},
      V2El("div",{className:"v2-assets-search"},
        V2El("svg",{width:18,height:18,viewBox:"0 0 24 24",fill:"none",stroke:"currentColor",strokeWidth:1.7,strokeLinecap:"round","aria-hidden":true},
          V2El("circle",{cx:10.5,cy:10.5,r:5.75}),V2El("path",{d:"m15 15 4.5 4.5"})),
        V2El("input",{ref:searchInput,type:"search",value:query,"aria-label":"搜索认知资产",placeholder:"搜索事项、线索或变量",
          onChange:(event: any)=>setQuery(event.target.value)}),
        query&&V2El("button",{type:"button",className:"v2-plain",onClick:()=>{setQuery("");searchInput.current?.focus();}},"清除搜索")),
      V2El("div",{className:"v2-assets-filters",role:"group","aria-label":"按资产类别筛选"},
        [{id:"all",label:"全部"},...assetKinds].map((group: any)=>V2El("button",{
          key:group.id,type:"button","aria-pressed":group.id===kind,onClick:()=>setKind(group.id)
        },group.label)))),
    editor&&V2El(V2AssetReflectionEditor,{key:editor.entry?.id??"new",entry:editor.entry,choices,onClose:closeEditor,onSave:onSaveReflection}),
    V2El("p",{className:"v2-assets-count",role:"status"},matching.length+" 项"+(words.length?"匹配结果":"资产")),
    matching.length
      ? visibleGroups.filter((group: any)=>group.items.length>0).map((group: any)=>V2El("div",{key:group.id,className:"v2-assets-group"},
        V2El("h3",null,V2El(V2Glyph,{name:group.icon,size:17}),group.label,V2El("span",null,group.items.length)),
        V2El("div",{className:"v2-assets-list"},group.items.map((asset: any)=>{
          const reflection=asset.reflection;
          const expanded=Boolean(reflection&&openReflection===asset.id);
          return V2El("article",{key:asset.key,className:"v2-asset-row","data-kind":asset.kind,"data-asset-id":asset.id},
            V2El("div",{className:"v2-asset-copy"},
              (asset.context||asset.status)&&V2El("p",{className:"v2-asset-meta"},
                asset.context&&V2El("span",null,asset.context),
                asset.status&&V2El("span",{className:"v2-asset-status"},asset.status)),
              V2El("h4",null,asset.title),
              asset.summary&&V2El("p",{className:"v2-asset-summary","data-expanded":expanded},asset.summary),
              Boolean(asset.time)&&V2El("time",{dateTime:new Date(asset.time).toISOString()},v2AssetDate.format(asset.time))),
            V2El("div",{className:"v2-asset-actions"},
              reflection
                ? V2El(l.Fragment,null,
                  V2El("button",{className:"v2-secondary",type:"button","aria-expanded":expanded,onClick:()=>setOpenReflection(expanded?null:asset.id)},expanded?"收起反思":"查看反思"),
                  V2El("button",{className:"v2-plain",type:"button",onClick:()=>beginReflection(reflection)},"编辑"),
                  V2El("button",{className:"v2-plain",type:"button",onClick:()=>{setDeleteFailed(false);setRemoving(reflection);}},"删除"))
                : V2El("button",{className:"v2-secondary",type:"button",onClick:()=>openAsset({
                  kind:asset.kind,id:asset.id,matter:asset.matter,layer:asset.layer,archived:asset.archived,
                  version:asset.version,historical:Boolean(asset.version),targetId:asset.targetId,
                })},"查看详情")));
        }))))
      : V2El("div",{className:"v2-assets-empty"},
        V2El(V2Glyph,{name:active?.icon??"strata",size:25}),
        V2El("h3",null,words.length?"没有匹配的资产":active?"还没有"+active.label:"还没有认知资产"),
        V2El("p",null,words.length?"试试决策主题、线索或其他关键字。":active?.empty??"保存判断或勘探线索后，可以在这里回看。")),
    removing&&V2El(ue,{title:"删除这条反思？",close:()=>{if(!deleting)setRemoving(null);}},
      V2El("p",null,"删除后，这条反思将从本机记录中移除。"),
      deleteFailed&&V2El("p",{role:"alert"},"删除未完成，请重试。"),
      V2El("div",{className:"v2-asset-reflection-actions"},
        V2El("button",{className:"v2-secondary",type:"button",disabled:deleting,onClick:()=>setRemoving(null)},"取消"),
        V2El("button",{className:"primary v2-main-button",type:"button",disabled:deleting,onClick:confirmDelete},"确认删除"))));
}

export function V2ProfileMotionReduced() {
  return document.documentElement.dataset.v2Motion==="off" || matchMedia("(prefers-reduced-motion: reduce)").matches;
}

export function V2ProfileAppearance({settings}: any) {
  const {preset,motionLevel}=settings;
  l.useLayoutEffect(()=>{
    const root=document.documentElement;
    root.dataset.v2Theme=preset;
    root.dataset.v2Motion=motionLevel==="simple"?"off":motionLevel;
    return ()=>{delete root.dataset.v2Theme;delete root.dataset.v2Motion;};
  },[preset,motionLevel]);
  return null;
}

function V2MotionPicker({level,onChange}: {
  level: string
  onChange: (level: "full" | "soft" | "simple") => void
}) {
  const options=[["full","沉浸模式"],["soft","柔和模式"],["simple","简洁模式"]] as const;
  const hint={full:"完整的入场、呼吸和背景视差动效。",soft:"保留入场和加载反馈，停掉呼吸闪动，背景视差减弱。",simple:"关闭全部动效，页面切换与文字立即呈现。"}[level as "full"|"soft"|"simple"];
  return <fieldset className="prism-settings-motion">
    <legend>动效强度</legend>
    <div className="motion-options">
      {options.map(([id,label])=>
        <label key={id}><input type="radio" name="prism-motion" checked={level===id}
          onChange={()=>onChange(id)} /><span>{label}</span></label>)}
    </div>
    <p className="motion-hint" role="status">{hint}</p>
  </fieldset>;
}
