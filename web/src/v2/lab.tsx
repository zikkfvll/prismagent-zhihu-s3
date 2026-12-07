import { ConditionLedger, LedgerCompareTable, LedgerReasonEdit, RouteLedger, TopicBasisBanner, duplicateScenarioNotice } from '../ui/ledger'
/**
 * 认知岔路实验室界面。
 * 来源：队友 v2 修改版（docx/prd/椰椰稿/prismagent-v2(1).html）中直接写入打包文件的代码，2026-11-26 迁入源码。
 * 仍是 createElement 写法、未加类型；后续逐步改成 TSX。
 */
import * as l from 'react'
import type { LabVariableSpec } from '../domain/types'
import { useExperimentRecords } from '../api/competition'
import { Config as Ne } from '../features/Lab'
import { Dialog as LabDialog } from '../ui/Dialog'
import { useV2Session as E } from '../ui/context'
import { G as M } from '../ui/glyphs'
import { useMedia } from '../ui/useMedia'
import { V2ProfileReferences, V2ProfileScrollTarget } from './center'
import { V2LabConditionLimit, V2LabFillValues, V2LabPlans, V2LabScenarioName, V2LabStateLabels, V2LabVariableText, V2LabVariables } from './labState'
import { V2LabRoad } from './road'
import { PdfLabRoad } from './pdfRoad'
import { LabReading, LabLiveResults, UnassociatedReasons } from './LabReading'
import { V2El } from './workspace'

export const v2LabControlsEl = l.createElement;
export const v2LabVariableTypes = [
  ["number", "连续数值"],
  ["binary", "两值条件"],
  ["select", "多种情景"],
  ["constraint", "现实限制"],
];

export function V2LabControlIcon({name, size = 17}: any) {
  return v2LabControlsEl(M, {name:name === "down" ? "up" : name,size,style:name === "down" ? {transform:"rotate(180deg)"} : undefined});
}

export function V2LabSteppedValue(value: any, min: any, max: any, step: any) {
  const upper = Math.floor((max - min) / step + 1e-9);
  const units = Math.max(0, Math.min(upper, Math.round((value - min) / step)));
  return Number((min + units * step).toPrecision(14));
}

export function V2LabNumberControl({variable, value, onChange, descriptionId}: any) {
  const [draft, setDraft] = l.useState<any>(null);
  const {id, label, min, max, step = 1, unit = "", locked} = variable;
  const percent = value == null ? 0 : Math.max(0, Math.min(100, 100 * (value - min) / (max - min || 1)));
  const shown = draft ?? value ?? "";
  const current = value == null ? "未填写" : String(value) + (unit ? " " + unit : "");
  function updateNumber(event: any) {
    const input = event.currentTarget;
    setDraft(input.value);
    if (input.validity.badInput) return;
    if (input.value === "") onChange(id, null);
    else if (Number.isFinite(input.valueAsNumber) && !input.validity.stepMismatch && input.valueAsNumber >= min && input.valueAsNumber <= max) {
      onChange(id, input.valueAsNumber);
    }
  }
  function finishNumber(event: any) {
    const input = event.currentTarget;
    if (Number.isFinite(input.valueAsNumber) && input.valueAsNumber !== value) {
      onChange(id, V2LabSteppedValue(input.valueAsNumber,min,max,step));
    }
    setDraft(null);
  }
  return v2LabControlsEl("div", {className:"v2-lab-number"},
    v2LabControlsEl("div", {className:"v2-lab-slider"},
      v2LabControlsEl("input", {
        type:"range", min, max, step, disabled:locked, value:value ?? min,
        "aria-label":label + " 滑块", "aria-valuetext":current, "aria-describedby":descriptionId,
        "data-unset":value == null, style:{"--v2-lab-fill":percent + "%"},
        onChange:(event: any)=>onChange(id, event.currentTarget.valueAsNumber),
        onPointerUp:(event: any)=>{if (value == null) onChange(id, event.currentTarget.valueAsNumber);},
        onKeyDown:(event: any)=>{if (value == null && ["Home","ArrowLeft","ArrowDown"].includes(event.key)) onChange(id, min);}
      }),
      v2LabControlsEl("span", {className:"v2-lab-range-edge","aria-hidden":true},
        v2LabControlsEl("span", null, min), v2LabControlsEl("span", null, max))
    ),
    v2LabControlsEl("label", {className:"v2-lab-exact"},
      v2LabControlsEl("input", {
        type:"number", disabled:locked, min, max, step, value:shown, placeholder:"—", inputMode:"decimal",
        "aria-label":label + " 数值", "aria-describedby":descriptionId, onChange:updateNumber, onBlur:finishNumber,
        onKeyDown:(event: any)=>{if (event.key === "Enter") event.currentTarget.blur();}
      }),
      unit ? v2LabControlsEl("span", null, unit) : null
    )
  );
}

export function V2LabConstraintControl({variable, value, onChange, descriptionId}: any) {
  const [editing, setEditing] = l.useState(false);
  const previous = l.useRef("");
  const input = l.useRef<any>(null);
  const chip = l.useRef<any>(null);
  const restoreFocus = l.useRef(false);
  l.useLayoutEffect(()=>{
    if (editing) input.current?.focus();
    else if (restoreFocus.current) chip.current?.focus();
  },[editing]);
  function edit() {
    previous.current = value ?? "";
    restoreFocus.current = true;
    setEditing(true);
  }
  function close(cancelled: any) {
    if (cancelled && previous.current !== value) onChange(variable.id, previous.current);
    setEditing(false);
  }
  if (!editing) {
    return v2LabControlsEl("button", {
      type:"button", className:"v2-lab-constraint-chip", ref:chip, onClick:edit, disabled:variable.locked,
      "aria-label":"编辑" + variable.label, "aria-describedby":descriptionId
    }, v2LabControlsEl(V2LabControlIcon, {name:"pen",size:14}),
    v2LabControlsEl("span", null, value?.trim() ? value : "填写现实限制"));
  }
  return v2LabControlsEl("div", {className:"v2-lab-constraint-entry"},
    v2LabControlsEl("input", {
      ref:input, value:value ?? "", "aria-label":variable.label + " 条件内容", "aria-describedby":descriptionId, placeholder:"写下实际限制",
      onChange:(event: any)=>onChange(variable.id,event.currentTarget.value),
      onKeyDown:(event: any)=>{
        if (event.nativeEvent?.isComposing || event.keyCode === 229) return;
        if (event.key === "Enter" || event.key === "Escape") {
          event.preventDefault();
          close(event.key === "Escape");
        }
      }
    }),
    v2LabControlsEl("button", {type:"button", onClick:()=>close(false)}, "完成")
  );
}

