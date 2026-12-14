import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { basename, dirname, extname, resolve } from "node:path";
import { parseEpru, type EpruPad } from "../emit/epru.js";
import { readZipEntries } from "../emit/zip.js";
import type { PinType } from "../ir/schema.js";
import type { PartDef, PartKind, PartPin } from "./parts.js";

/**
 * 立创EDA 工程 → 器件库导入器。
 *
 *   npm run import:parts -- _samples/xxx.epro2 [...] [--out src/library/imported.ts]
 *
 * 数据全部取自工程自带的 SYMBOL / FOOTPRINT / DEVICE 文档，引脚号、脚名、封装名
 * 都是作者真实用过的，不需要再对照数据手册手抄。电源/网络旗标（GND、VBUS 端口）
 * 在立创里也是 COMPONENT，这里按「设计ator 以 # 开头 / 名字是 Ground-/Power- / 没有引脚」
 * 过滤掉，避免把端口当成器件。
 */

interface Doc {
  docType: string;
  uuid: string;
  records: Array<{ type: string; id: string; payload: any }>;
}

interface SymInfo {
  title: string;
  pins: PartPin[];
}

interface ImportedPart extends PartDef {
  sources: string[];
}

/** 立创封装几何：焊盘单位 mil，与 src/emit/footprints.ts 的 FootprintGeom 一致 */
export interface ImportedFootprint {
  /** 立创封装名（DEVICE.FootprintName / FOOTPRINT 文档标题） */
  name: string;
  pads: EpruPad[];
}

/* ---------------- 读工程 ---------------- */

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

/* ---------------- 文档提取 ---------------- */

const metaOf = (d: Doc) => d.records.find((r) => r.type === "META")?.payload ?? {};
const partTitle = (d: Doc) =>
  String(d.records.find((r) => r.type === "PART")?.payload?.title ?? metaOf(d).title ?? "").trim();

function parseJsonName(json: unknown): string {
  if (!json) return "";
  if (typeof json === "object") return String((json as { name?: string }).name ?? "");
  try {
    return String(JSON.parse(String(json)).name ?? "");
  } catch {
    return "";
  }
}

/** 引脚类型：先看立创自带 Pin Type，再按脚名纠正电源/地 */
function mapPinType(raw: unknown, name: string): PinType {
  const n = name.trim();
  if (/^(GND|VSS|VSSA|AGND|DGND|PGND|EP|EPAD|PAD|GND\d*|VSS\d*)$/i.test(n)) return "power_in";
  if (/^VOUT/i.test(n)) return "power_out";
  if (/^(VCC|VDD|VBUS|VIN|VBAT|VREF|VDDA|VDDIO|AVDD|DVDD|PVIN|VSYS|V\d+(\.\d+)?V?\d*)$/i.test(n)) return "power_in";

  switch (String(raw ?? "").trim().toUpperCase()) {
    case "IN":
      return "input";
    case "OUT":
      return "output";
    case "BI":
    case "BIDIR":
    case "BIDIRECTIONAL":
      return "bidirectional";
    case "POWER":
    case "PWR":
      return "power_in";
    case "PASSIVE":
      return "passive";
    case "OPEN_COLLECTOR":
      return "open_collector";
    default:
      return "unspecified";
  }
}

function symbolInfo(doc: Doc): SymInfo {
  const attrs = doc.records.filter((r) => r.type === "ATTR" && r.payload?.parentId);
  const pins: PartPin[] = [];
  const seen = new Set<string>();
  for (const pin of doc.records.filter((r) => r.type === "PIN")) {
    const mine = attrs.filter((a) => a.payload.parentId === pin.id);
    const get = (k: string) => String(mine.find((a) => a.payload.key === k)?.payload?.value ?? "");
    const num = get("Pin Number") || pin.id;
    if (seen.has(num)) continue;
    seen.add(num);
    const name = get("Pin Name") || num;
    pins.push({ num, name, type: mapPinType(get("Pin Type"), name) });
  }
  return { title: partTitle(doc), pins };
}

/* ---------------- 封装几何 ---------------- */

const PAD_SHAPES = new Set(["RECT", "ELLIPSE", "OVAL"]);

