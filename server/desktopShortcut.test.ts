import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { hashPassword } from "./security.js";
import JSZip from "jszip";
import { buildDesktopFile } from "./desktopFiles.js";

const desktop = "/auth/desktop";
const initialPassword = "test-only-password";

test("desktop files use a fixed host and cannot embed user-controlled paths or malformed IDs", async () => {
  const id = "a".repeat(48);
  const { filename, bytes } = await buildDesktopFile("mac", "张/三:甲\\乙\r\n", id, "https://other.invalid");
  assert.equal(filename, "小象工作台 - 张_三_甲_乙__.zip");
  const archive = await JSZip.loadAsync(bytes, { checkCRC32: true });
  const link = filename.replace(/\.zip$/, ".webloc");
  const plist = await archive.file(link)!.async("text");
  assert.ok(plist.includes("https://ai.miwuj.cn/desktop#desktop=" + id));
  assert.ok(!plist.includes("other.invalid"));
  const icon = await archive.file("__MACOSX/._" + link)!.async("nodebuffer");
  assert.equal(icon.readUInt32BE(0), 0x00051607); // AppleDouble
  assert.equal(icon.readUInt32BE(26), 9); // FinderInfo
  assert.ok(icon.readUInt16BE(icon.readUInt32BE(30) + 8) & 0x0400); // kHasCustomIcon
  assert.equal(icon.readUInt32BE(38), 2); // Resource fork
  assert.ok(icon.includes("icns"));
  assert.ok(!icon.includes(id));
  await assert.rejects(buildDesktopFile("windows", "测试", "x".repeat(48)), /标识无效/);
});

function cookie(headers: Headers, name: string) {
  const header = headers.getSetCookie().find(value => value.startsWith(name + "="));
  assert.ok(header, `Missing ${name} cookie`);
  return header.split(";")[0];
}

