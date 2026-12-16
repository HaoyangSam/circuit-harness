import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { buildDesign } from "../src/pipeline.js";
import { buildDesignEpro2 } from "../src/emit/epro2-design.js";
import { writeEpro2 } from "../src/emit/epru.js";
import { readZipEntries, writeZipEntries } from "../src/emit/zip.js";
import { importEpro2 } from "../src/import/epro2.js";
import type { Design } from "../src/ir/schema.js";

/**
 * 导入器第三方校准夹具（反向用例）：
 *
 * 自家导出的 rotation 全是 0、isMirror 全是 false，所以自往返只能证明「自己写的自己读得回来」。
 * 这里直接改写 .epru 里的实例 transform，并把对应导线端点搬到新引脚位置，
 * 用一个极小电路验证导入器对 90/180/270° 旋转、镜像、页内局部网名的坐标约定。
 *
 * 夹具都是由脚本确定性生成的，产物写在 out/_import-fixtures/ 下，可直接拿立创打开核对。
 */

const failures: string[] = [];
function check(name: string, ok: boolean, detail = ""): void {
  console.log(`  ${ok ? "PASS" : "FAIL"} ${name}${!ok && detail ? `：${detail}` : ""}`);
  if (!ok) failures.push(name);
}

interface RecLine {
  head: any;
  body: any;
}
interface DocBlock {
  docType: string;
  uuid: string;
  meta: any;
  records: RecLine[];
}

function parseRecLine(raw: string): RecLine | undefined {
  const i = raw.indexOf("||");
  if (i < 0) return undefined;
  const tail = raw.includes("|", i + 2) ? raw.lastIndexOf("|") : raw.length;
  try {
    return { head: JSON.parse(raw.slice(0, i)), body: JSON.parse(raw.slice(i + 2, tail)) };
  } catch {
    return undefined;
  }
}

function parseDocs(text: string): DocBlock[] {
  const docs: DocBlock[] = [];
  let cur: DocBlock | undefined;
  for (const raw of text.split("\n")) {
    if (!raw.trim()) continue;
    const rec = parseRecLine(raw);
    if (!rec) continue;
    if (rec.head.type === "DOCHEAD") {
      cur = {
        docType: String(rec.body.docType ?? ""),
        uuid: String(rec.body.uuid ?? ""),
        meta: rec.body,
        records: [],
      };
      docs.push(cur);
    } else if (cur) {
      cur.records.push(rec);
    }
  }
  return docs;
}

function renderRec(rec: RecLine, ticket = 0): string {
  return `${JSON.stringify(rec.head)}||${JSON.stringify(rec.body)}|`;
}

function renderDocs(docs: DocBlock[]): string {
  const lines: string[] = [];
  let ticket = 900000;
  for (const d of docs) {
    lines.push(
      `${JSON.stringify({ type: "DOCHEAD", ticket: ticket++ })}||${JSON.stringify(d.meta)}|`,
    );
    for (const r of d.records) lines.push(renderRec(r));
  }
  return `${lines.join("\n")}\n`;
}

function transformPin(x: number, y: number, rotation: number, mirror: boolean): [number, number] {
  const mx = mirror ? -x : x;
  const deg = ((Math.round(rotation) % 360) + 360) % 360;
  const rad = (deg * Math.PI) / 180;
  const cos = Math.round(Math.cos(rad));
  const sin = Math.round(Math.sin(rad));
  return [mx * cos - y * sin, mx * sin + y * cos];
}

const round1 = (n: number) => Math.round(n * 10) / 10;
const pointKey = (x: number, y: number) => `${round1(x)}:${round1(y)}`;

interface PinCoord {
  num: string;
  x: number;
  y: number;
}

function symbolPins(docs: DocBlock[], symbolUuid: string): PinCoord[] {
  const sym = docs.find((d) => d.docType === "SYMBOL" && d.uuid === symbolUuid);
  if (!sym) return [];
  const pinNums = new Map<string, string>();
  for (const r of sym.records) {
    if (r.head.type !== "ATTR") continue;
    if (r.body?.key === "Pin Number" && r.body?.parentId) pinNums.set(String(r.body.parentId), String(r.body.value ?? ""));
  }
  const out: PinCoord[] = [];
  for (const r of sym.records) {
    if (r.head.type !== "PIN") continue;
    const num = pinNums.get(String(r.head.id)) ?? "";
    if (!num) continue;
    out.push({ num, x: Number(r.body.x ?? 0), y: Number(r.body.y ?? 0) });
  }
  return out;
}