export function V2LabVariableRow({variable, value, onChange, onRemove}: any) {
  const [removing, setRemoving] = l.useState(false);
  const [busy, setBusy] = l.useState(false);
  const removedButton = l.useRef<any>(null);
  const idPrefix = l.useId();
  const {id,label,kind,hint,options = [],locked,verified,custom} = variable;
  const descriptionId = hint ? idPrefix : undefined;
  const checked = verified !== null && verified !== undefined && verified !== false;
  const status = checked ? "已核实" : locked ? "固定条件" : value == null || (kind === "constraint" && !value.trim()) ? "未设定" : "";
  const configLabel = v2LabVariableTypes.find(([type]: any)=>type === kind)?.[1];

  let control;
  if (kind === "number") control = v2LabControlsEl(V2LabNumberControl, {variable,value,onChange,descriptionId});
  if (kind === "binary") control = v2LabControlsEl("div", {
    className:"v2-lab-segment", role:"group", "aria-label":label, "aria-describedby":descriptionId
  }, options.map((option: any,index: any)=>v2LabControlsEl("button", {
    key:index,type:"button", disabled:locked, "aria-pressed":value === index,
    onClick:()=>onChange(id,index)
  },option)));
  if (kind === "select") control = v2LabControlsEl("select", {
    className:"v2-lab-scenario-select", disabled:locked, value:value ?? "",
    "aria-label":label, "aria-describedby":descriptionId,
    onChange:(event: any)=>onChange(id,event.currentTarget.value === "" ? null : Number(event.currentTarget.value))
  },v2LabControlsEl("option",{value:""},"选择情景"),
  options.map((option: any,index: any)=>v2LabControlsEl("option",{key:index,value:index},option)));
  if (kind === "constraint") control = v2LabControlsEl(V2LabConstraintControl, {variable,value,onChange,descriptionId});

  async function remove() {
    setBusy(true);
    try {
      const result = await onRemove(id);
      if (result) setRemoving(false);
    } finally { setBusy(false); }
  }
  return v2LabControlsEl("section", {className:"v2-lab-variable","data-variable-id":id,"aria-label":label || configLabel},
    v2LabControlsEl("div", {className:"v2-lab-variable-head"},
      v2LabControlsEl("h3", null, label),
      status ? v2LabControlsEl("span", {className:"v2-lab-variable-state", "data-state":checked ? "verified" : locked ? "locked" : "empty"}, status) : null,
      custom && onRemove ? v2LabControlsEl("button", {
        type:"button", ref:removedButton, className:"v2-lab-remove-variable", hidden:removing,
        "aria-label":"移除" + label, title:"移除变量", onClick:()=>setRemoving(true)
      },v2LabControlsEl(V2LabControlIcon,{name:"x",size:14})) : null
    ),
    control,
    hint ? v2LabControlsEl("p", {id:descriptionId,className:"v2-lab-variable-hint"}, hint) : null,
    removing ? v2LabControlsEl("div", {className:"v2-lab-remove-confirm"},
      v2LabControlsEl("span", null, "从当前实验移除？"),
      v2LabControlsEl("button", {type:"button", disabled:busy, onClick:remove}, "确认移除"),
      v2LabControlsEl("button", {type:"button", disabled:busy, onClick:()=>{setRemoving(false);requestAnimationFrame(()=>removedButton.current?.focus());}}, "取消")
    ) : null
  );
}

