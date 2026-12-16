import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { buildDesign } from "../src/pipeline.js";
import { buildDesignEpro2 } from "../src/emit/epro2-design.js";
import { writeEpro2 } from "../src/emit/epru.js";
import { readZipEntries } from "../src/emit/zip.js";

/**
 * 黄金路径快照门禁。
 *
 * 目的不是「跑通」，而是**改坏了能被发现**：同一份 IR 生成的全部文本产物（原理图 SVG、
 * KiCad 工程、BOM、检查报告、.epro2）逐份记账，任何一份内容变了就失败，并指出第一处差异。
 *
 * 两个前提，缺一不可：
 * 1. 时间必须钉死。所有发射器统一从 `src/util/clock.ts` 取时间，这里固定成
 *    2026-01-01T00:00:00.000Z；否则每次生成都不同，快照毫无意义。
 * 2. 同一进程连续生成两次必须逐字节一致。这条单独检查，专门抓「模块级计数器 / 随机 uuid」
 *    这类只在第二次生成时才暴露的脏东西。
 *
 * 没覆盖的：CPL 与制造包清单依赖真实 PCB 布线（Python + Freerouting），
 * 那部分由 `test:fab` 与 `test:pcb` 在真机上把关，这里不造假数据。
 *
 * 更新夹具：`npm run golden:update`，然后**人眼过一遍 diff** 再提交。
 */

process.env.CIRCUIT_BUILD_TIME = "2026-01-01T00:00:00.000Z";

const EXAMPLE = "examples/golden-path.json";
const FIXTURE = "fixtures/golden/golden-path.json";
const OUT = "out/_golden";
const SMALL = 6000; // 小于这个体积的文件整份存进夹具，diff 时能直接看到改了什么

const sha = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");

interface Entry {
  sha256: string;
  bytes: number;
  text?: string;
}

interface Manifest {
  note: string;
  buildTime: string;
  example: string;
  artifacts: Record<string, Entry>;
  epro2: { name: string; bytes: number; sha256: string; entries: string[]; epruSha256: string };
}

function generate(): Manifest {
  const spec = JSON.parse(readFileSync(EXAMPLE, "utf8"));
  const built = buildDesign(spec, { repair: true });
  const pages = buildDesignEpro2(built.model);
  mkdirSync(OUT, { recursive: true });
  const z = writeEpro2(OUT, { title: "golden", pages: pages.pages });
  const zipBuf = readFileSync(z.zipPath);
  const entries = readZipEntries(z.zipPath);
  const epru = entries.find((e) => e.name.endsWith(".epru"));

  const artifacts: Record<string, Entry> = {};
  for (const name of Object.keys(built.files).sort()) {
    const content = built.files[name];
    const bytes = Buffer.byteLength(content, "utf8");
    const entry: Entry = { sha256: sha(content), bytes };
    if (bytes <= SMALL) entry.text = content;
    artifacts[name] = entry;
  }

  return {
    note: "npm run golden:update 生成，勿手改；改了发射器就看这里的第一处差异",
    buildTime: process.env.CIRCUIT_BUILD_TIME!,
    example: EXAMPLE,
    artifacts,
    epro2: {
      name: `${z.zipPath.split(/[\\/]/).pop()}`,
      bytes: zipBuf.length,
      sha256: sha(zipBuf),
      entries: entries.map((e) => e.name),
      epruSha256: epru ? sha(epru.data) : "",
    },
  };
}

/** 找第一处差异，尽量给出行级定位 */
function firstDiff(a: string, b: string): string {
  const la = a.split("\n");
  const lb = b.split("\n");
  for (let i = 0; i < Math.max(la.length, lb.length); i++) {
    if (la[i] === lb[i]) continue;
    return `第 ${i + 1} 行：${(la[i] ?? "(缺行)").slice(0, 120)} → ${(lb[i] ?? "(缺行)").slice(0, 120)}`;
  }
  return "内容相同但字节不同";
}

const failures: string[] = [];
function fail(msg: string): void {
  failures.push(msg);
  console.log(`  FAIL ${msg}`);
}

console.log("黄金路径快照门禁（钉死时间 → 两次生成 → 对夹具）");

// 1. 同一进程连续生成两次，必须完全一致
const first = generate();
const second = generate();
const twice = JSON.stringify(first) === JSON.stringify(second);
console.log(
  `  ${twice ? "PASS" : "FAIL"} 同一进程连续生成两次逐字节一致（${Object.keys(first.artifacts).length} 份文本 + 1 个 .epro2）`,
);
if (!twice) {
  for (const name of Object.keys(first.artifacts)) {
    if (JSON.stringify(first.artifacts[name]) !== JSON.stringify(second.artifacts[name])) {
      fail(`${name} 两次生成不一致（模块级计数器或随机数泄漏）`);
    }
  }
  if (first.epro2.sha256 !== second.epro2.sha256) fail(".epro2 两次生成不一致");
}

// 2. 与夹具比对（或更新夹具）
if (process.argv.includes("--update")) {
  mkdirSync("fixtures/golden", { recursive: true });
  writeFileSync(FIXTURE, JSON.stringify(first, null, 2) + "\n", "utf8");
  console.log(`  已写入夹具 ${FIXTURE}`);
  process.exit(failures.length ? 1 : 0);
}

const fixture = JSON.parse(readFileSync(FIXTURE, "utf8")) as Manifest;
const names = new Set([...Object.keys(fixture.artifacts), ...Object.keys(first.artifacts)]);

for (const name of [...names].sort()) {
  const was = fixture.artifacts[name];
  const now = first.artifacts[name];
  if (!was) {
    fail(`${name} 是新增产物，夹具里没有`);
    continue;
  }
  if (!now) {
    fail(`${name} 已消失`);
    continue;
  }
  if (was.sha256 === now.sha256) {
    console.log(`  PASS ${name}（${now.bytes} 字节）`);
    continue;
  }
  const detail =
    was.text !== undefined && now.text !== undefined
      ? firstDiff(was.text, now.text)
      : `大小 ${was.bytes} → ${now.bytes} 字节`;
  fail(`${name} 内容变了：${detail}`);
}

if (fixture.epro2.sha256 !== first.epro2.sha256) {
  fail(
    `.epro2 内容变了：${fixture.epro2.bytes} → ${first.epro2.bytes} 字节，` +
      `条目 ${fixture.epro2.entries.join("+")} → ${first.epro2.entries.join("+")}`,
  );
} else {
  console.log(`  PASS ${first.epro2.name}（${first.epro2.bytes} 字节，zip 内 ${first.epro2.entries.length} 个条目）`);
}
if (fixture.epro2.epruSha256 !== first.epro2.epruSha256) {
  fail(".epro2 里的 .epru 正文变了（zip 头一致，说明是记录内容或顺序变了）");
}

if (fixture.buildTime !== first.buildTime) {
  fail(`夹具是用 ${fixture.buildTime} 生成的，当前钉的是 ${first.buildTime}——时间没钉住就没有快照的意义`);
}

console.log(
  failures.length
    ? `\n黄金路径快照失败 ${failures.length} 项：${failures.join(" / ")}`
    : "\n黄金路径快照全部一致",
);
if (failures.length) process.exit(1);
