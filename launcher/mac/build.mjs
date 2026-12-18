// Run on macOS with Xcode Command Line Tools. No account or launch URL is baked in.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const logo = fileURLToPath(new URL("../../public/brand/xiaoxiang-mark.png", import.meta.url));
const output = new URL("../../server/assets/desktop-mac.appledouble", import.meta.url);
const dir = mkdtempSync(join(tmpdir(), "gplan-icon-"));

try {
  const file = join(dir, "shortcut.webloc");
  writeFileSync(file, "");
  execFileSync("swift", ["-e", `
    import AppKit
    let args = CommandLine.arguments
    guard let image = NSImage(contentsOfFile: args[1]),
          NSWorkspace.shared.setIcon(image, forFile: args[2], options: []) else { exit(1) }
  `, logo, file], { stdio: "inherit" });
  const fork = readFileSync(file + "/..namedfork/rsrc");
  const start = fork.readUInt32BE(0);
  const map = fork.readUInt32BE(4);
  const icon = fork.subarray(start + 4, map);
  if (icon.toString("ascii", 0, 4) !== "icns" || icon.readUInt32BE(4) !== icon.length) {
    throw Error("Expected a single macOS icon resource");
  }

  // Keep the 16–256px representations. Finder also creates oversized upscales of the 192px logo.
  const chunks = [icon.subarray(0, 8)];
  for (let pos = 8; pos < icon.length;) {
    const size = icon.readUInt32BE(pos + 4);
    if (size < 8 || pos + size > icon.length) throw Error("Invalid ICNS representation");
    if (!["ic14", "ic09", "ic10"].includes(icon.toString("ascii", pos, pos + 4))) {
      chunks.push(icon.subarray(pos, pos + size));
    }
    pos += size;
  }
  const icns = Buffer.concat(chunks);
  icns.writeUInt32BE(icns.length, 4);
  const resource = Buffer.concat([fork.subarray(0, start + 4), icns, fork.subarray(map)]);
  const newMap = start + 4 + icns.length;
  resource.writeUInt32BE(icns.length, start);
  resource.writeUInt32BE(newMap, 4);
  resource.writeUInt32BE(icns.length + 4, 8);
  resource.copy(resource, newMap, 0, 16);

  // AppleDouble v2: only FinderInfo and ResourceFork. Do not copy machine-specific attributes.
  const header = Buffer.alloc(82);
  header.writeUInt32BE(0x00051607);
  header.writeUInt32BE(0x00020000, 4);
  header.write("Mac OS X        ", 8, "ascii");
  header.writeUInt16BE(2, 24);
  [9, 50, 32, 2, 82, resource.length].forEach((value, i) => header.writeUInt32BE(value, 26 + i * 4));
  header.writeUInt16BE(0x0400, 58); // kHasCustomIcon
  writeFileSync(output, Buffer.concat([header, resource]));
} finally {
  rmSync(dir, { recursive: true, force: true });
}
