import {useEffect,useRef,useState} from "react";
import {api} from "./api.ts";
import type {CheckpointMessageInfo} from "../../src/pipeline/checkpoint-messages.ts";

const preview=(text:string)=>text.length>220?text.slice(0,219)+"…":text;
export function PipelineMessage({text,info,onNavigate}:{text:string;info?:CheckpointMessageInfo;onNavigate?:()=>void}){
  const [open,setOpen]=useState(false),[record,setRecord]=useState<{text:string;totalChars:number;nextOffset:number|null;version:string}|null>(null);
  const [busy,setBusy]=useState(false),[error,setError]=useState("");
  const active=useRef<AbortController|null>(null);
  useEffect(()=>{active.current?.abort();active.current=null;setOpen(false);setRecord(null);setBusy(false);setError("");
    return()=>{active.current?.abort();active.current=null;};},[info?.detailsUrl,info?.fingerprint,text]);
  const load=async(more=false)=>{
    if(busy||!info)return;
    const controller=new AbortController();active.current?.abort();active.current=controller;setBusy(true);setError("");
    try{
      const page=await api.checkpointMessages(info.detailsUrl,more?record?.nextOffset??0:0,more?record?.version:undefined,controller.signal);
      if(active.current!==controller)return;
      setRecord(previous=>({...page,text:more?(previous?.text??"")+page.text:page.text}));
    }catch(e){if(active.current===controller)setError(e instanceof Error?e.message:String(e));}
    finally{if(active.current===controller){active.current=null;setBusy(false);}}
  };
  // Preserve current progress and derived legacy-completion explanations. The
  // metadata summary replaces only unbounded historical checkpoint messages.
  const summary=text.length>600?(info?.summary??preview(text)):preview(text||info?.summary||"");
  return <div className="pipeline-message">
    <p className="pipeline-message-summary">{summary}</p>
    {Boolean(info?.blockers.length)&&<ul className="pipeline-blockers">{info!.blockers.map(blocker=><li key={blocker.key}>
      <div><strong>{blocker.label}</strong><span className={blocker.mode==="manual"?"needs-attention":""}>{blocker.mode==="manual"?"需要你处理":"自动恢复中"}
        {blocker.attempts!==undefined&&blocker.mode==="automatic"?` · 尝试 ${blocker.attempts}/3 次`:""}</span></div>
      <p>{blocker.message}</p><a href={blocker.href} onClick={onNavigate}>{blocker.actionLabel}</a>
    </li>)}</ul>}
    {(info?info.rawLength>summary.length:text.length>220)&&<details className="pipeline-message-details" open={open} onToggle={event=>{
      const next=event.currentTarget.open;setOpen(next);if(next&&!record&&!busy&&info)void load();
    }}>
      <summary>查看原始记录{info?` · ${info.rawLength.toLocaleString()} 字符`:""}</summary>
      {busy&&<p role="status">正在读取…</p>}
      {error&&<p role="alert">{error}<button disabled={busy} onClick={()=>void load()}>重新读取</button></p>}
      <pre className="pipeline-message-record">{info?record?.text??"":text}</pre>
      {record?.nextOffset!==null&&record&&<button disabled={busy} onClick={()=>void load(true)}>继续查看原始记录</button>}
    </details>}
  </div>;
}
