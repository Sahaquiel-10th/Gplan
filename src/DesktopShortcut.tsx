import { useEffect, useState } from "react";
import { Download, Monitor } from "lucide-react";

type Platform = "windows" | "mac";
type Action = "download" | "url" | "revoke";
type Status = { count: number; expiresAt: number | null };
type Props = {
  user: { id: string; username: string };
  api: <T>(path: string, options?: RequestInit) => Promise<T>;
};

const endpoint = "/api/auth/desktop";

async function downloadShortcut(platform: Platform | "url", userId: string, id: string) {
  const response = await fetch(endpoint + "/download", {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ platform, userId, id })
  });
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    throw new Error(data.error || "下载失败，请稍后重试。");
  }
  const filename = response.headers.get("Content-Disposition")?.match(/filename\*=UTF-8''([^;]+)/i)?.[1];
  const extension = platform === "mac" ? ".zip" : platform === "windows" ? ".exe" : ".url";
  if (!filename || !filename.endsWith(extension)) throw new Error("下载文件格式异常，请刷新工作台后重试。");
  const link = document.createElement("a");
  link.download = decodeURIComponent(filename);
  link.href = URL.createObjectURL(await response.blob());
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(link.href), 30000);
}

export function DesktopShortcut({ api, user }: Props) {
  const [platform, setPlatform] = useState<Platform>(/Mac/i.test(navigator.platform) ? "mac" : "windows");
  const [status, setStatus] = useState<Status>();
  const [busy, setBusy] = useState<"loading" | Action | null>("loading");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const mobile = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent) ||
    (/Mac/i.test(navigator.platform) && navigator.maxTouchPoints > 1);

  useEffect(() => {
    let active = true;
    api<Status>(endpoint)
      .then(data => { if (active) setStatus(data); })
      .catch(err => { if (active) setError(err.message); })
      .finally(() => { if (active) setBusy(null); });
    return () => { active = false; };
  }, [api, user.id]);

  async function update(action: Action) {
    if (action === "revoke" && !window.confirm("停用此账号在所有电脑上的桌面图标？通过图标登录的会话也将退出。")) return;
    setError("");
    setNotice("");
    setBusy(action);
    try {
      const body = JSON.stringify({ userId: user.id });
      if (action !== "revoke") {
        const result = await api<Status & { id: string }>(endpoint, { method: "POST", body });
        await downloadShortcut(action === "url" ? "url" : platform, user.id, result.id);
        setStatus({ count: result.count, expiresAt: result.expiresAt });
        setNotice(action === "url" ? "已开始下载备用网址文件，图标由系统决定。" :
          platform === "mac" ? "请用 Mac 自带的「归档实用工具」解压。若已自动解压，直接把小象图标拖到桌面即可。" :
          "已开始下载。把小象启动器拖到桌面即可，无需安装。");
      } else {
        const result = await api<{ signedOut: boolean }>(endpoint, { method: "DELETE", body });
        if (result.signedOut) return window.location.replace("/");
        setStatus({ count: 0, expiresAt: null });
        setNotice("已停用所有桌面图标。");
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "操作失败，请重试");
    } finally {
      setBusy(null);
    }
  }

  return (
    <section className="account-panel desktop-shortcut" aria-labelledby="shortcut-title">
      <div className="account-panel-title"><Monitor size={18} /><h3 id="shortcut-title">桌面快捷方式</h3></div>
      <p>{mobile ? "请在电脑的默认浏览器里登录工作台，进入「账号设置」下载图标。" :
        "请用电脑的默认浏览器下载。以后双击桌面上的小象图标，就能自动登录你的工作台。"}</p>
      {!mobile && <>
        <div className="shortcut-file">
          <img src="/brand/xiaoxiang-mark.png" width="40" height="40" alt="" />
          <div><strong>小象工作台</strong><small>{user.username}</small></div>
          <select aria-label="电脑系统" disabled={!!busy} value={platform} onChange={e => {
            setPlatform(e.target.value as Platform);
            setNotice("");
            setError("");
          }}>
            <option value="windows">Windows</option>
            <option value="mac">macOS</option>
          </select>
        </div>
        <div className="shortcut-download">
          <button className="primary" disabled={!!busy} onClick={() => update("download")}>
            <Download size={16} />{busy === "download" ? "正在生成…" : "下载桌面图标"}
          </button>
          {platform === "windows" && <button className="secondary" disabled={!!busy} onClick={() => update("url")}>
            {busy === "url" ? "正在生成…" : "备用网址文件"}
          </button>}
        </div>
        <small>{platform === "mac"
          ? "双击下载的 ZIP 解压，再把里面的小象图标拖到桌面。"
          : "启动器为未签名的 .exe 文件，首次打开可能出现系统提示。若公司电脑限制运行，请选备用网址文件。"}</small>
      </>}
      <small>仅限个人电脑。{status?.expiresAt ? `本机免登录有效至 ${new Date(status.expiresAt).toLocaleDateString("zh-CN")}` : "免登录有效期为 180 天"}，退出账号后图标仍可用。修改密码会停用所有图标。</small>
      {!!status?.count && <div className="shortcut-revoke">
        <span>已绑定 {status.count} 个浏览器</span>
        <button className="ghost" disabled={!!busy} onClick={() => update("revoke")}>停用全部图标</button>
      </div>}
      {error && <div role="alert" className="error">{error}</div>}
      {notice && <div role="status" className="notice">{notice}</div>}
    </section>
  );
}
