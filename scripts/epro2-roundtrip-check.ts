import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { buildDesign } from "../src/pipeline.js";
import { buildDesignEpro2 } from "../src/emit/epro2-design.js";
import { checkEpru, parseEpru, writeEpro2 } from "../src/emit/epru.js";
import { readZipEntries } from "../src/emit/zip.js";
import { buildPcb, exportPcbEpro2 } from "../src/backends/pcb.js";
import { skipOrFail } from "./_gate.js";

/**
 * .epro2 往返测试：写出去的必须能原样读回来。
 *
 * 为什么单独立这道门禁：这个项目对外只有一个交付物——.epro2 文件。可是在
 * 此之前**没有任何用例去读自己写出来的文件**：
 *   - 原理图侧只有 `epro2-pages-check`，它比对的是写之前的 pages 结构；
 *   - PCB 侧写回的 `lceda-*-pcb.epro2` 一次都没被解析过。
 * 于是「写出去了」和「写对了」是两件事，而没人测第二件。
 *
 * 这道门禁立刻抓到两个真问题（都已修）：
 *   1. `parseEpru` 只认无空格的 `{"type":"DOCHEAD"`，而自家 Python 写回和立创
 *      导出的文件都是 `{"type": "DOCHEAD"`（带空格）。读自家 PCB 文件会返回
 *      空的文档数组，**且不报错**——上层以为文件里没东西。
 *   2. 写出的 zip 里，成员文本必须与返回给调用方的 text 完全一致（以前没验证，
 *      一旦打包时改编码或改写内容，磁盘上的文件就跟自检过的内容不是同一个）。
 *
 * 两段用例：
 *   A. 原理图层（纯 TS，秒级）：writeEpro2 → 解包 → parseEpru → 结构对账，
 *      并验证连写两次除 ticket 外逐字节一致（防随机值混进产物）。
 *   B. PCB 层（需要 KiCad Python）：buildPcb → exportPcbEpro2 → 解包 → 读回，
 *      与 board-ir.json 逐项对账：器件、焊盘挂网、网络、走线、过孔、铺铜。
 *      铺铜单独查 POUR↔POURED 配对与 pourFill 非空——这正是「铺铜框没重建、
 *      飞线全在」那个线上事故的形态。
 *
 * 已知边界：TS 侧还没有「外来 .epro2 → Design IR」的导入器，所以这还不是
 * 评审说的那种闭环往返（epro2 → 导入 → 再导出）。这里做的是
 * 「自家 IR → .epro2 → 读回 → 与自家 IR 对账」，能把写出方向的错误全兜住，
 * 兜不住的是「别人做的文件我们能不能读懂」——那一半靠 18 份样本审计。
 */

let failed = 0;