test("desktop shortcuts require their bound browser and respect account revocation", async t => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gplan-desktop-http-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  for (const folder of ["server", "shared"]) {
    await fs.cp(path.join(root, folder), path.join(dir, folder), { recursive: true });
  }
  await fs.symlink(path.join(root, "node_modules"), path.join(dir, "node_modules"), "junction");
  await fs.writeFile(path.join(dir, "package.json"), '{"type":"module"}');
  await fs.mkdir(path.join(dir, "data"));
  const users = ["alice", "bob", "admin"].map(id => ({
    id, username: id, companyId: "co", enabled: true, role: id === "admin" ? "admin" : "user",
    passwordHash: hashPassword(initialPassword), createdAt: new Date().toISOString()
  }));
  const dbPath = path.join(dir, "data/db.json");
  await fs.writeFile(dbPath, JSON.stringify({
    users, models: [], agents: [], conversations: [], messages: [], workspaces: [],
    integrationTokens: [], attachments: [], settings: { safetyRules: "" }
  }));

  const probe = net.createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const port = (probe.address() as net.AddressInfo).port;
  await new Promise<void>(resolve => probe.close(() => resolve()));
  const child = spawn(process.execPath, ["--import", "tsx", "server/index.ts"], {
    cwd: dir,
    env: {
      PATH: process.env.PATH, HOME: process.env.HOME, NODE_ENV: "test", PORT: String(port),
      JWT_SECRET: "desktop-http-test-only", DB_PROVIDER: "json", DATA_DB_PROVIDER: "disabled",
      WANLINIU_SYNC_ENABLED: "false", KNOWLEDGE_SYNC_ENABLED: "false", MEMORY_SCAN_INTERVAL_MINUTES: "9999"
    }
  });
  let logs = "";
  child.stdout.on("data", chunk => logs += chunk);
  child.stderr.on("data", chunk => logs += chunk);
  t.after(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, "exit");
    child.kill("SIGTERM");
    const timer = setTimeout(() => child.kill("SIGKILL"), 3000);
    await exited;
    clearTimeout(timer);
  });
  const base = `http://127.0.0.1:${port}/api`;
  let ready = false;
  for (let i = 0; i < 150 && child.exitCode === null; i++) {
    ready = await fetch(base + "/health").then(r => r.ok, () => false);
    if (ready) break;
    await delay(50);
  }
  assert.ok(ready, logs);

  async function request(method: string, route: string, cookies = "", body?: object, status = 200) {
    const response = await fetch(base + route, {
      method, headers: { Cookie: cookies, "Content-Type": "application/json", "Sec-Fetch-Site": "same-origin" },
      body: body && JSON.stringify(body)
    });
    const text = await response.text();
    assert.equal(response.status, status, `${method} ${route}: ${response.status} ${text}`);
    assert.doesNotMatch(text, /"(desktopShortcuts|sessionVersion|passwordHash|deviceHash)"\s*:/);
    return { headers: response.headers, data: JSON.parse(text) };
  }
  async function signIn(username: string, password = initialPassword) {
    const { headers, data } = await request("POST", "/auth/login", "", { username, password });
    assert.equal(data.user.id, username);
    return cookie(headers, "gplan_session");
  }
  async function download(userId: string, session: string) {
    const { headers, data } = await request("POST", desktop, session, { userId });
    const device = cookie(headers, "gplan_desktop");
    const header = headers.getSetCookie().find(value => value.startsWith(device))!;
    for (const attr of ["HttpOnly", "SameSite=Strict", "Path=/api/auth/desktop"]) {
      assert.ok(header.split(/;\s*/).includes(attr), attr);
    }
    const lifetime = 180 * 24 * 60 * 60;
    const maxAge = Number(header.match(/Max-Age=(\d+)/)?.[1]);
    assert.ok(maxAge <= lifetime && maxAge >= lifetime - 10);
    assert.ok(data.id && Math.abs(data.expiresAt - Date.now() - lifetime * 1000) < 10_000);
    assert.ok(!(await fs.readFile(dbPath, "utf8")).includes(device.slice(device.indexOf("=") + 1)));
    const info = await request("GET", desktop, session + "; " + device);
    assert.equal(info.data.count, data.count);
    assert.equal(info.data.expiresAt, data.expiresAt);
    return { id: data.id as string, device };
  }
  async function open(id: string, device: string, userId: string) {
    const { headers, data } = await request("POST", desktop + "/login", device, { id });
    assert.equal(data.user.id, userId);
    const session = cookie(headers, "gplan_session");
    assert.equal((await request("GET", "/me", session)).data.user.id, userId);
    return session;
  }
  async function expectRevoked(shortcut: { id: string; device: string }, session: string) {
    await request("POST", desktop + "/login", shortcut.device, { id: shortcut.id }, 401);
    await request("GET", "/me", session, undefined, 401);
  }

  const alice = await signIn("alice");
  const bob = await signIn("bob");
  const admin = await signIn("admin");
  await request("GET", desktop, "", undefined, 401);
  await request("POST", desktop, "", { userId: "alice" }, 401);
  await request("DELETE", desktop, "", { userId: "alice" }, 401);
  const a = await download("alice", alice);
  const b = await download("bob", bob);
  const fileEndpoint = desktop + "/download";
  const options = { userId: "alice", id: a.id, platform: "mac" };
  await request("POST", fileEndpoint, "", options, 401);
  await request("POST", fileEndpoint, alice, options, 403);
  await request("POST", fileEndpoint, alice + "; " + b.device, options, 403);
  await request("POST", fileEndpoint, bob + "; " + b.device, options, 409);
  await request("POST", fileEndpoint, alice + "; " + a.device, { ...options, platform: "other" }, 400);
  async function getFile(platform: string) {
    const r = await fetch(base + fileEndpoint, {
      method: "POST",
      headers: { Cookie: alice + "; " + a.device, "Content-Type": "application/json" },
      body: JSON.stringify({ ...options, platform })
    });
    assert.equal(r.status, 200);
    assert.match(r.headers.get("Cache-Control")!, /no-store/);
    assert.match(r.headers.get("Content-Disposition")!, /attachment;.*filename\*=UTF-8''/);
    const file = Buffer.from(await r.arrayBuffer());
    assert.ok(!file.includes(a.device.split("=")[1]));
    assert.ok(!file.includes(initialPassword));
    return file;
  }
  const [mac, win, fallback] = await Promise.all(["mac", "windows", "url"].map(getFile));
  const zip = await JSZip.loadAsync(mac, { checkCRC32: true });
  const url = "https://ai.miwuj.cn/desktop#desktop=" + a.id;
  assert.ok((await zip.file("小象工作台 - alice.webloc")!.async("text")).includes(url));
  assert.ok(zip.file("__MACOSX/._小象工作台 - alice.webloc"));
  assert.equal(fallback.toString(), "[InternetShortcut]\r\nURL=" + url + "\r\n");
  assert.equal(win.toString("ascii", 0, 2), "MZ");
  assert.ok(win.includes(".rsrc") && win.includes("ShellExecuteW"));
  const source = await fs.readFile(path.join(root, "server/assets/desktop-windows.exe"));
  const marker = Buffer.from("GPLAN_DESKTOP_ID_".padEnd(48, "X"));
  const offset = source.indexOf(marker);
  assert.ok(offset > 0 && !win.includes(marker));
  source.write(a.id, offset, 48, "ascii");
  assert.ok(win.equals(source), "only the binding ID differs from the built Windows launcher");
  await request("POST", desktop, bob, { userId: "alice" }, 409);
  await request("DELETE", desktop, bob, { userId: "alice" }, 409);
  await request("GET", "/admin/users", admin);
  await request("POST", desktop + "/login", "", { id: a.id }, 401);
  await request("POST", desktop + "/login", b.device, { id: a.id }, 401);
  await request("POST", desktop + "/login", a.device + "; " + bob, { id: a.id }, 409);
  const logout = await request("POST", "/auth/logout", alice);
  assert.ok(!logout.headers.getSetCookie().some(value => value.startsWith("gplan_desktop=")));
  const shortcutSession = await open(a.id, a.device, "alice");
  await open(a.id, a.device, "alice");
  await request("POST", desktop, shortcutSession, { userId: "alice" }, 403);

  const fresh = await signIn("alice");
  const info = await request("GET", desktop, fresh);
  assert.equal(info.data.count, 1);
  assert.equal(info.data.expiresAt, null);
  const second = await download("alice", fresh);
  await request("DELETE", desktop, fresh, { userId: "alice" });
  await request("POST", fileEndpoint, fresh + "; " + a.device, options, 403);
  await expectRevoked(a, shortcutSession);
  await request("POST", desktop + "/login", second.device, { id: second.id }, 401);
  const bobSession = await open(b.id, b.device, "bob");

  await request("POST", "/me/password", bob, { currentPassword: initialPassword, newPassword: "bob-new-password" });
  await expectRevoked(b, bobSession);
  const beforeReset = await download("alice", await signIn("alice"));
  const resetSession = await open(beforeReset.id, beforeReset.device, "alice");
  await request("PATCH", "/admin/users/alice", admin, { password: "alice-reset-password" });
  await expectRevoked(beforeReset, resetSession);
  const beforeDisable = await download("alice", await signIn("alice", "alice-reset-password"));
  const disableSession = await open(beforeDisable.id, beforeDisable.device, "alice");
  await request("PATCH", "/admin/users/alice", admin, { enabled: false });
  await request("PATCH", "/admin/users/alice", admin, { enabled: true });
  await expectRevoked(beforeDisable, disableSession);
});
