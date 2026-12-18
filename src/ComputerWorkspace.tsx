import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Check, ChevronRight, CircleAlert, CircleCheck, CircleStop, Copy, FileText, Folder, History, Menu, MessageSquare, Monitor, Plus, RefreshCw, Send, ShieldCheck, Terminal } from "lucide-react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type { ComputerOverview, ComputerStatus, ComputerTask } from "../shared/computer";
import { ComputerDialog, DeviceSettings, type ComputerApi } from "./ComputerSettings";
import { Installer, deviceStatus, updateVersion } from "./ComputerInstall";
import "./computer.css";

export { ComputerModels } from "./ComputerSettings";

const root = "/api/computer";
const taskUrl = (id: string) => `${root}/tasks/${encodeURIComponent(id)}`;
const label: Record<ComputerStatus, string> = {
  awaiting_approval: "待你确认", queued: "等待电脑接收", running: "正在执行", stopping: "正在停止",
  completed: "本轮已结束", cancelled: "已停止", declined: "已拒绝", failed: "执行失败"
};
const live = (status: ComputerStatus) => ["queued", "running", "stopping", "awaiting_approval"].includes(status);
const when = (value: string) => new Date(value).toLocaleString("zh-CN", {
  month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false
});
type Props = {
  api: ComputerApi;
  userId: string;
  username: string;
  pairCode?: string;
  onClosePair: () => void;
  initialText?: string;
  onBack: () => void;
  onOpenSidebar: () => void;
};

function filePath(folder: string, relative: string) {
  const separator = folder.includes("\\") ? "\\" : "/";
  return (folder.endsWith(separator) ? folder : folder + separator) + relative;
}

function TaskOutput({ task }: { task: ComputerTask }) {
  const [copied, setCopied] = useState("");
  const [copyError, setCopyError] = useState(false);
  const { events, status } = task;
  // A final message supersedes the deltas for that message only.
  const replies: string[] = [];
  let partial = "";
  for (const event of events) {
    if (event.kind === "delta") partial += event.text;
    if (event.kind === "message") {
      replies.push(event.text);
      partial = "";
    }
  }
  if (partial) replies.push(partial);
  const log = events.filter(event => event.kind === "command" || event.kind === "status");
  const files = [...new Set(events.filter(event => event.kind === "file").map(event => event.text))];
  const errors = events.filter(event => event.kind === "error");
  const textOnly = status === "completed" && !files.length && !events.some(e => e.kind === "command");
  const warnings = events.filter(e => e.kind === "status" && /仅收到文字|已限制文件|部分输出已省略/.test(e.text));
  const active = live(status) && status !== "awaiting_approval";
  async function copy(value: string) {
    setCopyError(false);
    try {
      await navigator.clipboard.writeText(filePath(task.folder, value));
      setCopied(value);
      window.setTimeout(() => setCopied(""), 1500);
    } catch { setCopyError(true); }
  }
  return (
    <>
      <article className="message user">
        <div className="bubble"><pre>{task.instruction}</pre><small className="message-time">{when(task.createdAt)}</small></div>
      </article>
      <article className="message assistant">
        <div className="avatar"><img src="/brand/xiaoxiang-mark.png" alt="小象" /></div>
        <div className="bubble pc-reply">
          <div className={`pc-state ${status}`} role="status">
            {active ? <span className="tool-spinner" /> : status === "completed" ? <CircleCheck size={17} /> :
              status === "awaiting_approval" ? <ShieldCheck size={17} /> : <CircleAlert size={17} />}
            <strong>{label[status]}</strong>
            <small>{task.deviceName} · {task.modelName}</small>
          </div>
          {active && log.length > 0 && <p className="pc-progress">{log[log.length - 1].text}</p>}
          {warnings.map((e, i) => <p className="pc-progress" key={i}>{e.text}</p>)}
          {textOnly && !warnings.some(e => e.text.includes("仅收到文字")) &&
            <p className="pc-progress">本轮仅收到文字回复，未收到命令执行或文件变更记录。</p>}
          {log.length > 0 && (
            <details className="pc-log">
              <summary><ChevronRight size={15} />执行详情（{log.length}）</summary>
              <ol>{log.map((event, i) => (
                <li key={i}>
                  <time>{when(event.at)}</time>
                  {event.kind === "command" ? <pre dir="ltr"><Terminal size={14} /> {event.text}</pre> : <span>{event.text}</span>}
                </li>
              ))}</ol>
            </details>
          )}
          {replies.map((text, i) => (
            <div className="markdown-body" key={i}>
              <ReactMarkdown remarkPlugins={[remarkGfm]} disallowedElements={["img", "a"]} unwrapDisallowed>{text}</ReactMarkdown>
            </div>
          ))}
          {errors.map((e, i) => <p className="error" key={i}>{e.text}</p>)}
          {files.length > 0 && (
            <section className="pc-files" aria-label="文件变更">
              <small>电脑报告的文件变更 · {task.folder}</small>
              {files.map(file => (
                <div key={file}>
                  <FileText size={17} /><bdi>{file}</bdi>
                  <button type="button" className="pc-link" onClick={() => void copy(file)}>
                    {copied === file ? <><Check size={14} />已复制</> : <><Copy size={14} />复制路径</>}
                  </button>
                </div>
              ))}
            </section>
          )}
          {copyError && <p role="status">无法访问剪贴板，请选中路径手动复制。</p>}
        </div>
      </article>
    </>
  );
}