/**
 * FOOTPRINT 文档 → 焊盘表。
 * 只要有一个焊盘是圆角/多边形（立创的 POLYGON 记录），整份封装就不收：
 * 形状画错比没有封装更糟，PCB 阶段会以为焊盘对得上。
 */
function padGeometry(doc: Doc): EpruPad[] | null {
  const pads: EpruPad[] = [];
  for (const r of doc.records) {
    if (r.type !== "PAD") continue;
    const p = r.payload ?? {};
    const num = String(p.num ?? "").trim();
    const shape = String(p.defaultPad?.padType ?? "").toUpperCase();
    if (!num || !PAD_SHAPES.has(shape)) return null;
    const w = Number(p.defaultPad?.width ?? 0);
    const h = Number(p.defaultPad?.height ?? 0);
    if (!(w > 0) || !(h > 0)) return null;
    const pad: EpruPad = {
      number: num,
      x: Number(p.centerX ?? 0),
      y: Number(p.centerY ?? 0),
      w,
      h,
      shape: shape as EpruPad["shape"],
      layerId: Number(p.layerId ?? 1),
    };
    if (p.hole?.width && p.hole?.height) pad.hole = { w: Number(p.hole.width), h: Number(p.hole.height) };
    pads.push(pad);
  }
  return pads.length ? pads : null;
}

const padSignature = (pads: EpruPad[]): string =>
  pads.map((p) => [p.number, p.x, p.y, p.w, p.h, p.shape, p.layerId, p.hole?.w ?? "", p.hole?.h ?? ""].join(",")).join("|");

/**
 * 按 DEVICE.attributes.Footprint 的 uuid 找到封装文档，再用 FootprintName 作为封装名。
 * 不能只按文档标题匹配：真实工程里同名文档会以不同版本存在，而 DEVICE 指向的那份
 * 才是作者实际用过的尺寸。同名不同尺寸的保留成多个变体，导出时按引脚号挑。
 */
function collectFootprints(
  docs: Doc[],
  byUuid: Map<string, Doc>,
  sink: Map<string, ImportedFootprint[]>,
): number {
  let added = 0;
  const add = (name: string, pads: EpruPad[]) => {
    const list = sink.get(name) ?? [];
    const sig = padSignature(pads);
    if (list.some((f) => padSignature(f.pads) === sig)) return;
    // 同一封装名最多留 4 个变体，超出的多半是不同版本，留着只会让导出选错
    if (list.length >= 4) return;
    list.push({ name, pads });
    sink.set(name, list);
    added++;
  };

  // 1) 工程里所有 FOOTPRINT 文档按标题入库：即使 DEVICE 没写 FootprintName 也能用
  for (const doc of docs) {
    if (doc.docType !== "FOOTPRINT") continue;
    const name = String(metaOf(doc).title ?? "").trim();
    if (!name) continue;
    const pads = padGeometry(doc);
    if (pads) add(name, pads);
  }

  // 2) DEVICE.attributes.Footprint 指向的那份按器件里的写法入库（优先级更高：
  //    同名不同版本时，器件实际引用的尺寸排在前面）
  for (const dev of docs) {
    if (dev.docType !== "DEVICE") continue;
    const a = metaOf(dev).attributes ?? {};
    const fpDoc = byUuid.get(String(a.Footprint ?? ""));
    if (!fpDoc || fpDoc.docType !== "FOOTPRINT") continue;
    const name = (parseJsonName(a.FootprintName) || String(metaOf(fpDoc).title ?? "")).trim();
    if (!name) continue;
    const pads = padGeometry(fpDoc);
    if (!pads) continue;
    const list = sink.get(name) ?? [];
    const sig = padSignature(pads);
    if (list.length && list[0] && padSignature(list[0].pads) !== sig) {
      // 器件实际引用的版本放到最前，导出时优先用作者真正用过的尺寸
      const rest = list.filter((f) => padSignature(f.pads) !== sig);
      sink.set(name, [{ name, pads }, ...rest].slice(0, 4));
      continue;
    }
    add(name, pads);
  }
  return added;
}

/* ---------------- 归类与封装 ---------------- */

