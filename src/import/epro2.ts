import { readFileSync } from "node:fs";
import { basename, extname } from "node:path";
import { parseEpru } from "../emit/epru.js";
import { readZipEntries } from "../emit/zip.js";
import { allParts, type PartDef, type PartKind } from "../library/parts.js";
import { normValue } from "../library/search.js";
import type { Design, NetClass } from "../ir/schema.js";

/**
 * 立创工程（.epro2 / .epru）→ Design IR。
 *
 * 之前只有反方向：IR → .epro2。结果是「导入别人的板子继续改」这条路根本不存在，
 * 所有分析都停在自家产出的文件上。这个导入器把原理图里真实存在的东西还原成 IR：
 *
 *   器件：COMPONENT 的位置 + Designator / Name / Device / Supplier Part 属性
 *   引脚：SYMBOL 文档里的 PIN 坐标，按实例的旋转/镜像变换到图纸坐标
 *   网络：WIRE 的 LINE 端点做并查集，引脚落点吸附到最近导线端点，网名取自
 *         WIRE 的 NET 属性、电源端口（#GND 这类）和网络标签
 *
 * 三条硬原则：
 * 1. **不猜器件**。匹配顺序是 立创编号 → 型号 → 值/类别/封装，任何一步多解都记进
 *    warnings，匹配不上就写成 MISSING-xxx，让 ERC002 明确指出，而不是随便挑一个。
 * 2. **不猜连接**。引脚没落在任何导线端点上就算悬空，单独统计，绝不按「最近的线」硬接。
 * 3. **导入结果必须自证**。报告里给「引脚命中率」，低于阈值直接 warning——旋转/镜像
 *    约定一旦猜错，命中率会掉下来，而不是悄悄生成一份看起来正常的错误网表。
 */

interface Doc {
  docType: string;
  uuid: string;
  records: Array<{ type: string; id: string; payload: any }>;
}

export interface ImportReport {
  file: string;
  pages: number;
  components: number;
  /** 电源/地端口数量，它们不是器件，只提供网名 */
  ports: number;
  nets: number;
  nodes: number;
  pins: number;
  /** 落在导线端点上、因此能确定连到哪儿的引脚 */
  connectedPins: number;
  /** 工程里明确标了 NO_CONNECT 的引脚（不算悬空，也不算连上） */
  declaredNc: number;
  /** 引脚命中率 = connectedPins / (pins - declaredNc) */
  hitRate: number;
  floatingPins: Array<{ ref: string; pin: string }>;
  /** 只有一个节点的网络（多半是测试点或残留） */
  singleNodeNets: string[];
  /** 器件 → 库的匹配方式统计 */
  matched: Record<string, number>;
  unmatched: Array<{ ref: string; value: string; mpn: string; lcsc: string }>;
  warnings: string[];
}

export interface ImportResult {
  design: Design;
  report: ImportReport;
}

/* ---------------- 读取 ---------------- */

function loadEpruText(file: string): string {
  const ext = extname(file).toLowerCase();
  if (ext === ".epru") return readFileSync(file, "utf8");
  if (ext === ".epro2") {
    const entries = readZipEntries(file);
    const epru = entries.find((e) => e.name.endsWith(".epru"));
    if (!epru) throw new Error(`${basename(file)} 里没有 .epru`);
    return epru.data.toString("utf8");
  }
  throw new Error(`不支持的扩展名 ${ext}（只接受 .epro2 / .epru）`);
}

const metaOf = (d: Doc) => d.records.find((r) => r.type === "META")?.payload ?? {};

/** 子属性按 parentId 归组：立创把 Designator / Name / Device / Supplier Part 都挂在实例下 */
function childAttrs(records: Doc["records"]): Map<string, Map<string, { value: string; x?: number; y?: number }>> {
  const out = new Map<string, Map<string, { value: string; x?: number; y?: number }>>();
  for (const r of records) {
    if (r.type !== "ATTR") continue;
    const p = r.payload ?? {};
    const parent = String(p.parentId ?? "");
    if (!parent) continue;
    const key = String(p.key ?? "");
    if (!key) continue;
    const bag = out.get(parent) ?? new Map();
    bag.set(key, {
      value: String(p.value ?? ""),
      x: typeof p.x === "number" ? p.x : undefined,
      y: typeof p.y === "number" ? p.y : undefined,
    });
    out.set(parent, bag);
  }
  return out;
}

