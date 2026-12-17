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

const desktop = "/auth/desktop";
const initialPassword = "test-only-password";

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
