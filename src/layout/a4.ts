import type { DesignModel, ResolvedComponent, SheetModel } from "../model.js";
import { buildSymbol, PIN_LEN, type SymbolGeom } from "../library/symbols.js";

/**
 * A4 横向原理图排版。
 *
 * 立创的 A4 图框是 1170×825（10mil）：左侧留 24 给图框，右下留 110 给标题栏。
 * 这里不追求“每个器件都摊开”，而是按功能块分组、块内双列、块间 2×2 / 3×2 网格，
 * 让一张 A4 能装下参考工程那种密度的电路；块标题放在框下方，看图时先看标题再看线。
 */

export const A4_W = 1170;
export const A4_H = 825;

const FRAME_X0 = 24;
const FRAME_Y0 = 24;
const CONTENT_X0 = 44;
const CONTENT_Y0 = 44;
const CONTENT_W = 1082;
const CONTENT_H = 620;
const BLOCK_GAP = 16;
const PAD = 12;
const CAPTION = 22;
const COL_GAP = 12;
const ROW_GAP = 10;

export interface A4PlacedComponent {
  ref: string;
  comp: ResolvedComponent;
  geom: SymbolGeom;
  x: number;
  y: number;
  w: number;
  h: number;
  blockId: string;
}

export interface A4Block {
  id: string;
  label: string;
  refs: string[];
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export interface A4Layout {
  components: A4PlacedComponent[];
  blocks: A4Block[];
  width: number;
  height: number;
}

interface Group {
  id: string;
  label: string;
  refs: string[];
}

interface Item {
  comp: ResolvedComponent;
  geom: SymbolGeom;
  w: number;
  h: number;
}

interface Measured {
  group: Group;
  items: Array<Item & { x: number; y: number }>;
  w: number;
  h: number;
}

/** 大 IC 用更密的引脚间距，否则 48/64 脚会把整页撑高一倍 */
export function compactSymbol(comp: ResolvedComponent): SymbolGeom {
  const n = comp.part.pins.length;
  const pitch = n >= 20 ? 8 : n >= 8 ? 10 : 20;
  const minBodyW = n >= 20 ? 120 : 100;
  return buildSymbol(comp.part, { pinPitch: pitch, minBodyW });
}

function blockLabel(
  refs: string[],
  byRef: Map<string, ResolvedComponent>,
  index: number,
  model: DesignModel,
): string {
  const comps = refs.map((r) => byRef.get(r)).filter((c): c is ResolvedComponent => Boolean(c));
  const bigIc = comps.find((c) => c.ref.startsWith("U") && c.part.pins.length >= 16);
  if (bigIc) return `主控 ${bigIc.ref}`;
  if (comps.some((c) => c.ref.startsWith("J"))) return "接口与电源";
  if (comps.some((c) => c.ref.startsWith("Y"))) return "时钟";
  if (comps.some((c) => c.ref.startsWith("SW"))) return "按键";
  if (comps.some((c) => c.ref.startsWith("LED"))) return "状态指示";
  if (comps.every((c) => c.part.kind === "capacitor")) {
    const rail = model.nets.find(
      (n) => n.class === "power" && n.nodes.some((nd) => refs.includes(nd.ref)),
    );
    if (rail) return `${rail.name} 去耦`;
  }
  const active = comps.filter((c) => !["resistor", "capacitor", "inductor"].includes(c.part.kind));
  if (active.length === 1) return `${active[0].ref} ${active[0].value || active[0].part.mpn}`;
  if (comps.length === 1) return `${comps[0].ref} ${comps[0].value || comps[0].part.mpn}`;
  return `功能块 ${index}`;
}

function clustersOf(comps: ResolvedComponent[], model: DesignModel): string[][] {
  const refs = new Set(comps.map((c) => c.ref));
  const parent = new Map<string, string>(comps.map((c) => [c.ref, c.ref]));
  const find = (x: string): string => {
    let p = parent.get(x) ?? x;
    while (p !== (parent.get(p) ?? p)) p = parent.get(p) ?? p;
    return p;
  };
  const union = (a: string, b: string) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(ra, rb);
  };

  for (const net of model.nets) {
    if (net.class === "power" || net.class === "ground") continue;
    if (net.nodes.length < 2 || net.nodes.length > 8) continue;
    const list = [...new Set(net.nodes.map((n) => n.ref).filter((r) => refs.has(r)))];
    for (let i = 1; i < list.length; i++) union(list[0], list[i]);
  }

  const byRoot = new Map<string, string[]>();
  for (const c of comps) {
    const r = find(c.ref);
    const list = byRoot.get(r) ?? [];
    list.push(c.ref);
    byRoot.set(r, list);
  }
  return [...byRoot.values()].sort((a, b) => b.length - a.length);
}