/** 立创封装名 → KiCad 封装名（能对上就写 KiCad 写法，对不上保留 LCSC: 前缀） */
function kicadFootprint(name: string, kind: PartKind): string {
  const f = name.trim();
  const metric: Record<string, string> = { "0402": "1005", "0603": "1608", "0805": "2012", "1206": "3216", "1210": "3225", "1812": "4532" };
  const passive = (size: string) => {
    const prefix = kind === "capacitor" ? "Capacitor_SMD:C" : kind === "inductor" ? "Inductor_SMD:L" : "Resistor_SMD:R";
    return `${prefix}_${size}_${metric[size]}Metric`;
  };
  const passives: Record<string, string> = {
    "0402": passive("0402"),
    "0603": passive("0603"),
    "0805": passive("0805"),
    "1206": passive("1206"),
    "1210": passive("1210"),
    "1812": passive("1812"),
    "SOT-23": "Package_TO_SOT_SMD:SOT-23",
    "SOT-23-3": "Package_TO_SOT_SMD:SOT-23",
    "SOT-23-5": "Package_TO_SOT_SMD:SOT-23-5",
    "SOT-23-6": "Package_TO_SOT_SMD:SOT-23-6",
    "SOT-523": "Package_TO_SOT_SMD:SOT-523",
    "SOT-223": "Package_TO_SOT_SMD:SOT-223-3_TabPin2",
    "SOD-123": "Diode_SMD:D_SOD-123",
    "SOD-123FL": "Diode_SMD:D_SOD-123F",
    "SMA(DO-214AC)": "Diode_SMD:D_SMA",
    "SMD3225-4P": "Crystal:Crystal_SMD_3225-4Pin_3.2x2.5mm",
    "SMD2520-4P": "Crystal:Crystal_SMD_2520-4Pin_2.5x2.0mm",
  };
  if (passives[f]) return passives[f];
  if (/^[RC]0?402/i.test(f)) return passives["0402"];
  if (/^[RC]0?603/i.test(f)) return passives["0603"];
  if (/^[RC]0?805/i.test(f)) return passives["0805"];
  if (/^[RC]1206/i.test(f)) return passives["1206"];
  if (/^SOT-23-5$/i.test(f)) return passives["SOT-23-5"];
  if (/^SOT-23-6/i.test(f)) return passives["SOT-23-6"];
  if (/^SOT-23_L/i.test(f)) return passives["SOT-23"];
  if (/^SOT-223/i.test(f)) return passives["SOT-223"];
  return f ? `LCSC:${f}` : "";
}

function inferKind(opts: {
  designator: string;
  type: string;
  title: string;
  desc: string;
  footprint: string;
  pins: number;
}): PartKind {
  const prefix = opts.designator.replace(/[0-9?]+$/, "").toUpperCase();
  if (prefix === "R" || prefix === "RN") return "resistor";
  if (prefix === "C") return "capacitor";
  if (prefix === "L") return "inductor";
  if (prefix === "LED") return "led";
  if (prefix === "D" || prefix === "ESD" || prefix === "TVS") return "diode";
  if (prefix === "Y" || prefix === "XTAL" || prefix === "X") return "crystal";
  if (["J", "P", "CN", "CON", "USB", "HDMI", "RJ", "TF", "SD"].includes(prefix)) return "connector";
  if (prefix === "U" || prefix === "IC" || prefix === "Q" || prefix === "SW") {
    const t = `${opts.type} ${opts.title} ${opts.desc}`;
    if (/稳压|LDO|负载开关|高侧开关|电源开关|DC-?DC|BUCK|BOOST|REGULATOR|PMIC/i.test(t)) return "regulator";
    return "ic";
  }

  const t = `${opts.type} ${opts.title} ${opts.desc}`;
  if (/晶振|CRYSTAL|OSC/i.test(t)) return "crystal";
  if (/电阻|RESISTOR|RES\b/i.test(t) || /\d+(\.\d+)?[kKmM]?Ω/.test(opts.title)) return "resistor";
  if (/电容|CAPACITOR|CAP\b/i.test(t) || /\d+(\.\d+)?[pnuµμ]F/i.test(opts.title)) return "capacitor";
  if (/电感|INDUCTOR/i.test(t)) return "inductor";
  if (/发光|LED|WS2812|SK6812|GHC|UGK|RGBW/i.test(t)) return "led";
  if (/TVS|ESD|二极管|DIODE|肖特基|SBD|SCHOTTKY/i.test(t)) return "diode";
  if (/稳压|LDO|REGULATOR|负载开关|高侧开关|DC-?DC|BUCK|BOOST/i.test(t)) return "regulator";
  if (/连接器|接插件|母座|排针|排母|端子|CONNECTOR|HEADER|SOCKET/i.test(t)) return "connector";
  if (/^(HDR|PZ|PH|XH|ZH|ZX|FH|AFC|AXE|HC-|X1|MTP|PM254|WAFER|FPC|TF-|SD-|USB|HDMI|RJ\d|SMN|SIM|\d+(\.\d+)?MM)/i.test(opts.title)) {
    return "connector";
  }
  // 只有两个焊盘的 0402~1812 封装，基本就是无源件
  if (opts.pins === 2 && /^(0?402|0?603|0?805|1206|1210|1812)$/i.test(opts.footprint)) return "capacitor";
  return "ic";
}