export function V2LabVariableEditor({routes, onClose, onAdd}: any) {
  const [draft, setDraft] = l.useState<any>({
    kind:"number", label:"", hint:"", min:"0", max:"10", step:"1", unit:"", initial:"",
    yes:"成立", no:"不成立", choices:"", operator:"min", target:"", routeIds:[],
  });
  const [busy, setBusy] = l.useState(false);
  const [error, setError] = l.useState("");
  const {kind,label,hint,min,max,step,unit,initial,yes,no,choices,operator,target,routeIds} = draft;
  const options = (kind === "binary" ? [yes,no] : choices.split("\n").filter((line: any)=>line.trim())).map((option: any)=>option.trim());
  const linked = routeIds.length > 0;
  const patch = (event: any)=>{const {name,value}=event.currentTarget; setDraft((current: any)=>({...current,[name]:value}));};
  function field(name: any, text: any, props: any = {}) {
    return v2LabControlsEl("label", {key:name}, text, v2LabControlsEl("input", {
      type:"text", name, value:draft[name], onChange:patch, "aria-label":text, ...props
    }));
  }
  function selectValue(name: any, text: any, placeholder: any) {
    return v2LabControlsEl("label", null, text,
      v2LabControlsEl("select", {name,value:draft[name],onChange:patch,"aria-label":text},
        v2LabControlsEl("option",{value:""},placeholder),
        options.map((option: any,index: any)=>option ? v2LabControlsEl("option",{key:index,value:index},option) : null)
      )
    );
  }
  function toggleRoute(id: any) {
    setDraft((current: any)=>({...current,routeIds:current.routeIds.includes(id)
      ? current.routeIds.filter((routeId: any)=>routeId !== id) : [...current.routeIds,id]}));
  }
  async function submit(event: any) {
    event.preventDefault();
    if (busy) return;
    if (!label.trim()) {setError("请填写变量名称。"); return;}
    const spec: LabVariableSpec = {label:label.trim(),kind,hint:hint.trim(),initial:null};
    if (kind === "number") {
      const numericMin=Number(min), numericMax=Number(max), numericStep=Number(step);
      if (!min.trim() || !max.trim() || !step.trim() || ![numericMin,numericMax,numericStep].every(Number.isFinite) ||
          numericMax <= numericMin || numericStep <= 0 || numericStep > numericMax - numericMin) {
        setError("请设置有效的范围和步长，最大值须大于最小值。"); return;
      }
      const initialValue = initial === "" ? null : Number(initial);
      if (initialValue !== null && (!Number.isFinite(initialValue) || initialValue < numericMin || initialValue > numericMax)) {
        setError("初始值需要位于取值范围内。"); return;
      }
      const starting = initialValue === null ? null : V2LabSteppedValue(initialValue,numericMin,numericMax,numericStep);
      Object.assign(spec,{min:numericMin,max:numericMax,step:numericStep,unit:unit.trim(),initial:starting});
      if (linked) {
        const threshold = Number(target);
        if (!target.trim() || !Number.isFinite(threshold) || threshold < numericMin || threshold > numericMax) {
          setError("请填写取值范围内的判断阈值。"); return;
        }
        spec.rule = {routeIds,operator,target:threshold};
      }
    } else if (kind === "binary" || kind === "select") {
      if (options.length < 2 || options.some((option: any)=>!option) || new Set(options).size !== options.length) {
        setError("请填写至少两个不同的选项。"); return;
      }
      const initialIndex = Number(initial);
      const targetIndex = Number(target);
      spec.options = options;
      if (initial !== "" && Number.isInteger(initialIndex) && initialIndex >= 0 && initialIndex < options.length) spec.initial=initialIndex;
      if (linked) {
        if (target === "" || !Number.isInteger(targetIndex) || targetIndex < 0 || targetIndex >= options.length) {
          setError("请选择关联方案所需的选项。"); return;
        }
        spec.rule = {routeIds,operator:"equals",target:targetIndex};
      }
    } else {
      spec.initial = initial.trim();
      if (linked) spec.rule = {routeIds,operator:"confirmed"};
    }
    setBusy(true);
    setError("");
    try {
      const result = await onAdd(spec);
      if (result) onClose();
      else setError("暂时无法添加变量，请检查当前条件后重试。");
    } catch (failure: any) {
      setError(failure instanceof Error ? failure.message : "保存失败，请重试。");
    } finally { setBusy(false); }
  }
  return v2LabControlsEl(LabDialog, {title:"添加变量",close:onClose},
    v2LabControlsEl("form", {className:"v2-lab-variable-editor",noValidate:true,onSubmit:submit},
      v2LabControlsEl("div", {className:"v2-lab-editor-primary"},
        field("label","变量名称",{autoFocus:true,placeholder:"例如，最多可投入的时间"}),
        v2LabControlsEl("label", null, "变量类型", v2LabControlsEl("select", {
          name:"kind",value:kind,"aria-label":"变量类型",onChange:(event: any)=>{
            const value=event.currentTarget.value;
            setDraft((current: any)=>({...current,kind:value,initial:"",target:""}));
            setError("");
          }
        },v2LabVariableTypes.map(([type,name]: any)=>v2LabControlsEl("option",{key:type,value:type},name))))
      ),
      kind === "number" ? v2LabControlsEl("div",{className:"v2-lab-editor-number"},
        field("min","最小值",{type:"number",step:"any"}), field("max","最大值",{type:"number",step:"any"}),
        field("step","步长",{type:"number",step:"any"}), field("unit","单位",{placeholder:"例如，小时"}),
        field("initial","初始值",{type:"number",step:"any",placeholder:"可留空"})
      ) : null,
      kind === "binary" ? v2LabControlsEl("div", {className:"v2-lab-editor-primary"},
        field("yes","选项一"),field("no","选项二")
      ) : null,
      kind === "select" ? v2LabControlsEl("label", null, "选项（每行一个）",
        v2LabControlsEl("textarea",{name:"choices",value:choices,onChange:patch,rows:3,placeholder:"例如，远程工作\n混合办公\n到岗办公"})
      ) : null,
      (kind === "binary" || kind === "select") ? selectValue("initial","初始值","未设定") : null,
      kind === "constraint" ? field("initial","初始值",{placeholder:"例如，只能在周末安排访谈"}) : null,
      v2LabControlsEl("label",null,"条件说明",v2LabControlsEl("textarea",{
        name:"hint",value:hint,onChange:patch,rows:2,"aria-label":"条件说明",placeholder:"它代表什么，或为什么可能影响方案？"
      })),
      routes.length ? v2LabControlsEl("fieldset", {className:"v2-lab-rule-fieldset"},
        v2LabControlsEl("legend",null,"关联方案"),
        v2LabControlsEl("div", {className:"v2-lab-rule-routes"},
          routes.map((route: any)=>v2LabControlsEl("label",{key:route.id},
            v2LabControlsEl("input",{type:"checkbox",checked:routeIds.includes(route.id),onChange:()=>toggleRoute(route.id)}),route.text))
        ),
        !linked ? v2LabControlsEl("p",null,"选中需要此条件的方案，设置道路节点的判断依据。") : null,
        linked && kind === "number" ? v2LabControlsEl("div",{className:"v2-lab-editor-primary"},
          v2LabControlsEl("label",null,"判断方式",v2LabControlsEl("select",{name:"operator",value:operator,onChange:patch,"aria-label":"判断方式"},
            v2LabControlsEl("option",{value:"min"},"大于或等于"),v2LabControlsEl("option",{value:"max"},"小于或等于")
          )),
          field("target","阈值",{type:"number",step:"any"})
        ) : null,
        linked && (kind === "binary" || kind === "select") ? selectValue("target","方案所需选项","选择成立时的取值") : null,
        linked && kind === "constraint" ? v2LabControlsEl("p",null,"填写内容后，道路会显示新增限制。它的实际影响需要核实。") : null
      ) : null,
      error ? v2LabControlsEl("p",{className:"v2-lab-editor-error",role:"alert"},error) : null,
      v2LabControlsEl("footer",{className:"v2-lab-editor-actions"},
        v2LabControlsEl("button",{type:"button",className:"v2-secondary",onClick:onClose,disabled:busy},"取消"),
        v2LabControlsEl("button",{type:"submit",className:"primary v2-main-button",disabled:busy},"添加到实验")
      )
    )
  );
}