/** 在一个 SCH_PAGE 内找到某位号的实例并改写 rotation/isMirror；同时把该实例引脚的导线端点搬到新位置 */
function mutateInstance(
  docs: DocBlock[],
  ref: string,
  rotation: number,
  mirror: boolean,
): { changed: boolean; movedPins: Array<{ pin: string; from: string; to: string }> } {
  const movedPins: Array<{ pin: string; from: string; to: string }> = [];
  for (const page of docs.filter((d) => d.docType === "SCH_PAGE")) {
    const attrs = new Map<string, Map<string, string>>();
    for (const r of page.records) {
      if (r.head.type !== "ATTR") continue;
      const parent = String(r.body?.parentId ?? "");
      if (!parent) continue;
      const bag = attrs.get(parent) ?? new Map<string, string>();
      bag.set(String(r.body.key ?? ""), String(r.body.value ?? ""));
      attrs.set(parent, bag);
    }
    const comp = page.records.find((r) => {
      if (r.head.type !== "COMPONENT") return false;
      return attrs.get(String(r.head.id))?.get("Designator") === ref;
    });
    if (!comp) continue;
    const compId = String(comp.head.id);
    const symbolUuid = attrs.get(compId)?.get("Symbol") ?? "";
    const pins = symbolPins(docs, symbolUuid);
    if (!pins.length) return { changed: false, movedPins };

    const cx = Number(comp.body.x ?? 0);
    const cy = Number(comp.body.y ?? 0);
    const map = new Map<string, [number, number]>();
    for (const pin of pins) {
      const oldKey = pointKey(cx + pin.x, cy + pin.y);
      const [dx, dy] = transformPin(pin.x, pin.y, rotation, mirror);
      const to: [number, number] = [round1(cx + dx), round1(cy + dy)];
      map.set(oldKey, to);
      movedPins.push({ pin: pin.num, from: oldKey, to: pointKey(to[0], to[1]) });
    }

    // 同页所有 LINE 端点按引脚旧坐标→新坐标平移；NET_LABEL 若正好贴在同一坐标上也一起搬
    for (const r of page.records) {
      if (r.head.type === "LINE") {
        const b = r.body;
        const s = map.get(pointKey(Number(b.startX), Number(b.startY)));
        if (s) {
          b.startX = s[0];
          b.startY = s[1];
        }
        const e = map.get(pointKey(Number(b.endX), Number(b.endY)));
        if (e) {
          b.endX = e[0];
          b.endY = e[1];
        }
      } else if (/^(NET_?LABEL|NETFLAG|NET_FLAG|GLOBAL_?LABEL)$/i.test(String(r.head.type))) {
        const p = map.get(pointKey(Number(r.body.x ?? 0), Number(r.body.y ?? 0)));
        if (p) {
          r.body.x = p[0];
          r.body.y = p[1];
        }
      }
    }
    comp.body.rotation = rotation;
    comp.body.isMirror = mirror;
    return { changed: true, movedPins };
  }
  return { changed: false, movedPins };
}

/** 把 .epru 文本重打包成 .epro2（保留原工程里的 project2.json 等条目） */
function repackEpro2(origZip: string, outDir: string, baseName: string, newEpruText: string): string {
  mkdirSync(outDir, { recursive: true });
  const entries = readZipEntries(origZip);
  const epruName = entries.find((e) => e.name.toLowerCase().endsWith(".epru"))?.name;
  if (!epruName) throw new Error(`${origZip} 里没有 .epru`);
  const outZip = `${outDir}/${baseName}.epro2`;
  writeZipEntries(
    outZip,
    entries.map((e) =>
      e.name === epruName ? { name: e.name, data: Buffer.from(newEpruText, "utf8") } : e,
    ),
  );
  writeFileSync(`${outDir}/${baseName}.epru`, newEpruText, "utf8");
  return outZip;
}

function containersOf(d: Design): Array<{ components: Design["components"]; nets: Design["nets"] }> {
  if (d.boards.length) return d.boards.flatMap((b) => b.sheets);
  if (d.sheets.length) return d.sheets.map((s) => ({ components: s.components, nets: s.nets }));
  return [{ components: d.components, nets: d.nets }];
}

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

function diffMaps(a: Map<string, string>, b: Map<string, string>, label: string): string[] {
  const out: string[] = [];
  for (const [k, v] of a) {
    if (!b.has(k)) out.push(`${label} 少了 ${k}`);
    else if (b.get(k) !== v) out.push(`${label} ${k} 不一致：${v} ≠ ${b.get(k)}`);
  }
  for (const k of b.keys()) if (!a.has(k)) out.push(`${label} 多了 ${k}`);
  return out.slice(0, 5);
}

