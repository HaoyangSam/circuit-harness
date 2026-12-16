import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { buildDesign } from "../src/pipeline.js";
import { buildDesignEpro2 } from "../src/emit/epro2-design.js";
import { writeEpro2 } from "../src/emit/epru.js";
import { importEpro2 } from "../src/import/epro2.js";
import type { Design } from "../src/ir/schema.js";

/**
 * 导入往返门禁：IR → .epro2 → IR。
 *
 * 这条链路以前不存在（只能导出、不能导入），所以「导入别人的板子继续改」一直是空话。
 * 现在它必须是**无损**的：器件位号/料号、每个网络的节点集合，导出再导回来要一模一样。
 * 任何一处对不上都说明导入器在猜——猜出来的网表比没有更危险。
 */

const failures: string[] = [];
function check(name: string, ok: boolean, detail = ""): void {
  console.log(`  ${ok ? "PASS" : "FAIL"} ${name}${!ok && detail ? `：${detail}` : ""}`);
  if (!ok) failures.push(name);
}

interface Container {
  components: Design["components"];
  nets: Design["nets"];
}

function containersOf(d: Design): Container[] {
  if (d.boards.length) return d.boards.flatMap((b) => b.sheets);
  if (d.sheets.length) return d.sheets.map((s) => ({ components: s.components, nets: s.nets }));
  return [{ components: d.components, nets: d.nets }];
}

const partMap = (d: Design): Map<string, string> => {
  const m = new Map<string, string>();
  for (const c of containersOf(d).flatMap((x) => x.components)) m.set(c.ref, c.part);
  return m;
};

/** 同名网络跨页合并，节点集合排序后比较 */
function netMap(d: Design): Map<string, string> {
  const m = new Map<string, Set<string>>();
  for (const net of containersOf(d).flatMap((x) => x.nets)) {
    const set = m.get(net.name) ?? new Set<string>();
    for (const n of net.nodes) set.add(`${n.ref}.${n.pin}`);
    m.set(net.name, set);
  }
  const out = new Map<string, string>();
  for (const [name, set] of m) out.set(name, [...set].sort().join(" "));
  return out;
}

function diffMaps(a: Map<string, string>, b: Map<string, string>, label: string, limit = 4): string[] {
  const out: string[] = [];
  for (const [k, v] of a) {
    if (!b.has(k)) out.push(`${label} 少了 ${k}`);
    else if (b.get(k) !== v) out.push(`${label} ${k} 不一致：${v} ≠ ${b.get(k)}`);
    if (out.length >= limit) return out;
  }
  for (const k of b.keys()) if (!a.has(k)) out.push(`${label} 多了 ${k}`);
  return out.slice(0, limit);
}

function roundTrip(example: string): void {
  const tag = basename(example).replace(/\.json$/, "");
  const spec = JSON.parse(readFileSync(example, "utf8"));
  const built = buildDesign(spec, { repair: true });
  const pages = buildDesignEpro2(built.model);
  const dir = `out/_import/${tag}`;
  const written = writeEpro2(dir, { title: `imp-${tag}`, pages: pages.pages });

  const { design, report } = importEpro2(written.zipPath);

  const before = partMap(built.model.design as Design);
  const after = partMap(design);
  const partDiff = diffMaps(before, after, "器件");
  check(`${tag}：位号与料号完全一致（${before.size} 个）`, partDiff.length === 0, partDiff.join("；"));

  const netBefore = netMap(built.model.design as Design);
  const netAfter = netMap(design);
  const netDiff = diffMaps(netBefore, netAfter, "网络");
  check(`${tag}：网络与节点集合完全一致（${netBefore.size} 个）`, netDiff.length === 0, netDiff.join("；"));

  check(`${tag}：引脚全部落位`, report.floatingPins.length === 0, JSON.stringify(report.floatingPins.slice(0, 3)));
  check(`${tag}：引脚命中率 100%`, report.hitRate === 1, `${(report.hitRate * 100).toFixed(1)}%`);
  check(`${tag}：器件全部命中本地库`, report.unmatched.length === 0, report.unmatched.map((u) => u.ref).join(","));
  check(`${tag}：靠型号认回器件（不是靠值猜）`, (report.matched.mpn ?? 0) === report.components, JSON.stringify(report.matched));
  console.log(
    `  · ${tag}: ${report.pages} 页 / ${report.components} 器件 / ${report.nets} 网络 / ${report.nodes} 节点 / ${report.declaredNc} 个不接脚`,
  );

  const recheck = buildDesign(design, { repair: true });
  const errs = recheck.issuesAfter.filter((i) => i.severity === "error");
  check(`${tag}：导回来的设计自检 0 error`, errs.length === 0, errs.map((e) => `${e.code} ${e.title}`).join("；"));
}