export function V2LabControls({
  variables = [], values = {}, routes = [], onChange, onAdd, onRemove, onReset, onSave, onEditSetup, ready = true, profileItems = [], initialExpanded = false
}: any) {
  const [expanded, setExpanded] = l.useState(initialExpanded);
  l.useEffect(()=>{if(initialExpanded)setExpanded(true);},[initialExpanded]);
  const [adding, setAdding] = l.useState(false);
  const listId = l.useId();
  const headingId = l.useId();
  const firstCount = 4;
  const hidden = Math.max(0, variables.length - firstCount);
  function change(id: any,value: any) {
    if (!Object.is(values[id],value)) onChange(id,value);
  }
  async function add(spec: any) {
    const result=await onAdd(spec);
    if (result) setExpanded(true);
    return result;
  }
  return v2LabControlsEl("aside",{className:"v2-lab-controls","aria-labelledby":headingId},
    v2LabControlsEl("header",{className:"v2-lab-controls-header"},
      v2LabControlsEl("div",{className:"v2-lab-controls-title"},
        v2LabControlsEl(V2LabControlIcon,{name:"sliders",size:19}),
        v2LabControlsEl("h2",{id:headingId},"变量控制台")
      ),
      ready && onAdd ? v2LabControlsEl("button",{type:"button",className:"v2-lab-console-add",onClick:()=>setAdding(true)},
        v2LabControlsEl(V2LabControlIcon,{name:"plus",size:15}),"添加变量") : null
    ),
    ready
      ? v2LabControlsEl(l.Fragment,null,
        v2LabControlsEl("div",{className:"v2-lab-controls-list",id:listId},
          variables.slice(0,expanded ? variables.length : firstCount).map((variable: any)=>v2LabControlsEl(V2LabVariableRow,{
            key:variable.id,variable,value:values[variable.id],onChange:change,onRemove
          })),
          !variables.length ? v2LabControlsEl("p",{className:"v2-lab-controls-empty"},"添加一个变量，看看相关方案会怎样。") : null
        ),
        hidden ? v2LabControlsEl("button",{
          type:"button",className:"v2-lab-controls-more","aria-controls":listId,"aria-expanded":expanded,
          onClick:()=>setExpanded((current: any)=>!current)
        },expanded ? "收起变量" : "更多变量",expanded ? null : v2LabControlsEl("span",null,hidden),
        v2LabControlsEl(V2LabControlIcon,{name:expanded ? "up" : "down",size:15})) : null,
        profileItems.length ? v2LabControlsEl("details",{className:"v2-lab-profile-context"},
          v2LabControlsEl("summary",null,"本次引用的个人背景",v2LabControlsEl("span",null,profileItems.length)),
          v2LabControlsEl("ul",null,profileItems.map((item: any,index: any)=>v2LabControlsEl("li",{key:item.id ?? index},item.text ?? item)))
        ) : null,
        v2LabControlsEl("footer",{className:"v2-lab-controls-footer"},
          onSave ? v2LabControlsEl("button",{type:"button",className:"primary v2-main-button",onClick:onSave},
            v2LabControlsEl(V2LabControlIcon,{name:"pin",size:17}),"保存实验情景") : null,
          v2LabControlsEl("div",{className:"v2-lab-controls-links"},
            onReset ? v2LabControlsEl("button",{type:"button",className:"v2-plain",onClick:onReset},"恢复初始条件") : null,
            onEditSetup ? v2LabControlsEl("button",{type:"button",className:"v2-plain",onClick:onEditSetup},"调整路与条件") : null
          )
        )
      )
      : v2LabControlsEl("div",{className:"v2-lab-controls-empty"},
        v2LabControlsEl("p",null,"选好要比较的路与条件后，就能在这里调整变量。"),
        onEditSetup ? v2LabControlsEl("button",{type:"button",className:"v2-secondary",onClick:onEditSetup},"调整路与条件") : null
      ),
    adding ? v2LabControlsEl(V2LabVariableEditor,{routes,onClose:()=>setAdding(false),onAdd:add}) : null
  );
}

export function V2LabChoiceField({text, options, value, onChange}: any) {
  return V2El("label",null,text,V2El("select",{value,onChange:(event: any)=>onChange(event.target.value)},
    options.map((option: any)=>V2El("option",{key:option.id,value:option.id},option.text))));
}

export function V2LabReasonEditor({plan,matter}: any) {
  const {run}=E();
  const reasons=matter.reasons.filter((reason: any)=>reason.route===plan.route.id);
  if (!reasons.length) return null;
  const options=[{id:"",text:"不关联已知条件"},...matter.conditions.flatMap((condition: any)=>
    condition.values.map((value: any,index: any)=>({id:condition.id+":"+index,text:condition.label+" · "+value})))];
  return V2El("details",{className:"v2-lab-reason-edit"},
    V2El("summary",null,"调整方案理由与条件关联"),
    reasons.map((reason: any)=>{
      const link=reason.links[0];
      return V2El("div",{key:reason.id,className:"v2-lab-reason-row"},
        V2El("p",null,reason.text),
        V2El(LedgerReasonEdit,{React:l,H:l.createElement,reason,run}),
        V2El(V2LabChoiceField,{text:"关联条件",value:link?link.condition+":"+link.value:"",options,onChange:(value: any)=>{
          const command={type:"reason",op:"link",id:reason.id} as const;
          if (!value) return run(command,reason.revision);
          const split=value.lastIndexOf(":");
          return run({...command,condition:value.slice(0,split),value:Number(value.slice(split+1))},reason.revision);
        }}),
        V2El("button",{className:"v2-plain",onClick:()=>run({type:"reason",id:reason.id,op:"remove"},reason.revision)},"取消这条理由"));
    }));
}

