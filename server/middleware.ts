import { NextFunction, Request, Response } from "express";
import { store } from "./db.js";
import { signToken, TOKEN_TTL_MS, uid, verifyToken } from "./security.js";
import type { Database, Role, User } from "./types.js";

declare global {
  namespace Express {
    interface Request {
      user?: User;
      desktopId?: string;
    }
  }
}

export function cookieValue(req: Request, name: string) {
  return req.headers.cookie?.split(";").map((item) => item.trim())
    .find((item) => item.startsWith(`${name}=`))?.slice(name.length + 1);
}

export function sessionCookieOptions() {
  return { httpOnly: true, sameSite: "strict" as const, secure: process.env.NODE_ENV === "production", path: "/" };
}

export function startSession(res: Response, user: User, secret: string, desktopId?: string) {
  const token = signToken({ sub: user.id, role: user.role, version: user.sessionVersion, desktopId }, secret);
  res.cookie("gplan_session", token, { ...sessionCookieOptions(), maxAge: TOKEN_TTL_MS });
  res.clearCookie("gplan_admin_tools", { ...sessionCookieOptions(), path: "/api/admin" });
}

export function invalidateSessions(user: User) {
  user.sessionVersion = uid("session");
  delete user.desktopShortcuts;
}

export function sessionUser(db: Database, payload: ReturnType<typeof verifyToken>) {
  if (!payload || payload.scope) return;
  const user = db.users.find((item) => item.id === payload.sub && item.enabled);
  if (!user || user.sessionVersion !== payload.version) return;
  if (payload.desktopId && !user.desktopShortcuts?.some(item =>
    item.id === payload.desktopId && item.expiresAt > Date.now())) return;
  return user;
}

export function auth(secret: string) {
  return async (req: Request, res: Response, next: NextFunction) => {
    const header = req.headers.authorization;
    const token = header?.startsWith("Bearer ") ? header.slice(7) : cookieValue(req, "gplan_session");
    const payload = token ? verifyToken(token, secret) : null;
    if (!payload || payload.scope) return res.status(401).json({ error: "未登录或登录已过期" });
    const user = sessionUser(await store.read(), payload);
    if (!user) return res.status(401).json({ error: "账号不可用或登录已过期" });
    req.desktopId = payload.desktopId;
    req.user = user;
    next();
  };
}

export function requireRole(role: Role) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (req.user?.role !== role) return res.status(403).json({ error: "权限不足" });
    next();
  };
}

export function asyncRoute(fn: (req: Request, res: Response) => Promise<unknown>) {
  return (req: Request, res: Response, next: NextFunction) => {
    fn(req, res).catch(next);
  };
}