function groupsFor(sheet: SheetModel): Group[] {
  const model = sheet.model;
  const byRef = new Map(model.components.map((c) => [c.ref, c]));
  const taken = new Set<string>();
  const groups: Group[] = [];

  for (const block of model.design.blocks ?? []) {
    const refs = block.refs.filter((r) => byRef.has(r) && !taken.has(r));
    if (!refs.length) continue;
    for (const r of refs) taken.add(r);
    groups.push({ id: block.id, label: block.label, refs });
  }

  const rest = model.components.filter((c) => !taken.has(c.ref));
  if (rest.length) {
    const clusters = clustersOf(rest, model);
    const passives: string[] = [];
    let index = 1;
    for (const cluster of clusters) {
      // 只挂电源/地的单个阻容不单独占一块，统一并成「电源去耦」
      if (cluster.length === 1) {
        const comp = byRef.get(cluster[0]);
        if (comp && ["resistor", "capacitor", "inductor"].includes(comp.part.kind)) {
          passives.push(...cluster);
          continue;
        }
      }
      // 一个连通块太大时拆成不超过 4 个器件的功能块，避免单块高过 A4 单元
      for (let i = 0; i < cluster.length; i += 4) {
        const refs = cluster.slice(i, i + 4);
        groups.push({
          id: `auto-${index}`,
          label: blockLabel(refs, byRef, index, model),
          refs,
        });
        index++;
      }
    }
    for (let i = 0; i < passives.length; i += 4) {
      groups.push({
        id: `passive-${index}`,
        label: "电源去耦",
        refs: passives.slice(i, i + 4),
      });
      index++;
    }
  }

  if (!groups.length) {
    const refs = model.components.map((c) => c.ref);
    groups.push({ id: "all", label: "电路", refs });
  }

  // 功能块太多会排成 3 行以上，把最小的并进「其他」，A4 上仍然分得清
  while (groups.length > 6) {
    groups.sort((a, b) => b.refs.length - a.refs.length);
    const tail = groups.pop()!;
    const host = groups[groups.length - 1];
    host.refs.push(...tail.refs);
    host.label = `${host.label} / 其他`;
  }
  // 同一页出现两个「接口与电源」时加序号，块标题才分得清
  const labelCount = new Map<string, number>();
  for (const g of groups) {
    const n = (labelCount.get(g.label) ?? 0) + 1;
    labelCount.set(g.label, n);
    if (n > 1) g.label = `${g.label} ${n}`;
  }
  return groups;
}

function measure(group: Group, byRef: Map<string, ResolvedComponent>, maxW: number): Measured {
  const items: Item[] = group.refs
    .map((r) => byRef.get(r))
    .filter((c): c is ResolvedComponent => Boolean(c))
    .map((comp) => {
      const geom = compactSymbol(comp);
      return { comp, geom, w: geom.bbox.w, h: geom.bbox.h };
    })
    .sort((a, b) => b.h - a.h || a.comp.ref.localeCompare(b.comp.ref));

  const layoutWith = (colCount: number) => {
    const cols = Array.from({ length: colCount }, () => ({
      items: [] as Array<Item & { x: number; y: number }>,
      w: 0,
      h: 0,
    }));
    for (const item of items) {
      let best = 0;
      for (let i = 1; i < cols.length; i++) if (cols[i].h < cols[best].h) best = i;
      const col = cols[best];
      const x = col.w / 2;
      const y = col.h + item.h / 2;
      col.items.push({ ...item, x, y });
      col.w = Math.max(col.w, item.w);
      col.h += item.h + ROW_GAP;
    }
    const contentW = cols.reduce((n, c) => n + c.w, 0) + COL_GAP * (cols.length - 1);
    const contentH = Math.max(...cols.map((c) => Math.max(0, c.h - ROW_GAP)), 0);
    return { cols, contentW, contentH };
  };

  let colCount = items.length >= 3 ? 2 : 1;
  let best = layoutWith(colCount);
  if (best.contentW > maxW && colCount > 1) {
    colCount = 1;
    best = layoutWith(1);
  }

  const placed: Array<Item & { x: number; y: number }> = [];
  let cursorX = PAD;
  for (const col of best.cols) {
    for (const item of col.items) {
      placed.push({ ...item, x: cursorX + item.x, y: PAD + item.y });
    }
    cursorX += col.w + COL_GAP;
  }

  return {
    group,
    items: placed,
    w: best.contentW + PAD * 2,
    h: best.contentH + CAPTION + PAD * 2,
  };
}

export function layoutA4Sheet(sheet: SheetModel): A4Layout {
  const byRef = new Map(sheet.model.components.map((c) => [c.ref, c]));
  const groups = groupsFor(sheet);
  const n = groups.length;
  const cols = n <= 1 ? 1 : n <= 3 ? 3 : n <= 4 ? 2 : 3;
  const rows = Math.ceil(n / cols);
  const cellW = (CONTENT_W - BLOCK_GAP * (cols - 1)) / cols;
  const cellH = (CONTENT_H - BLOCK_GAP * (rows - 1)) / rows;

  const measured = groups.map((g) => measure(g, byRef, cellW - BLOCK_GAP));
  for (const m of measured) {
    if (m.w > cellW || m.h > cellH) {
      throw new Error(
        `页「${sheet.title || sheet.name}」的功能块「${m.group.label}」需要 ${Math.round(m.w)}×${Math.round(m.h)}，` +
          `超过 A4 单元 ${Math.round(cellW)}×${Math.round(cellH)}；请拆分该页或减少这一块的器件（${m.group.refs.join("、")}）`,
      );
    }
  }

  const components: A4PlacedComponent[] = [];
  const blocks: A4Block[] = [];
  measured.forEach((m, i) => {
    const col = i % cols;
    const row = Math.floor(i / cols);
    const cellX = CONTENT_X0 + col * (cellW + BLOCK_GAP);
    const cellY = CONTENT_Y0 + row * (cellH + BLOCK_GAP);
    const blockX = cellX + (cellW - m.w) / 2;
    const blockY = cellY + (cellH - m.h) / 2;

    for (const item of m.items) {
      components.push({
        ref: item.comp.ref,
        comp: item.comp,
        geom: item.geom,
        x: blockX + item.x,
        y: blockY + item.y,
        w: item.w,
        h: item.h,
        blockId: m.group.id,
      });
    }
    blocks.push({
      id: m.group.id,
      label: m.group.label,
      refs: m.group.refs,
      x0: blockX,
      y0: blockY,
      x1: blockX + m.w,
      y1: blockY + m.h,
    });
  });

  return { components, blocks, width: A4_W, height: A4_H };
}

export { FRAME_X0, FRAME_Y0, A4_H as A4_HEIGHT };
export type { ResolvedComponent };