export function V2LabReason({reason}: any) {
  return V2El("li",{className:"v2-lab-reason",key:reason.id},
    V2El("span",{className:"v2-lab-result-status","data-state":reason.state},V2LabStateLabels[reason.state]),
    V2El("div",null,V2El("p",null,reason.text),V2El("small",null,[reason.basis,reason.context].filter(Boolean).join(" · "))));
}

export function V2LabPlanDetail({plan,point,matter,returnForClue}: any) {
  if(!plan) return null;
  const checkpoint=plan.checkpoints.find((item: any)=>item.id===point);
  return V2El("section",{className:"v2-lab-detail","data-plan-id":plan.route.id,"aria-labelledby":"v2-lab-plan-title"},
    V2El("header",{className:"v2-lab-detail-head"},
      V2El("div",null,V2El("div",{className:"v2-lab-mini-label"},"方案详情"),V2El("h2",{id:"v2-lab-plan-title"},plan.route.text)),
      V2El("p",{className:"v2-lab-feasibility"},plan.feasibility)),
    checkpoint&&V2El("div",{className:"v2-lab-checkpoint",role:"status"},
      V2El("span",null,checkpoint.label),V2El("p",null,checkpoint.text)),
    V2El("div",{className:"v2-lab-detail-grid"},
      V2El("div",null,V2El("h3",null,"理由与条件"),
        plan.reasons.length?V2El("ul",{className:"v2-lab-reasons"},plan.reasons.map((reason: any)=>V2El(V2LabReason,{key:reason.id,reason}))):
          V2El("p",{className:"v2-lab-muted"},"暂无法判断。请关联条件或回到勘探补充依据。")),
      V2El("div",{className:"v2-lab-verify"},V2El("h3",null,"下一步验证"),
        plan.next.length?V2El("ul",null,plan.next.map((item: any)=>V2El("li",{key:item},item))):
          V2El("p",{className:"v2-lab-muted"},"把假设放回实际场景核对，确认它们是否适用。"),
        V2El("button",{className:"v2-plain",onClick:returnForClue},"返回认知勘探补充线索"))),
    V2El(V2LabReasonEditor,{plan,matter}));
}

export const V2LabCompareFields=[
  ["现况","feasibility"],
  ["当前成立的条件","satisfied"],
  ["尚未满足的条件","unmet"],
  ["潜在收益","benefits"],
  ["风险和代价","risk"],
  ["适用范围","scope"],
  ["不确定因素","verification"],
  ["下一步验证行动","next"],
];

export function V2LabCompareTable({columns,scenario=false}: any) {
  function list(value: any) {
    if (typeof value==="string") return value;
    if (!value?.length) return V2El("span",{className:"v2-lab-muted"},"暂无记录");
    return V2El("ul",null,value.map((item: any,index: any)=>V2El("li",{key:index},typeof item==="string"?item:item.text)));
  }
  const fields=scenario?[["变量取值","inputs"],...V2LabCompareFields]:V2LabCompareFields;
  return V2El("div",{className:"v2-lab-table-wrap",tabIndex:0,"aria-label":scenario?"实验情景横向对照":"方案横向对照"},
    V2El("table",{className:"v2-lab-table",style:{"--v2-lab-columns":columns.length}},
      V2El("thead",null,V2El("tr",null,V2El("th",{scope:"col"},"比较维度"),columns.map((column: any)=>V2El("th",{key:column.id,scope:"col"},column.name)))),
      V2El("tbody",null,fields.map(([title,key]: any)=>V2El("tr",{key},
        V2El("th",{scope:"row"},title),columns.map((column: any)=>V2El("td",{key:column.id},
          key==="inputs"?list(column.inputs):column.plan?list(column.plan[key]):V2El("span",{className:"v2-lab-muted"},"此情景中没有该方案的记录"))))))));
}

export function V2LabSnapshot(pin: any,index: any) {
  const inputs=pin.variables
    ? pin.variables.map((variable: any)=>variable.label+" · "+V2LabVariableText(variable,pin.controlValues[variable.id]))
    : pin.conditions.map((condition: any)=>condition.label+" · "+(condition.values[pin.values[condition.id]]??"未设置"));
  const plans=pin.review??(pin.plans??pin.results??[]).map((entry: any)=>{
    const reasons=entry.reasons??[];
    return {route:entry.route,feasibility:"早期记录 · 可查看已保存的依据",
      satisfied:reasons.filter((reason: any)=>reason.state==="yes"),unmet:reasons.filter((reason: any)=>reason.state==="no"),
      benefits:entry.hint?[entry.hint]:[],risk:reasons.filter((reason: any)=>reason.state==="no"),
      scope:entry.conditions??entry.lines?.map((line: any)=>line.text)??[],
      verification:entry.verify??[],next:entry.verify??[]};
  });
  return {id:pin.id,name:pin.name||"已固定情景 "+(index+1),inputs,plans};
}