/* ---------------- 值解析 ---------------- */

const MULT: Record<string, number> = { p: 1e-12, n: 1e-9, u: 1e-6, "µ": 1e-6, "μ": 1e-6, m: 1e-3, "": 1 };

function parseCapacitance(value: string): number | undefined {
  const m = /^([\d.]+)\s*([pnuµμ]?)F$/i.exec(value.trim());
  if (!m) return undefined;
  return Number(m[1]) * (MULT[m[2].toLowerCase()] ?? 1);
}

function parseResistance(value: string): number | undefined {
  const m = /^([\d.]+)\s*([kKmM]?)\s*(?:Ω|OHM|R)?$/i.exec(value.trim());
  if (!m) return undefined;
  const unit = m[2];
  const mult = unit === "k" || unit === "K" ? 1e3 : unit === "M" ? 1e6 : unit === "m" ? 1e-3 : 1;
  return Number(m[1]) * mult;
}

function parseVolts(value?: string): number | undefined {
  if (!value) return undefined;
  const m = /([\d.]+)\s*(m?)V/i.exec(value);
  if (!m) return undefined;
  return Number(m[1]) * (m[2] ? 1e-3 : 1);
}

function parseAmps(value?: string): number | undefined {
  if (!value) return undefined;
  const m = /([\d.]+)\s*(m?)A/i.exec(value);
  if (!m) return undefined;
  return Number(m[1]) * (m[2] ? 1e-3 : 1);
}

function parsePicofarads(value?: string): number | undefined {
  const m = /([\d.]+)\s*pF/i.exec(value ?? "");
  return m ? Number(m[1]) * 1e-12 : undefined;
}

function parseWatts(value?: string): number | undefined {
  const m = /([\d.]+)\s*(m?)W/i.exec(value ?? "");
  return m ? Number(m[1]) * (m[2] ? 1e-3 : 1) : undefined;
}

/** 单值电压；"900mV~6V" 这类可调范围不猜 */
function singleVolt(value?: string): number | undefined {
  if (!value || /~/.test(value)) return undefined;
  return parseVolts(value);
}

/** 立创描述里的「正向压降(Vf):2.1V」「正向电流:10mA」 */
function vfFromDesc(desc: string): number | undefined {
  const m = /正向压降\s*\(?Vf\)?[：:]\s*([\d.]+)\s*(m?)V/i.exec(desc);
  return m ? Number(m[1]) * (m[2] ? 1e-3 : 1) : undefined;
}

function ifFromDesc(desc: string): number | undefined {
  const m = /正向电流[：:]\s*([\d.]+)\s*(m?)A/i.exec(desc);
  return m ? Number(m[1]) * (m[2] ? 1e-3 : 1) : undefined;
}

/* ---------------- 主流程 ---------------- */

const SKIP_TITLE = /^(Ground|Power)-|^pid[0-9a-f]{8,}$|^[0-9a-f]{32}$|^Sheet-Symbol/i;
const GENERIC_PASSIVE = /^[RC]\d{4}$/i;