export function ComputerWorkspace({ api, userId, username, initialText, onBack, onOpenSidebar, pairCode, onClosePair }: Props) {
  const storageKey = `computer:last-task:${userId}`;
  // Keep only a task ID in this tab. Recover all content from the authenticated server.
  const [taskId, setTaskId] = useState(() => {
    try { return initialText === undefined && pairCode === undefined ? sessionStorage.getItem(storageKey) || "" : ""; }
    catch { return ""; }
  });
  const [data, setData] = useState<ComputerOverview>();
  const [deviceId, setDeviceId] = useState("");
  const [modelId, setModelId] = useState("");
  const [current, setCurrent] = useState<ComputerTask>();
  const task = current?.id === taskId ? current : undefined;
  const [earlier, setEarlier] = useState<ComputerTask[]>([]);
  const [draft, setDraft] = useState(initialText || "");
  const [dialog, setDialog] = useState<"devices" | "history" | undefined>(pairCode === undefined ? undefined : "devices");
  const [pairedId, setPairedId] = useState("");
  const [working, setWorking] = useState("");
  const [error, setError] = useState("");
  const [syncError, setSyncError] = useState("");
  const [taskError, setTaskError] = useState("");
  const [reload, setReload] = useState(0);
  const busy = useRef(false);
  const attempt = useRef<{ body: string; requestId: string } | undefined>(undefined);
  const pane = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const refresh = () => setReload(v => v + 1);

  useEffect(() => {
    try {
      if (taskId) sessionStorage.setItem(storageKey, taskId);
      else sessionStorage.removeItem(storageKey);
    } catch { /* Private browsing can disable storage. */ }
  }, [taskId, storageKey]);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number;
    async function check() {
      let delay = 8000;
      try {
        const next = await api<ComputerOverview>(root, { signal, cache: "no-store" });
        if (signal.aborted) return;
        setData(next);
        if (dialog === "devices" || !next.devices.some(d => d.online && (!deviceId || d.id === deviceId))) delay = 3000;
        setSyncError("");
        setModelId(id => id || next.defaultModelId || next.models[0]?.id || "");
        setDeviceId(id => id || next.devices.find(d => d.online)?.id || next.devices.find(d => d.preparing)?.id || next.devices[0]?.id || "");
      } catch (e) {
        if (!signal.aborted) setSyncError(e instanceof Error ? e.message : "设备列表更新失败");
      }
      if (!signal.aborted) timer = window.setTimeout(check, delay);
    }
    void check();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [api, reload, task?.status, dialog, deviceId]);

  // Each update is an authoritative snapshot. Never append a replayed delta twice
  // and never let a stale poll overwrite the user's approval or stop request.
  const summary = data?.tasks.find(t => t.id === taskId);
  useEffect(() => {
    if (!taskId || working) return;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number;
    async function poll() {
      try {
        const result = await api<{ task: ComputerTask }>(taskUrl(taskId), { signal, cache: "no-store" });
        if (signal.aborted || busy.current) return;
        setCurrent(result.task);
        setTaskError("");
        if (live(result.task.status)) timer = window.setTimeout(poll, result.task.status === "awaiting_approval" ? 3000 : 1100);
      } catch (e) {
        if (signal.aborted) return;
        setTaskError(e instanceof Error ? e.message : "暂时无法读取进度");
        timer = window.setTimeout(poll, 6000);
      }
    }
    void poll();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [api, taskId, working, reload, summary?.canContinue]);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    async function history(id?: string) {
      const previous: ComputerTask[] = [];
      while (id && previous.length < 3) {
        const result: {task: ComputerTask} = await api(taskUrl(id), { signal });
        if (signal.aborted) return;
        previous.unshift(result.task);
        id = result.task.previousTaskId;
        setEarlier([...previous]);
      }
    }
    setEarlier([]);
    // Older rounds are also independently accessible in history.
    void history(task?.previousTaskId).catch(() => undefined);
    return () => controller.abort();
  }, [api, task?.previousTaskId]);

  useLayoutEffect(() => {
    if (pane.current && follow.current) pane.current.scrollTop = pane.current.scrollHeight;
  }, [task, earlier]);

  function openTask(id = "") {
    if (busy.current) return;
    if ((id !== taskId || !id) && draft.trim() && !window.confirm("切换任务会清空当前未发送的文字，继续吗？")) return;
    if (id !== taskId || !id) {
      setTaskId(id);
      setDraft("");
      setCurrent(undefined);
      setEarlier([]);
      attempt.current = undefined;
      setTaskError("");
      setError("");
      follow.current = true;
    }
    setDialog(undefined);
  }

  const device = data?.devices.find(d => d.id === (task?.deviceId || deviceId));
  useEffect(() => {
    if (!pairedId || pairedId !== device?.id || !device.online) return;
    const timer = window.setTimeout(() => setPairedId(""), 6000);
    return () => window.clearTimeout(timer);
  }, [pairedId, device?.id, device?.online]);
  const upgrade = data && device && updateVersion(data, device);
  const model = data?.models.find(m => m.id === (task?.modelId || modelId));
  const other = data?.tasks.find(t => t.deviceId === device?.id && t.id !== taskId && live(t.status));
  const active = task && live(task.status);
  const pending = task?.status === "awaiting_approval";
  const canEdit = !taskId || Boolean(task?.canContinue);
  const preparing = device?.preparing && !device.online;
  const blocked = !data ? "正在检查设备…" :
    !data.devices.length ? "先配对一台电脑" :
    !device ? "请选择执行电脑" :
    preparing ? "可以先输入任务，电脑在线后再发送" :
    !device.online ? "电脑离线，请确认电脑已开机联网" :
    task && device.folder !== task.folder ? "工作文件夹已变更，请新建任务" :
    !model ? (data.models.length && !taskId ? "请重新选择执行模型" : "执行模型不可用，请联系管理员") :
    other ? "这台电脑还有未结束的任务" : "";
  const canSubmit = canEdit && !working && !blocked && !syncError && !taskError && Boolean(draft.trim());

  async function action(kind: "create" | "accept" | "decline" | "stop") {
    if (busy.current || (kind === "create" ? !canSubmit : !task)) return;
    let url = taskUrl(taskId);
    let body: string;
    if (kind === "create") {
      const input = { deviceId: device!.id, modelId: model!.id, instruction: draft, previousTaskId: task?.id };
      const request = JSON.stringify(input);
      // If the acknowledgement is lost, retry the same request, not another execution.
      if (attempt.current?.body !== request) {
        const requestId = Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, "0")).join("");
        attempt.current = { body: request, requestId };
      }
      body = JSON.stringify({ ...input, requestId: attempt.current.requestId });
      url = root + "/tasks";
    } else {
      url += kind === "stop" ? "/stop" : "/decision";
      body = JSON.stringify(kind === "stop" ? {} : { decision: kind });
    }
    busy.current = true;
    setWorking(kind);
    setError("");
    try {
      const result = await api<{ task: ComputerTask }>(url, { method: "POST", body });
      setCurrent(result.task);
      setTaskId(result.task.id);
      setTaskError("");
      if (kind === "create") {
        setDraft("");
        attempt.current = undefined;
        follow.current = true;
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "未能确认任务状态，请刷新进度。");
    } finally {
      busy.current = false;
      setWorking("");
      refresh();
    }
  }

  return (
    <section className="chat pc-work" aria-label="电脑执行">
      <header className="chat-header">
        <button className="mobile-menu" aria-label="打开导航" onClick={onOpenSidebar}><Menu size={20} /></button>
        <div className="chat-title">
          <strong>{task?.title || "电脑执行"}</strong>
          <span>{task ? `电脑执行 · ${task.deviceName}` : "新任务"}</span>
        </div>
        <nav aria-label="电脑任务">
          <button className="pc-link" onClick={() => setDialog("devices")} disabled={!data || !!working} aria-label="管理电脑"><Monitor size={16} /><span>管理电脑</span></button>
          <button className="pc-link" onClick={() => setDialog("history")} disabled={!data || !!working} aria-label="任务记录"><History size={16} /><span>任务记录</span></button>
          <button className="secondary" onClick={() => openTask()} disabled={!!working} aria-label="新建任务"><Plus size={16} />新任务</button>
        </nav>
      </header>
      <div className="messages" ref={pane} onScroll={e => {
        const el = e.currentTarget;
        follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 90;
      }}>
        {task ? (
          <>
            {earlier.map(round => <TaskOutput key={round.id} task={round} />)}
            <TaskOutput key={task.id} task={task} />
            {pending && (
              <section className="pc-approval" aria-label="本轮授权">
                <h3>允许小象在这台电脑上执行本轮任务吗？</h3>
                <p><Monitor size={15} /><bdi>{task.deviceName}</bdi></p>
                <p><Folder size={15} /><bdi>{task.folder}</bdi></p>
                <p>允许后，助手会运行命令，可能在工作文件夹内新建、修改或删除文件。任务所需内容将通过小象发送给模型服务。</p>
                <div>
                  <button className="secondary" disabled={!!working} onClick={() => void action("decline")}>拒绝</button>
                  <button className="primary" disabled={!!working || !!blocked || !!syncError || !!taskError} onClick={() => void action("accept")}>
                    <ShieldCheck size={16} />{working === "accept" ? "提交中…" : "允许本轮"}
                  </button>
                </div>
              </section>
            )}
          </>
        ) : taskId ? (
          <div className="pc-start" role="status">{taskError ? "无法读取此任务，可从任务记录重新选择。" : "正在读取任务…"}</div>
        ) : (
          <div className="pc-start">
            <img src="/brand/xiaoxiang-mark.png" width={48} height={48} alt="" />
            {!data ? <p>{syncError ? "未能读取设备和模型，请重试。" : "正在检查设备…"}</p>
              : preparing ? (
                <>
                  <h2>已绑定，正在准备运行组件</h2>
                  <p role="status">请保持「{device.name}」联网，并让小象电脑助手继续运行。首次下载约 200 MB，完成后这里会自动更新。</p>
                  <p>如果下载中断，请在这台 Mac 上重新打开启动器，无需再次绑定。</p>
                  <button type="button" className="pc-link" onClick={refresh}><RefreshCw size={15} />重新检查连接</button>
                </>
              ) : pairedId && deviceId === pairedId && !device?.online ? (
                <>
                  <h2>已绑定，正在等待电脑连接</h2>
                  <p role="status">请保持工作电脑开机联网，并打开「小象电脑助手」。连接后这里会自动更新。</p>
                  <button type="button" className="pc-link" onClick={() => setPairedId("")}>查看连接帮助</button>
                </>
              ) : !data.devices.length || (device && !device.online) ? (
                <>
                  <h2>{device ? "工作电脑离线" : "把工作电脑接入小象"}</h2>
                  <p>{device ? `请确认「${device.name}」已开机联网，打开「小象电脑助手」等待重连。`
                    : "首次使用请在工作电脑启用小象电脑助手，以后直接在网页里发任务。"}</p>
                  <Installer data={data} device={device} onPair={() => setDialog("devices")} />
                </>
              ) : (
                <>
                  <h2>想让小象在电脑上做什么？</h2>
                  {pairedId && pairedId === device?.id && <p role="status">已连接「{device.name}」</p>}
                  {upgrade && <button type="button" className="pc-link" onClick={() => setDialog("devices")}>
                    助手可更新至 v{upgrade}<ChevronRight size={15} />
                  </button>}
                  <p>把资料放进下方工作文件夹。发送后先核对电脑和目录，确认后才会开始执行。</p>
                  {other && <button className="secondary" onClick={() => openTask(other.id)}>
                    {label[other.status]} · {other.title}<ChevronRight size={16} />
                  </button>}
                </>
              )}
          </div>
        )}
      </div>
      <footer className="composer">
        <div className="pc-line">
          <button className="pc-link" onClick={onBack} disabled={!!working}><MessageSquare size={16} />智能对话</button>
          {!taskId ? (
            <>
              <select aria-label="执行电脑" value={device?.id || ""} disabled={!!working || !data?.devices.length} onChange={e => setDeviceId(e.target.value)}>
                {!device && <option value="">选择电脑</option>}
                {data?.devices.map(d => <option key={d.id} value={d.id}>{d.name} · {deviceStatus(d)}</option>)}
              </select>
              <select aria-label="电脑执行模型" value={model?.id || ""} disabled={!!working || !data?.models.length} onChange={e => setModelId(e.target.value)}>
                {!model && <option value="">执行模型</option>}
                {data?.models.map(m => <option key={m.id} value={m.id}>{m.name} · {m.model}</option>)}
              </select>
            </>
          ) : (
            <>
              <small>{task?.deviceName} {task && `· ${device ? deviceStatus(device) : "未连接"}`} {task && ` · ${task.modelName}`}</small>
              {active && !pending && (
                <button className="danger" disabled={!!working || task?.status === "stopping"} onClick={() => void action("stop")}>
                  <CircleStop size={16} />{task?.status === "stopping" || working === "stop" ? "正在停止…" : "停止执行"}
                </button>
              )}
            </>
          )}
        </div>
        {(task || (!taskId && device)) && (
          <div className="pc-folder"><Folder size={14} /><bdi>{task?.folder || device?.folder}</bdi></div>
        )}
        {error && <div className="chat-error" role="alert"><span>{error}</span></div>}
        {(syncError || taskError) ? (
          <div className="chat-error" role="status">
            <span>状态未更新 · {syncError || taskError}</span>
            <button onClick={refresh}><RefreshCw size={15} />重试</button>
          </div>
        ) : (canEdit || pending) && blocked && data && (
          <div className="pc-warning" role="status">
            {blocked}
            {other && <button className="pc-link" onClick={() => openTask(other.id)}>查看任务</button>}
          </div>
        )}
        {canEdit ? (
          <form className="composer-row" onSubmit={e => { e.preventDefault(); void action("create"); }}>
            <textarea aria-label="电脑任务要求" rows={2} maxLength={32000} value={draft} disabled={!!working}
              onChange={e => setDraft(e.target.value)}
              placeholder={task ? "继续提出修改要求，沿用这台电脑和模型" : "例如，把工作文件夹里的销售表按店铺汇总，另存为新文件"}
              onKeyDown={e => {
                if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                  e.preventDefault();
                  void action("create");
                }
              }} />
            <button type="submit" className="primary send" aria-label="提交电脑任务" disabled={!canSubmit}><Send size={18} /></button>
          </form>
        ) : task && !active && (
          <div className="pc-warning">本轮已结束。可新建任务切换电脑或模型。<button className="pc-link" onClick={() => openTask()}>新建任务</button></div>
        )}
      </footer>
      {dialog === "devices" && data && (
        <ComputerDialog title={pairCode === undefined ? "管理电脑" : "绑定工作电脑"} onClose={() => {
          setDialog(undefined);
          onClosePair();
        }}>
          <DeviceSettings data={data} api={api} pairCode={pairCode} username={username} onChange={id => {
            setDeviceId(id || "");
            setPairedId(id || "");
            if (id) {
              setDialog(undefined);
              onClosePair();
            }
            refresh();
          }} />
        </ComputerDialog>
      )}
      {dialog === "history" && data && (
        <ComputerDialog title="任务记录" onClose={() => setDialog(undefined)}>
          {data.tasks.length ? data.tasks.map(t => (
            <button className="pc-history" key={t.id} onClick={() => openTask(t.id)} aria-current={t.id === taskId}>
              <span>{t.title}<small>{when(t.createdAt)} · {t.deviceName} · {t.modelName}</small></span>
              <small>{label[t.status]}</small>
              <ChevronRight size={15} />
            </button>
          )) : <p>还没有电脑任务。任务开始后，可以在这里查看进度和结果。</p>}
        </ComputerDialog>
      )}
    </section>
  );
}