export function V2LabComparison({matter,scenario,plans,variables,values,active}: any) {
  const {assetTarget}=E();
  const [mode,setMode]=l.useState("scenarios");
  const [planIds,setPlanIds]=l.useState<any>(null);
  const [snapIds,setSnapIds]=l.useState(assetTarget?.kind==="scenario"?["current",assetTarget.id]:["initial","current"]);
  l.useEffect(()=>{if(assetTarget?.kind==="scenario"){setMode("scenarios");setSnapIds(["current",assetTarget.id]);}},[assetTarget]);
  const [focusRoute,setFocusRoute]=l.useState<any>(null);
  const picks=planIds??plans.map((plan: any)=>plan.route.id);
  const baseline=V2LabFillValues(matter,variables,matter.labV2?.baseline??{});
  const snapshots=[
    {id:"initial",name:"初始条件",plans:V2LabPlans(matter,scenario,variables,baseline),
      inputs:variables.map((variable: any)=>variable.label+" · "+V2LabVariableText(variable,baseline[variable.id]))},
    {id:"current",name:"当前实验",plans,
      inputs:variables.map((variable: any)=>variable.label+" · "+V2LabVariableText(variable,values[variable.id]))},
    ...matter.pins.map(V2LabSnapshot),
  ];
  const chosen=snapshots.filter((snapshot: any)=>snapIds.includes(snapshot.id));
  const routes=[...new Map([...plans,...chosen.flatMap((snapshot: any)=>snapshot.plans)].map((plan: any)=>[plan.route.id,plan.route])).values()];
  const compareRoute=routes.some((route: any)=>route.id===focusRoute)?focusRoute:active??routes[0]?.id;
  const toggle=(items: any,id: any,update: any)=>update(items.includes(id)?items.filter((item: any)=>item!==id):[...items,id].slice(-3));
  const columns=mode==="plans"?plans.filter((plan: any)=>picks.includes(plan.route.id)).map((plan: any)=>({id:plan.route.id,name:plan.route.text,plan})):
    chosen.map((snapshot: any)=>({...snapshot,plan:snapshot.plans.find((plan: any)=>plan.route.id===compareRoute)}));
  return V2El("section",{className:"v2-lab-compare","aria-labelledby":"v2-lab-compare-title"},
    V2El("header",null,V2El("div",null,V2El("h2",{id:"v2-lab-compare-title"},"比较与回看"),
      V2El("p",{className:"v2-lab-muted"},"按条件和依据对照，保留各方案的不确定性。")),
      V2El("div",{className:"v2-lab-compare-tabs",role:"group","aria-label":"比较方式"},
        [["plans","比较方案"],["scenarios","情景对照"]].map(([id,label]: any)=>V2El("button",{key:id,"aria-pressed":id===mode,onClick:()=>setMode(id)},label)))),
    mode==="plans"
      ? V2El("div",{className:"v2-lab-compare-picks",role:"group","aria-label":"要比较的方案"},
        plans.map((plan: any)=>V2El("label",{key:plan.route.id},
          V2El("input",{type:"checkbox",checked:picks.includes(plan.route.id),onChange:()=>toggle(picks,plan.route.id,setPlanIds)}),plan.route.text)))
      : V2El("div",{className:"v2-lab-scenario-picker"},
        V2El("div",{className:"v2-lab-compare-picks v2-lab-scenario-picks",role:"group","aria-label":"要比较的情景"},
          snapshots.map((snapshot: any)=>V2El("label",{key:snapshot.id},
            V2El("input",{type:"checkbox",checked:snapIds.includes(snapshot.id),onChange:()=>toggle(snapIds,snapshot.id,setSnapIds)}),snapshot.name))),
        V2El(V2LabChoiceField,{text:"对照方案",options:routes,value:compareRoute??"",onChange:setFocusRoute})),
    columns.length>=2?(matter.routeLedger ? V2El(LedgerCompareTable,{H:l.createElement,columns,scenario:mode==="scenarios"})
      : V2El(V2LabCompareTable,{columns,scenario:mode==="scenarios"})):
      V2El("p",{className:"v2-lab-empty"},"选择两到三个"+(mode==="plans"?"方案":"情景")+"后开始对照。"));
}

export function V2LabSaveDialog({archive,close,matter,flush,variables=[],values={}}: any) {
  const {run}=E();
  const [name,setName]=l.useState(V2LabScenarioName(matter.pins));
  const [busy,setBusy]=l.useState(false);
  const same=archive?undefined:duplicateScenarioNotice(matter.pins,variables,values);
  async function save(event: any) {
    event.preventDefault();
    if (busy||!name.trim()) return;
    setBusy(true);
    try {
      await flush();
      if(await run({type:archive?"labArchive":"labSaveScenario",name})) close();
    } finally {setBusy(false);}
  }
  return V2El(LabDialog,{title:archive?"存入认知时间机器":"保存实验情景",close},
    V2El("form",{className:"v2-lab-save-form",onSubmit:save},
      V2El("p",{className:"v2-lab-muted"},archive?"将当前变量、道路结果和背景存为可回看的实验记录。":"记录此刻的变量和道路结果，供情景对照使用。"),
      same&&V2El("p",{className:"v2-lab-same-notice",role:"note"},same),
      V2El("label",null,"情景名称",V2El("input",{value:name,maxLength:70,required:true,autoFocus:true,onChange:(event: any)=>setName(event.target.value)})),
      V2El("div",{className:"v2-lab-dialog-actions"},
        V2El("button",{type:"button",className:"v2-secondary",onClick:close},"取消"),
        V2El("button",{type:"submit",className:"primary v2-main-button",disabled:busy||!name.trim()},archive?"确认存入时间机器":"保存情景"))));
}

export function V2LabReferences({matter}: any) {
  const {run}=E();
  if (!matter.references.length) return null;
  return V2El("section",{className:"v2-lab-references"},
    V2El("h2",null,"引用的历史判断"),
    matter.references.map((reference: any)=>V2El("div",{key:reference.id,className:"v2-lab-reference"},
      V2El("p",null,reference.label),V2El("div",null,
        reference.conditions.map((condition: any)=>V2El("button",{key:condition.id,className:"v2-secondary",
          disabled:matter.conditions.length>=V2LabConditionLimit||matter.conditions.some((item: any)=>item.id===reference.id+"/"+condition.id),
          onClick:()=>run({type:"useReference",id:reference.id,condition:condition.id})},"加入条件 · "+condition.text)),
        V2El("button",{className:"v2-plain",onClick:()=>run({type:"revoke",id:reference.id})},"撤销引用")))));
}

