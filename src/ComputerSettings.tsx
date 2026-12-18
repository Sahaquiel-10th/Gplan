import { useEffect, useRef, useState, type ReactNode } from "react";
import { Folder, Link2, Monitor, Save, Unlink, X } from "lucide-react";
import { Installer, deviceOS, deviceStatus, updateVersion } from "./ComputerInstall";
import { isCode, normalizeCode } from "./computerPairing";
import type { ComputerDevice, ComputerModel, ComputerModels as Settings, ComputerOverview } from "../shared/computer";

export type ComputerApi = <T>(path: string, options?: RequestInit) => Promise<T>;
type ModelOption = ComputerModel & { protocol: string; kind: string; enabled: boolean; hasApiKey: boolean };

export function ComputerModels({ api, models }: { api: ComputerApi; models: ModelOption[] }) {
  const [settings, setSettings] = useState<Settings>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const endpoint = "/api/admin/computer-models";
  const eligible = models.filter(m => m.kind === "chat" && m.protocol === "openai" && m.enabled && m.hasApiKey);
  const selected = eligible.filter(model => settings?.modelIds.includes(model.id));
  const defaultId = selected.find(model => model.id === settings?.defaultModelId)?.id || selected[0]?.id || "";

  useEffect(() => {
    const controller = new AbortController();
    api<Settings>(endpoint, { signal: controller.signal })
      .then(setSettings)
      .catch(err => { if (!controller.signal.aborted) setError(err.message); });
    return () => controller.abort();
  }, [api]);

  function change(modelIds: string[], id: string) {
    setSaved(false);
    setError("");
    setSettings({ modelIds, defaultModelId: modelIds.includes(id) ? id : modelIds[0] || "" });
  }

  async function save() {
    if (!settings || busy) return;
    const updated = { modelIds: selected.map(model => model.id), defaultModelId: defaultId };
    setSaved(false);
    setError("");
    setBusy(true);
    try {
      setSettings(await api<Settings>(endpoint, { method: "PUT", body: JSON.stringify(updated) }));
      setSaved(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : "模型设置未保存，请重试。");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="pc-models" aria-labelledby="pc-model-title">
      <h3 id="pc-model-title">电脑执行模型</h3>
      <p>勾选员工可用的模型，单独指定新任务的默认模型。普通聊天设置保持不变。</p>
      <p>在「模型配置」里接入并启用 OpenAI 兼容聊天模型。请先确认上游支持 <code>/responses</code>、流式返回和工具调用。</p>
      {settings ? (
        <form onSubmit={e => { e.preventDefault(); void save(); }}>
          {eligible.length ? eligible.map(model => {
            const checked = selected.some(entry => entry.id === model.id);
            return (
              <div key={model.id} className="pc-model-row">
                <label>
                  <input type="checkbox" checked={checked} disabled={busy} onChange={() => {
                    const ids = selected.map(entry => entry.id);
                    change(checked ? ids.filter(id => id !== model.id) : [...ids, model.id], defaultId);
                  }} />
                  <span>{model.name}<small>{model.model}</small></span>
                </label>
                <label>
                  <input type="radio" name="computer-default" aria-label={`将${model.name}设为电脑执行默认模型`}
                    checked={model.id === defaultId} disabled={!checked || busy}
                    onChange={() => change(selected.map(entry => entry.id), model.id)} />
                  新任务默认
                </label>
              </div>
            );
          }) : <p>尚无符合条件的模型，请在「模型配置」中检查接入协议、密钥和启用状态。</p>}
          {!selected.length && <p>保存空列表后，员工将无法发起新的电脑任务。</p>}
          <button type="submit" className="primary" disabled={busy}>
            <Save size={16} />{busy ? "保存中…" : "保存电脑执行设置"}
          </button>
        </form>
      ) : !error && <p role="status">正在读取设置…</p>}
      {error && <p className="error" role="alert">{error}</p>}
      {saved && <p className="notice" role="status">设置已保存。{defaultId ? "员工可以在新任务中选择模型。" : "新任务已停用。"}</p>}
    </section>
  );
}

export function ComputerDialog({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const node = ref.current!;
    node.showModal();
    return () => node.close();
  }, []);
  return (
    <dialog ref={ref} className="pc-dialog" aria-label={title} onCancel={onClose}>
      <header>
        <h3>{title}</h3>
        <button type="button" className="icon-btn" onClick={onClose} aria-label="关闭"><X size={18} /></button>
      </header>
      <div className="pc-dialog-body">{children}</div>
    </dialog>
  );
}

type PairPreview = Pick<ComputerDevice, "id" | "name" | "platform" | "folder" | "version">;

function deviceLabel(device: PairPreview) {
  const os = deviceOS(device);
  return (os === "win32" ? "Windows" : os === "darwin" ? "macOS" : device.platform)
    + (device.version ? " · v" + device.version : "");
}

