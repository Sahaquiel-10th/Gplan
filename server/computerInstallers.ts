import { createHash } from "node:crypto";
import { createReadStream, lstatSync } from "node:fs";
import path from "node:path";
import type { RequestHandler } from "express";
import type { ComputerInstaller } from "../shared/computer.js";
import release from "./computerInstallers.json";

export type Asset = Omit<ComputerInstaller, "url"> & { runtimeVersion?: string };
const runtime = "Xiaoxiang-Runtime-darwin-arm64.zip";
const launcher = "Xiaoxiang-Launcher-darwin-arm64.zip";
export function computerInstallers(directory: string, enabled: boolean, assets = release as Asset[]) {
  const verified: (ComputerInstaller & { runtimeVersion?: string })[] = [];
  const file = (asset: Asset) => path.join(directory, "installers", asset.version, asset.filename);
  // Hash outside the event loop's synchronous startup path. Missing / incomplete
  // packages must never disable chat or expose half-uploaded executables.
  async function verify(asset: Asset) {
    const allowed = asset.platform === "win32" && asset.arch === "x64"
      ? ["Xiaoxiang-Setup-win32-x64.exe"] : asset.platform === "darwin" && asset.arch === "arm64" ? [launcher, runtime] : [];
    if (!allowed.includes(asset.filename) || !/^\d+\.\d+\.\d+$/.test(asset.version)) return;
    try {
      const stat = lstatSync(file(asset));
      if (!stat.isFile() || stat.size !== asset.bytes) throw new Error();
      const digest = createHash("sha256");
      for await (const chunk of createReadStream(file(asset))) digest.update(chunk);
      if (digest.digest("hex") !== asset.sha256) throw new Error();
      const prefix = asset.filename === runtime ? "/api/computer/agent/runtime/" : "/api/computer/installers/";
      verified.push({ ...asset, url: prefix + asset.version + "/" + asset.filename });
    } catch {
      if (process.env.NODE_ENV === "production") console.error(JSON.stringify({event: "computer_installer_unavailable", filename: asset.filename}));
    }
  }
  const ready = Promise.all(enabled ? assets.map(verify) : []);
  // A launcher-only fix may reuse the exact same reviewed runtime and its cache.
  const list = () => verified.filter(a => a.filename !== runtime && (a.filename !== launcher ||
    verified.some(b => b.filename === runtime && b.version === (a.runtimeVersion || a.version))));
  const serve = (runtimeOnly: boolean): RequestHandler => (req, res, next) => {
    const asset = (runtimeOnly ? verified.filter(a => a.filename === runtime) : list())
      .find(a => a.filename === req.params.filename && a.version === req.params.version);
    if (!asset) return void res.status(404).json({error: "此版本暂不可下载，请刷新工作台。"});
    res.set("X-Accel-Buffering", "no");
    res.set("Cache-Control", "private, no-store");
    res.set("X-Checksum-Sha256", asset.sha256);
    res.download(file(asset), asset.filename, {cacheControl: false}, err => {
      if (!err) return;
      if (res.headersSent) return next(err);
      res.status(503).json({error: "安装包暂不可用，请刷新后重试。"});
    });
  };
  return { list, download: serve(false), runtime: serve(true), ready };
}