export function V2LabPage() {
  const {m:matter,view,run,judge,go,assistant,assetTarget}=E();
  const scenario=view.scenarios[matter.scenario];
  const [setup,setSetup]=l.useState(false);
  const [selection,setSelection]=l.useState({route:null,point:null});
  const [dialog,setDialog]=l.useState<any>(null);
  const [pending,setPending]=l.useState<any>({});
  const [changed,setChanged]=l.useState<any[]>([]);
  const [lastVariable,setLastVariable]=l.useState<any>(null);
  const requestNumber=l.useRef(0);
  const writes=l.useRef(new Set());
  const initialEdit=l.useRef<any>(null);
  const [panel,setPanel]=l.useState<"conditions" | "detail" | "compare" | null>(null);
  const ready=matter.labReady&&!matter.setup&&!setup;
  const variables=V2LabVariables(matter,scenario);
  const values=V2LabFillValues(matter,variables,Object.fromEntries(Object.entries(pending).map(([id,next]: any)=>[id,next.value])));
  const plans=ready?V2LabPlans(matter,scenario,variables,values):[];
  const signatures=JSON.stringify(plans.map((plan: any)=>[plan.route.id,plan.signature]));
  const previous=l.useRef<any>(null);
  const resetFlash=l.useRef<any>(null);
  const active=plans.find((plan: any)=>plan.route.id===selection.route)??plans[0];
  const selectedPoint=active?.checkpoints.find((checkpoint: any)=>checkpoint.id===selection.point);
  l.useEffect(()=>{
    const latest=new Map(JSON.parse(signatures));
    const before=previous.current;
    previous.current=latest;
    if (!before?.size) return;
    const affected=[...latest].filter(([id,signature]: any)=>before.has(id)&&before.get(id)!==signature).map(([id]: any)=>id);
    if (!affected.length) return;
    clearTimeout(resetFlash.current);
    setChanged(affected);
    resetFlash.current=setTimeout(()=>setChanged([]),1700);
  },[signatures]);
  l.useEffect(()=>()=>clearTimeout(resetFlash.current),[]);
  l.useEffect(()=>{
    if (!ready || !assetTarget) return;
    if (assetTarget.kind==="scenario") setPanel("compare");
    if (assetTarget.kind==="variable") setPanel("conditions");
  },[assetTarget,ready]);
  l.useEffect(()=>{
    if (panel!=="conditions" || assetTarget?.kind!=="variable") return;
    const frame=requestAnimationFrame(()=>{
      document.querySelector('.v2-lab-controls [data-variable-id="'+CSS.escape(assetTarget.id)+'"]')
        ?.scrollIntoView({block:"nearest"});
    });
    return ()=>cancelAnimationFrame(frame);
  },[panel,assetTarget]);

  async function flush() {
    while(writes.current.size) await Promise.allSettled([...writes.current]);
  }
  function update(id: any,value: any) {
    const ticket=++requestNumber.current;
    setPending((current: any)=>({...current,[id]:{ticket,value}}));
    setLastVariable(id);
    const command=run({type:"labValue",id,value});
    writes.current.add(command);
    command.finally(()=>{
      writes.current.delete(command);
      setPending((current: any)=>{
        if (current[id]?.ticket!==ticket) return current;
        const next={...current};
        delete next[id];
        return next;
      });
    });
  }
  async function reset() {
    await flush();
    setLastVariable(null);
    await run({type:"labReset"});
  }
  async function returnForClue() {
    await flush();
    if (await run({type:"carryToExplore"})) go(matter.cursor||matter.generating?"board":"chat");
  }
  async function openJudge() { await flush(); judge(); }
  function toggleSetup() {
    setPanel(null);
    setSetup(true);
    requestAnimationFrame(()=>{
      const heading=initialEdit.current?.querySelector("h2,h3");
      if (heading) { heading.tabIndex=-1; heading.focus(); }
    });
  }
  const narrow=useMedia('(width < 900px)');
  const pdfRoad=plans.length===2&&!narrow;
  const last=variables.find((variable: any)=>variable.id===lastVariable);
  const lacksLink=last && !plans.some((plan: any)=>plan.reasons.some((reason: any)=>reason.id===last.id) ||
    plan.conditions.some((condition: any)=>condition.startsWith(last.label+" · ")));
  function choose(route: any, point: any = null) {
    setSelection({route,point});
    if (point) setPanel("detail");
  }
  if (!ready || !active) return <main className="v2-lab-page" id="v2-main" aria-labelledby="v2-lab-title">
    <header className="v2-lab-heading">
      <div><h1 id="v2-lab-title">认知岔路实验室</h1><p className="v2-board-topic">{matter.topic}</p></div>
      <div className="v2-lab-actions"><button className="v2-plain" onClick={returnForClue}>返回认知勘探补充线索</button>
        <button className="v2-plain" onClick={openJudge}>形成我的判断</button></div>
    </header>
    <TopicBasisBanner H={l.createElement} matter={matter} area="lab" run={run} go={go}/>
    {matter.profiles.length>0 && <V2ProfileReferences compact/>}
    <div className="v2-lab-setup" ref={initialEdit}>
      <div className="v2-lab-setup-intro"><p>选择同一个决策起点上的不同路径，再加入条件做比较。</p>
        {matter.labReady && !matter.setup && <button className="v2-secondary" onClick={()=>setSetup(false)}>返回实验</button>}</div>
      <UnassociatedReasons reasons={matter.setup?.unassociatedReasons ?? matter.reasons.filter(reason => reason.associationStatus)}/>
      {matter.routeLedger
        ? <RouteLedger key={matter.id} matter={matter} run={run} React={l} H={l.createElement} entry finish={()=>setSetup(false)}/>
        : <Ne key={matter.id} finish={()=>setSetup(false)}/>}
    </div>
    <button className="v2-plain" onClick={assistant}>打开勘探助手</button>
  </main>;
  const Road=pdfRoad?PdfLabRoad:V2LabRoad;
  return <main className="v2-lab-page reading-page" id="v2-main" aria-labelledby="v2-lab-title">
    <TopicBasisBanner H={l.createElement} matter={matter} area="lab" run={run} go={go}/>
    <LabReading reasons={matter.reasons} changedVariable={lastVariable} topic={matter.topic} plans={plans} active={active} icon={V2LabControlIcon}
      graphic={<Road plans={plans} active={active.route.id} point={selectedPoint?.id} changed={changed} onSelect={choose}/>}
      select={choose} adjust={()=>setPanel("conditions")} suggestionCount={matter.conditionSuggestions?.length ?? 0}
      compare={()=>setPanel("compare")} inspect={()=>setPanel("detail")}
      matter={matter} run={run}
      explore={returnForClue} assistant={assistant} judge={openJudge}
      notice={lacksLink?"已记录「"+last.label+"」，暂缺它与当前道路的关联依据。":undefined}/>
    {panel==="conditions" && <LabDialog title="调整条件" close={()=>setPanel(null)} mode="drawer">
      <ConditionLedger matter={matter} run={run} React={l} H={l.createElement}/>
      <V2LabControls variables={variables} values={values} routes={matter.routes}
        initialExpanded={assetTarget?.kind==="variable" || variables.some(variable=>variable.custom)}
        onChange={update} onAdd={async (spec: LabVariableSpec)=>!!await run({type:"labAdd",spec})}
        onRemove={(id: string)=>run({type:"labRemove",id})} onReset={reset} onSave={()=>setDialog("save")}
        onEditSetup={toggleSetup} ready/>
      <LabLiveResults plans={plans} reasons={matter.reasons} changedVariable={lastVariable}/>
      {matter.profiles.length>0 && <V2ProfileReferences compact/>}
      <V2LabReferences matter={matter}/>
    </LabDialog>}
    {panel==="compare" && <LabDialog title="查看情景对比" close={()=>setPanel(null)} mode="drawer">
      <div className="lab-comparison-pane">
        <V2LabComparison matter={matter} scenario={scenario} plans={plans} variables={variables} values={values} active={active.route.id}/>
        <div className="lab-pane-actions"><button onClick={()=>setDialog("save")}>保存实验情景</button>
          <button onClick={()=>setDialog("archive")}>存入时间机器</button>
          <button className="primary" onClick={openJudge}>形成我的判断</button></div>
      </div>
    </LabDialog>}
    {panel==="detail" && <LabDialog title="路径依据" close={()=>setPanel(null)} mode="drawer">
      <V2LabPlanDetail plan={active} point={selectedPoint?.id} matter={matter} returnForClue={returnForClue}/>
    </LabDialog>}
    {dialog && <V2LabSaveDialog archive={dialog==="archive"} close={()=>setDialog(null)} flush={flush} matter={matter} variables={variables} values={values}/>}
  </main>;
}