/* ---------------- 符号与引脚 ---------------- */

interface SymPin {
  num: string;
  name: string;
  x: number;
  y: number;
  rotation: number;
  length: number;
}

interface Sym {
  title: string;
  pins: SymPin[];
}

function symbolInfo(doc: Doc): Sym {
  const kids = childAttrs(doc.records);
  const pins: SymPin[] = [];
  const seen = new Set<string>();
  for (const r of doc.records) {
    if (r.type !== "PIN") continue;
    const p = r.payload ?? {};
    const attrs = kids.get(r.id) ?? new Map();
    const num = String(attrs.get("Pin Number")?.value ?? "").trim();
    const name = String(attrs.get("Pin Name")?.value ?? num).trim();
    if (!num || seen.has(num)) continue;
    seen.add(num);
    pins.push({
      num,
      name: name || num,
      x: Number(p.x ?? 0),
      y: Number(p.y ?? 0),
      rotation: Number(p.rotation ?? 0),
      length: Number(p.length ?? 0),
    });
  }
  return { title: String(metaOf(doc).title ?? "").trim(), pins };
}

/** 实例变换：镜像按 x 轴取反，再按旋转角旋转。y 轴向下，角度按屏幕顺时针理解 */
function transformPin(x: number, y: number, rotation: number, mirror: boolean): [number, number] {
  const mx = mirror ? -x : x;
  const deg = ((Math.round(rotation) % 360) + 360) % 360;
  const rad = (deg * Math.PI) / 180;
  const cos = Math.round(Math.cos(rad));
  const sin = Math.round(Math.sin(rad));
  return [mx * cos - y * sin, mx * sin + y * cos];
}

/* ---------------- 并查集 ---------------- */

class Dsu {
  private parent = new Map<string, string>();

  find(k: string): string {
    let cur = k;
    for (;;) {
      const p = this.parent.get(cur);
      if (p === undefined) {
        this.parent.set(cur, cur);
        return cur;
      }
      if (p === cur) return cur;
      cur = p;
    }
  }

  union(a: string, b: string): void {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra !== rb) this.parent.set(ra, rb);
  }

  has(k: string): boolean {
    return this.parent.has(k);
  }
}

const ptKey = (x: number, y: number): string => `${Math.round(x * 10) / 10}:${Math.round(y * 10) / 10}`;

/**
 * 带页号的点键。多页原理图里每一页的坐标都从 0 开始，不同页的导线端点会落在同一个坐标上——
 * 键里不带页号，第 2 页的 GND 就会和第 1 页同坐标的 BUS_5V 焊成一坨（真短路）。
 */
const pageKey = (page: number, x: number, y: number): string => `${page}@${ptKey(x, y)}`;

/** 粗网格索引：给「引脚吸附到导线端点」用，避免 O(引脚×端点)。按页隔离，不跨页吸附 */
class Grid {
  private cells = new Map<string, Array<{ key: string; x: number; y: number }>>();

  add(key: string, page: number, x: number, y: number): void {
    const cell = `${page}:${Math.floor(x)}:${Math.floor(y)}`;
    const list = this.cells.get(cell) ?? [];
    list.push({ key, x, y });
    this.cells.set(cell, list);
  }

  near(page: number, x: number, y: number, tol: number): string | undefined {
    let best: string | undefined;
    let bestD = Infinity;
    const r = Math.ceil(tol); // 容差 2 单位 > 格宽 1，得扫 ±2 格才不漏
    for (let dx = -r; dx <= r; dx++) {
      for (let dy = -r; dy <= r; dy++) {
        for (const it of this.cells.get(`${page}:${Math.floor(x) + dx}:${Math.floor(y) + dy}`) ?? []) {
          const d = Math.hypot(it.x - x, it.y - y);
          if (d <= tol && d < bestD) {
            best = it.key;
            bestD = d;
          }
        }
      }
    }
    return best;
  }
}

/* ---------------- 器件识别 ---------------- */

const PREFIX_KIND: Array<[RegExp, PartKind]> = [
  [/^(R|RN)\d+$/, "resistor"],
  [/^C\d+$/, "capacitor"],
  [/^L\d+$/, "inductor"],
  [/^LED\d+$/, "led"],
  [/^(D|TVS|ESD|SBD)\d+$/, "diode"],
  [/^(Y|X|XTAL)\d+$/, "crystal"],
  [/^(J|P|CN|CON|USB|HDMI|RJ|TF|SD)\d+$/, "connector"],
  [/^(U|IC|Q|SW)\d+$/, "ic"],
];

