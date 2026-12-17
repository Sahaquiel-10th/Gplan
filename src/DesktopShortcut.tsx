import { useEffect, useState } from "react";
import { Download, Monitor } from "lucide-react";

type Platform = "windows" | "mac";
type Status = { count: number; expiresAt: number | null };
type Props = {
  user: { id: string; username: string };
  api: <T>(path: string, options?: RequestInit) => Promise<T>;
};

const endpoint = "/api/auth/desktop";

function downloadShortcut(platform: Platform, username: string, id: string) {
  const origin = window.location.origin;
  // A distinct path also boots the app if a browser reuses an existing workbench tab.
  const url = `${origin}/desktop#desktop=${id}`;
  const windows = platform === "windows";
  const file = windows
    ? `[InternetShortcut]\r\nURL=${url}\r\nIconFile=${origin}/favicon.ico\r\nIconIndex=0\r\n`
    : `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>URL</key><string>${url.replace(/&/g, "&amp;")}</string></dict></plist>`;
  const name = username.replace(/[\\/:*?"<>|\u0000-\u001f\u202a-\u202e\u2066-\u2069]/g, "_").slice(0, 50);
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob([file], { type: "application/octet-stream" }));
  link.download = `小象工作台 - ${name}.${windows ? "url" : "webloc"}`;
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(link.href), 30000);
}

export function DesktopShortcut({ api, user }: Props) {
  const [platform, setPlatform] = useState<Platform>(/Mac/i.test(navigator.platform) ? "mac" : "windows");
  const [status, setStatus] = useState<Status>();
  const [busy, setBusy] = useState<"loading" | "download" | "revoke" | null>("loading");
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

  async function update(action: "download" | "revoke") {
    if (action === "revoke" && !window.confirm("停用此账号在所有电脑上的桌面图标？通过图标登录的会话也将退出。")) return;
    setError("");
    setNotice("");
    setBusy(action);
    try {
      const body = JSON.stringify({ userId: user.id });
      if (action === "download") {
        const result = await api<Status & { id: string }>(endpoint, { method: "POST", body });
        const checked = await api<Status>(endpoint);
        if (!checked.expiresAt) throw new Error("浏览器未保存登录信息，请允许本站使用 Cookie 后重试。");
        downloadShortcut(platform, user.username, result.id);
        setStatus(checked);
        setNotice("已开始下载。如果文件在「下载」文件夹里，把它拖到桌面即可。");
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
        "请用电脑的默认浏览器下载，保存到桌面。以后双击图标，就能自动登录你的工作台。"}</p>
      {!mobile && <>
        <div className="shortcut-file">
          <img src="/favicon.png" width="36" height="36" alt="" />
          <div><strong>小象工作台</strong><small>{user.username}</small></div>
          <select aria-label="电脑系统" disabled={!!busy} value={platform} onChange={e => setPlatform(e.target.value as Platform)}>
            <option value="windows">Windows</option>
            <option value="mac">macOS</option>
          </select>
        </div>
        <button className="primary" disabled={!!busy} onClick={() => update("download")}>
          <Download size={16} />{busy === "download" ? "正在生成…" : "下载桌面图标"}
        </button>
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
