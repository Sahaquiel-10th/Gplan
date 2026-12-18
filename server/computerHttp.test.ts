import { once } from "node:events";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { computerRoutes } from "./computerRoutes.js";
import type { Database, User } from "./types.js";
import type { ComputerTask } from "../shared/computer.js";

// Deliberately do not import the production database, session secrets or .env.
async function fixture(ctx: TestContext, mac = false) {
  const root = mkdtempSync(join(tmpdir(), "gplan-http-"));
  ctx.after(() => rmSync(root, { recursive: true, force: true }));
  const enrollmentKey = randomBytes(32).toString("base64url");
  const apiKey = randomBytes(32).toString("base64url");
  const admin = { id: "admin", role: "admin", companyId: "test", enabled: true } as User;
  const employee = { ...admin, id: "worker", role: "user" } as User;
  const db = { users: [admin, employee], settings: { safetyRules: "测试规则" }, modelUsageRecords: [], models: [
    { id: "m1", model: "test-model", name: "测试模型", enabled: true, kind: "chat", protocol: "openai", apiKey, baseUrl: "https://example.invalid/v1" }
  ] } as unknown as Database;
  const app = express();
  const calls: Array<{ input: Array<{type: string; output?: string}> }> = [];
  const cookie = randomBytes(32).toString("hex");
  const assets = mac ? ["Xiaoxiang-Launcher-darwin-arm64.zip","Xiaoxiang-Runtime-darwin-arm64.zip"].map(filename => {
    const runtimeVersion = "1.1.0";
    const version = filename.includes("Launcher") ? "1.1.1" : runtimeVersion;
    const folder = join(root, "storage", "installers", version);
    mkdirSync(folder,{ recursive:true });
    writeFileSync(join(folder,filename),filename);
    return { platform:"darwin" as const, arch:"arm64" as const, version, runtimeVersion, filename, bytes:filename.length,
      sha256:createHash("sha256").update(filename).digest("hex") };
  }) : [];
  const routes = computerRoutes({ read: async () => db, mutate: async fn => fn(db) }, (req, res, next) => {
    if (req.headers.cookie !== cookie) return void res.sendStatus(401);
    req.user = employee;
    next();
  }, {
    directory: join(root, "storage"), enrollmentKey, assets,
    fetchImpl: async (url, init) => {
      assert.equal(String(url), "https://example.invalid/v1/responses");
      assert.equal(new Headers(init?.headers).get("authorization"), "Bearer " + apiKey);
      const payload = JSON.parse(String(init?.body));
      assert.equal(payload.model, "test-model");
      assert.equal(payload.stream, true);
      assert.ok(payload.instructions.includes("测试规则"));
      calls.push(payload);
      const n = calls.length;
      if (n === 4) return new Promise<Response>((_, reject) => init!.signal!.addEventListener("abort", () => reject(new Error("aborted")), {once:true}));
      const response = { id: "resp_" + n, status: "in_progress", model: payload.model, object: "response", output: [] };
      const msg = n === 2 ? "已生成演示文件" : "继续处理的模拟回执";
      const cmd = process.platform === "win32" ? "'audit42' | Set-Content sample.txt; Get-Content sample.txt" : 'printf "audit42" > sample.txt && cat sample.txt';
      const item = n === 1 ? { type: "function_call", id: "fc_1", name: "exec_command", arguments: JSON.stringify({cmd,login:false}), call_id: "call_1", status: "completed" }
        : { type: "message", id: "msg_" + n, role: "assistant", content: [{type:"output_text", text:msg, annotations:[]}], status: "completed" };
      const frames: string[] = [];
      function emit(type: string, body: object) {
        frames.push("event: " + type + "\ndata: " + JSON.stringify({type,sequence_number:frames.length,...body}) + "\n\n");
      }
      emit("response.created", {response});
      emit("response.output_item.added", {output_index:0,item:{...item,status:"in_progress",arguments:"",content:[]}});
      const meta = {item_id:item.id,output_index:0};
      if (n === 1) {
        emit("response.function_call_arguments.delta", {...meta,delta:item.arguments});
        emit("response.function_call_arguments.done", {...meta,arguments:item.arguments});
      } else {
        emit("response.output_text.delta", {...meta,content_index:0,delta:msg});
        emit("response.output_text.done", {...meta,content_index:0,text:msg});
      }
      emit("response.output_item.done", {output_index:0,item});
      emit("response.completed", {response:{...response,output:[item],status:"completed",usage:{input_tokens:3,output_tokens:2,total_tokens:5}}});
      return new Response(frames.join(""), {headers:{"content-type":"text/event-stream"}});
    }
  });
  app.use(express.json({limit:"8mb"}));
  app.use("/api/computer", routes.router);
  app.use("/models", (req,res,next) => {
    if (req.headers.cookie !== cookie) return void res.sendStatus(401);
    req.user = admin;
    next();
  }, routes.admin);
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  ctx.after(() => { server.closeAllConnections(); server.close(); });
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const origin = "http://127.0.0.1:" + addr.port;
  async function api(path: string, body?: object, status = 200) {
    const res = await fetch(origin + (path === "/models" ? "" : "/api/computer") + path, {
      headers: {cookie,"Content-Type":"application/json"}, method: body ? path === "/models" ? "PUT" : "POST" : "GET", body: JSON.stringify(body)
    });
    const value = await res.text();
    assert.equal(res.status, status, value.slice(0, 280));
    assert.ok(!value.includes(apiKey) && !value.includes(enrollmentKey));
    return JSON.parse(value);
  }
  await api("/models", {modelIds:["m1"],defaultModelId:"m1"});
  return {root, enrollmentKey, origin, api, db, calls,cookie};
}