function run(name: string, fn: () => string[]) {
  let problems: string[];
  try {
    problems = fn();
  } catch (e) {
    problems = [`抛出异常：${(e as Error).message}`];
  }
  const ok = problems.length === 0;
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : " -> " + problems.join("；")}`);
}

function findPython(): string | null {
  for (const p of [
    "C:\\Program Files\\KiCad\\10.0\\bin\\python.exe",
    "C:\\Program Files\\KiCad\\9.0\\bin\\python.exe",
    "python",
    "python3",
  ]) {
    const probe = spawnSync(p, ["-c", "import sys;print(sys.version)"], { encoding: "utf8" });
    if (probe.status === 0) return p;
  }
  return null;
}

/**
 * 对账时要抹掉的两类「合法随机」：
 * - ticket：会话内自增的记录号，换个调用必然不同；
 * - updateTime / version：写文件时取 `Date.now()`，两次写必然不同。
 * 这也意味着 .epro2 **不可能逐字节可复现**，做 golden/snapshot 时必须先归一这两处。
 */
function normalize(text: string): string {
  return text
    .replace(/"ticket":\s*\d+/g, '"ticket":0')
    .replace(/"updateTime":\s*\d+/g, '"updateTime":0')
    .replace(/"version":\s*"\d+"/g, '"version":"0"');
}

/** 记录 id 有两种形态：裸 hex 字符串，或 JSON 字符串化的数组（["POURED","<hex>"]） */
function idParts(id: unknown): any[] {
  if (typeof id !== "string") return Array.isArray(id) ? id : [];
  if (id.startsWith("[")) {
    try {
      return JSON.parse(id);
    } catch {
      return [id];
    }
  }
  return [id];
}

type Doc = ReturnType<typeof parseEpru>[number];

/** 取某个父对象下某个 key 的 ATTR 值（位号 / 封装都在 ATTR 里） */
function attrOf(doc: Doc, parentId: string, key: string): string | undefined {
  return doc.records.find(
    (r) => r.type === "ATTR" && r.payload?.parentId === parentId && r.payload?.key === key,
  )?.payload?.value;
}

function loadModel(example: string) {
  return buildDesign(JSON.parse(readFileSync(`examples/${example}.json`, "utf8")), {
    repair: false,
  }).model;
}

const root = resolve(".");
const outRoot = join(root, "out", "_roundtrip");
rmSync(outRoot, { recursive: true, force: true });
mkdirSync(outRoot, { recursive: true });

// ---------------------------------------------------------------- A. 原理图层

for (const example of ["golden-path", "stm32-min", "epro2-multipage"]) {
  run(`${example}：.epro2 写→解包→读回，页数与器件对得上`, () => {
    const model = loadModel(example);
    const pageCount = buildDesignEpro2(model).pages.length;
    const d = buildDesignEpro2(model);
    const title = `rt-${example}`;
    const res = writeEpro2(join(outRoot, example), { title, pages: d.pages });

    const entries = readZipEntries(res.zipPath);
    const problems: string[] = [];
    const names = entries.map((e) => e.name).sort();
    const want = ["project2.json", `${title}.epru`].sort();
    if (JSON.stringify(names) !== JSON.stringify(want)) {
      problems.push(`zip 成员是 [${names.join(", ")}]，期望 [${want.join(", ")}]`);
    }

    const proj = entries.find((e) => e.name === "project2.json");
    if (!proj) problems.push("没有 project2.json");
    else {
      try {
        const j = JSON.parse(proj.data.toString("utf8"));
        if (j.title !== title) problems.push(`project2.json 的 title 是 ${j.title}，期望 ${title}`);
      } catch {
        problems.push("project2.json 不是合法 JSON");
      }
    }

    const member = entries.find((e) => e.name.endsWith(".epru"));
    if (!member) return [...problems, "zip 里没有 .epru 成员"];
    const text = member.data.toString("utf8");
    if (text !== res.text) problems.push("zip 成员文本与返回的 text 不一致（磁盘上的不是自检过的那份）");

    const docs = parseEpru(text);
    const pageDocs = docs.filter((x) => x.docType === "SCH_PAGE");
    if (pageDocs.length !== pageCount) {
      problems.push(`读回 ${pageDocs.length} 页，写出 ${pageCount} 页`);
    }

    // 位号：每个器件必须恰好出现一次，多了是重复编号（立创导入会报错）
    const seen = new Map<string, number>();
    for (const c of docs) {
      if (c.docType !== "SCH_PAGE") continue;
      for (const r of c.records) {
        if (r.type !== "COMPONENT") continue;
        const des = attrOf(c, r.id, "Designator");
        if (des) seen.set(des, (seen.get(des) ?? 0) + 1);
      }
    }
    for (const ref of model.components.map((c) => c.ref)) {
      const n = seen.get(ref) ?? 0;
      if (n !== 1) problems.push(`位号 ${ref} 在读回结果里出现 ${n} 次`);
    }

    // 悬空判断只对「本来该连」的引脚生效；没接网络的脚（NC、备用 IO）不算错
    const required = new Set(
      [...model.pinToNets.entries()].filter(([, nets]) => nets.length > 0).map(([k]) => k.replace(":", ".")),
    );
    const check = checkEpru(text, { expectedPages: pageCount, required });
    if (!check.ok) problems.push(`读回自检不过：${check.problems.slice(0, 3).join("；")}`);

    // 连写两次：除 ticket 外必须逐字节一致，否则说明有随机值混进产物
    const again = writeEpro2(join(outRoot, `${example}-again`), { title, pages: d.pages });
    if (normalize(res.text) !== normalize(again.text)) {
      problems.push("同一设计连写两次结果不一致（ticket 之外还有差异，说明产物带随机性）");
    }
    return problems;
  });
}

// ---------------------------------------------------------------- B. PCB 层

interface BoardIr {
  board: { width: number; height: number };
  components: Array<{
    ref: string;
    pads: Array<{ number: string; net?: string }>;
  }>;
  tracks: unknown[];
  vias: unknown[];
  pours: unknown[];
  nets: string[];
}

const py = findPython();
if (!py) {
  skipOrFail(".epro2 PCB 往返（器件/挂网/走线/铺铜对账）", "可用的 KiCad Python（pcbnew）");
} else {
  const dir = join(outRoot, "pcb");
  mkdirSync(dir, { recursive: true });
  const model = loadModel("golden-path");
  const pcb = buildPcb(model, dir, { route: false });

  run("PCB：从未布线的板写回 .epro2 成功", () => {
    if (!pcb.ok || !pcb.pcbPath) return [`建板失败：${pcb.log.filter(Boolean).slice(-2).join("；")}`];
    return [];
  });

  /** 把写出的 PCB .epro2 读回来，跟 board-ir.json 逐项对账 */
  function reconcile(irPath: string, zipPath: string): { problems: string[]; summary: string } {
    const ir = JSON.parse(readFileSync(irPath, "utf8")) as BoardIr;
    const problems: string[] = [];
    const entries = readZipEntries(zipPath);
    const member = entries.find((e) => e.name.endsWith(".epru"));
    if (!member) return { problems: ["PCB .epro2 里没有 .epru 成员"], summary: "" };
    const text = member.data.toString("utf8");
    const docs = parseEpru(text);

    const pcbDoc = docs.find((x) => x.docType === "PCB");
    if (!pcbDoc) {
      return { problems: ["读不出 PCB 文档（DOCHEAD 一条都没认出来时就是这个症状）"], summary: "" };
    }
    const count = (t: string) => pcbDoc.records.filter((r) => r.type === t).length;

    // 工程壳没被覆盖：原理图页还得在
    const pageCount = docs.filter((x) => x.docType === "SCH_PAGE").length;
    if (pageCount < 1) problems.push("写回 PCB 后原理图页丢了");

    // 器件清单：集合相等 + 位号唯一
    const compRefs: string[] = [];
    const refById = new Map<string, string>();
    for (const r of pcbDoc.records) {
      if (r.type !== "COMPONENT") continue;
      const des = attrOf(pcbDoc, r.id, "Designator") ?? "";
      compRefs.push(des);
      refById.set(r.id, des);
    }
    const wantRefs = ir.components.map((c) => c.ref).sort();
    const gotRefs = [...compRefs].sort();
    if (JSON.stringify(gotRefs) !== JSON.stringify(wantRefs)) {
      problems.push(`器件集合不一致：读回 ${gotRefs.length} 个，IR ${wantRefs.length} 个`);
    }
    const dup = gotRefs.filter((r, i) => i > 0 && gotRefs[i - 1] === r);
    if (dup.length) problems.push(`位号重复：${[...new Set(dup)].join(",")}`);

    // 焊盘挂网：IR 里每个有网络的焊盘，读回后必须挂在同一个网络上
    const wantPad = new Map<string, Set<string>>(); // "ref|number" -> 合法网络集合
    for (const c of ir.components) {
      for (const p of c.pads) {
        if (!p.net) continue;
        const key = `${c.ref}|${p.number}`;
        if (!wantPad.has(key)) wantPad.set(key, new Set());
        wantPad.get(key)!.add(p.net);
      }
    }
    const gotPad = new Map<string, string[]>(); // "ref|number" -> 读回的网络
    const netNames = new Set<string>();
    for (const r of pcbDoc.records) {
      if (r.type !== "PAD_NET") continue;
      const parts = idParts(r.id);
      const ref = refById.get(parts[1]) ?? "";
      const num = String(parts[2] ?? "");
      const net = r.payload?.padNet ?? "";
      const key = `${ref}|${num}`;
      if (!gotPad.has(key)) gotPad.set(key, []);
      gotPad.get(key)!.push(net);
    }
    for (const [key, nets] of gotPad) {
      const want = wantPad.get(key);
      if (!want) {
        problems.push(`焊盘 ${key} 读了网络 ${nets.join("/")}，IR 里这个焊盘本来没有网络`);
        continue;
      }
      for (const n of nets) {
        if (!want.has(n)) problems.push(`焊盘 ${key} 读回网络 ${n}，IR 是 ${[...want].join("/")}`);
      }
    }
    const missing = [...wantPad.keys()].filter((k) => !gotPad.has(k));
    if (missing.length) {
      problems.push(`${missing.length} 个应挂网的焊盘读回后没有网络（如 ${missing.slice(0, 3).join(", ")}）`);
    }

    // 网络表
    for (const r of pcbDoc.records) {
      if (r.type === "NET") netNames.add(String(idParts(r.id)[1] ?? ""));
    }
    const loseNets = ir.nets.filter((n) => !netNames.has(n));
    if (loseNets.length) problems.push(`网络丢了：${loseNets.join(",")}`);

    // 几何计数：走线/过孔/铺铜必须一一对上
    if (count("LINE") !== ir.tracks.length) {
      problems.push(`走线 ${count("LINE")} 条，IR ${ir.tracks.length} 条`);
    }
    if (count("VIA") !== ir.vias.length) {
      problems.push(`过孔 ${count("VIA")} 个，IR ${ir.vias.length} 个`);
    }
    if (count("POUR") !== ir.pours.length) {
      problems.push(`铺铜 ${count("POUR")} 块，IR ${ir.pours.length} 块`);
    }

    // 铺铜必须重建：POUR↔POURED 按 hex id 配对，pourFill 不能空
    const pours = pcbDoc.records.filter((r) => r.type === "POUR");
    const poured = new Map<string, any>();
    for (const r of pcbDoc.records) {
      if (r.type !== "POURED") continue;
      const parts = idParts(r.id);
      poured.set(String(parts[1] ?? ""), r.payload);
    }
    for (const p of pours) {
      const hex = idParts(p.id)[0];
      const fill = poured.get(hex);
      if (!fill) problems.push(`铺铜 ${p.payload?.name ?? hex} 没有对应的 POURED（不会显示铜皮）`);
      else if (!Array.isArray(fill.pourFill) || fill.pourFill.length === 0) {
        problems.push(`铺铜 ${p.payload?.name ?? hex} 的 pourFill 是空的（框在、铜没了）`);
      }
    }

    // 坐标必须落在板框范围内（单位 mil；允许 1mm 余量给丝印/位号）
    const wMil = ir.board.width / 0.0254;
    const hMil = ir.board.height / 0.0254;
    const slack = 40;
    for (const r of pcbDoc.records) {
      if (r.type !== "COMPONENT") continue;
      const x = Number(r.payload?.x);
      const y = Number(r.payload?.y);
      const des = refById.get(r.id) ?? "?";
      if (!Number.isFinite(x) || !Number.isFinite(y)) {
        problems.push(`器件 ${des} 坐标不是数字（${r.payload?.x}, ${r.payload?.y}）`);
      } else if (x < -slack || x > wMil + slack || y > slack || y < -hMil - slack) {
        problems.push(
          `器件 ${des} 落在板框外：(${(x * 0.0254).toFixed(2)}, ${(y * 0.0254).toFixed(2)})mm，板 ${ir.board.width}×${ir.board.height}mm`,
        );
      }
    }

    const summary =
      `${gotRefs.length} 器件 / ${gotPad.size} 焊盘挂网 / ${netNames.size - 1} 网络 / ` +
      `${count("LINE")} 走线 / ${count("VIA")} 过孔 / ${count("POUR")} 铺铜`;
    return { problems, summary };
  }

  run("PCB：未布线的板写回后与 board-ir 逐项对账", () => {
    if (!pcb.ok || !pcb.pcbPath) return ["上一用例没建出板，跳过对账"];
    const res = exportPcbEpro2(model, dir, pcb.pcbPath);
    if (!res.ok || !res.path) return [`写回失败：${res.log.slice(-2).join("；")}`];
    // board-ir.json 是写回时由 Python 侧一并产出的，必须在导出之后读
    const { problems, summary } = reconcile(join(dir, "board-ir.json"), res.path);
    const ir = JSON.parse(readFileSync(join(dir, "board-ir.json"), "utf8")) as BoardIr;
    if (ir.tracks.length !== 0) problems.push(`夹具板本来没布线，IR 却有 ${ir.tracks.length} 条走线`);
    console.log(`     ${summary}`);
    return problems;
  });

  run("PCB：补上走线与过孔后，几何能原样写回并读回", () => {
    if (!pcb.ok || !pcb.pcbPath) return ["没建出板，跳过"];
    const tracksPcb = join(dir, "design-tracks.kicad_pcb");
    const mk = spawnSync(py!, [join(root, "tools", "make_track_fixture.py"), pcb.pcbPath, tracksPcb], {
      encoding: "utf8",
    });
    if (mk.status !== 0) return [`造夹具失败：${(mk.stderr || mk.stdout).trim()}`];

    const dir2 = join(outRoot, "pcb-tracks");
    mkdirSync(dir2, { recursive: true });
    const res = exportPcbEpro2(model, dir2, tracksPcb);
    if (!res.ok || !res.path) return [`写回失败：${res.log.slice(-2).join("；")}`];

    const irPath = join(dir2, "board-ir.json");
    const ir = JSON.parse(readFileSync(irPath, "utf8")) as BoardIr;
    const { problems, summary } = reconcile(irPath, res.path);
    // 夹具是 3 段线 + 2 个孔；写回后必须一条不少（0 条等于这条路径没被覆盖）
    if (ir.tracks.length !== 3) problems.push(`IR 里走线 ${ir.tracks.length} 条，夹具有 3 条`);
    if (ir.vias.length !== 2) problems.push(`IR 里过孔 ${ir.vias.length} 个，夹具有 2 个`);
    console.log(`     ${summary}`);
    return problems;
  });
}

console.log(failed === 0 ? ".epro2 往返测试全部通过" : `.epro2 往返测试失败 ${failed} 项`);
if (failed > 0) process.exitCode = 1;