export function DeviceSettings({ data, api, username, pairCode, onChange }: {
  data: ComputerOverview;
  api: ComputerApi;
  username: string;
  pairCode?: string;
  onChange: (id?: string) => void;
}) {
  const [code, setCode] = useState(pairCode || "");
  const [preview, setPreview] = useState<{ code: string; device: PairPreview }>();
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [lookupError, setLookupError] = useState("");
  const [lookup, setLookup] = useState(0);
  const normalized = normalizeCode(code);
  const device = preview?.code === normalized ? preview.device : undefined;
  const pairing = pairCode !== undefined || !!code;
  // Looking up the device never grants it access. Only the separate user action
  // below can bind the exact code and computer that were reviewed together.
  useEffect(() => {
    setConfirmed(false);
    setPreview(undefined);
    setLookupError("");
    if (!isCode(normalized) || !data.enrollmentEnabled) return;
    const controller = new AbortController();
    const { signal } = controller;
    const timer = window.setTimeout(() => {
      api<{ device: PairPreview }>("/api/computer/pair/preview", {
        signal, method: "POST", body: JSON.stringify({ code: normalized }), cache: "no-store"
      }).then(result => {
        if (!signal.aborted) setPreview({ code: normalized, device: result.device });
      }).catch(e => { if (!signal.aborted) setLookupError(e.message || "暂时无法核对电脑"); });
    }, 250);
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [api, data.enrollmentEnabled, normalized, lookup]);

  async function update(removeId?: string) {
    if (busy || (!removeId && !(device && confirmed))) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      if (removeId) {
        await api(`/api/computer/devices/${encodeURIComponent(removeId)}`, { method: "DELETE" });
        setNotice("已解除绑定");
        onChange();
      } else {
        const result = await api<{ deviceId: string }>("/api/computer/pair", {
          method: "POST", body: JSON.stringify({ code: normalized, deviceId: device!.id })
        });
        if (result.deviceId !== device!.id) throw new Error("电脑信息已变更，请刷新后核对绑定结果。");
        setCode("");
        onChange(result.deviceId);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "暂时无法更新设备，请重试。");
      setConfirmed(false);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      {data.enrollmentEnabled ? (
        <section className="pc-pair">
          <label htmlFor="pc-pair-code">一次性配对码</label>
          <input id="pc-pair-code" type="text" placeholder="输入 10 位配对码" autoComplete="off" disabled={busy}
            value={code} spellCheck={false} maxLength={20} onChange={e => { setCode(e.target.value); setError(""); }} />
          {lookupError ? (
            <p className="error" role="alert">{lookupError}
              <button type="button" className="pc-link" onClick={() => setLookup(v => v + 1)}>重新核对</button>
            </p>
          ) : device ? (
            <>
              <section className="pc-review" aria-label="待绑定的电脑">
                <strong><Monitor size={16} /><bdi>{device.name}</bdi></strong>
                <small>{deviceLabel(device)}</small>
                <p><Folder size={15} />工作文件夹</p>
                <bdi>{device.folder}</bdi>
              </section>
              <p>绑定后，账号「{username}」可向这台电脑发起任务。每轮执行前仍需确认。</p>
              <label className="pc-consent">
                <input type="checkbox" checked={confirmed} disabled={busy} onChange={e => setConfirmed(e.target.checked)} />
                这是我本人使用的电脑，我已核对设备和工作文件夹
              </label>
              <button type="button" className="primary" disabled={!confirmed || busy} onClick={() => void update()}>
                <Link2 size={16} />{busy ? "正在绑定…" : "确认绑定"}
              </button>
            </>
          ) : isCode(normalized) ? <p role="status">正在核对电脑…</p>
            : <p>在工作电脑打开「小象电脑助手」查看配对码，10 分钟内有效。请勿使用他人发来的配对码。</p>}
        </section>
      ) : <p>目前未开放新电脑配对，请联系管理员。</p>}
      {notice && <p className="notice" role="status">{notice}</p>}
      {error && <p className="error" role="alert">{error}</p>}
      {!pairing && data.devices.map(d => (
        <div className="pc-device-row" key={d.id}>
          <Monitor size={18} />
          <div>
            <strong>{d.name}</strong>
            <small>{deviceLabel(d)} · {deviceStatus(d)} · {d.folder}</small>
            {updateVersion(data, d) && <small>可更新至 v{updateVersion(data, d)}</small>}
          </div>
          <button type="button" className="pc-link" disabled={busy} onClick={() => {
            if (window.confirm(`解除与「${d.name}」的绑定？此后需要重新配对才能使用这台电脑。`)) void update(d.id);
          }}><Unlink size={15} />解绑</button>
        </div>
      ))}
      {!pairing && <Installer data={data} device={data.devices.length === 1 ? data.devices[0] : undefined} />}
    </>
  );
}