function writeBaseEpro2(spec: unknown, name: string): { zipPath: string; epruPath: string; epruName: string; design: Design } {
  const built = buildDesign(spec, { repair: true });
  const pages = buildDesignEpro2(built.model);
  const dir = `out/_import-fixtures/${name}`;
  const written = writeEpro2(dir, { title: `fixture-${name}`, pages: pages.pages });
  return {
    zipPath: written.zipPath,
    epruPath: written.epruPath,
    epruName: basename(written.epruPath),
    design: built.model.design as Design,
  };
}

const simpleSpec = {
  meta: { name: "import-fixture", rev: 1, targets: ["lceda"] },
  requirements: { title: "导入夹具", summary: "旋转/镜像夹具", rails: [], interfaces: [], notes: [] },
  components: [
    { ref: "J1", part: "HDR-1X02", value: "IN" },
    { ref: "R1", part: "R-0402-10K", value: "10k" },
  ],
  nets: [
    { name: "SIG", class: "signal", nodes: [{ ref: "J1", pin: "1" }, { ref: "R1", pin: "1" }] },
    { name: "GND", class: "ground", nodes: [{ ref: "J1", pin: "2" }, { ref: "R1", pin: "2" }] },
  ],
};

const multiPageSpec = {
  meta: { name: "import-fixture-local", rev: 1, targets: ["lceda"] },
  requirements: { title: "局部网名夹具", summary: "同页局部标签不跨页短接", rails: [], interfaces: [], notes: [] },
  components: [],
  nets: [],
  sheets: [
    {
      id: "p1",
      name: "P1",
      components: [
        { ref: "R1", part: "R-0402-10K", value: "10k" },
        { ref: "R2", part: "R-0402-4K7", value: "4.7k" },
      ],
      nets: [
        { name: "SENSE_P1", class: "signal", nodes: [{ ref: "R1", pin: "1" }, { ref: "R2", pin: "1" }] },
        { name: "GND", class: "ground", nodes: [{ ref: "R1", pin: "2" }, { ref: "R2", pin: "2" }] },
      ],
    },
    {
      id: "p2",
      name: "P2",
      components: [
        { ref: "R3", part: "R-0402-10K", value: "10k" },
        { ref: "R4", part: "R-0402-4K7", value: "4.7k" },
      ],
      nets: [
        { name: "SENSE_P2", class: "signal", nodes: [{ ref: "R3", pin: "1" }, { ref: "R4", pin: "1" }] },
        { name: "GND", class: "ground", nodes: [{ ref: "R3", pin: "2" }, { ref: "R4", pin: "2" }] },
      ],
    },
  ],
};

console.log("导入器第三方夹具（旋转 / 镜像 / 局部网名 / 多 unit 重复位号）");

/* ---------- 1) 旋转 90 / 180 / 270 与镜像 ---------- */
{
  const base = writeBaseEpro2(simpleSpec, "base");
  const baseImport = importEpro2(base.zipPath);
  const baselineNets = netMap(baseImport.design);
  check("基准夹具（无旋转）可正常导入", baseImport.report.hitRate === 1 && baseImport.report.floatingPins.length === 0);

  const cases: Array<{ name: string; rotation: number; mirror: boolean }> = [
    { name: "rot90", rotation: 90, mirror: false },
    { name: "rot180", rotation: 180, mirror: false },
    { name: "rot270", rotation: 270, mirror: false },
    { name: "mirror", rotation: 0, mirror: true },
    { name: "rot90-mirror", rotation: 90, mirror: true },
  ];
  for (const c of cases) {
    const docs = parseDocs(readFileSync(base.epruPath, "utf8"));
    const mut = mutateInstance(docs, "R1", c.rotation, c.mirror);
    check(`夹具 ${c.name}：找到 R1 且完成引脚/导线搬移`, mut.changed && mut.movedPins.length === 2, JSON.stringify(mut));
    const zip = repackEpro2(base.zipPath, `out/_import-fixtures/${c.name}`, `fixture-${c.name}`, renderDocs(docs));
    const { design, report } = importEpro2(zip);
    const diff = diffMaps(baselineNets, netMap(design), "网络");
    check(`${c.name}：网表与基准完全一致（${baselineNets.size} 个网络）`, diff.length === 0, diff.join("；"));
    check(`${c.name}：引脚全部落位（命中率 100%）`, report.hitRate === 1 && report.floatingPins.length === 0, `hitRate=${report.hitRate} floating=${JSON.stringify(report.floatingPins)}`);
  }
}

