// From the project root after npm ci: node launcher/windows/build.mjs
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";

const source = fileURLToPath(new URL("./", import.meta.url));
const logo = join(source, "../../public/brand/xiaoxiang-mark.png");
const output = join(source, "../../server/assets/desktop-windows.exe");
const sizes = [16, 24, 32, 40, 48, 64, 96, 128, 192, 256];

async function makeIcon() {
  sharp.simd(false);
  const frames = await Promise.all(sizes.map(size =>
    sharp(logo).resize(size, size).ensureAlpha().png({ compressionLevel: 9 }).toBuffer()
  ));
  // ICONDIR followed by one ICONDIRENTRY per PNG. Width and height 0 denote 256px.
  const header = Buffer.alloc(6 + 16 * frames.length);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(frames.length, 4);
  let offset = header.length;
  frames.forEach((frame, i) => {
    const entry = 6 + 16 * i;
    header[entry] = header[entry + 1] = sizes[i] % 256;
    header.writeUInt16LE(1, entry + 4);
    header.writeUInt16LE(32, entry + 6);
    header.writeUInt32LE(frame.length, entry + 8);
    header.writeUInt32LE(offset, entry + 12);
    offset += frame.length;
  });
  return Buffer.concat([header, ...frames]);
}

const dir = mkdtempSync(join(tmpdir(), "gplan-windows-"));
function go(args, env = {}) {
  execFileSync("go", args, {
    cwd: dir, stdio: "inherit", env: { ...process.env, GOWORK: "off", GOFLAGS: "", ...env }
  });
}

try {
  for (const file of ["go.mod", "go.sum", "desktop.go", "desktop_test.go", "main_windows.go", "desktop.exe.manifest"]) {
    copyFileSync(join(source, file), join(dir, file));
  }
  writeFileSync(join(dir, "desktop.ico"), await makeIcon());
  go(["test", "./..."]);
  go(["tool", "rsrc", "-arch", "amd64", "-ico", "desktop.ico", "-manifest", "desktop.exe.manifest"]);
  go(["build", "-buildvcs=false", "-trimpath", "-ldflags=-s -w -H=windowsgui -buildid=", "-o", "desktop.exe", "."],
    { GOOS: "windows", GOARCH: "amd64", GOAMD64: "v1", CGO_ENABLED: "0" });
  const exe = readFileSync(join(dir, "desktop.exe"));
  const marker = Buffer.from("GPLAN_DESKTOP_ID_".padEnd(48, "X"), "ascii");
  const offset = exe.indexOf(marker);
  assert.ok(offset >= 0 && offset === exe.lastIndexOf(marker), "Expected one desktop selector");
  assert.ok(exe.includes("https://ai.miwuj.cn/desktop#desktop="));
  assert.ok(exe.includes(".rsrc") && exe.includes(readFileSync(join(dir, "desktop.exe.manifest"))));
  writeFileSync(output, exe);
  console.log(`desktop-windows.exe  ${exe.length} bytes  SHA256 ${createHash("sha256").update(exe).digest("hex")}`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
