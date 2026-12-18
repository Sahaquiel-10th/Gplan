import { randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { hashToken, uid } from "./security.js";
import type { Database, ModelConfig, User } from "./types.js";
import { isComputerModel, type ComputerGrant } from "./computerGateway.js";
import type {
  ComputerDevice, ComputerEvent, ComputerModels, ComputerOverview, ComputerStatus,
  ComputerSummary, ComputerTask
} from "../shared/computer.js";

type Owner = { companyId: string; userId: string; sessionVersion?: string };
type Device = Omit<ComputerDevice, "online" | "lastSeenAt"> & {
  digest: string; owner?: Owner; pairHash?: string; expires: number;
};
type Task = Omit<ComputerTask, "canContinue"> & Owner & {
  requestId: string; modelHash: string; threadId?: string; seq: number;
  expires: number; lastReport: number; gatewayHash?: string; clipped?: boolean;
};
type State = { devices: Device[]; settings: Record<string, ComputerModels> };
type Input = Record<string, unknown>;
const token = () => randomBytes(32).toString("base64url");
const active = (task: Task) => ["awaiting_approval", "queued", "running", "stopping"].includes(task.status);
const ownerOf = ({ companyId, id, sessionVersion }: User): Owner => ({ companyId, userId: id, sessionVersion });
const owns = (user: User, owner?: Owner) => !!owner && user.companyId === owner.companyId && user.id === owner.userId;
const bound = (user: User, owner?: Owner) => user.enabled && owns(user, owner) && user.sessionVersion === owner?.sessionVersion;

const fingerprint = (model: ModelConfig) => hashToken(JSON.stringify([model.id, model.baseUrl, model.model, model.apiKey, model.systemPrompt]));
const iso = (n: number) => new Date(n).toISOString();
export class ComputerError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}
function requireThat(ok: unknown, message: string, status = 400): asserts ok {
  if (!ok) throw new ComputerError(message, status);
}
function field(value: unknown, max = 150) {
  requireThat(typeof value === "string" && value.trim() && value.length <= max && !value.includes("\0"), "参数为空或过长");
  return value;
}
const missing = "任务不存在或已无权访问";
const offline = "电脑已离线，请确认电脑助手在线后再试";
const interrupted = "电脑回执中断，请核对工作文件夹。为避免重复写入，任务不会自动重跑。";