test("web, machine and gateway endpoints require distinct credentials and same-origin browser mutations", async ctx => {
  const {origin,api} = await fixture(ctx);
  assert.equal((await fetch(origin + "/api/computer")).status, 401);
  await api("/agent/register", {}, 401);
  await api("/agent/poll", {}, 401);
  await api("/v1/responses", {}, 401);
  const result = await fetch(origin + "/api/computer/tasks", {method:"POST",headers:{"Sec-Fetch-Site":"cross-site","Content-Type":"application/json"},body:"{}"});
  assert.equal(result.status, 403);
  assert.deepEqual((await api("")).models, [{id:"m1",model:"test-model",name:"测试模型"}]);
});

test("self-service setup requires sign-in and explicit confirmation of the previewed device", async ctx => {
  const {origin,api,root} = await fixture(ctx);
  const base = origin + "/api/computer";
  const post = (path: string, body: object) => fetch(base + path, {method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});
  const input = {name:"笔记本",platform:"darwin",folder:"/Users/demo/小象工作",version:"1.0.0"};
  const pending = await (await post("/agent/bootstrap",input)).json();
  const code = pending.pairingCode;
  assert.match(code,/^[A-Z2-9]{10}$/);
  assert.equal((await post("/pair/preview",{code})).status,401);
  assert.equal((await post("/pair",{code,deviceId:pending.deviceId})).status,401);
  assert.equal((await fetch(base + "/installers/1.0.0/Xiaoxiang-Setup-win32-x64.exe")).status,401);
  await api("/installers/1.0.0/device.json",undefined,404);
  assert.equal((await api("")).devices.length,0);
  assert.ok(!readFileSync(join(root,"storage","devices.json"),"utf8").includes(input.folder));
  const {device} = await api("/pair/preview",{code});
  assert.deepEqual(device,{...input,id:pending.deviceId});
  await api("/pair",{code},400);
  await api("/pair",{code,deviceId:"different"},400);
  await api("/pair",{code,deviceId:device.id});
  await api("/pair/preview",{code},400);
  assert.equal((await api("")).devices[0].online,false);
  await api("/agent/bootstrap",{...input,version:"bad"},400);
  await api("/agent/bootstrap",{...input,name:"a\u202eb"},400);
  await api("/agent/bootstrap",{...input,platform:"unsupported"},400);
  assert.ok(!JSON.stringify(await api("")).includes(pending.deviceToken));
});

