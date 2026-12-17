import React,{useEffect,useRef,useState} from "react";
import {ArrowLeft,Menu,Upload,FolderOpen,FileArchive,History,Download,Plus,Check,LoaderCircle,RefreshCw,X,FileSpreadsheet,ChevronRight} from "lucide-react";
import {invoiceHeaders, maxInvoiceDetailsLength, type InvoiceRow, type PublicInvoiceJob} from "../server/invoiceTypes";
import {isInvoiceAuxiliaryPath} from "../shared/invoiceFilePolicy.mjs";
import "./commerce.css";
import "./invoices.css";
type Api=<T>(url:string,options?:RequestInit)=>Promise<T>;
type Stats={files:number;processed:number;invoices:number;duplicates:number;failed:number;review:number;total:number|null};
type HistoryItem={id:string;name:string;status:string;createdAt:string;stats:Stats;preview:string[]};
type Uploaded={id:string;name:string;size:number;fingerprint?:string};
type Session={jobId:string;files:Uploaded[];requestKey:string;retry?:{jobId:string;itemId?:string;key:string}};
const apiRoot="/api/invoices",uid=()=>crypto.randomUUID();
const statusName:Record<string,string>={queued:"等待处理",processing:"正在处理",completed:"处理完成",partial:"部分完成",failed:"需要检查",pending:"等待处理",interrupted:"识别中断",duplicate:"已去重",expanded:"已解压"};
const money=(v:number|null)=>v===null?"—":(v/100).toLocaleString("zh-CN",{minimumFractionDigits:2,maximumFractionDigits:2});
const dateLabel=(v:string)=>new Date(v).toLocaleString("zh-CN");
const jobStats=(j:PublicInvoiceJob):Stats=>{const files=j.items.filter(i=>i.status!=="expanded"),rows=files.flatMap(i=>i.units.flatMap(p=>p.rows)).filter(r=>!r.duplicateOf);return {files:files.length,processed:files.filter(i=>!["pending","processing"].includes(i.status)).length,invoices:rows.length,duplicates:files.filter(i=>i.status==="duplicate").length+files.flatMap(i=>i.units.flatMap(u=>u.rows)).filter(r=>r.duplicateOf).length,failed:files.filter(i=>["failed","partial","interrupted"].includes(i.status)).length,review:rows.filter(r=>r.warnings.length).length,total:rows.length&&rows.every(r=>r.total!==null&&["CNY","RMB","人民币"].includes(r.currency))?rows.reduce((n,r)=>n+r.total!,0)/100:null};};
export function InvoiceWorkspace({api,userId,agentId,onBack,onOpenSidebar}:{api:Api;userId:string;agentId:string;onBack:()=>void;onOpenSidebar:()=>void}){
  const cacheKey=`invoices:${userId}:${agentId}`;
  const [session,setSession]=useState<Session>(()=>{try{return JSON.parse(sessionStorage.getItem(cacheKey)||"null")||{jobId:"",files:[],requestKey:""};}catch{return {jobId:"",files:[],requestKey:""};}});
  const ref=useRef(session),alive=useRef(true),lock=useRef(false);
  const [config,setConfig]=useState<{ready:boolean;visionReady:boolean;message:string;extensions:string[]}>();
  const [job,setJob]=useState<PublicInvoiceJob>();const [history,setHistory]=useState<HistoryItem[]>([]);const [historyOpen,setHistoryOpen]=useState(false);
  const [historyCursor,setHistoryCursor]=useState<string|null>(null);
  const [working,setWorking]=useState("");const [error,setError]=useState("");const [drag,setDrag]=useState(false);const [loading,setLoading]=useState(true);
  const filesRef=useRef<HTMLInputElement>(null),folderRef=useRef<HTMLInputElement>(null),archiveRef=useRef<HTMLInputElement>(null);
  const [editing,setEditing]=useState<{id:string;fields:Record<string,string>}|null>(null);const modalRef=useRef<HTMLDialogElement>(null);
  const active=!!job&&["queued","processing"].includes(job.status),disabled=!!working||active;
  const stats=job?jobStats(job):undefined;
  const rows=job?.items.flatMap(i=>i.units.flatMap(p=>p.rows.filter(r=>!r.duplicateOf).map(r=>({row:r,source:i.filename,page:p.page,attachmentId:i.attachmentId}))))||[];
  const save=(patch:Partial<Session>)=>{const next={...ref.current,...patch};ref.current=next;setSession(next);sessionStorage.setItem(cacheKey,JSON.stringify(next));};
  const loadHistory=async(before?:string)=>{const result=await api<{jobs:HistoryItem[];nextCursor:string|null}>(`${apiRoot}/jobs${before?`?before=${encodeURIComponent(before)}`:""}`);if(alive.current){setHistory(old=>before?[...old,...result.jobs]:result.jobs);setHistoryCursor(result.nextCursor);}};
  const accept=(j:PublicInvoiceJob)=>{if(!alive.current)return;setJob(j);save({jobId:j.id});};
  async function action(label:string,task:()=>Promise<void>){if(lock.current)return;lock.current=true;setWorking(label);setError("");try{await task();}catch(e){if(alive.current)setError(e instanceof Error?e.message:"操作未完成，请稍后重试");}finally{lock.current=false;if(alive.current)setWorking("");}}
  useEffect(()=>{alive.current=true;void(async()=>{try{const settings=await api<NonNullable<typeof config>>(`${apiRoot}/config`);if(!alive.current)return;setConfig(settings);await loadHistory();if(ref.current.jobId){const r=await api<{job:PublicInvoiceJob}>(`${apiRoot}/jobs/${encodeURIComponent(ref.current.jobId)}`);accept(r.job);}}catch(e){if(alive.current)setError(e instanceof Error?e.message:"加载失败");}finally{if(alive.current)setLoading(false);}})();return()=>{alive.current=false;};},[]);
  useEffect(()=>{if(!job||!active)return;let stopped=false;let timer:ReturnType<typeof setTimeout>;const poll=async()=>{try{const r=await api<{job:PublicInvoiceJob}>(`${apiRoot}/jobs/${encodeURIComponent(job.id)}`);if(stopped||!alive.current)return;accept(r.job);if(!["queued","processing"].includes(r.job.status)){void loadHistory().catch(()=>undefined);return;}}catch(e){if(!stopped&&alive.current)setError(`状态查询暂未完成，稍后会继续查询：${e instanceof Error?e.message:"网络异常"}`);}if(!stopped)timer=setTimeout(poll,2000);};timer=setTimeout(poll,1200);return()=>{stopped=true;clearTimeout(timer);};},[job?.id,job?.status]);
  useEffect(()=>{if(editing&&!modalRef.current?.open)modalRef.current?.showModal();if(!editing&&modalRef.current?.open)modalRef.current.close();},[!!editing]);
  async function submitExisting(){const state=ref.current;if(!state.files.length)return;const requestKey=state.requestKey||uid();save({requestKey});const r=await api<{job:PublicInvoiceJob}>(`${apiRoot}/jobs`,{method:"POST",body:JSON.stringify({fileIds:state.files.map(f=>f.id),requestKey})});if(alive.current){accept(r.job);save({files:[],requestKey:""});void loadHistory().catch(()=>undefined);}}
  async function upload(selected:File[]){
    if(!selected.length||disabled||lock.current)return;
    selected = selected.filter(file => !isInvoiceAuxiliaryPath(file.webkitRelativePath || file.name));
    if(!selected.length){setError("没有找到发票文件，文件夹附带的系统文件会自动忽略");return;}
    if(!config?.ready){setError("请先由管理员配置识别模型");return;}
    const old=ref.current.files;
    const fingerprint=(f:File)=>`${f.webkitRelativePath||f.name}:${f.size}:${f.lastModified}`;
    const files=selected.filter(f=>!old.some(o=>o.fingerprint===fingerprint(f)));
    if(old.length+files.length>500){setError("每批最多500个文件，文件夹及压缩包展开后也不能超过500个，请拆分上传");return;}
    if(files.some(f=>f.size>100*1024*1024)||old.reduce((n,f)=>n+f.size,0)+files.reduce((n,f)=>n+f.size,0)>500*1024*1024){setError("单个文件最多100MB，每批总计最多500MB，请拆分上传");return;}
    await action("正在上传发票",async()=>{
      if(!old.length)save({jobId:"",requestKey:uid()});setJob(undefined);
      for(let offset=0;offset<files.length;){const chunk:File[]=[];let bytes=0;while(offset+chunk.length<files.length&&chunk.length<20){const next=files[offset+chunk.length];if(chunk.length&&bytes+next.size>32*1024*1024)break;chunk.push(next);bytes+=next.size;}setWorking(`正在上传 ${offset+chunk.length} / ${files.length} 个文件`);const form=new FormData();chunk.forEach(f=>form.append("files",f,f.webkitRelativePath||f.name));const result=await api<{files:Uploaded[]}>(`${apiRoot}/uploads`,{method:"POST",body:form});if(!alive.current)return;save({files:[...ref.current.files,...result.files.map((f,i)=>({...f,fingerprint:fingerprint(chunk[i])}))]});offset+=chunk.length;}
      setWorking("上传完成，正在建立汇总任务");await submitExisting();
    });
  }
  async function openJob(id:string){await action("正在读取历史任务",async()=>{const r=await api<{job:PublicInvoiceJob}>(`${apiRoot}/jobs/${encodeURIComponent(id)}`);accept(r.job);setHistoryOpen(false);});}
  async function retry(itemId?:string){if(!job||disabled)return;await action("正在重试未完成项",async()=>{const old=ref.current.retry;const request=old?.jobId===job.id&&old.itemId===itemId?old:{jobId:job.id,itemId,key:uid()};save({retry:request});const r=await api<{job:PublicInvoiceJob}>(`${apiRoot}/jobs/${encodeURIComponent(job.id)}/retry`,{method:"POST",body:JSON.stringify({requestKey:request.key,itemId})});accept(r.job);save({retry:undefined});});}
  function edit(row:InvoiceRow){setEditing({id:row.id,fields:{seller:row.seller,buyer:row.buyer,date:row.date,number:row.number,code:row.code,net:row.net===null?"":(row.net/100).toFixed(2),tax:row.tax===null?"":(row.tax/100).toFixed(2),total:row.total===null?"":(row.total/100).toFixed(2),currency:row.currency,remark:row.remark,contentDetails:row.contentDetails??""}});}
  async function saveEdit(){if(!job||!editing)return;await action("正在保存核对结果",async()=>{const r=await api<{job:PublicInvoiceJob}>(`${apiRoot}/jobs/${encodeURIComponent(job.id)}/rows/${encodeURIComponent(editing.id)}`,{method:"PATCH",body:JSON.stringify({row:editing.fields,expectedRevision:job.revision})});accept(r.job);setEditing(null);void loadHistory().catch(()=>undefined);});}
  const acceptTypes=config?.extensions.join(",");
  return <main className="creative-workspace invoice-workspace">
    <header className="creative-header"><div className="creative-header-title"><button className="creative-icon-button" aria-label="返回智能体" onClick={onBack}><ArrowLeft size={18}/></button><button className="mobile-menu creative-icon-button" aria-label="打开侧栏" onClick={onOpenSidebar}><Menu size={18}/></button><div><h1>发票汇总助手</h1><p>自动识别开票明细和金额，汇总到同一张表。</p></div></div><button className="creative-secondary" aria-expanded={historyOpen} onClick={()=>setHistoryOpen(!historyOpen)}><History size={16}/>历史任务</button></header>
    <div className="creative-body invoice-body">
      {error&&<div role="alert" className="invoice-error"><span>{error}</span><button aria-label="关闭提示" onClick={()=>setError("")}><X size={16}/></button></div>}
      {config?.message&&<p className="creative-note">{config.message}</p>}
      {historyOpen&&<section className="invoice-history"><div className="invoice-line"><h2>之前的汇总</h2><button className="creative-text-button" onClick={()=>setHistoryOpen(false)}>收起</button></div>{!history.length?<p>处理后的任务会一直保留在这里。</p>:history.map(h=><button key={h.id} disabled={!!working} onClick={()=>void openJob(h.id)}><span><strong>{h.name}</strong><small>{dateLabel(h.createdAt)} · {h.stats.invoices} 张发票 · {statusName[h.status]}</small><small>{h.preview?.join("、")}</small></span><ChevronRight size={16}/></button>)}{historyCursor&&<button disabled={!!working} onClick={()=>void action("正在读取更早记录",()=>loadHistory(historyCursor))}>加载更早的任务</button>}</section>}
      {loading?<div className="invoice-empty"><LoaderCircle className="creative-spin"/>正在读取历史记录</div>:<>
        {(!job||!active)&&<section className={`invoice-upload ${drag?"is-dragging":""}`} onDragOver={e=>{e.preventDefault();if(!disabled)setDrag(true);}} onDragLeave={()=>setDrag(false)} onDrop={e=>{e.preventDefault();setDrag(false);void upload(Array.from(e.dataTransfer.files));}}>
          <div className="invoice-upload-mark"><Upload size={25}/></div><h2>{working||"把发票放到这里，剩下的交给 AI"}</h2><p>图片、PDF、OFD、XML 等；也可以上传整个文件夹或 ZIP / RAR / 7Z 压缩包。</p><div className="invoice-upload-buttons"><button className="creative-primary" disabled={disabled||!config?.ready} onClick={()=>filesRef.current?.click()}><Plus size={16}/>选择发票文件</button><button className="creative-secondary" disabled={disabled||!config?.ready} onClick={()=>folderRef.current?.click()}><FolderOpen size={16}/>上传文件夹</button><button className="creative-secondary" disabled={disabled||!config?.ready} onClick={()=>archiveRef.current?.click()}><FileArchive size={16}/>上传压缩包</button></div><small>每批最多 500 个文件 · 单个最多 100MB · 总计最多 500MB · 选择后自动开始处理</small>
          <input ref={filesRef} type="file" hidden multiple accept={acceptTypes} aria-label="选择发票文件" onChange={e=>{void upload(Array.from(e.target.files||[]));e.currentTarget.value="";}}/>
          <input ref={folderRef} type="file" hidden multiple {...({webkitdirectory:"",directory:""} as React.InputHTMLAttributes<HTMLInputElement>)} aria-label="上传发票文件夹" onChange={e=>{void upload(Array.from(e.target.files||[]));e.currentTarget.value="";}}/>
          <input ref={archiveRef} type="file" hidden multiple accept=".zip,.rar,.7z" aria-label="上传发票压缩包" onChange={e=>{void upload(Array.from(e.target.files||[]));e.currentTarget.value="";}}/>
          {!!session.files.length&&!working&&<div className="invoice-resume"><strong>还有 {session.files.length} 个已上传文件等待建立任务</strong><p>若上次上传中断，可继续选择剩余文件；确认齐全后恢复同一个任务编号。</p><button className="creative-secondary" onClick={()=>void action("正在恢复上次任务",submitExisting)}>处理已上传文件 / 恢复任务</button></div>}
        </section>}
        {job&&stats&&<section className="invoice-results" aria-label="发票汇总结果"><div className="invoice-result-heading"><div><span className="creative-eyebrow">{dateLabel(job.createdAt)}</span><h2>{active?"正在逐张整理发票":statusName[job.status]}</h2><p>{active?"可以离开页面，回来后仍能查看进度和下载结果。":"原始文件和汇总结果已保存在历史任务中。"}</p></div>{!active&&<a className="creative-primary" href={`${apiRoot}/jobs/${encodeURIComponent(job.id)}/download`} download><Download size={17}/>下载汇总表</a>}</div>
          {active&&<div className="invoice-progress" role="status"><LoaderCircle className="creative-spin" size={20}/><div><strong>已处理 {stats.processed} / {stats.files} 个文件</strong><progress max={Math.max(1,stats.files)} value={stats.processed}/><small>压缩包会先展开，再逐文件识别；每张票、每页结果都会及时保存。</small></div></div>}
          <div className="invoice-stats"><div><span>已识别发票</span><strong>{stats.invoices}<small> 张</small></strong></div><div><span>已去重</span><strong>{stats.duplicates}</strong></div><div><span>未完成文件</span><strong className={stats.failed?"invoice-warning":""}>{stats.failed}</strong></div><div><span>待核对发票</span><strong className={stats.review?"invoice-warning":""}>{stats.review}</strong></div></div>
          {!active&&stats.failed>0&&<div className="invoice-caution"><span>有 {stats.failed} 个文件尚未完整识别，已完成的结果会保留。汇总表会注明未完成项。</span><button className="creative-secondary" disabled={!!working} onClick={()=>void retry()}><RefreshCw size={15}/>仅重试未完成项</button></div>}
          {(stats.review>0||stats.failed>0)&&<p className="invoice-review-note">标记的缺失、金额不一致等问题可在下方核对。未知金额留空，不当作 0；没有读全时不会显示完整总额。</p>}
          {!!rows.length&&<div className="invoice-table-scroll">
            <table>
              <thead><tr>{[...invoiceHeaders, "操作"].map(h=><th key={h}>{h}</th>)}</tr></thead>
              <tbody>{rows.map(({row:r,source,attachmentId},i)=><tr key={r.id} className={r.warnings.length?"needs-review":""}>
                <td>{i+1}</td><td>{r.seller||"待核对"}</td><td>{r.date||"—"}</td><td className="invoice-number">{r.number||"待核对"}</td>
                <td>{money(r.net)}</td><td>{money(r.tax)}</td><td>{money(r.total)}</td>
                <td>
                  <span>{r.remark}</span>
                  {r.warnings.map((w,i)=><small className="invoice-warning" key={i}>{w}</small>)}
                  <a href={`/api/attachments/${encodeURIComponent(attachmentId)}/content?download=1`} title={source}>下载原件</a>
                </td>
                <td className="invoice-content"><div>{r.contentDetails || (r.contentDetails === undefined ? "历史任务，可校对补录" : "待核对")}</div></td>
                <td><button className="creative-text-button" disabled={disabled} onClick={()=>edit(r)}>校对</button></td>
              </tr>)}</tbody>
            </table>
          </div>}
          {!active&&!rows.length&&<div className="invoice-empty"><FileSpreadsheet size={30}/><p>这批尚未识别出发票，查看下面的文件说明后可重试。</p></div>}
          <details className="invoice-file-details" open={stats.failed>0||undefined}><summary>查看文件处理详情 · {stats.files} 个文件</summary>{job.items.map(item=><div className="invoice-file" key={item.id}><div><strong>{item.filename}</strong><small>{statusName[item.status]}{item.error?` · ${item.error}`:""}</small>{item.units.filter(u=>u.error).map(u=><small key={u.id}>第 {u.page} 页：{u.error}</small>)}<a href={`/api/attachments/${encodeURIComponent(item.attachmentId)}/content?download=1`}>下载原文件</a></div>{["failed","partial","interrupted"].includes(item.status)&&<button className="creative-text-button" disabled={disabled} onClick={()=>void retry(item.id)}>重试此文件</button>}</div>)}</details>
        </section>}
      </>}
    </div>
    <dialog ref={modalRef} className="invoice-dialog" onCancel={()=>setEditing(null)}>
      <div className="invoice-line">
        <h2>校对发票</h2>
        <button className="creative-icon-button" aria-label="关闭校对" onClick={()=>setEditing(null)}><X size={17}/></button>
      </div>
      <p>请对照原件修改。保存后，下载表格会使用校对后的字段。</p>
      {editing&&<form onSubmit={e=>{e.preventDefault();void saveEdit();}}>
        <div className="invoice-edit-grid">
          {[["seller","销货方"],["buyer","购买方"],["date","开票日期"],["number","发票号码"],["code","发票代码"],["currency","币种"],["net","未税金额"],["tax","税额"],["total","价税合计"],["remark","备注"]].map(([field,label])=>
            <label key={field}>{label}
              <input type={field==="date"?"date":"text"} inputMode={["net","tax","total"].includes(field)?"decimal":undefined} maxLength={field==="remark"?1000:200} value={editing.fields[field]} onChange={e=>setEditing({...editing,fields:{...editing.fields,[field]:e.target.value}})}/>
            </label>
          )}
          <label className="invoice-details-editor">开票内容明细
            <textarea rows={4} maxLength={maxInvoiceDetailsLength} placeholder="每行填写一个项目，可附规格、数量和金额" value={editing.fields.contentDetails} onChange={e=>setEditing({...editing,fields:{...editing.fields,contentDetails:e.target.value}})}/>
          </label>
        </div>
        {error&&<p className="invoice-warning">{error}</p>}
        <button className="creative-primary" disabled={!!working}><Check size={16}/>保存核对结果</button>
      </form>}
    </dialog>
  </main>;
}
