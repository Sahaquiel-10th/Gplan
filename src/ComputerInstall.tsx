import { useEffect, useState } from "react";
import { ChevronRight, Download, Monitor, RefreshCw } from "lucide-react";
import type { ComputerDevice, ComputerOverview } from "../shared/computer";
import type { ComputerApi } from "./ComputerSettings";

type Package = ComputerOverview["installers"][number];
type Platform = Package["platform"];
const platforms: Record<Platform, string> = { win32: "Windows 11 24H2+ · x64", darwin: "macOS 13.5+ · Apple 芯片" };

function detectOS() {
  const platform = navigator.platform || "";
  const mobile = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent) || (/Mac/i.test(platform) && navigator.maxTouchPoints > 1);
  return { mobile, platform: (/Mac/i.test(platform) ? "darwin" : "win32") as Platform, unknown: !/Mac|Win/i.test(platform) };
}

export function deviceOS(device: Pick<ComputerDevice, "platform">): Platform | undefined {
  return /^win/i.test(device.platform) ? "win32" : /^(mac|darwin)/i.test(device.platform) ? "darwin" : undefined;
}

function newer(available: string, current?: string) {
  if (!current) return false;
  const candidate = available.replace(/^v/, "").split(".").map(Number);
  const installed = current.replace(/^v/, "").split(".").map(Number);
  if (![...candidate, ...installed].every(Number.isFinite)) return false;
  for (let i = 0; i < Math.max(installed.length, candidate.length); i++) {
    const diff = (candidate[i] || 0) - (installed[i] || 0);
    if (diff) return diff > 0;
  }
  return false;
}

function available(data: ComputerOverview, platform?: Platform) {
  return data.installers?.find(pkg => pkg.platform === platform &&
    (platform === "darwin" ? pkg.arch === "arm64" : pkg.arch === "x64"));
}

export function updateVersion(data: ComputerOverview, device: ComputerDevice) {
  const pkg = available(data, deviceOS(device));
  return pkg && newer(pkg.version, device.version) ? pkg.version : "";
}

function downloadURL(pkg: Package) {
  try {
    const url = new URL(pkg.url, location.origin);
    return url.origin === location.origin && !url.username && !url.password ? url.href : "";
  } catch { return ""; }
}