test("unreadable state disables only computer routes and does not overwrite receipts", async ctx => {
  const root = mkdtempSync(join(tmpdir(), "gplan-corrupt-"));
  ctx.after(() => rmSync(root, { recursive:true, force:true }));
  const state = join(root, "devices.json");
  writeFileSync(state, "{invalid");
  const app = express();
  const db = {} as Database;
  const routes = computerRoutes({ read: async () => db, mutate: async fn => fn(db) },
    (_req,_res,next) => next(), { directory: root });
  app.use("/api/computer", routes.router);
  app.get("/api/health", (_, res) => res.json({ok:true}));
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  ctx.after(() => { server.closeAllConnections(); server.close(); });
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const base = "http://127.0.0.1:" + addr.port;
  assert.equal((await fetch(base + "/api/computer")).status, 503);
  assert.equal((await fetch(base + "/api/health")).status, 200);
  assert.equal(readFileSync(state, "utf8"), "{invalid");
});

async function until<T>(fn: () => Promise<T>, timeout = 12000) {
  const limit = Date.now() + timeout;
  do {
    const result = await fn();
    if (result) return result;
    await delay(70);
  } while (Date.now() < limit);
  throw new Error("等待助手回执超时");
}

const codex = process.env.XIAOXIANG_TEST_CODEX;
test("real helper and CLI, local mock provider: pair, reject, approve, create, resume, stop", { skip: !codex, timeout: 50000 }, async ctx => {
  const {root, origin, api, calls, db} = await fixture(ctx);
  const config = join(root,"config.json");
  const folder = join(root, "work");
  writeFileSync(config, JSON.stringify({server:origin, codex, stateDir:join(root,"state"),folder,name:"测试电脑"}));
  const agent = spawn(process.execPath, ["desktop-assistant/agent.mjs", "--config", config, "--test-loopback"], {
    env:{ ...process.env, COMPUTER_ENROLLMENT_KEY: "" }, stdio:["ignore","pipe","pipe"]
  });
  ctx.after(async () => {
    if (agent.exitCode === null && agent.signalCode === null) {
      agent.kill("SIGTERM");
      await once(agent, "exit");
    }
  });
  let stderr = "";
  agent.stderr.on("data", chunk => stderr += chunk);
  const lines = createInterface({input:agent.stdout});
  const [line] = await Promise.race([once(lines,"line"), once(agent,"exit").then(() => {throw new Error(stderr);})]);
  const {pairingCode} = JSON.parse(line);
  const {device} = await api("/pair/preview",{code:pairingCode});
  assert.equal(device.folder,realpathSync.native(folder));
  assert.equal(device.version, process.platform === "darwin" ? "1.1.1" : "1.0.0");
  const result = await api("/pair",{code:pairingCode,deviceId:device.id});
  assert.equal(result.deviceId,device.id);
  await until(async () => (await api("")).devices[0]?.online);
  await api("/pair",{code:pairingCode},400);
  const deviceId = (await api("")).devices[0].id;
  async function submit(instruction: string, previousTaskId?: string, decision = "accept") {
    const {task} = await api("/tasks", {deviceId, modelId:"m1", instruction, previousTaskId,requestId:randomUUID()});
    assert.equal(task.status,"awaiting_approval");
    const path = "/tasks/" + task.id;
    await api(path + "/decision", {decision});
    return path;
  }
  async function terminal(path:string) {
    return until(async () => {
      const {task}: {task: ComputerTask} = await api(path);
      if (!["queued","running","stopping"].includes(task.status)) return task;
    });
  }
  const rejected = await terminal(await submit("不要执行",undefined,"decline"));
  assert.equal(rejected.status,"declined");
  assert.equal(calls.length,0);
  const first = await terminal(await submit("请写入一个演示文件，保留原件。"));
  assert.equal(first.status,"completed",JSON.stringify(first.events));
  assert.equal(first.canContinue,true);
  assert.equal(readFileSync(join(folder,"sample.txt"),"utf8").trim(),"audit42");
  assert.ok(first.events.some(e => e.kind === "file" && e.text === "sample.txt"));
  assert.ok(first.events.some(e => e.kind === "message" && e.text === "已生成演示文件"));
  assert.match(JSON.stringify(calls[0].input),/请写入一个演示文件，保留原件。/);
  assert.match(JSON.stringify(calls[1].input.find(i => i.type === "function_call_output")),/audit42/);
  const next = await terminal(await submit("继续上次对话", first.id));
  assert.equal(next.status,"completed",JSON.stringify(next.events));
  assert.match(JSON.stringify(calls[2].input),/请写入一个演示文件，保留原件。/);
  assert.equal(db.modelUsageRecords.reduce((sum,r) => sum + r.totalTokens,0),15);
  const path = await submit("停止测试");
  await until(async () => calls.length === 4);
  await api(path + "/stop", {});
  const stopped = await terminal(path);
  assert.equal(stopped.status,"cancelled",JSON.stringify(stopped.events));
});

