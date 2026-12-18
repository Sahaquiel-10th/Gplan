import { readFile } from "node:fs/promises";
import JSZip from "jszip";

const windowsSlot = Buffer.from("GPLAN_DESKTOP_ID_".padEnd(48, "X"), "ascii");
const workbench = "https://ai.miwuj.cn";

export function desktopFileName(username: string) {
  const safe = username.replace(/[\\/:*?"<>|\u0000-\u001f\u202a-\u202e\u2066-\u2069]/g, "_");
  return "小象工作台 - " + Array.from(safe).slice(0, 45).join("");
}

async function macShortcut(name: string, url: string) {
  const zip = new JSZip();
  const filename = name + ".webloc";
  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>URL</key><string>${url}</string></dict></plist>`;
  zip.file(filename, plist);
  // Archive Utility pairs this AppleDouble entry with the .webloc, restoring
  // Finder's custom-icon flag and the icns resource fork on extraction.
  const icon = await readFile(new URL("./assets/desktop-mac.appledouble", import.meta.url));
  zip.file("__MACOSX/._" + filename, icon);
  return zip.generateAsync({ type: "nodebuffer", platform: "UNIX" });
}

async function windowsShortcut(id: string) {
  // Each request gets a private copy. Only the fixed-size ID field is personalized.
  const file = await readFile(new URL("./assets/desktop-windows.exe", import.meta.url));
  const offset = file.indexOf(windowsSlot);
  if (offset < 0 || offset !== file.lastIndexOf(windowsSlot)) throw Error("Windows 启动器配置异常，请联系管理员");
  file.write(id, offset, windowsSlot.length, "ascii");
  return file;
}

export async function buildDesktopFile(platform: "mac" | "windows" | "url", username: string, id: string, origin?: string) {
  if (!/^[0-9a-f]{48}$/.test(id)) throw Error("桌面图标标识无效，请重新下载");
  const name = desktopFileName(username);
  // Never derive a launch target from a request host, URL parameter or filename.
  const local = process.env.NODE_ENV !== "production" && origin && /^http:\/\/(localhost|127\.0\.0\.1):\d{1,5}$/.test(origin);
  const url = `${local ? origin : workbench}/desktop#desktop=${id}`;
  if (platform === "windows") {
    return { filename: name + ".exe", bytes: await windowsShortcut(id) };
  }
  if (platform === "mac") {
    return { filename: name + ".zip", bytes: await macShortcut(name, url) };
  }
  return { filename: name + ".url", bytes: Buffer.from(`[InternetShortcut]\r\nURL=${url}\r\n`) };
}