const kindOfRef = (ref: string): PartKind | undefined => PREFIX_KIND.find(([re]) => re.test(ref))?.[1];

const norm = (s: string): string => s.trim().toLowerCase().replace(/\s+/g, "");

const FOOTPRINT_SIZE = /(0201|0402|0603|0805|1206|1210|1812)/;

function sizeOf(name: string): string | undefined {
  return FOOTPRINT_SIZE.exec(name)?.[1];
}

/** 器件 → 库：编号优先，其次型号，最后「类别 + 值 + 引脚数 + 封装尺寸」 */
function matchPart(
  comp: { ref: string; value: string; attrs: Map<string, string>; pinCount: number },
  parts: PartDef[],
): { part: PartDef; how: string } | undefined {
  const lcsc = norm(comp.attrs.get("Supplier Part") ?? "");
  if (lcsc) {
    const hit = parts.find((p) => p.lcsc && norm(p.lcsc) === lcsc);
    if (hit) return { part: hit, how: "lcsc" };
  }

  const mpn = norm(comp.attrs.get("Manufacturer Part") ?? comp.attrs.get("LCSC Part Name") ?? "");
  if (mpn) {
    const hit = parts.find((p) => norm(p.mpn) === mpn || norm(p.id) === mpn);
    if (hit) return { part: hit, how: "mpn" };
  }

  const kind = kindOfRef(comp.ref);
  if (!kind) return undefined;
  const value = normValue(comp.value);
  const size = sizeOf(comp.attrs.get("Supplier Footprint") ?? comp.attrs.get("FootprintName") ?? "");
  if (!value) return undefined;

  const candidates = parts.filter((p) => {
    if (p.kind !== kind) return false;
    if (p.pins.length !== comp.pinCount) return false;
    const pv = normValue(p.value ?? p.id.split("-").pop());
    if (pv !== value) return false;
    if (size && sizeOf(`${p.footprint} ${p.footprintSource ?? ""}`) && sizeOf(`${p.footprint} ${p.footprintSource ?? ""}`) !== size) {
      return false;
    }
    return true;
  });
  if (candidates.length === 1) return { part: candidates[0], how: "value+kind" };
  if (candidates.length > 1) {
    const exact = candidates.filter((p) => size && sizeOf(`${p.footprint} ${p.footprintSource ?? ""}`) === size);
    if (exact.length === 1) return { part: exact[0], how: "value+kind+size" };
  }
  return undefined;
}

/* ---------------- 网络命名 ---------------- */

const GROUND_RE = /^(A?GND|DGND|PGND|GND\w*|VSS\w*|EARTH|0V)$/i;

/** 从网名读电压：3V3 / 1V8 / 5V / +12V / 3.3V */
function voltageOf(name: string): number | undefined {
  const n = name.trim().replace(/^\+/, "");
  const a = /^(\d)V(\d)$/i.exec(n);
  if (a) return Number(`${a[1]}.${a[2]}`);
  const b = /^(\d+(?:\.\d+)?)V$/i.exec(n);
  if (b) return Number(b[1]);
  return undefined;
}

function netClassOf(name: string): { class: NetClass; voltage?: number } {
  if (GROUND_RE.test(name.trim())) return { class: "ground" };
  const v = voltageOf(name);
  if (v !== undefined) return { class: "power", voltage: v };
  return { class: "signal" };
}

/* ---------------- 主流程 ---------------- */

interface RawComp {
  ref: string;
  value: string;
  x: number;
  y: number;
  rotation: number;
  mirror: boolean;
  attrs: Map<string, string>;
  symbolUuid: string;
  pins: SymPin[];
  /** 设计里明确标成「不连接」的引脚号 */
  ncPins: Set<string>;
  page: string;
  pageIdx: number;
}