/* ---------- 2) 页内局部网名：两页都叫 SENSE，不能跨页短接 ---------- */
{
  const localBase = writeBaseEpro2(multiPageSpec, "local-base");
  const docs = parseDocs(readFileSync(localBase.epruPath, "utf8"));
  let mutated = 0;
  for (const page of docs.filter((d) => d.docType === "SCH_PAGE")) {
    for (const r of page.records) {
      if (r.head.type !== "ATTR" || r.body?.key !== "NET") continue;
      const val = String(r.body.value ?? "");
      if (!/^SENSE_P[12]$/.test(val)) continue;
      const x = Number(r.body.x ?? 0);
      const y = Number(r.body.y ?? 0);
      r.head.type = "NET_LABEL";
      r.head.id = `nl-${val}`;
      r.body = { net: "SENSE", x, y };
      mutated++;
    }
  }
  check("局部网名夹具：两页都写入了 NET_LABEL(SENSE)", mutated >= 2, `实际 ${mutated} 个`);
  const zip = repackEpro2(localBase.zipPath, "out/_import-fixtures/local-label", "fixture-local-label", renderDocs(docs));
  const { design, report } = importEpro2(zip);
  const senses = design.nets.filter((n) => n.name.startsWith("SENSE"));
  const sense1 = senses.find((n) => n.nodes.some((x) => x.ref === "R1"));
  const sense2 = senses.find((n) => n.nodes.some((x) => x.ref === "R3"));
  check("局部网名：两页的 SENSE 保持为两个独立网络", Boolean(senses.length === 2 && sense1 && sense2 && sense1 !== sense2), JSON.stringify(senses.map((n) => ({ name: n.name, nodes: n.nodes }))));
  check(
    "局部网名：每页 SENSE 只连本页器件，没有跨页短接",
    Boolean(sense1 && sense2) &&
      sense1!.nodes.map((n) => `${n.ref}.${n.pin}`).sort().join(" ") === "R1.1 R2.1" &&
      sense2!.nodes.map((n) => `${n.ref}.${n.pin}`).sort().join(" ") === "R3.1 R4.1",
    JSON.stringify(senses.map((n) => ({ name: n.name, nodes: n.nodes }))),
  );
  check("局部网名：标记为 local", senses.every((n) => n.local === true), JSON.stringify(senses.map((n) => ({ name: n.name, local: n.local }))));
  const gnd = design.nets.find((n) => n.name === "GND");
  check(
    "全局网名：两页 GND 仍按同名合并为 1 个网络（4 个节点）",
    Boolean(gnd) && gnd!.local === false && gnd!.nodes.length === 4,
    JSON.stringify(gnd),
  );
  check("局部网名夹具：导入无悬空引脚", report.floatingPins.length === 0, JSON.stringify(report.floatingPins));
}

/* ---------- 3) 多 unit 符号重复位号：当前不支持合并，但必须显式警告而不是悄悄合并/静默丢 ---------- */
{
  const multiBase = writeBaseEpro2(multiPageSpec, "multiunit-base");
  const docs = parseDocs(readFileSync(multiBase.epruPath, "utf8"));
  let renamed = false;
  for (const page of docs.filter((d) => d.docType === "SCH_PAGE")) {
    for (const r of page.records) {
      if (r.head.type === "ATTR" && r.body?.key === "Designator" && r.body?.value === "R3") {
        r.body.value = "R1"; // 模拟多 unit：第二页的实例复用位号 R1
        renamed = true;
      }
    }
  }
  check("多 unit 夹具：第二页实例位号改为 R1", renamed);
  const zip = repackEpro2(multiBase.zipPath, "out/_import-fixtures/multiunit", "fixture-multiunit", renderDocs(docs));
  const { design, report } = importEpro2(zip);
  const warningHit = report.warnings.some((w) => /R1/.test(w) && /重复/.test(w));
  check("多 unit 夹具：重复位号触发显式警告（不静默合并）", warningHit, report.warnings.join(" | "));
  check("多 unit 夹具：只保留第一处实例，没有重复位号进入 IR", design.components.filter((c) => c.ref === "R1").length === 1, JSON.stringify(design.components.map((c) => c.ref)));
}

console.log(failures.length ? `\n导入夹具失败 ${failures.length} 项：${failures.join(" / ")}` : "\n导入夹具全部通过");
if (failures.length) process.exit(1);