function importProject(
  file: string,
  parts: Map<string, ImportedPart>,
  footprints: Map<string, ImportedFootprint[]>,
): {
  project: string;
  docs: number;
  symbols: number;
  devices: number;
  imported: number;
  skipped: number;
  footprints: number;
} {
  const project = basename(file).replace(/\.(epro2|epru)$/i, "");
  const docs = parseEpru(loadEpruText(file)) as Doc[];
  const byUuid = new Map(docs.filter((d) => d.uuid).map((d) => [d.uuid, d]));

  const fpAdded = collectFootprints(docs, byUuid, footprints);

  const symCache = new Map<string, SymInfo>();
  const symbols = docs.filter((d) => d.docType === "SYMBOL");
  for (const s of symbols) symCache.set(s.uuid, symbolInfo(s));

  const devices = docs.filter((d) => d.docType === "DEVICE");
  let imported = 0;
  let skipped = 0;

  for (const dev of devices) {
    const a = metaOf(dev).attributes ?? {};
    const designator = String(a.Designator ?? "");
    const title = String(metaOf(dev).title ?? "").trim();
    const mpn = String(a["Manufacturer Part"] ?? "").trim() || title;
    const lcsc = String(a["Supplier Part"] ?? "").trim();

    if (designator.startsWith("#") || SKIP_TITLE.test(title) || SKIP_TITLE.test(mpn)) {
      skipped++;
      continue;
    }
    if (!lcsc && GENERIC_PASSIVE.test(title)) {
      skipped++;
      continue;
    }
    if (!lcsc && /^[0-9a-f]{16,}$/i.test(title)) {
      skipped++;
      continue;
    }

    const symUuid = String(a.Symbol ?? "");
    const sym = symCache.get(symUuid);
    if (!sym || sym.pins.length < 2) {
      skipped++;
      continue;
    }

    // 封装名优先取器件指向的 FOOTPRINT 文档标题：
    // 有的工程 Device 里没有 FootprintName，但文档标题就是真实封装名（如 C0201）
    const fpDoc = byUuid.get(String(a.Footprint ?? ""));
    const fpTitle = String(
      parseJsonName(a.FootprintName) ||
        (fpDoc ? metaOf(fpDoc).title : "") ||
        a["Supplier Footprint"] ||
        "",
    ).trim();
    const value = String(a.Value ?? "").trim();
    const type = String(a.Type ?? "").trim();
    const desc = String(metaOf(dev).description ?? "").trim();
    let kind = inferKind({ designator, type, title, desc, footprint: fpTitle, pins: sym.pins.length });
    const pins = sym.pins.map((p) => ({ ...p }));

    // 立创符号常把散热焊盘写成 0 号脚，封装里却编成 21（或 EP）：
    // 编号对不上会导致 .epro2 / 出板缺焊盘，这里按封装把 0 号脚改成实际焊盘号
    if (fpDoc) {
      const padNums = new Set(
        fpDoc.records.filter((r) => r.type === "PAD").map((r) => String((r.payload as any)?.num ?? "")),
      );
      const zero = pins.find((p) => p.num === "0");
      if (zero) {
        const extra = [...padNums].filter((n) => n && !pins.some((p) => p.num === n));
        if (extra.length === 1) zero.num = extra[0];
      }
    }

    // 引脚名补判：EN + IN/OUT 或 EN + SW/FB 的小封装 IC，基本就是负载开关 / buck
    if (kind === "ic" && pins.length <= 10) {
      const names = new Set(pins.map((p) => p.name.trim().toUpperCase()));
      const any = (re: RegExp) => [...names].some((n) => re.test(n));
      if (any(/^EN$|^ENB$|^EN\/ENB$/) && any(/^IN$|^VIN$/) && any(/^(OUT|VOUT|SW|FB)$/)) kind = "regulator";
    }
    if (kind === "regulator") {
      for (const p of pins) {
        const n = p.name.trim().toUpperCase();
        if (n === "IN" || n === "VIN" || n === "VCC" || n === "GND" || n === "VSS") p.type = "power_in";
        if (n === "OUT" || n === "VOUT") p.type = "power_out";
      }
    }

    // 两端无源件的立创 Pin Type 常写成 IN，对电阻/电容/电感没有意义，统一按无源处理
    if (kind === "resistor" || kind === "capacitor" || kind === "inductor" || kind === "led") {
      for (const p of pins) p.type = "passive";
    }

    const attrs: PartDef["attrs"] = {};
    const round = (x: number) => Number(x.toPrecision(6));
    if (kind === "capacitor") {
      const c = parseCapacitance(value);
      if (c) attrs.capacitance = round(c);
    }
    if (kind === "resistor") {
      const r = parseResistance(value);
      if (r !== undefined) attrs.resistance = round(r);
    }

    // 立创的器件属性里带了规格书级别的参数，能抽就抽，抽不到不瞎猜
    const raw = a as Record<string, string>;
    const lowPower = raw["Power(Watts)"] ?? raw["Power Dissipation (Pd)"] ?? raw["Power Dissipation"] ?? raw["Pd - Power Dissipation"];
    if (kind === "resistor" || kind === "diode") {
      const p = parseWatts(lowPower);
      if (p !== undefined) attrs.pmax = round(p);
    }
    if (kind === "capacitor") {
      const v = parseVolts(raw["Voltage Rating"]);
      if (v !== undefined) attrs.vmax = v;
    }
    if (kind === "diode" || kind === "led") {
      const vf =
        parseVolts(raw["Voltage - Forward(Vf)"] ?? raw["Voltage - Forward(Vf@If)"] ?? raw["Forward Voltage (Vf@If)"]) ??
        vfFromDesc(desc);
      if (vf !== undefined) attrs.vf = round(vf);
      const i = parseAmps(raw["Forward Current"]) ?? ifFromDesc(desc);
      if (i !== undefined) attrs.imax = round(i);
    }
    if (kind === "crystal") {
      const cl = parsePicofarads(raw["Load Capacitance"]);
      if (cl !== undefined) attrs.cl = cl;
    }
    if (kind === "regulator") {
      const vo = singleVolt(raw["Output Voltage"]);
      if (vo !== undefined) attrs.vout = vo;
      const io = parseAmps(raw["Output Current"]);
      if (io !== undefined) attrs.ioutMax = round(io);
      const range = /([\d.]+)\s*V?\s*~\s*([\d.]+)\s*V/i.exec(raw["Voltage - Supply"] ?? "");
      if (range) attrs.vinMin = Number(range[1]);
    }
    if (kind === "ic") {
      const range = /([\d.]+)\s*V?\s*~\s*([\d.]+)\s*V/i.exec(raw["Voltage - Supply"] ?? "");
      const vmax = parseVolts(raw["Voltage-Supply(Max)"]) ?? (range ? Number(range[2]) : undefined);
      if (vmax !== undefined) attrs.vmax = vmax;
    }

    const idSeed = (mpn || lcsc || title).replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48);
    const key = lcsc || `${mpn}|${fpTitle}`;
    const existing = parts.get(key);
    if (existing) {
      if (!existing.sources.includes(project)) existing.sources.push(project);
      if (pins.length > existing.pins.length) existing.pins = pins;
      continue;
    }

    let id = `IMP-${idSeed}`;
    if ([...parts.values()].some((p) => p.id === id)) id = `${id}-${parts.size + 1}`;
    const detail = [type, desc].filter(Boolean).join("；");

    parts.set(key, {
      id,
      mpn: mpn || lcsc,
      kind,
      footprint: kicadFootprint(fpTitle, kind),
      // 立创原始封装名：KiCad 名对不上官方库时，用它去样本几何表里找焊盘
      footprintSource: fpTitle || undefined,
      value: value || undefined,
      lcsc: lcsc || null,
      lcscVerified: false,
      pins,
      attrs: Object.keys(attrs).length ? attrs : undefined,
      desc: `${detail ? detail + "｜" : ""}导入自 ${project}`,
      sources: [project],
    });
    imported++;
  }

  return {
    project,
    docs: docs.length,
    symbols: symbols.length,
    devices: devices.length,
    imported,
    skipped,
    footprints: fpAdded,
  };
}

