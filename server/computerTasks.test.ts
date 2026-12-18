import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Database, User, ModelConfig } from "./types.js";
import { ComputerTasks } from "./computerTasks.js";

function setup(ctx: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "gplan-computer-"));
  ctx.after(() => rmSync(root, { recursive: true, force: true }));
  let now = Date.now();
  const key = "test-".repeat(10);
  const admin = { id: "admin", role: "admin", companyId: "a", enabled: true } as User;
  const a = { id: "a1", role: "user", companyId: "a", enabled: true } as User;
  const b = { ...a, id: "b1", companyId: "b" };
  const coworker = { ...a, id: "a2" };
  const model = { id: "m", enabled: true, name: "执行模型", model: "alias", protocol: "openai", apiKey: "fake-key-not-for-browser", kind: "chat", baseUrl: "https://mock.invalid/v1" } as ModelConfig;
  const db = { users: [admin, a, b, coworker], models: [model, { ...model, id: "m2", model: "alias2" },
    { ...model, id: "image", kind: "image" }, { ...model, id: "disabled", enabled: false }], settings: { safetyRules: "rules" } } as Database;
  const open = () => new ComputerTasks(root, key, () => now);
  const work = open();
  const register = () => work.register(key, { name: "电脑1", platform: "win32", folder: "C:\\test" });
  const device = register();
  work.configure(db, admin, { modelIds: ["m", "m2"], defaultModelId: "m" });
  work.pair(a, { code: device.pairingCode });
  const poll = (taskId?: string) => work.poll(db, device.deviceToken, { taskId });
  poll();
  const input = { instruction: "  整理我的工作文件，保留原件。\n", modelId: "m", deviceId: device.deviceId, requestId: "r" };
  function start() {
    const task = work.create(db, a, input);
    work.decision(db, a, task.id, "accept");
    const command = poll().command;
    assert.ok(command?.type === "start");
    return { task, command };
  }
  function report(id: string, seq: number, events: unknown[], status?: string) {
    return work.report(db, device.deviceToken, { taskId: id, seq, events, status });
  }
  return { root, device, work, register, db, a, b, coworker, admin, model, input, start, report, open, poll, advance: (ms: number) => { now += ms; work.sweep(db); } };
}

test("pairing is single use, expiring, isolated by company and employee, and never exposes credentials", ctx => {
  const { work, register, db, a, b, coworker, admin, input, device, advance } = setup(ctx);
  assert.throws(() => work.register("wrong", {}));
  assert.throws(() => work.pair(coworker, { code: device.pairingCode }));
  const second = register();
  advance(601000);
  assert.throws(() => work.pair(a, { code: second.pairingCode }));
  const renewed = work.renew(db, second.deviceToken);
  work.pair(a, { code: renewed.pairingCode.toLowerCase() });
  assert.equal(work.overview(db, a).devices.length, 2);
  assert.equal(work.overview(db, b).devices.length, 0);
  assert.equal(work.overview(db, b).models.length, 0);
  assert.equal(work.overview(db, coworker).devices.length, 0);
  assert.throws(() => work.revoke(admin, device.deviceId));
  assert.throws(() => work.create(db, a, input), /离线/);
  assert.throws(() => work.create(db, coworker, input));
  assert.doesNotMatch(JSON.stringify(work.overview(db, a)), /fake-key|deviceToken|pairHash|digest/);
});

test("admin controls independent default, switching, removal and eligibility", ctx => {
  const { work, a, admin, db, input } = setup(ctx);
  const settings = { modelIds: ["m2"], defaultModelId: "m2" };
  assert.throws(() => work.configure(db, a, settings));
  for (const id of ["image", "disabled", "unknown"]) assert.throws(() => work.configure(db, admin, { modelIds: [id], defaultModelId: id }));
  assert.throws(() => work.configure(db, admin, { modelIds: ["m2"], defaultModelId: "m" }));
  work.configure(db, admin, settings);
  assert.deepEqual(work.models(db, a), settings);
  assert.throws(() => work.create(db, a, input));
  assert.equal(work.create(db, a, { ...input, modelId: "m2" }).modelId, "m2");
});

test("approval precedes delivery, duplicate posts are safe, and rejection never starts a process", ctx => {
  const { work, db, a, coworker, poll, input } = setup(ctx);
  const first = work.create(db, a, input);
  assert.equal(first.status, "awaiting_approval");
  assert.equal(poll().command, undefined);
  assert.equal(work.create(db, a, input).id, first.id);
  assert.throws(() => work.create(db, a, { ...input, instruction: "other" }));
  assert.throws(() => work.create(db, a, { ...input, requestId: "second" }));
  assert.throws(() => work.decision(db, coworker, first.id, "accept"));
  assert.throws(() => work.detail(db, coworker, first.id));
  assert.throws(() => work.stop(db, coworker, first.id));
  assert.equal(work.decision(db, a, first.id, "decline").status, "declined");
  assert.throws(() => work.decision(db, a, first.id, "accept"));
  assert.equal(poll().command, undefined);
});

