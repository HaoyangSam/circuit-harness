import type { DesignModel, ResolvedComponent, ResolvedNet } from "../model.js";
import type { LayoutConstraint } from "../ir/schema.js";

/**
 * 从网表推导“必须靠在一起”的布局约束。
 *
 * 为什么要有这一步：布局质量不能靠人记得在 layoutHints 里写约束。
 * 用户只给器件表和网络，工具就得自己知道晶振要贴 MCU 的 OSC 脚、
 * 去耦电容要贴电源脚、USB 串阻要贴连接器——否则排出来的板子“看着
 * 整齐、跑不起来”。
 *
 * 关键点：这些约束带 net/nets，按**焊盘间距**量，不按器件外框量。
 * 10mm 见方的 QFP 贴着外框放，走线照样能绕出 17mm（这就是之前
 * `DFM-OSC-001` 红灯的成因）。
 */

export interface DerivedConstraints {
  constraints: LayoutConstraint[];
  /** 人读的推导说明，写进布局报告，便于核对“为什么加了这条” */
  notes: string[];
}

const OSC_NET = /(^|_)(OSC|XTAL|XTALO|XTALI|CRYSTAL)/i;
const RESET_NET = /(^|_)(N?RST|RESET|NRST)/i;
const USB_DATA_NET = /(^|_)(USB[_-]?(DP|DM|D\+|D-)|D\+|D-)/i;

/** 单条约束最多覆盖的网络数，避免一个地网络拉出一堆条目 */
const MAX_NETS = 6;

function isCap(c: ResolvedComponent): boolean {
  return c.part.kind === "capacitor" || /^C\d/i.test(c.ref);
}

function isCrystal(c: ResolvedComponent): boolean {
  if (c.part.kind === "crystal") return true;
  if (/^[YX]\d/i.test(c.ref)) return true;
  return /crystal|resonator|xtal/i.test(`${c.part.id} ${c.footprint}`);
}

function isIC(c: ResolvedComponent): boolean {
  // 稳压器只有 3 脚，但它同样是“电源脚的主人”：输入/输出电容要贴着它，
  // 所以不能只按管脚数卡。
  if (c.part.kind === "ic" || c.part.kind === "regulator") return true;
  return c.part.pins.length >= 8;
}

function isConnector(c: ResolvedComponent): boolean {
  return c.part.kind === "connector" || /^(J|CN|USB|P)\d/i.test(c.ref);
}

function isPassive(c: ResolvedComponent): boolean {
  return c.part.kind === "resistor" || c.part.kind === "capacitor" || /^[RC]\d/i.test(c.ref);
}

function byRefMap(model: DesignModel): Map<string, ResolvedComponent> {
  return model.byRef;
}

/** 网络上的器件（去重） */
function refsOf(net: ResolvedNet): string[] {
  return [...new Set(net.nodes.map((n) => n.ref))];
}

function addNear(
  out: LayoutConstraint[],
  a: string,
  b: string,
  maxMm: number,
  nets: string[],
  why: string,
  notes: string[],
): void {
  const uniq = [...new Set(nets.filter(Boolean))].slice(0, MAX_NETS);
  if (!uniq.length) return;
  out.push({ kind: "near", a, b, maxMm, net: uniq[0], nets: uniq });
  notes.push(`${why}：${a} ↔ ${b} ≤ ${maxMm}mm（按 ${uniq.join("/")} 的焊盘量）`);
}