console.log("导入往返门禁（IR → .epro2 → IR）");
roundTrip("examples/stm32-min.json");
roundTrip("examples/epro2-multipage.json");
roundTrip("examples/bus-i2c-spi.json");

// 网名投票的回归：票要按「并查集根」算，不是按引脚吸附到的那一个点。
// 真实工程（EDA-Pager）里 GND 端口贴在导线中段的一个折点上，引脚吸附的是另一端——
// 老代码按点存票，结果 GND 整网退化成 N$8，同名合并也跟着失效。
// 这里把 stm32-min 的 GND 线从 A→B 改成 A→M→B，网名标签只贴在中间点 M 上：
{
  const src = readFileSync("out/_import/stm32-min/imp-stm32-min.epru", "utf8").split("\n");
  const splitRec = (line: string): { head: any; body: any } | undefined => {
    const i = line.indexOf("||");
    if (i < 0) return undefined;
    try {
      return { head: JSON.parse(line.slice(0, i)), body: JSON.parse(line.slice(i + 2, line.lastIndexOf("|"))) };
    } catch {
      return undefined;
    }
  };
  const gndWire = new Set<string>();
  for (const l of src) {
    const r = splitRec(l);
    if (r?.head.type === "ATTR" && r.body?.key === "NET" && r.body?.value === "GND") gndWire.add(String(r.body.parentId));
  }
  let mutated = false;
  const out: string[] = [];
  for (const l of src) {
    const r = splitRec(l);
    if (r && r.head.type === "ATTR" && r.body?.key === "NET" && r.body?.value === "GND" && gndWire.has(String(r.body.parentId))) {
      // 去掉导线自带的 NET 属性，改成一个只贴在中间点上的 NET_LABEL
      continue;
    }
    if (r && r.head.type === "LINE" && gndWire.has(String(r.body?.lineGroup)) && typeof r.body.startX === "number") {
      const mx = (r.body.startX + r.body.endX) / 2;
      const my = (r.body.startY + r.body.endY) / 2;
      const mk = (id: string, x0: number, y0: number, x1: number, y1: number) =>
        `${JSON.stringify({ ...r.head, id })}||${JSON.stringify({ ...r.body, startX: x0, startY: y0, endX: x1, endY: y1 })}|`;
      out.push(mk(`${r.head.id}a`, r.body.startX, r.body.startY, mx, my));
      out.push(mk(`${r.head.id}b`, mx, my, r.body.endX, r.body.endY));
      out.push(`{"type":"NET_LABEL","ticket":999001,"id":"nl-gnd"}||${JSON.stringify({ net: "GND", x: mx, y: my })}|`);
      mutated = true;
      continue;
    }
    out.push(l);
  }
  const dir = "out/_import/label-mid";
  const { mkdirSync, writeFileSync } = await import("node:fs");
  mkdirSync(dir, { recursive: true });
  const f = `${dir}/label-mid.epru`;
  writeFileSync(f, out.join("\n"), "utf8");
  const { design } = importEpro2(f);
  const gnd = netMap(design).get("GND");
  check("网名标签贴在导线中间点（不在引脚端点上）也能认回 GND", mutated && Boolean(gnd) && gnd === netMap(buildDesign(JSON.parse(readFileSync("examples/stm32-min.json", "utf8")), { repair: true }).model.design as Design).get("GND"), gnd ?? "没有 GND 网");
}

// PCB-only 工程：必须明确报错，而不是产出一份空设计
{
  const spec = JSON.parse(readFileSync("examples/led-indicator.json", "utf8"));
  const built = buildDesign(spec, { repair: true });
  const pages = buildDesignEpro2(built.model);
  const written = writeEpro2("out/_import/pcbonly", { title: "pcbonly", pages: pages.pages });
  // 把原理图页删掉，只留 PCB：真实工程里常见（只给板不给图）
  const fs = readFileSync(written.epruPath, "utf8");
  const lines = fs.split("\n").filter((l) => !l.includes('"docType":"SCH_PAGE"'));
  const onlyPcb = "out/_import/pcbonly/only-pcb.epru";
  const { writeFileSync, mkdirSync } = await import("node:fs");
  mkdirSync("out/_import/pcbonly", { recursive: true });
  writeFileSync(onlyPcb, lines.join("\n"), "utf8");
  let msg = "";
  try {
    importEpro2(onlyPcb);
  } catch (e) {
    msg = e instanceof Error ? e.message : String(e);
  }
  check("只有 PCB 的工程会明确拒绝", /原理图/.test(msg), msg || "(没有报错)");
}

console.log(failures.length ? `\n导入往返门禁失败 ${failures.length} 项：${failures.join(" / ")}` : "\n导入往返门禁全部通过");
if (failures.length) process.exit(1);