// Single-writer storage for the existing single-instance deployment. Persist transitions before
// releasing work, but keep heartbeat traffic out of the application's shared app_state snapshot.
export class ComputerTasks {
  private state: State;
  // Unauthenticated setup requests stay in bounded, short-lived memory, never on disk.
  private pending = new Map<string, Device>();
  private tasks = new Map<string, Task>();
  private openByDevice = new Map<string, Task>();
  private continued = new Set<string>();
  private writeFailed = false;
  private seen = new Map<string, number>();
  private preparingUntil = new Map<string, number>();
  private dirty = new Set<string>();
  private lastFlush = 0;
  private get statePath() { return path.join(this.dir, "devices.json"); }
  constructor(private dir: string, private enrollmentKey: string, private clock = Date.now, private selfService = true) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.state = fs.existsSync(this.statePath)
      ? JSON.parse(fs.readFileSync(this.statePath, "utf8")) : { devices: [], settings: {} };
    for (const name of fs.readdirSync(dir)) {
      if (!/^ct_[a-f0-9]{20}\.json$/.test(name)) continue;
      const t: Task = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
      if (name !== t.id + ".json") throw new Error("Invalid computer task id");
      this.tasks.set(t.id, t);
      if (t.previousTaskId && t.lastReport) this.continued.add(t.previousTaskId);
      // Never redispatch a lease whose outcome was lost in a process restart.
      if (active(t)) this.finish(t, "failed", interrupted);
      t.events = []; // Event bodies for closed tasks are loaded only on an authorized detail request.
    }
  }

  private write(filename: string, obj: unknown) {
    const tmp = filename + "." + process.pid + ".tmp";
    try {
      fs.writeFileSync(tmp, JSON.stringify(obj), { mode: 0o600, flush: true });
      fs.renameSync(tmp, filename);
    } catch (error) {
      // Never dispatch or authorize work after a state transition could not be committed.
      this.writeFailed = true;
      throw error;
    }
  }
  private persist() { this.write(this.statePath, this.state); }
  private save(t: Task) {
    this.write(path.join(this.dir, t.id + ".json"), t);
    this.dirty.delete(t.id);
  }
  private note(t: Task, kind: ComputerEvent["kind"], text: string) {
    t.updatedAt = iso(this.clock());
    t.events.push({ kind, text, at: t.updatedAt });
  }
  private finish(t: Task, status: ComputerStatus, message?: string) {
    t.status = status;
    t.updatedAt = iso(this.clock());
    delete t.gatewayHash;
    if (message) this.note(t, status === "failed" ? "error" : "status", message);
    this.save(t);
    this.openByDevice.delete(t.deviceId);
    if (t.previousTaskId && t.lastReport) this.continued.add(t.previousTaskId);
    t.events = [];
  }
  private online(d: Device) { return this.seen.has(d.id) && this.clock() - this.seen.get(d.id)! < 20_000; }
  private selected(db: Database, companyId: string) {
    const settings = this.state.settings[hashToken(companyId)];
    return db.models.filter(m => isComputerModel(m) && settings?.modelIds.includes(m.id));
  }
  models(db: Database, user: User): ComputerModels {
    const modelIds = this.selected(db, user.companyId).map(m => m.id);
    const selected = this.state.settings[hashToken(user.companyId)]?.defaultModelId;
    return { modelIds, defaultModelId: modelIds.includes(selected) ? selected : modelIds[0] || "" };
  }
  configure(db: Database, user: User, input: Input) {
    requireThat(user.role === "admin", "权限不足", 403);
    const { modelIds, defaultModelId } = input;
    requireThat(Array.isArray(modelIds) && modelIds.length <= 100 && new Set(modelIds).size === modelIds.length
      && modelIds.every(id => db.models.some(m => m.id === id && isComputerModel(m))), "请选择已启用的 OpenAI 协议聊天模型，检查密钥及 HTTPS 接口根地址");
    requireThat(typeof defaultModelId === "string" && (modelIds.length ? modelIds.includes(defaultModelId) : !defaultModelId), "请选择可用的默认执行模型");
    this.state.settings[hashToken(user.companyId)] = { modelIds, defaultModelId };
    this.persist();
    return this.models(db, user);
  }

  private get enrollmentEnabled() { return this.selfService || this.enrollmentKey.length >= 32; }
  bootstrap(input: Input) {
    requireThat(this.selfService, "自助安装已关闭", 403);
    for (const [key, device] of this.pending) {
      if (device.expires + 600_000 < this.clock()) this.pending.delete(key);
    }
    requireThat(this.pending.size < 1000, "待配对电脑过多，请稍后再试", 429);
    return this.newDevice(input, true);
  }
  register(key: string, input: Input) {
    requireThat(this.enrollmentKey.length >= 32 && timingSafeEqual(Buffer.from(hashToken(key)), Buffer.from(hashToken(this.enrollmentKey))), "设备注册未授权", 401);
    return this.newDevice(input, false);
  }
  private newDevice(input: Input, temporary: boolean) {
    const name = field(input.name), platform = field(input.platform, 40), folder = field(input.folder, 1024);
    requireThat(!/[\x00-\x1f]/.test(name + folder + platform) && (path.posix.isAbsolute(folder) || path.win32.isAbsolute(folder)), "请指定电脑上的工作文件夹");
    requireThat(!/[\u202a-\u202e\u2066-\u2069]/.test(name + folder), "电脑名或文件夹无效");
    const version = input.version === undefined ? undefined : field(input.version, 24);
    requireThat(!version || /^\d+\.\d+\.\d+$/.test(version), "助手版本无效");
    const deviceToken = token();
    const d: Device = { id: uid("pc"), name, platform, folder, expires: 0, digest: hashToken(deviceToken) };
    d.version = version;
    if (temporary) {
      requireThat(version && (platform === "darwin" || platform === "win32"), "不支持的自助安装版本或系统");
      this.pending.set(d.digest, d);
      return { deviceId: d.id, deviceToken, ...this.issueCode(d) };
    }
    this.state.devices = this.state.devices.filter(device => {
      if (device.owner || device.expires + 86400_000 > this.clock()) return true;
      this.seen.delete(device.id);
      return false;
    });
    requireThat(this.state.devices.filter(device => !device.owner).length < 2000, "待配对电脑过多", 429);
    this.state.devices.push(d);
    return { deviceId: d.id, deviceToken, ...this.issueCode(d) };
  }
  private issueCode(d: Device) {
    const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    const pairingCode = Array.from({ length: 10 }, () => alphabet[randomInt(alphabet.length)]).join("");
    d.expires = this.clock() + 600_000;
    d.pairHash = hashToken(pairingCode);
    if (!this.pending.has(d.digest)) this.persist();
    return { pairingCode, expiresAt: iso(d.expires) };
  }
  private device(db: Database, credential: string) {
    const digest = hashToken(credential);
    const temporary = this.pending.get(digest);
    if (temporary && temporary.expires + 600_000 >= this.clock()) return temporary;
    const d = this.state.devices.find(x => x.digest === digest);
    requireThat(d && (!d.owner || db.users.some(u => bound(u, d.owner))), "电脑连接已失效，请重新配对", 401);
    return d;
  }
  // Observing setup cannot make a computer dispatchable or dequeue its first task.
  setup(db: Database, credential: string, download = false) {
    const d = this.device(db, credential);
    requireThat(this.selfService && d.platform === "darwin", "当前设备不能使用 Mac 启动器", 403);
    if (download) requireThat(d.owner, "请先登录工作台确认绑定", 403);
    const online = this.online(d);
    if (d.owner && !online) this.preparingUntil.set(d.id, this.clock() + 900_000);
    return { paired: !!d.owner, online };
  }
  renew(db: Database, credential: string) {
    const d = this.device(db, credential);
    requireThat(!d.owner, "这台电脑已配对", 409);
    return this.issueCode(d);
  }
  private pairingDevice(input: Input) {
    const digest = hashToken(field(input.code, 30).toUpperCase().replace(/[\s-]/g, ""));
    const d = [...this.pending.values(), ...this.state.devices].find(x => !x.owner && x.pairHash === digest
      && x.expires > this.clock() && (input.deviceId === undefined || x.id === input.deviceId));
    requireThat(d, "配对码无效或已过期，请使用这台电脑上的最新配对码");
    return d;
  }
  preview(input: Input) {
    const {id, name, platform, folder, version} = this.pairingDevice(input);
    return {device: {id, name, platform, folder, version}};
  }
  pair(user: User, input: Input) {
    const d = this.pairingDevice(input);
    if (this.pending.has(d.digest)) {
      requireThat(input.deviceId === d.id, "请先核对要绑定的电脑");
      this.pending.delete(d.digest);
      this.state.devices.push(d);
    }
    d.owner = ownerOf(user);
    if (d.platform === "darwin" && (d.version === "1.1.0" || d.version === "1.1.1")) this.preparingUntil.set(d.id, this.clock() + 900_000);
    delete d.pairHash;
    this.persist();
    return d.id;
  }
  revoke(user: User, id: string) {
    const device = this.state.devices.find(d => d.id === id && owns(user, d.owner));
    requireThat(device, "未找到电脑", 404);
    this.state.devices = this.state.devices.filter(x => x !== device);
    this.seen.delete(id);
    this.preparingUntil.delete(id);
    this.persist();
    const t = this.openByDevice.get(id);
    if (t) this.finish(t, "failed", "电脑已解除绑定，请核对本机工作文件夹。");
  }

  private task(user: User, id: string) {
    const t = this.tasks.get(id);
    requireThat(t && owns(user, t), missing, 404);
    return t;
  }
  private route(db: Database, t: Task) {
    const device = this.state.devices.find(d => d.id === t.deviceId && d.folder === t.folder);
    const user = db.users.find(u => bound(u, t) && bound(u, device?.owner));
    const model = this.selected(db, t.companyId).find(m => m.id === t.modelId && fingerprint(m) === t.modelHash);
    return user && device && model ? { device, model } : undefined;
  }
  private summary(db: Database, t: Task): ComputerSummary {
    const { id, previousTaskId, title, status, modelId, modelName, deviceId, deviceName, folder, createdAt, updatedAt } = t;
    // A fork of the same local thread could silently change what a later task sees.
    const canContinue = status === "completed" && !!t.threadId && !!this.route(db, t)
      && !this.continued.has(id) && this.openByDevice.get(deviceId)?.previousTaskId !== id;
    return { id, previousTaskId, title, status, modelId, modelName, deviceId, deviceName, folder, createdAt, updatedAt, canContinue };
  }
  detail(db: Database, user: User, id: string): ComputerTask {
    const t = this.task(user, id);
    const events: ComputerEvent[] = active(t) ? t.events
      : JSON.parse(fs.readFileSync(path.join(this.dir, t.id + ".json"), "utf8")).events;
    return { ...this.summary(db, t), instruction: t.instruction, events };
  }
  overview(db: Database, user: User): ComputerOverview {
    const devices = this.state.devices.filter(d => bound(user, d.owner)).map(d => ({
      id: d.id, name: d.name, platform: d.platform, folder: d.folder, version: d.version, online: this.online(d),
      preparing: (this.preparingUntil.get(d.id) || 0) > this.clock() && !this.online(d),
      lastSeenAt: this.seen.has(d.id) ? iso(this.seen.get(d.id)!) : ""
    }));
    const tasks = [...this.tasks.values()].filter(t => owns(user, t)).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, 150).map(t => this.summary(db, t));
    const models = this.selected(db, user.companyId).map(({ id, name, model }) => ({ id, name, model }));
    return { installers: [], devices, models, tasks, defaultModelId: this.models(db, user).defaultModelId, enrollmentEnabled: this.enrollmentEnabled };
  }
  create(db: Database, user: User, input: Input) {
    const instruction = field(input.instruction, 32000);
    const requestId = field(input.requestId);
    const previousTaskId = input.previousTaskId ? field(input.previousTaskId) : undefined;
    const duplicate = [...this.tasks.values()].find(t => owns(user, t) && t.requestId === requestId);
    if (duplicate) {
      requireThat(duplicate.instruction === instruction && duplicate.modelId === input.modelId
        && duplicate.deviceId === input.deviceId && duplicate.previousTaskId === previousTaskId, "请求标识被重复使用", 409);
      return this.detail(db, user, duplicate.id);
    }
    const d = this.state.devices.find(d => d.id === input.deviceId && bound(user, d.owner));
    requireThat(d && this.online(d), offline, 409);
    const model = this.selected(db, user.companyId).find(m => m.id === input.modelId);
    requireThat(model, "所选执行模型不可用，请重新选择", 409);
    requireThat(!this.openByDevice.has(d.id), "电脑有未结束的任务，请先处理或停止", 409);
    if (previousTaskId) {
      const prev = this.task(user, previousTaskId);
      requireThat(prev.deviceId === d.id && model.id === prev.modelId && this.summary(db, prev).canContinue, "只能在原电脑和原模型上继续最近已完成的任务", 409);
    }
    const now = this.clock();
    const t: Task = {
      ...ownerOf(user), id: uid("ct"), requestId, previousTaskId, instruction,
      title: Array.from(instruction.trim().replace(/\s+/g, " ")).slice(0, 52).join(""),
      status: "awaiting_approval", modelId: model.id, modelHash: fingerprint(model), modelName: model.name,
      folder: d.folder, deviceId: d.id, deviceName: d.name, events: [], seq: 0,
      createdAt: iso(now), updatedAt: iso(now), expires: now + 600_000, lastReport: 0
    };
    this.save(t);
    this.tasks.set(t.id, t);
    this.openByDevice.set(t.deviceId, t);
    return this.detail(db, user, t.id);
  }
  decision(db: Database, user: User, id: string, decision: unknown) {
    const t = this.task(user, id);
    requireThat(t.status === "awaiting_approval", "该任务已处理或过期", 409);
    if (decision === "decline") this.finish(t, "declined", "已拒绝，任务未下发。");
    else {
      requireThat(decision === "accept", "审批选项无效");
      const route = this.route(db, t);
      requireThat(route && t.expires > this.clock(), "授权或模型已变更，请重新创建任务", 409);
      requireThat(this.online(route.device), offline, 409);
      t.status = "queued";
      t.expires = this.clock() + 60_000;
      this.note(t, "status", "已同意本轮任务，等待电脑接收。");
      this.save(t);
    }
    return this.detail(db, user, id);
  }
  stop(db: Database, user: User, id: string) {
    const t = this.task(user, id);
    if (t.status === "running") {
      t.status = "stopping";
      delete t.gatewayHash;
      t.expires = this.clock() + 35_000;
      this.note(t, "status", "已请求停止，正在等待电脑确认。");
      this.save(t);
    } else if (t.status === "queued" || t.status === "awaiting_approval") this.finish(t, "cancelled", "任务已取消，未下发到电脑。");
    return this.detail(db, user, id);
  }

  poll(db: Database, credential: string, input: Input) {
    const d = this.device(db, credential);
    if (!d.owner) return { paired: false };
    this.seen.set(d.id, this.clock());
    this.preparingUntil.delete(d.id);
    if (typeof input.version === "string" && input.version.length <= 24 && /^\d+\.\d+\.\d+$/.test(input.version)) {
      d.version = input.version;
    }
    const t = this.openByDevice.get(d.id);
    if (input.taskId) {
      const taskId = field(input.taskId);
      if (!t || taskId !== t.id || t.status !== "running" || !this.route(db, t)) return { paired: true, command: { type: "stop" as const, taskId } };
      t.lastReport = this.clock();
    } else if (t?.status === "queued") {
      const route = this.route(db, t);
      if (!route || t.expires <= this.clock()) {
        this.finish(t, "failed", "任务已超时或授权发生变化，电脑未执行。");
        return { paired: true };
      }
      const gatewayToken = token();
      t.status = "running";
      t.lastReport = this.clock();
      t.gatewayHash = hashToken(gatewayToken);
      t.expires = this.clock() + 3600_000;
      this.note(t, "status", "已向电脑发送任务。");
      this.save(t);
      return { paired: true, command: {
        type: "start" as const, taskId: t.id, instruction: t.instruction, model: route.model.model, gatewayToken,
        threadId: t.previousTaskId ? this.tasks.get(t.previousTaskId)?.threadId : undefined,
        gatewayPath: "/api/computer/v1", expiresAt: iso(t.expires)
      } };
    }
    return { paired: true };
  }

  report(db: Database, credential: string, input: Input) {
    const d = this.device(db, credential);
    const t = this.tasks.get(field(input.taskId));
    requireThat(t && t.deviceId === d.id && t.userId === d.owner?.userId && t.companyId === d.owner.companyId, missing, 404);
    const { seq, status, events } = input;
    requireThat(typeof seq === "number" && Number.isSafeInteger(seq) && seq > 0, "回执序号错误");
    if (seq <= t.seq) return { ok: true, seq };
    requireThat(seq === t.seq + 1 && ["running", "stopping"].includes(t.status), "回执已过期或不连续", 409);
    requireThat(status === undefined || status === "completed" || status === "failed" || status === "cancelled", "回执状态无效");
    requireThat(Array.isArray(events) && events.length <= 128, "回执过长");
    const prev = t.previousTaskId ? this.tasks.get(t.previousTaskId) : undefined;
    let threadId = t.threadId || prev?.threadId;
    for (const e of events) {
      requireThat(e && ["status", "delta", "message", "file", "command", "error", "thread"].includes(e.kind)
        && typeof e.text === "string" && e.text.length <= 120000, "回执格式无效");
      if (e.kind === "thread") {
        requireThat(/^[A-Za-z0-9_-]{1,128}$/.test(e.text) && (!threadId || threadId === e.text), "线程标识不一致");
        threadId = e.text;
      }
    }
    t.threadId = threadId;
    t.seq = seq;
    this.seen.set(d.id, t.lastReport = this.clock());
    let size = t.events.reduce((n, e) => n + e.text.length, 0);
    for (const { kind, text } of events) {
      if (kind === "thread" || !text) continue;
      if (size + text.length > 512000 || t.events.length >= 1500) {
        if (!t.clipped) this.note(t, "status", "记录较长，部分输出已省略，请在电脑上核对结果。");
        t.clipped = true;
        continue;
      }
      const last = t.events.at(-1);
      if (last?.kind === "delta" && (kind === "delta" || kind === "message")) {
        last.text = kind === "delta" ? last.text + text : text;
        last.kind = kind;
        t.updatedAt = last.at = iso(this.clock());
      } else this.note(t, kind, text);
      size += text.length;
    }
    if (status) {
      if (t.status === "stopping" && status === "completed") this.finish(t, "failed", "停止前任务已返回，请核对本机结果。");
      else if (status === "completed" && (!this.route(db, t) || t.events.some(e => e.kind === "error")
        || !t.events.some(e => ["message", "file"].includes(e.kind)))) this.finish(t, "failed", "没有收到有效的完成回执，请核对本机结果。");
      else this.finish(t, status);
    } else this.dirty.add(t.id);
    return { ok: true, seq };
  }

  authorize(db: Database, key: string): ComputerGrant | undefined {
    const digest = hashToken(key);
    if (this.writeFailed) return;
    const task = [...this.openByDevice.values()].find(t => t.gatewayHash === digest);
    if (!task || task.status !== "running" || task.expires <= this.clock() || this.clock() - task.lastReport > 30_000) return;
    const route = this.route(db, task);
    if (route) return { taskId: task.id, userId: task.userId, companyId: task.companyId, model: { ...route.model }, safetyRules: db.settings.safetyRules };
  }

  sweep(db: Database) {
    const now = this.clock();
    requireThat(!this.writeFailed, "电脑任务存储异常，请联系管理员检查服务器后恢复。", 503);
    for (const t of this.openByDevice.values()) {
      if (t.expires <= now || t.lastReport && now - t.lastReport > 45_000 || !this.route(db, t)) {
        this.finish(t, "failed", t.lastReport ? interrupted : "未执行，任务已超时或授权已变更。");
      }
    }
    if (now - this.lastFlush >= 1500) {
      for (const id of this.dirty) this.save(this.tasks.get(id)!);
      this.lastFlush = now;
    }
  }
}
