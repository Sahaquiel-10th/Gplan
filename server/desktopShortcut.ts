import { randomBytes } from "node:crypto";
import { Router, type Request } from "express";
import type { Store } from "./db.js";
import { buildDesktopFile } from "./desktopFiles.js";
import { asyncRoute, auth, cookieValue, sessionCookieOptions, sessionUser, startSession } from "./middleware.js";
import { hashToken, verifyToken } from "./security.js";
import { publicUser } from "./serializers.js";
import type { User } from "./types.js";

const lifetime = 180 * 24 * 60 * 60 * 1000;
const deviceCookie = "gplan_desktop";
const path = "/api/auth/desktop";

function currentDevice(req: Request) {
  const value = cookieValue(req, deviceCookie);
  return value && /^[A-Za-z0-9_-]{43}$/.test(value) ? value : undefined;
}

function activeShortcuts(user: User) {
  return user.desktopShortcuts?.filter(s => s.expiresAt > Date.now()) ?? [];
}

export function desktopShortcutRouter(store: Store, secret: string) {
  const router = Router();
  router.use((req, res, next) => {
    const site = req.get("Sec-Fetch-Site");
    if ((site && site !== "same-origin") || (req.method !== "GET" && !req.is("application/json"))) {
      return res.status(403).json({ error: "请从工作台打开桌面快捷方式" });
    }
    next();
  });

  // The file contains only a random selector. The second factor stays in the original browser.
  router.post("/login", asyncRoute(async (req, res) => {
    const id = req.body?.id;
    const device = currentDevice(req);
    const invalid = () => res.status(401).json({ error: "图标已失效或未绑定此浏览器。请在默认浏览器登录后，到「账号设置」重新下载。" });
    if (!device || typeof id !== "string" || !/^[a-f0-9]{48}$/.test(id)) return invalid();
    const db = await store.read();
    const hash = hashToken(device);
    const user = db.users.find(u => u.enabled && u.desktopShortcuts?.some(s =>
      s.id === id && s.deviceHash === hash && s.expiresAt > Date.now()));
    if (!user) return invalid();
    const session = verifyToken(cookieValue(req, "gplan_session") || "", secret);
    const current = sessionUser(db, session);
    if (current && current.id !== user.id) {
      return res.status(409).json({ error: "浏览器正在使用其他账号。请刷新页面，退出当前账号后再双击图标。" });
    }
    // Keep an existing password session independent of the shortcut.
    if (!current || session?.desktopId) startSession(res, user, secret, id);
    res.json({ user: publicUser(user) });
  }));

  router.use(auth(secret));
  router.get("/", (req, res) => {
    const active = activeShortcuts(req.user!);
    const device = currentDevice(req);
    const hash = device && hashToken(device);
    res.json({ count: active.length, expiresAt: active.find(s => s.deviceHash === hash)?.expiresAt ?? null });
  });

  // An old tab must not create or revoke a different employee's shortcut.
  router.use((req, res, next) => {
    if (req.body?.userId !== req.user!.id) return res.status(409).json({ error: "登录账号已变更，请刷新页面" });
    next();
  });
  router.post("/", asyncRoute(async (req, res) => {
    const previous = currentDevice(req);
    const previousHash = previous && hashToken(previous);
    const result = await store.mutate(db => {
      const user = db.users.find(u => u.enabled && u.id === req.user!.id)!;
      const active = activeShortcuts(user);
      const existing = active.find(s => s.deviceHash === previousHash);
      // A shortcut session cannot bind a new browser or extend its own lifetime.
      if (req.desktopId && existing?.id !== req.desktopId) return null;
      const device = existing ? previous! : randomBytes(32).toString("base64url");
      const shortcut = {
        id: existing?.id ?? randomBytes(24).toString("hex"),
        deviceHash: hashToken(device),
        expiresAt: req.desktopId ? existing!.expiresAt : Date.now() + lifetime
      };
      user.desktopShortcuts = [...active.filter(s => s !== existing).slice(-9), shortcut];
      return { device, id: shortcut.id, expiresAt: shortcut.expiresAt, count: user.desktopShortcuts.length };
    });
    if (!result) return res.status(403).json({ error: "请使用密码登录后再下载" });
    const { device, ...status } = result;
    res.cookie(deviceCookie, device, { ...sessionCookieOptions(), path, maxAge: result.expiresAt - Date.now() });
    res.json(status);
  }));

  router.post("/download", asyncRoute(async (req, res) => {
    const platform = req.body.platform;
    if (platform !== "mac" && platform !== "windows" && platform !== "url") {
      return res.status(400).json({ error: "请选择电脑系统" });
    }
    const device = currentDevice(req);
    const hash = device && hashToken(device);
    const bound = activeShortcuts(req.user!).find(s => s.deviceHash === hash && s.id === req.body.id);
    if (!bound) return res.status(403).json({ error: "未找到本机绑定，请允许本站使用 Cookie 后重新下载。" });
    const file = await buildDesktopFile(platform, req.user!.username, bound.id, req.get("Origin"));
    res.attachment(file.filename).type(platform === "mac" ? "application/zip" : "application/octet-stream").send(file.bytes);
  }));

  router.delete("/", asyncRoute(async (req, res) => {
    const device = currentDevice(req);
    const hash = device && hashToken(device);
    const local = await store.mutate(db => {
      const user = db.users.find(u => u.id === req.user!.id)!;
      const bound = user.desktopShortcuts?.some(s => s.deviceHash === hash);
      delete user.desktopShortcuts;
      return bound;
    });
    if (local) res.clearCookie(deviceCookie, { ...sessionCookieOptions(), path });
    if (req.desktopId) res.clearCookie("gplan_session", sessionCookieOptions());
    res.json({ signedOut: Boolean(req.desktopId) });
  }));
  return router;
}