test("raw instructions and ordered receipts survive refresh, exactly one dispatch, new turn resumes same thread", ctx => {
  const { work, root, device, db, a, input, start, register, report, open, poll } = setup(ctx);
  const { task, command } = start();
  const id = task.id;
  assert.equal(command.instruction, input.instruction);
  assert.equal(command.model, "alias");
  assert.equal(poll().command, undefined);
  assert.equal(work.authorize(db, command.gatewayToken)?.taskId, id);
  assert.equal(work.authorize(db, device.deviceToken), undefined);
  const other = register();
  work.pair(a, { code: other.pairingCode });
  assert.throws(() => work.report(db, other.deviceToken, { taskId: id, seq: 1, events: [] }));
  assert.throws(() => report(id, 2, []));
  report(id, 1, [{kind:"thread",text:"local-1"},{kind:"delta", text:"你"}]);
  report(id, 1, [{kind:"delta", text:"坏"}]);
  report(id, 2, [{kind:"delta", text:"好"}]);
  assert.equal(work.detail(db, a, id).events.at(-1)?.text, "你好");
  report(id, 3, [{kind:"message", text:"你好"},{kind:"file",text:"report.xlsx"}], "completed");
  assert.equal(work.authorize(db, command.gatewayToken), undefined);
  assert.deepEqual(work.detail(db, a, id).events.slice(-2).map(x => x.kind), ["message", "file"]);
  const restored = open();
  assert.equal(restored.detail(db, a, id).canContinue, true);
  const disk = readdirSync(root).map(name => readFileSync(join(root, name), "utf8")).join("");
  for (const secret of [device.deviceToken, device.pairingCode, command.gatewayToken, db.models[0].apiKey]) assert.ok(!disk.includes(secret));
  assert.throws(() => work.create(db, a, { ...input, requestId: "f", previousTaskId: id, modelId: "m2" }));
  const next = work.create(db, a, { ...input, requestId: "f", previousTaskId: id });
  work.decision(db, a, next.id, "accept");
  const nextCommand = poll().command;
  assert.ok(nextCommand && "threadId" in nextCommand && nextCommand.threadId === "local-1");
  assert.equal(work.detail(db, a, id).canContinue, false);
});

test("stop immediately cancels model access but waits for an actual stop receipt", ctx => {
  const { work, db, a, start, poll, report } = setup(ctx);
  const { task, command } = start();
  assert.equal(work.stop(db, a, task.id).status, "stopping");
  assert.equal(work.authorize(db, command.gatewayToken), undefined);
  assert.equal(poll(task.id).command?.type, "stop");
  report(task.id, 1, [], "cancelled");
  assert.equal(work.detail(db, a, task.id).status, "cancelled");
});

for (const situation of ["restart", "timeout", "revoke", "credentials", "disable", "password", "remove model", "bad receipt"]) {
  test("cannot keep using a previous grant after " + situation, ctx => {
    const { work, admin, a, db, device, start, report, open, advance, model } = setup(ctx);
    const { task, command } = start();
    const service = situation === "restart" ? open() : work;
    if (situation === "timeout") advance(46000);
    if (situation === "revoke") work.revoke(a, device.deviceId);
    if (situation === "credentials") model.apiKey = "changed";
    if (situation === "disable") a.enabled = false;
    if (situation === "password") a.sessionVersion = "changed";
    if (situation === "remove model") work.configure(db, admin, { modelIds: [], defaultModelId: "" });
    if (situation === "bad receipt") report(task.id, 1, [{kind:"error",text:"工具未完成"},{kind:"message",text:"完成"}], "completed");
    service.sweep(db);
    assert.equal(service.authorize(db, command.gatewayToken), undefined);
    assert.equal(service.detail(db, a, task.id).status, "failed");
    if (situation === "restart") assert.equal(service.poll(db, device.deviceToken, {}).command, undefined);
  });
}

test("self-service setup holds no permanent authority until a logged-in user confirms a live code", ctx => {
  const {root, a, db} = setup(ctx);
  let now = Date.now();
  const self = new ComputerTasks(root, "", () => now);
  const input = {version:"1.0.0",folder:"/Users/demo/Work",name:"Test",platform:"darwin"};
  assert.throws(() => self.register("",input));
  const inactive = new ComputerTasks(root, "", () => now, false);
  assert.equal(inactive.overview(db,a).enrollmentEnabled,false);
  assert.throws(() => inactive.bootstrap(input));
  const {pairingCode:code,deviceToken,deviceId} = self.bootstrap(input);
  assert.deepEqual(self.poll(db,deviceToken,{}),{paired:false});
  assert.equal(self.authorize(db,deviceToken),undefined);
  assert.throws(() => self.create(db,a,{instruction:"test",requestId:"x",deviceId,modelId:"m"}));
  now += 601000;
  assert.throws(() => self.preview({code}));
  assert.throws(() => self.pair(a,{code,deviceId}));
  const renewed = self.renew(db,deviceToken);
  self.pair(a,{code:renewed.pairingCode,deviceId});
  const restored = new ComputerTasks(root, "", () => now);
  assert.ok(restored.poll(db,deviceToken,{version:"1.1.0"}).paired);
  assert.equal(restored.overview(db,a).devices.find(d=>d.id===deviceId)?.version,"1.1.0");
  restored.revoke(a,deviceId);
  assert.throws(() => restored.poll(db,deviceToken,{}));
});