export function V2LabArchives({focused}: any) {
  const {view,api,run,open}=E();
  const [selected,setSelected]=l.useState(focused?.id??null);
  const [removing,setRemoving]=l.useState<any>(null);
  const {records,loading,failed,retry}=useExperimentRecords(l,api,view.state);
  const archivedIds=new Set((view.state.experiments as {id:string}[]|undefined)?.map(record=>record.id));
  l.useEffect(()=>{
    if (!focused?.id || loading) return;
    const frame=requestAnimationFrame(()=>V2ProfileScrollTarget(document.querySelector('.v2-lab-archive[data-history-asset="'+CSS.escape(focused.id)+'"]')));
    return ()=>cancelAnimationFrame(frame);
  },[focused,loading]);
  return V2El("section",{className:"v2-lab-archives","aria-label":"存入时间机器的实验情景"},
    loading&&V2El("p",{role:"status"},"正在读取实验情景…"),
    failed&&V2El("div",{role:"status"},V2El("p",null,"部分实验情景暂时无法读取。"),
      V2El("button",{type:"button",className:"v2-secondary",onClick:retry},"重新读取")),
    !loading&&!failed&&!records.length&&V2El("p",{className:"v2-lab-empty"},"在实验室保存实验情景后，可以在这里回看。"),
    records.map((record: any,index: any)=>{
      const snapshot=V2LabSnapshot(record,index);
      const openDetails=selected===record.id;
      return V2El("article",{className:"v2-lab-archive",key:record.id,"data-history-asset":record.id},
        V2El("time",{dateTime:new Date(record.time).toISOString()},new Date(record.time).toLocaleDateString("zh-CN")),
        V2El("h3",null,record.name||"已保存情景"),
        V2El("p",null,record.topic),
        V2El("div",{className:"v2-lab-archive-actions"},
          V2El("button",{className:"v2-secondary","aria-expanded":openDetails,onClick:()=>setSelected(openDetails?null:record.id)},openDetails?"收起情景":"查看情景"),
          view.state.matters.some((matter: any)=>matter.id===record.matter)&&V2El("button",{className:"v2-secondary",onClick:()=>open(record.matter,"lab")},"打开原事项"),
          archivedIds.has(record.id)&&V2El("button",{className:"v2-plain",onClick:()=>setRemoving(record)},"移除存档")),
        openDetails&&V2El("div",{className:"v2-lab-archive-detail"},
          V2El("h4",null,"当时的变量"),
          V2El("ul",null,snapshot.inputs.map((input: any,index: any)=>V2El("li",{key:index},input))),
          snapshot.plans.length>0&&V2El(V2LabCompareTable,{columns:snapshot.plans.map((plan: any)=>({id:plan.route.id,name:plan.route.text,plan}))})));
    }),
    removing&&V2El(LabDialog,{title:"移除实验存档？",close:()=>setRemoving(null)},
      V2El("p",null,removing.name),
      V2El("button",{className:"primary",onClick:async()=>{if(await run({type:"labUnarchive",id:removing.id}))setRemoving(null);}},"确认移除")));
}

export function V2LabPinView({pin,index}: any) {
  const snapshot=V2LabSnapshot(pin,index);
  return V2El("details",{className:"v2-lab-pinned"},
    V2El("summary",null,snapshot.name),
    V2El("ul",null,snapshot.inputs.map((input: any,position: any)=>V2El("li",{key:position},input))),
    snapshot.plans.length>0&&V2El(V2LabCompareTable,{columns:snapshot.plans.map((plan: any)=>({id:plan.route.id,name:plan.route.text,plan}))}));
}