/* ---------------- 输出 ---------------- */

function serialize(parts: ImportedPart[], sources: string[]): string {
  const body = parts.map(({ sources: _s, ...p }) => p);
  const header = [
    "// 由 `npm run import:parts` 从真实立创工程生成，请勿手改。",
    `// 来源：${sources.join("、")}`,
    'import type { PartDef } from "./parts.js";',
    "",
    `export const IMPORTED_PARTS: PartDef[] = ${JSON.stringify(body, null, 2)};`,
    "",
  ].join("\n");
  return header;
}

/** 封装几何一行一个：同名变体多，缩进排开反而难比对 */
function serializeFootprints(list: ImportedFootprint[], sources: string[]): string {
  const rows = list.map(
    (f) => `  { name: ${JSON.stringify(f.name)}, pads: [${f.pads.map((p) => JSON.stringify(p)).join(", ")}] },`,
  );
  return [
    "// 由 `npm run import:parts` 从真实立创工程生成，请勿手改。",
    `// 来源：${sources.join("、")}`,
    "//",
    "// 焊盘单位 mil（1 mil = 0.0254mm），坐标原点在封装中心，y 轴向上；",
    "// 直接取自工程里 DEVICE.attributes.Footprint 指向的 FOOTPRINT 文档。",
    'import type { EpruPad } from "../emit/epru.js";',
    "",
    "export interface ImportedFootprint {",
    "  name: string;",
    "  pads: EpruPad[];",
    "}",
    "",
    `export const IMPORTED_FOOTPRINTS: ImportedFootprint[] = [`,
    ...rows,
    "];",
    "",
  ].join("\n");
}