export function importEpro2(file: string): ImportResult {
  const docs = parseEpru(loadEpruText(file)) as Doc[];
  const byUuid = new Map(docs.filter((d) => d.uuid).map((d) => [d.uuid, d]));
  const warnings: string[] = [];

  const symbols = new Map<string, Sym>();
  for (const d of docs) if (d.docType === "SYMBOL") symbols.set(d.uuid, symbolInfo(d));

  const pages = docs.filter((d) => d.docType === "SCH_PAGE");
  if (!pages.length) throw new Error("工程里没有原理图页（SCH_PAGE），无法导入");

  const comps: RawComp[] = [];
  interface NetVote {
    page: number;
    x: number;
    y: number;
    name: string;
    scope: "local" | "global";
  }
  // 电源/地端口天然全局；普通网络标签只在本页有效；全局标签/GLOBAL_LABEL 才跨页合并
  const portVotes: NetVote[] = [];
  const labelVotes: NetVote[] = [];
  const dsu = new Dsu();
  const seenRefs = new Set<string>();
  let portCount = 0;
  let skipped = 0;

  pages.forEach((page, pageIdx) => {
    const pageName = String(metaOf(page).title ?? `页${pageIdx + 1}`);
    const kids = childAttrs(page.records);
    const recs = page.records;
    /** 本页的导线 id → 网名；每页独立的表，不跟别的页串 */
    const wireNet = new Map<string, string>();

    // 1) 导线：同一条 WIRE 的所有 LINE 端点合并
    const wireIds = new Set(recs.filter((r) => r.type === "WIRE").map((r) => r.id));
    for (const r of recs) {
      if (r.type !== "LINE") continue;
      const p = r.payload ?? {};
      const group = String(p.lineGroup ?? "");
      if (group) wireIds.add(group);
      // 图框/块框的线也在 lineGroup 下，但它们不接任何引脚，最后自然会被丢掉
      dsu.union(
        pageKey(pageIdx, Number(p.startX ?? 0), Number(p.startY ?? 0)),
        pageKey(pageIdx, Number(p.endX ?? 0), Number(p.endY ?? 0)),
      );
    }
    // 网络名：WIRE 实例上的 NET 属性
    for (const [wireId, bag] of kids) {
      if (!wireIds.has(wireId)) continue;
      const net = bag.get("NET")?.value?.trim();
      if (net) wireNet.set(wireId, net);
    }
    // 同一 WIRE 的所有 LINE 归到同一个组：通过共享端点 + lineGroup 兜底
    for (const r of recs) {
      if (r.type !== "LINE") continue;
      const p = r.payload ?? {};
      const group = String(p.lineGroup ?? "");
      const net = wireNet.get(group);
      if (!net) continue;
      // 记录导线端点上的网名投票
      for (const [x, y] of [
        [Number(p.startX ?? 0), Number(p.startY ?? 0)],
        [Number(p.endX ?? 0), Number(p.endY ?? 0)],
      ] as Array<[number, number]>) {
        labelVotes.push({ page: pageIdx, x, y, name: net, scope: "global" });
      }
    }

    // 2) 独立网络标签（不同版本的立创工程记录名不一）
    // NET_LABEL / NETFLAG 是页内局部标签；GLOBAL_LABEL 才跨页同名合并。
    for (const r of recs) {
      if (!/^(NET_?LABEL|NETFLAG|NET_FLAG|GLOBAL_?LABEL)$/i.test(r.type)) continue;
      const p = r.payload ?? {};
      const name = String(p.net ?? p.name ?? p.value ?? p.text ?? "").trim();
      const x = Number(p.x ?? p.startX ?? 0);
      const y = Number(p.y ?? p.startY ?? 0);
      if (name) labelVotes.push({ page: pageIdx, x, y, name, scope: /^GLOBAL/i.test(r.type) ? "global" : "local" });
    }

    // 3) 实例
    for (const r of recs) {
      if (r.type !== "COMPONENT") continue;
      const p = r.payload ?? {};
      const bag = kids.get(r.id) ?? new Map<string, { value: string }>();
      const get = (k: string) => String(bag.get(k)?.value ?? "").trim();
      const designator = get("Designator");
      const symbolUuid = get("Symbol");
      const sym = symbols.get(symbolUuid);
      const x = Number(p.x ?? 0);
      const y = Number(p.y ?? 0);
      const rotation = Number(p.rotation ?? 0);
      const mirror = Boolean(p.isMirror);

      // 电源/地端口：不是器件，只贡献网名
      const devUuid = get("Device");
      const dev = byUuid.get(devUuid);
      const devTitle = dev ? String(metaOf(dev).title ?? "") : "";
      const isPort =
        designator.startsWith("#") ||
        /^(Ground|Power)-/.test(devTitle) ||
        /^(Ground|Power)-/.test(sym?.title ?? "") ||
        (!designator && !sym);
      if (isPort) {
        portCount++;
        const name =
          get("Name") && get("Name") !== "={Value}"
            ? get("Name")
            : devTitle.replace(/^(Ground|Power)-/, "") || designator.replace(/^#/, "");
        const pin = sym?.pins[0];
        if (pin && name) {
          const [dx, dy] = transformPin(pin.x, pin.y, rotation, mirror);
          portVotes.push({ page: pageIdx, x: x + dx, y: y + dy, name, scope: "global" });
        }
        continue;
      }

      if (!designator || !/^[A-Z]{1,3}\d+$/.test(designator)) {
        skipped++;
        continue;
      }
      if (seenRefs.has(designator)) {
        warnings.push(`位号 ${designator} 重复出现（可能是多 unit 符号或重复实例），只保留第一处`);
        skipped++;
        continue;
      }
      if (!sym || !sym.pins.length) {
        warnings.push(`${designator} 找不到符号引脚，已跳过`);
        skipped++;
        continue;
      }
      seenRefs.add(designator);
      const attrs = new Map<string, string>();
      for (const [k, v] of bag) if (k !== "Designator" && k !== "Symbol") attrs.set(k, v.value);
      // 器件型号写在 DEVICE 文档里，实例上没有
      const devAttrs = dev ? (metaOf(dev).attributes ?? {}) : {};
      for (const k of ["Manufacturer Part", "Supplier Part", "Supplier Footprint", "LCSC Part Name", "FootprintName"]) {
        if (!attrs.get(k) && devAttrs[k]) attrs.set(k, String(devAttrs[k]));
      }
      const value = get("Name") === "={Value}" ? String(devAttrs.Value ?? "") : get("Name") || String(devAttrs.Value ?? "");

      // 立创把「这个脚不接」记成实例下挂在引脚记录上的 NO_CONNECT 属性。
      // 自己导出的工程里引脚记录 id 是 e3/e7/e11…（每个脚占 4 个 z），据此精确对应到引脚号；
      // 别的工程结构不同就只数个数，不作断言。
      const ncPins = new Set<string>();
      sym.pins.forEach((pin, i) => {
        if (kids.get(`${r.id}-e${3 + i * 4}`)?.has("NO_CONNECT")) ncPins.add(pin.num);
      });

      comps.push({
        ref: designator,
        value,
        x,
        y,
        rotation,
        mirror,
        attrs,
        symbolUuid,
        pins: sym.pins,
        ncPins,
        page: pageName,
        pageIdx,
      });
    }
  });

  // 4) 引脚落点 → 吸附到导线端点（2 单位 = 20mil 容差，只吸端点，不吸线段中间）
  //    吸附只在同一页里找：不同页的坐标互不相干，跨页吸附 = 凭空短路
  const grid = new Grid();
  pages.forEach((page, pageIdx) => {
    for (const r of page.records) {
      if (r.type !== "LINE") continue;
      const p = r.payload ?? {};
      for (const [x, y] of [
        [Number(p.startX ?? 0), Number(p.startY ?? 0)],
        [Number(p.endX ?? 0), Number(p.endY ?? 0)],
      ] as Array<[number, number]>) {
        grid.add(pageKey(pageIdx, x, y), pageIdx, x, y);
      }
    }
  });

  const pinKey = new Map<string, string>(); // "ref.pin" → 吸附到的点
  const floating: Array<{ ref: string; pin: string }> = [];
  let totalPins = 0;
  let declaredNc = 0;
  for (const c of comps) {
    for (const pin of c.pins) {
      totalPins++;
      const [dx, dy] = transformPin(pin.x, pin.y, c.rotation, c.mirror);
      const x = c.x + dx;
      const y = c.y + dy;
      const exact = pageKey(c.pageIdx, x, y);
      const key = grid.near(c.pageIdx, x, y, 2) ?? (dsu.has(exact) ? exact : undefined);
      if (key) pinKey.set(`${c.ref}.${pin.num}`, key);
      else if (c.ncPins.has(pin.num)) declaredNc++;
      else floating.push({ ref: c.ref, pin: pin.num });
    }
  }

  // 5) 端口/标签也吸附（容差同引脚），把网名注入同一坨
  //
  //    票按「并查集根」存，不是按吸附到的那一个点：同一根导线上有多个端点（还可能有
  //    短折线把端口接到引脚），端口写在哪个端点上都属于同一个网络。按点存的话，
  //    pin 吸附到 A 点、端口吸附到同一根线的 B 点——票就丢了，网名退化成 N$8 这种自动名，
  //    同名合并也跟着失效。真实工程（EDA-Pager）里 GND 就是这么丢的。
  const anchors = new Map<string, Map<string, { count: number; global: boolean }>>(); // 根 → 网名 → 票数/是否全局
  const vote = (page: number, x: number, y: number, name: string, scope: NetVote["scope"]) => {
    const key = grid.near(page, x, y, 2);
    if (!key) return;
    const root = dsu.find(key);
    const bag = anchors.get(root) ?? new Map<string, { count: number; global: boolean }>();
    const cur = bag.get(name) ?? { count: 0, global: false };
    cur.count++;
    if (scope === "global") cur.global = true;
    bag.set(name, cur);
    anchors.set(root, bag);
  };
  for (const v of [...portVotes, ...labelVotes]) vote(v.page, v.x, v.y, v.name, v.scope);

  // 6) 汇总成网络
  interface NetDraft {
    nodes: Set<string>;
    votes: Map<string, { count: number; global: boolean }>;
    page?: number;
  }
  const nets = new Map<string, NetDraft>(); // 根 → 草稿
  const rootOf = (key: string) => dsu.find(key);
  const draftOf = (root: string): NetDraft => {
    const d = nets.get(root) ?? { nodes: new Set<string>(), votes: new Map<string, { count: number; global: boolean }>() };
    nets.set(root, d);
    return d;
  };
  for (const [pin, key] of pinKey) {
    const d = draftOf(rootOf(key));
    d.nodes.add(pin);
    if (d.page === undefined) d.page = Number(key.split("@")[0]);
  }
  for (const [root, bag] of anchors) {
    if (!nets.has(root)) continue; // 没挂任何引脚的空导线，票不计
    const v = draftOf(root).votes;
    for (const [name, info] of bag) {
      const cur = v.get(name) ?? { count: 0, global: false };
      cur.count += info.count;
      cur.global = cur.global || info.global;
      v.set(name, cur);
    }
  }

  // 7) 命名 + 同名合并：
  //    全局网名（电源/地端口、GLOBAL_LABEL、导线 NET 属性）跨页合并；
  //    页内局部标签（NET_LABEL/NETFLAG）只在同一页按同名合并，不同页同名也不短接。
  interface NamedNet {
    name: string;
    local: boolean;
    page: number;
    nodes: Set<string>;
    voltage?: number;
    klass: NetClass;
  }
  const named = new Map<string, NamedNet>();
  let auto = 0;
  for (const d of nets.values()) {
    if (!d.nodes.size) continue;
    const best = [...d.votes.entries()].sort((a, b) => b[1].count - a[1].count || a[0].localeCompare(b[0]))[0];
    const name = best?.[0] ?? `N$${++auto}`;
    if (d.votes.size > 1) {
      // 同一坨导线挂了多个网名 = 短路，或者前一个名字写错了；如实报出来，不悄悄合并
      warnings.push(`同一处导线挂了多个网名：${[...d.votes.keys()].join(" / ")}，按 ${name} 处理`);
    }
    const isGlobal = best ? best[1].global : true;
    const page = d.page ?? 0;
    const groupKey = best ? (isGlobal ? `global:${name}` : `local:${page}:${name}`) : `auto:${name}`;
    const cls = netClassOf(name);
    const entry = named.get(groupKey) ?? { name, local: !isGlobal, page, nodes: new Set<string>(), voltage: cls.voltage, klass: cls.class };
    for (const n of d.nodes) entry.nodes.add(n);
    named.set(groupKey, entry);
  }
  const baseNameCounts = new Map<string, number>();
  for (const n of named.values()) baseNameCounts.set(n.name, (baseNameCounts.get(n.name) ?? 0) + 1);
  const usedOutNames = new Set<string>();
  const finalNets = [...named.values()].map((n) => {
    let outName = n.name;
    if (n.local && (baseNameCounts.get(n.name) ?? 0) > 1) outName = `${n.name}@P${n.page + 1}`;
    let i = 2;
    while (usedOutNames.has(outName)) outName = `${n.name}@P${n.page + 1}_${i++}`;
    usedOutNames.add(outName);
    return { ...n, outName };
  });
  const singles = finalNets.filter((n) => n.nodes.size === 1).map((n) => n.outName);

  // 8) 器件匹配
  const parts = allParts();
  const components: Design["components"] = [];
  const matched: Record<string, number> = {};
  const unmatched: ImportReport["unmatched"] = [];
  for (const c of comps) {
    const m = matchPart({ ref: c.ref, value: c.value, attrs: c.attrs, pinCount: c.pins.length }, parts);
    if (m) {
      matched[m.how] = (matched[m.how] ?? 0) + 1;
      components.push({ ref: c.ref, part: m.part.id, sheet: "root", ...(c.value ? { value: c.value } : {}) });
    } else {
      const slug = (c.value || c.attrs.get("Manufacturer Part") || "unknown").replace(/[^A-Za-z0-9._-]+/g, "-").slice(0, 40);
      components.push({ ref: c.ref, part: `MISSING-${slug}`, sheet: "root", ...(c.value ? { value: c.value } : {}) });
      unmatched.push({
        ref: c.ref,
        value: c.value,
        mpn: c.attrs.get("Manufacturer Part") ?? "",
        lcsc: c.attrs.get("Supplier Part") ?? "",
      });
    }
  }

  const netsOut: Design["nets"] = finalNets
    .map((n) => ({
      name: n.outName,
      class: n.klass,
      local: n.local,
      ...(n.voltage !== undefined ? { voltage: n.voltage } : {}),
      nodes: [...n.nodes]
        .map((k) => {
          const [ref, pin] = k.split(".");
          return { ref, pin };
        })
        .sort((a, b) => a.ref.localeCompare(b.ref, "en") || a.pin.localeCompare(b.pin, "en", { numeric: true })),
    }))
    .sort((a, b) => a.name.localeCompare(b.name, "en"));

  const project = basename(file).replace(/\.(epro2|epru)$/i, "");
  const usedPins = new Set([...pinKey.keys()]);
  const report: ImportReport = {
    file: basename(file),
    pages: pages.length,
    components: components.length,
    ports: portCount,
    nets: netsOut.length,
    nodes: netsOut.reduce((n, x) => n + x.nodes.length, 0),
    pins: totalPins,
    connectedPins: usedPins.size,
    declaredNc,
    hitRate: totalPins - declaredNc > 0 ? usedPins.size / (totalPins - declaredNc) : 0,
    floatingPins: floating,
    singleNodeNets: singles,
    matched,
    unmatched,
    warnings,
  };

  if (skipped) report.warnings.push(`有 ${skipped} 个实例无法还原（缺位号/缺符号/位号重复），已跳过`);
  if (report.hitRate < 0.9) {
    report.warnings.push(
      `引脚命中率只有 ${(report.hitRate * 100).toFixed(1)}%：有 ${floating.length} 个引脚既没落在导线端点上，` +
        `也没标成不连接。若工程里有旋转/镜像器件（${comps.filter((c) => c.rotation % 360 !== 0 || c.mirror).length} 个），先核对旋转约定，别直接信网表`,
    );
  }

  const design: Design = {
    meta: { name: project, rev: 1, schemaVersion: 1, targets: ["kicad", "lceda"], kicadVersion: 8 },
    requirements: {
      title: project,
      summary: `由 ${basename(file)} 导入`,
      rails: [],
      interfaces: [],
      notes: [
        `导入：${report.components} 器件 / ${report.nets} 网络 / ${report.pages} 页`,
        `引脚命中率 ${(report.hitRate * 100).toFixed(1)}%（${report.connectedPins}/${report.pins - report.declaredNc}，${report.declaredNc} 个明确不接）`,
        ...(unmatched.length ? [`${unmatched.length} 个器件未命中本地库：${unmatched.map((u) => u.ref).join(" ")}`] : []),
      ],
    },
    templates: [],
    reuseBlocks: [],
    reuseInstances: [],
    reuseLog: [],
    buses: [],
    components,
    nets: netsOut,
    sheets: [],
    boards: [],
    boardLinks: [],
    blocks: [],
    links: [],
    layoutHints: { flow: "left_to_right", zones: [], constraints: [] },
  };

  return { design, report };
}