export function deriveLayoutConstraints(model: DesignModel): DerivedConstraints {
  const out: LayoutConstraint[] = [];
  const notes: string[] = [];
  const byRef = byRefMap(model);

  // 1) 晶振 + 负载电容：贴着 MCU 的 OSC 焊盘
  //    按 (晶振, MCU) 归组，把 IN/OUT 两个网络合成一条约束，
  //    否则布线时串两遍容易把晶振来回推。
  const oscGroups = new Map<string, { crystal: string; ic: string; nets: string[] }>();
  for (const net of model.nets) {
    if (!OSC_NET.test(net.name)) continue;
    const refs = refsOf(net);
    const crystal = refs.map((r) => byRef.get(r)).find((c) => c && isCrystal(c));
    const ic = refs
      .map((r) => byRef.get(r))
      .filter((c): c is ResolvedComponent => !!c && !!crystal && c.ref !== crystal.ref && isIC(c))
      .sort((x, y) => y.part.pins.length - x.part.pins.length)[0];
    if (!crystal || !ic) continue;
    const key = `${crystal.ref}|${ic.ref}`;
    const g = oscGroups.get(key) ?? { crystal: crystal.ref, ic: ic.ref, nets: [] };
    g.nets.push(net.name);
    oscGroups.set(key, g);
  }
  for (const g of oscGroups.values()) {
    addNear(out, g.crystal, g.ic, 4, g.nets, "晶振贴 MCU", notes);
  }

  // 2) 晶振负载电容：贴着晶振（不是贴 MCU，远离晶振就起不到负载作用）
  for (const net of model.nets) {
    if (!OSC_NET.test(net.name)) continue;
    const refs = refsOf(net);
    const crystal = refs.map((r) => byRef.get(r)).find((c) => c && isCrystal(c));
    if (!crystal) continue;
    const caps = refs
      .map((r) => byRef.get(r))
      .filter((c): c is ResolvedComponent => !!c && isCap(c) && c.ref !== crystal.ref);
    for (const cap of caps) {
      addNear(out, cap.ref, crystal.ref, 3, [net.name], "晶振负载电容贴晶振", notes);
    }
  }

  // 3) 去耦电容：贴它服务的 IC 的电源脚
  //    只认「一端电源 + 一端地」的两脚电容，串联在信号上的电容不算。
  for (const net of model.nets) {
    if (net.class !== "power") continue;
    const refs = refsOf(net);
    const ics = refs
      .map((r) => byRef.get(r))
      .filter((c): c is ResolvedComponent => !!c && isIC(c))
      .sort((x, y) => y.part.pins.length - x.part.pins.length);
    const ic = ics[0];
    if (!ic) continue;
    for (const ref of refs) {
      const c = byRef.get(ref);
      if (!c || !isCap(c) || c.ref === ic.ref) continue;
      if (c.part.pins.length !== 2) continue;
      const pinNets = c.part.pins.map((p) => model.pinToNets.get(`${c.ref}:${p.num}`)?.[0] ?? "");
      const hasGround = pinNets.some((n) => /^(GND|AGND|DGND|VSS|0V?)$/i.test(n));
      if (!hasGround) continue;
      addNear(out, c.ref, ic.ref, 3, [net.name], "去耦电容贴电源脚", notes);
    }
  }

  // 4) 复位 RC：贴 MCU 的复位脚
  for (const net of model.nets) {
    if (!RESET_NET.test(net.name)) continue;
    const refs = refsOf(net);
    const ic = refs
      .map((r) => byRef.get(r))
      .filter((c): c is ResolvedComponent => !!c && isIC(c))
      .sort((x, y) => y.part.pins.length - x.part.pins.length)[0];
    if (!ic) continue;
    const passives = refs
      .map((r) => byRef.get(r))
      .filter((c): c is ResolvedComponent => !!c && !!ic && c.ref !== ic.ref && isPassive(c));
    for (const p of passives) {
      // 复位是 RC 滤波，不是时序网络：100nF + 10k 的时间常数是毫秒级，
      // 6mm 走线的几个 nH 完全不影响。这里给 8mm 是“贴身但不硬挤”的上限，
      // 真按 5mm 卡，晶振占住 MCU 左边后复位电容只能被甩到板角，反而更差。
      addNear(out, p.ref, ic.ref, 8, [net.name], "复位 RC 贴复位脚", notes);
    }
  }

  // 5) USB 差分串阻：贴连接器
  for (const net of model.nets) {
    if (!USB_DATA_NET.test(net.name)) continue;
    const refs = refsOf(net);
    const conn = refs.map((r) => byRef.get(r)).find((c) => c && isConnector(c));
    if (!conn) continue;
    for (const ref of refs) {
      const c = byRef.get(ref);
      if (!c || c.ref === conn.ref) continue;
      if (c.part.kind === "resistor" || /^R\d/i.test(c.ref)) {
        addNear(out, c.ref, conn.ref, 5, [net.name], "USB 串阻贴连接器", notes);
      }
    }
  }

  // 6) 连接器一律贴板边：手插器件离板边 5mm，外壳就装不进去
  for (const c of model.components) {
    if (!isConnector(c)) continue;
    out.push({ kind: "edge", ref: c.ref });
  }

  return { constraints: out, notes };
}

/**
 * 用户约束优先：同一对器件保留用户的条目和顺序，只把推导出的 nets 挂上去，
 * 让检查从“外框距离”升级成“焊盘距离”。距离取两者更严的那个——推导出的是
 * 关键信号（晶振/复位/去耦）的物理上限，放宽了板子就该出问题。
 */
export function mergeConstraints(
  user: LayoutConstraint[],
  derived: LayoutConstraint[],
): { constraints: LayoutConstraint[]; merged: number; added: number } {
  const nearKey = (c: LayoutConstraint) =>
    c.kind === "near" ? `near:${c.a}|${c.b}` : `edge:${c.ref}`;
  const result: LayoutConstraint[] = [];
  const index = new Map<string, number>();
  let merged = 0;
  let added = 0;

  for (const c of user) {
    const key = nearKey(c);
    if (index.has(key)) continue;
    index.set(key, result.length);
    result.push({ ...c });
  }

  for (const d of derived) {
    const key = nearKey(d);
    const at = index.get(key);
    if (at === undefined) {
      index.set(key, result.length);
      result.push({ ...d });
      added++;
      continue;
    }
    const cur = result[at];
    if (cur.kind !== "near" || d.kind !== "near") continue;
    const nets = [
      ...new Set([...(cur.nets ?? []), ...(cur.net ? [cur.net] : []), ...(d.nets ?? []), ...(d.net ? [d.net] : [])]),
    ];
    result[at] = { ...cur, net: nets[0], nets, maxMm: Math.min(cur.maxMm, d.maxMm) };
    merged++;
  }

  return { constraints: result, merged, added };
}