function main(): void {
  const argv = process.argv.slice(2);
  const flagValue = (name: string, fallback: string) => {
    const i = argv.indexOf(name);
    return resolve(i >= 0 && argv[i + 1] ? argv[i + 1] : fallback);
  };
  const out = flagValue("--out", "src/library/imported.ts");
  const outFp = flagValue("--out-fp", "src/library/imported-footprints.ts");
  const files = argv.filter((a, i) => !a.startsWith("--") && argv[i - 1] !== "--out" && argv[i - 1] !== "--out-fp");

  if (!files.length) {
    console.log(
      "用法：npm run import:parts -- <工程.epro2|工程.epru> [...] [--out src/library/imported.ts] [--out-fp src/library/imported-footprints.ts]",
    );
    process.exit(1);
  }

  const parts = new Map<string, ImportedPart>();
  const footprints = new Map<string, ImportedFootprint[]>();
  const sources: string[] = [];
  let failed = false;

  for (const file of files) {
    try {
      const r = importProject(file, parts, footprints);
      sources.push(r.project);
      console.log(
        `✓ ${r.project}  文档 ${r.docs}（符号 ${r.symbols} / 器件 ${r.devices}）→ 新增 ${r.imported}，跳过 ${r.skipped}，封装几何 ${r.footprints}`,
      );
    } catch (e) {
      failed = true;
      console.error(`✗ ${basename(file)}：${e instanceof Error ? e.message : String(e)}`);
    }
  }

  const list = [...parts.values()].sort((a, b) => (a.kind + a.id).localeCompare(b.kind + b.id));
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, serialize(list, sources), "utf8");

  const fpList = [...footprints.values()]
    .flat()
    .sort((a, b) => a.name.localeCompare(b.name, "en") || b.pads.length - a.pads.length);
  mkdirSync(dirname(outFp), { recursive: true });
  writeFileSync(outFp, serializeFootprints(fpList, sources), "utf8");

  const byKind = new Map<string, number>();
  for (const p of list) byKind.set(p.kind, (byKind.get(p.kind) || 0) + 1);
  console.log(`\n共 ${list.length} 个器件 → ${out}`);
  console.log(`共 ${fpList.length} 份封装几何（${footprints.size} 个封装名）→ ${outFp}`);
  console.log([...byKind.entries()].map(([k, n]) => `${k}=${n}`).join("  "));
  if (failed) process.exitCode = 1;
}

main();
