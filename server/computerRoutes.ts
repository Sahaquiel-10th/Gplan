import { Router, type Request, type RequestHandler } from "express";
import type { Store } from "./db.js";
import type { Database, User } from "./types.js";
import { computerInstallers, type Asset } from "./computerInstallers.js";
import { hashToken, uid } from "./security.js";
import { createComputerGateway } from "./computerGateway.js";
import { ComputerError, ComputerTasks } from "./computerTasks.js";

type Options = { directory: string; assets?: Asset[]; selfService?: boolean; enrollmentKey?: string; clock?: () => number; fetchImpl?: typeof fetch };
function bearer(req: Request) {
  return /^Bearer ([^\s]{1,512})$/.exec(req.headers.authorization || "")?.[1] || "";
}
function id(req: Request) { return String(req.params.id); }

export function computerRoutes(store: Store, login: RequestHandler, options: Options) {
  const router = Router(), admin = Router();
  let tasks: ComputerTasks;
  try {
    tasks = new ComputerTasks(options.directory, options.enrollmentKey?.trim() || "", options.clock, options.selfService);
  } catch {
    // A corrupt local receipt must not bring down chat or permit a fresh dispatch.
    console.error(JSON.stringify({ event: "computer_storage_unavailable" }));
    const unavailable: RequestHandler = (_req, res) => {
      res.status(503).json({ error: "电脑执行暂不可用，请联系管理员核对任务存储。" });
    };
    router.use(unavailable);
    admin.use(unavailable);
    return { router, admin };
  }
  const attempts = new Map<string, { n: number; expires: number }>();
  function limit(key: string, max: number) {
    const now = Date.now();
    if (attempts.size >= 500) for (const [k, v] of attempts) if (v.expires <= now) attempts.delete(k);
    const hit = attempts.get(key);
    if (!hit || hit.expires <= now) {
      if (attempts.size >= 5000) throw new ComputerError("请稍后再试", 429);
      attempts.set(key, { n: 1, expires: now + 60000 });
    } else if (++hit.n > max) throw new ComputerError("操作过于频繁，请稍后再试", 429);
  }
  function handle(action: (req: Request, db: Database, user: User) => unknown): RequestHandler {
    return async (req, res) => {
      try {
        const db = await store.read();
        tasks.sweep(db);
        res.json(action(req, db, req.user!));
      } catch (e) {
        if (e instanceof ComputerError) res.status(e.status).json({error: e.message});
        else res.status(500).json({ error: "电脑任务状态暂时无法保存，请先核对结果，避免重复操作。" });
      }
    };
  }

  const sameOrigin: RequestHandler = (req, res, next) => {
    const site = req.get("Sec-Fetch-Site");
    if ((site && site !== "same-origin") || (["POST", "PUT"].includes(req.method) && !req.is("application/json"))) {
      res.status(403).json({ error: "请从小象工作台操作" });
      return;
    }
    req.body ??= {};
    next();
  };
  router.use("/v1", createComputerGateway({
    fetchImpl: options.fetchImpl,
    authorize: async token => tasks.authorize(await store.read(), token),
    onUsage: async (grant, usage) => {
      await store.mutate(db => {
        db.modelUsageRecords.push({ ...usage, userId: grant.userId, companyId: grant.companyId, source: "provider",
          conversationId: grant.taskId, modelId: grant.model.id, id: uid("usage"), createdAt: new Date().toISOString() });
      });
    }
  }));
  router.use(sameOrigin);
  router.post("/agent/bootstrap", handle(req => {
    limit("bootstrap:" + req.ip, 45);
    return tasks.bootstrap(req.body);
  }));
  router.post("/agent/register", handle(req => {
    limit("enroll:" + req.ip, 120);
    return tasks.register(bearer(req), req.body);
  }));
  router.post("/agent/renew", handle((req, db) => {
    limit("renew:" + req.ip, 120);
    return tasks.renew(db, bearer(req));
  }));
  router.post("/agent/poll", handle((req, db) => tasks.poll(db, bearer(req), req.body)));
  router.post("/agent/events", handle((req, db) => tasks.report(db, bearer(req), req.body)));
  const installers = computerInstallers(options.directory, options.selfService !== false, options.assets);
  router.post("/agent/setup", handle((req, db) => {
    const key = bearer(req);
    if (!key) throw new ComputerError("需要设备授权", 401);
    return tasks.setup(db, key);
  }));
  router.get("/agent/runtime/:version/:filename", async (req, res, next) => {
    try {
      const db = await store.read();
      tasks.sweep(db);
      const token = bearer(req);
      tasks.setup(db, token, true);
      limit("runtime:" + hashToken(token), 12);
      await installers.ready;
      tasks.setup(await store.read(), token, true);
      installers.runtime(req, res, next);
    } catch (e) {
      if (e instanceof ComputerError) res.status(e.status).json({error: e.message});
      else res.status(503).json({error: "运行组件暂不可用，请稍后重试。"});
    }
  });
  router.use(login);
  router.get("/installers/:version/:filename", installers.download);
  router.get("/", handle((_req, db, user) => ({ ...tasks.overview(db, user), installers: installers.list() })));
  router.post("/pair/preview", handle((req, _db, user) => {
    limit("preview:" + user.id, 12);
    return tasks.preview(req.body);
  }));
  router.post("/pair", handle((req, _db, user) => {
    limit("pair:" + user.id, 8);
    return { ok: true, deviceId: tasks.pair(user, req.body) };
  }));
  router.delete("/devices/:id", handle((req, _db, user) => {
    tasks.revoke(user, id(req));
    return { ok: true };
  }));
  router.get("/tasks/:id", handle((req, db, user) => ({ task: tasks.detail(db, user, id(req)) })));
  router.post("/tasks", handle((req, db, user) => {
    limit("create:" + user.id, 30);
    return { task: tasks.create(db, user, req.body) };
  }));
  router.post("/tasks/:id/decision", handle((req, db, user) => ({ task: tasks.decision(db, user, id(req), req.body.decision) })));
  router.post("/tasks/:id/stop", handle((req, db, user) => ({ task: tasks.stop(db, user, id(req)) })));

  // Mounted behind the same second-factor admin check as the existing model editor.
  admin.use(sameOrigin);
  admin.get("/", handle((_req, db, user) => tasks.models(db, user)));
  admin.put("/", handle((req, db, user) => tasks.configure(db, user, req.body)));
  return { router, admin };
}