test("Mac launcher must bind before accessing its runtime and cannot accept a job by checking setup", async ctx => {
  const {api,origin,cookie} = await fixture(ctx,true);
  const base = origin + "/api/computer";
  const input = {name:"Mac",platform:"darwin",folder:"/Users/demo/小象工作",version:"1.1.1"};
  const {deviceToken,deviceId,pairingCode:code} = await api("/agent/bootstrap",input);
  const headers = {authorization:"Bearer " + deviceToken};
  const runtime = "/1.1.0/Xiaoxiang-Runtime-darwin-arm64.zip";
  const setup = async () => (await fetch(base+"/agent/setup",{method:"POST",body:"{}",headers:{...headers,"content-type":"application/json"}})).json();
  const download = () => fetch(base+"/agent/runtime"+runtime,{headers});
  assert.deepEqual(await setup(),{paired:false,online:false});
  assert.equal((await download()).status,403);
  assert.equal((await fetch(base+"/agent/runtime"+runtime,{headers:{cookie}})).status,401);
  await api("/pair",{code,deviceId});
  assert.deepEqual(await setup(),{paired:true,online:false});
  const catalog = await until(async () => {const view=await api("");return view.installers.length ? view : null;});
  assert.equal(catalog.installers.length,1);
  const [launcher]=catalog.installers;
  assert.equal(launcher.version,"1.1.1");
  assert.equal(launcher.filename,"Xiaoxiang-Launcher-darwin-arm64.zip");
  assert.equal(catalog.devices[0].preparing,true);
  assert.equal(catalog.devices[0].online,false);
  assert.equal(await (await fetch(origin+launcher.url,{headers:{cookie}})).text(),launcher.filename);
  await api("/installers"+runtime,undefined,404);
  assert.equal(await (await download()).text(),runtime.split("/").pop());
  const task={instruction:"test",deviceId,modelId:"m1",requestId:randomUUID()};
  await api("/tasks",task,409);
  const poll=()=>fetch(base+"/agent/poll",{method:"POST",headers:{...headers,"content-type":"application/json"},body:'{"version":"1.1.1"}'}).then(r=>r.json());
  assert.deepEqual(await poll(),{paired:true});
  assert.equal((await api("")).devices[0].preparing,false);
  const added=await api("/tasks",task);
  await api("/tasks/"+added.task.id+"/decision",{decision:"accept"});
  assert.deepEqual(await setup(),{paired:true,online:true});
  assert.equal((await poll()).command.type,"start");
  assert.equal((await fetch(base+"/devices/"+deviceId,{method:"DELETE",headers:{cookie}})).status,200);
  assert.equal((await download()).status,401);
});