export function Installer({ data, device, onPair }: {
  data: ComputerOverview;
  device?: ComputerDevice;
  onPair?: () => void;
}) {
  const detected = detectOS();
  const [platform, setPlatform] = useState<Platform>(detected.platform);
  const [requested, setRequested] = useState("");
  const pkg = available(data, platform);
  const url = pkg ? downloadURL(pkg) : "";
  const current = device && platform === deviceOS(device) ? device : undefined;
  const upgrade = current && updateVersion(data, current);
  const download = pkg && url && (data.enrollmentEnabled || data.devices.length > 0);
  const mac = platform === "darwin";

  if (detected.mobile) return (
    <p>请在工作电脑上登录小象，打开「电脑执行」下载完整版。已绑定的电脑可在此查看进度。</p>
  );

  return (
    <div className="pc-install">
      <div className="pc-install-actions">
        <select aria-label="安装包系统" value={platform} onChange={e => {
          setPlatform(e.target.value as Platform);
          setRequested("");
        }}>
          {Object.entries(platforms).map(([os, name]) => <option key={os} value={os}>{name}</option>)}
        </select>
        {download && (
          <a className="primary" href={url} download={pkg.filename} onClick={() => setRequested(url)}>
            <Download size={16} />{upgrade ? "下载新版" : current ? "重新下载" : "下载完整版"}
          </a>
        )}
      </div>
      {download ? (
        <>
          <small>
            {current?.version && `「${current.name}」v${current.version} · `}
            安装包 v{pkg.version} · {(pkg.bytes / 1048576).toFixed(1)} MB · {mac ? ".pkg" : ".exe"}
          </small>
          {!mac && <small>需要支持 MXC 沙箱的 Windows 11 24H2 或更高版本，系统架构为 x64。</small>}
          {requested === url && (
            <p role="status">请查看浏览器下载列表，下载后双击打开 {pkg.filename}。本页会自动检查电脑连接。</p>
          )}
          <ol>
            {current && <li>升级前请先结束正在执行的任务。重新运行新版安装包即可更新。</li>}
            <li>{mac ? "双击 .pkg 文件，按系统提示安装。登录电脑后助手会自动启动。" : "双击 .exe 文件，确认安装并选择是否登录时启动。"}</li>
            <li>首次启动会打开工作台。请登录自己的账号，核对设备与工作文件夹后确认绑定。</li>
          </ol>
          <small>试点安装包尚未签名。{detected.unknown && "请先核对系统型号。"}若系统或公司策略阻止安装，请联系管理员。</small>
          <details>
            <summary>启动、升级与卸载</summary>
            <p>{mac ? "从访达的个人文件夹进入「应用程序」，打开「小象电脑助手」。" : "从开始菜单打开「小象电脑助手」。"}可在助手里重新查看配对码。</p>
            <p>升级前先结束电脑任务，下载新版并重新运行。回到「管理电脑」核对助手版本和在线状态。</p>
            <p>卸载前请在「管理电脑」解绑。{mac ? "然后打开助手选择卸载。" : "然后从系统设置的「已安装的应用」卸载「小象电脑助手」。"}</p>
            <small>SHA-256</small>
            <code dir="ltr">{pkg.sha256}</code>
          </details>
        </>
      ) : (
        <p>{data.enrollmentEnabled || data.devices.length ? "暂时没有适用的安装包，请检查系统选择或联系管理员。" : "目前未开放新电脑配对，请联系管理员。"}</p>
      )}
      {onPair && data.enrollmentEnabled &&
        <button type="button" className="pc-link" onClick={onPair}>已安装，手动输入配对码<ChevronRight size={15} /></button>}
    </div>
  );
}

export function ComputerInstallPanel({ api, onOpen }: { api: ComputerApi; onOpen: () => void }) {
  const [data, setData] = useState<ComputerOverview>();
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number;
    async function load() {
      try {
        const result = await api<ComputerOverview>("/api/computer", { signal, cache: "no-store" });
        if (signal.aborted) return;
        setData(result);
        setError("");
      } catch (e) {
        if (!signal.aborted) setError(e instanceof Error ? e.message : "无法读取安装包信息");
      }
      if (!signal.aborted) timer = window.setTimeout(load, 8000);
    }
    void load();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [api, revision]);
  const existing = data?.devices.filter(d => deviceOS(d) === detectOS().platform) || [];
  return (
    <section className="account-panel pc-install-panel" aria-label="小象电脑助手完整版">
      <div className="account-panel-title"><Monitor size={18} /><h3>小象电脑助手 · 完整版</h3></div>
      <p>桌面图标用于快速登录。安装完整版后，可在网页中授权小象处理工作文件夹里的资料。</p>
      {data && !error && (
        <>
          <Installer data={data} device={existing.length === 1 ? existing[0] : undefined} />
          {!!data.devices.length && <div className="pc-installed">
            {data.devices.map(d => (
              <small key={d.id}>{d.name} · {d.online ? "在线" : "离线"}{d.version && ` · v${d.version}`}
                {updateVersion(data, d) && ` · 可更新至 v${updateVersion(data, d)}`}</small>
            ))}
          </div>}
        </>
      )}
      {!data && !error && <p role="status">正在检查可用版本…</p>}
      {error && <p role="alert">{error}<button className="pc-link" onClick={() => setRevision(v => v + 1)}><RefreshCw size={14} />重试</button></p>}
      <button type="button" className="secondary" onClick={onOpen}>进入电脑执行<ChevronRight size={15} /></button>
    </section>
  );
}
