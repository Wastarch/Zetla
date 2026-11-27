// N6.2/N6.3 · 主题导入测试包生成器
// 真源：scripts/theme-fixtures.json（单一来源，Rust 测试与 Node 测试都读它）
// 用法：node scripts/make-theme-fixtures.mjs
// 输出：docs/dev/规范化设计改造/theme-fixtures/*.zetla-theme
// 不引第三方依赖：ZIP 用 store 模式手写，CRC32 用 node:zlib 内置实现。
import { crc32 } from "node:zlib";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const FIXTURES_JSON = join(ROOT, "scripts", "theme-fixtures.json");
export const OUT_DIR = join(ROOT, "docs", "dev", "规范化设计改造", "theme-fixtures");

export function readFixtures() {
  return JSON.parse(readFileSync(FIXTURES_JSON, "utf-8"));
}

export function fixtureBytes(fixture) {
  const manifest = Buffer.from(JSON.stringify(fixture.manifest, null, 2) + "\n", "utf-8");
  const css = Buffer.from(fixture.cssLines.join("\n") + "\n", "utf-8");
  return [
    ["theme.json", manifest],
    ["theme.css", css],
  ];
}

// ZIP（store）：local headers + data + central directory + EOCD。
export function buildZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, data] of entries) {
    const nameBuf = Buffer.from(name, "utf-8");
    const crc = crc32(data) >>> 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0, 6); // flags
    local.writeUInt16LE(0, 8); // method: store
    local.writeUInt16LE(0, 10); // mod time
    local.writeUInt16LE(0, 12); // mod date
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28); // extra len
    locals.push(local, nameBuf, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4); // version made by
    central.writeUInt16LE(20, 6); // version needed
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30); // extra
    central.writeUInt16LE(0, 32); // comment
    central.writeUInt16LE(0, 34); // disk start
    central.writeUInt16LE(0, 36); // internal attrs
    central.writeUInt32LE(0, 38); // external attrs
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);
    offset += local.length + nameBuf.length + data.length;
  }
  const centralSize = centrals.reduce((n, b) => n + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, ...centrals, eocd]);
}

export function writeFixtures() {
  const data = readFixtures();
  mkdirSync(OUT_DIR, { recursive: true });
  const written = [];
  for (const fixture of data.fixtures) {
    const zip = buildZip(fixtureBytes(fixture));
    if (zip.length > 64 * 1024) throw new Error(`${fixture.file} 超过 64 KB 上限`);
    writeFileSync(join(OUT_DIR, fixture.file), zip);
    written.push(`${fixture.file} (${zip.length} B, expect=${fixture.expect})`);
  }
  return written;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  for (const line of writeFixtures()) console.log("[theme-fixtures] " + line);
  console.log("[theme-fixtures] 输出目录：" + OUT_DIR);
}
