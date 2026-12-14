import type { DesignModel, ResolvedComponent, ResolvedNet, SheetModel } from "../model.js";
import { GRID, PIN_LEN, type PinGeom, type SymbolGeom } from "../library/symbols.js";
import type { NetClass } from "../ir/schema.js";

export const MARGIN = 90;
export const COL_GAP = 200;
export const ROW_GAP = 56;
export const STUB = 12;
const MAX_WIRE_NODES = 4;

export interface Pt {
  x: number;
  y: number;
}

export interface LayoutComponent {
  ref: string;
  comp: ResolvedComponent;
  geom: SymbolGeom;
  x: number;
  y: number;
  w: number;
  h: number;
  column: number;
  lane: number;
}

export interface PinPt {
  ref: string;
  pin: string;
  x: number;
  y: number;
  dx: number;
  dy: number;
  side: string;
}

export interface Wire {
  net: string;
  cls: NetClass;
  points: Pt[];
}

export interface PowerFlag {
  net: string;
  cls: NetClass;
  x: number;
  y: number;
  dx: number;
  dy: number;
  label: string;
}

export interface NetLabel {
  net: string;
  x: number;
  y: number;
  side: "left" | "right";
}

export interface SchematicLayout {
  components: LayoutComponent[];
  pinPts: Map<string, PinPt>;
  wires: Wire[];
  junctions: Pt[];
  flags: PowerFlag[];
  labels: NetLabel[];
  width: number;
  height: number;
}

/** 一页的原理图布局 */
export interface SheetLayout {
  id: string;
  /** 所属板 id；单板设计固定为 "main" */
  board: string;
  name: string;
  title?: string;
  model: DesignModel;
  layout: SchematicLayout;
}

/** 2 脚直插式元件在「两端都是电源/地」时竖放，符合工程习惯 */
function isVertical(comp: ResolvedComponent, model: DesignModel): boolean {
  if (comp.part.pins.length !== 2) return false;
  if (!["resistor", "capacitor", "inductor", "diode", "led"].includes(comp.part.kind)) return false;
  return comp.part.pins.every((p) => {
    const nets = model.pinToNets.get(`${comp.ref}:${p.num}`) ?? [];
    const net = model.nets.find((n) => n.name === nets[0]);
    return !net || net.class === "power" || net.class === "ground";
  });
}

function verticalize(geom: SymbolGeom): SymbolGeom {
  const pins: PinGeom[] = geom.pins.map((p) => {
    const y = p.x;
    return {
      ...p,
      x: p.y,
      y,
      dx: 0,
      dy: y > 0 ? 1 : -1,
      side: y > 0 ? "bottom" : "top",
    };
  });
  return {
    kind: geom.kind,
    w: geom.h,
    h: geom.w,
    pins,
    bbox: { w: geom.bbox.h, h: geom.bbox.w },
  };
}

/** 用「去掉电源/地之后的信号图」做 BFS 分层，得到从左到右的信号流 */
function computeColumns(model: DesignModel): Map<string, number> {
  const adj = new Map<string, Set<string>>();
  for (const c of model.components) adj.set(c.ref, new Set());

  for (const net of model.nets) {
    if (net.class === "power" || net.class === "ground") continue;
    const refs = [...new Set(net.nodes.map((n) => n.ref))];
    for (let i = 0; i < refs.length; i++) {
      for (let j = i + 1; j < refs.length; j++) {
        adj.get(refs[i])?.add(refs[j]);
        adj.get(refs[j])?.add(refs[i]);
      }
    }
  }

  const degree = (ref: string) => adj.get(ref)?.size ?? 0;
  // 从「信号连接最多」的器件出发，避免从只接电源的连接器出发导致全图挤成一列
  const root = [...model.components].sort(
    (a, b) => degree(b.ref) - degree(a.ref) || b.part.pins.length - a.part.pins.length,
  )[0];

  const col = new Map<string, number>();
  if (!root) return col;
  col.set(root.ref, 0);
  const queue = [root.ref];
  const maxCol = 4;
  while (queue.length) {
    const cur = queue.shift()!;
    const d = col.get(cur)!;
    for (const nxt of adj.get(cur) ?? []) {
      if (col.has(nxt)) continue;
      col.set(nxt, Math.min(d + 1, maxCol));
      queue.push(nxt);
    }
  }
  // 只接电源/地的器件（去耦电容、输入座）放到最左侧电源带
  for (const c of model.components) if (!col.has(c.ref)) col.set(c.ref, -1);
  return col;
}

export interface LayoutOptions {
  /**
   * 是否把「两端都是电源/地」的两脚器件竖放。立创发射器需要全部水平朝向
   * （验证过的符号引脚方向只有左右两种），所以传 false。
   */
  verticalize?: boolean;
}

export function layoutSchematic(model: DesignModel, opts: LayoutOptions = {}): SchematicLayout {
  const columns = computeColumns(model);
  const comps = [...model.components];

  const prepared = comps.map((comp) => {
    const vertical = opts.verticalize !== false && isVertical(comp, model);
    const geom = vertical ? verticalize(comp.symbol) : comp.symbol;
    return { comp, geom, column: columns.get(comp.ref) ?? 0 };
  });

  // 按列分组，列内高个子在前
  const byCol = new Map<number, typeof prepared>();
  for (const p of prepared) {
    const list = byCol.get(p.column) ?? [];
    list.push(p);
    byCol.set(p.column, list);
  }
  const colIds = [...byCol.keys()].sort((a, b) => a - b);

  // 每列超过高度上限就折成多条泳道，避免整页变成一根竖条
  const MAX_LANE_H = 1000;
  interface Lane {
    items: typeof prepared;
    w: number;
    h: number;
  }
  const lanes: Lane[] = [];

  for (const cid of colIds) {
    const list = byCol.get(cid)!;
    list.sort((a, b) => b.geom.bbox.h - a.geom.bbox.h || a.comp.ref.localeCompare(b.comp.ref));
    let items: typeof prepared = [];
    let h = 0;
    for (const p of list) {
      const need = p.geom.bbox.h + (items.length ? ROW_GAP : 0);
      if (items.length && h + need > MAX_LANE_H) {
        lanes.push({ items, w: Math.max(...items.map((i) => i.geom.bbox.w)), h });
        items = [];
        h = 0;
      }
      h += p.geom.bbox.h + (items.length ? ROW_GAP : 0);
      items.push(p);
    }
    if (items.length) {
      lanes.push({ items, w: Math.max(...items.map((i) => i.geom.bbox.w)), h });
    }
  }

  const contentH = Math.max(...lanes.map((l) => l.h), 300);
  const pageH = contentH + MARGIN * 2;
  const centerY = MARGIN + contentH / 2;

  const placed: LayoutComponent[] = [];
  let cursorX = MARGIN;
  // 器件中心对齐到 20px(=1.27mm) 栅格，保证所有引脚落在 KiCad 连接栅格上
  const snap = (v: number) => Math.round(v / GRID) * GRID;
  lanes.forEach((lane, laneIdx) => {
    let y = centerY - lane.h / 2;
    for (const p of lane.items) {
      const hh = p.geom.bbox.h;
      placed.push({
        ref: p.comp.ref,
        comp: p.comp,
        geom: p.geom,
        x: snap(cursorX + lane.w / 2),
        y: snap(y + hh / 2),
        w: p.geom.bbox.w,
        h: hh,
        column: p.column,
        lane: laneIdx,
      });
      y += hh + ROW_GAP;
    }
    cursorX += lane.w + COL_GAP;
  });

  const pageW = cursorX - COL_GAP + MARGIN;

  // 引脚绝对坐标
  const pinPts = new Map<string, PinPt>();
  for (const lc of placed) {
    for (const pin of lc.geom.pins) {
      pinPts.set(`${lc.ref}:${pin.num}`, {
        ref: lc.ref,
        pin: pin.num,
        x: lc.x + pin.x,
        y: lc.y + pin.y,
        dx: pin.dx,
        dy: pin.dy,
        side: pin.side,
      });
    }
  }

  const byRef = new Map(placed.map((p) => [p.ref, p]));

  // 布线：电源/地画符号，信号画链式正交走线，超长网络改标签
  const wires: Wire[] = [];
  const flags: PowerFlag[] = [];
  const labels: NetLabel[] = [];
  const junctions: Pt[] = [];

  const laneUsed = new Map<number, number>();
  const nextLane = (base: number) => {
    const used = laneUsed.get(base) ?? 0;
    laneUsed.set(base, used + 1);
    const step = Math.floor(used / 2) + 1;
    const sign = used % 2 === 0 ? 1 : -1;
    // 通道坐标同样吸附到栅格，保证导线段端点落在 KiCad 连接栅格上
    return Math.round((base + sign * step * 16) / GRID) * GRID;
  };

  for (const net of model.nets) {
    if (net.nodes.length === 0) continue;

    if (net.class === "power" || net.class === "ground") {
      for (const node of net.nodes) {
        const p = pinPts.get(`${node.ref}:${node.pin}`);
        if (!p) continue;
        flags.push({
          net: net.name,
          cls: net.class,
          x: p.x + p.dx * STUB,
          y: p.y + p.dy * STUB,
          dx: p.dx,
          dy: p.dy,
          label: net.name,
        });
      }
      continue;
    }

    const pts = net.nodes
      .map((n) => ({ node: n, p: pinPts.get(`${n.ref}:${n.pin}`), lc: byRef.get(n.ref) }))
      .filter((x) => x.p && x.lc) as Array<{ node: (typeof net.nodes)[number]; p: PinPt; lc: LayoutComponent }>;
    pts.sort((a, b) => a.lc.x - b.lc.x || a.p.y - b.p.y);

    // 只给「引脚相对、且在同一/相邻泳道」的连接画实体导线，
    // 其余一律用网络标签连接 —— 这是工程图的标准做法，也彻底避免线穿器件。
    const wireable = (
      a: (typeof pts)[number],
      b: (typeof pts)[number],
    ): boolean => {
      if (Math.abs(a.lc.lane - b.lc.lane) > 1) return false;
      const dxSign = Math.sign(b.p.x - a.p.x);
      const facingA = a.p.dx === 0 || a.p.dx * dxSign > 0;
      const facingB = b.p.dx === 0 || b.p.dx * dxSign < 0;
      return facingA && facingB;
    };
    const allWireable = pts.length >= 2 && pts.every((p, i) => i === 0 || wireable(pts[i - 1], p));

    if (net.nodes.length > MAX_WIRE_NODES || !allWireable) {
      for (const node of net.nodes) {
        const p = pinPts.get(`${node.ref}:${node.pin}`);
        if (!p) continue;
        labels.push({
          net: net.name,
          x: p.x + p.dx * (STUB + 4),
          y: p.y,
          side: p.dx >= 0 ? "right" : "left",
        });
      }
      continue;
    }

    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i];
      const b = pts[i + 1];
      const sa = { x: a.p.x + a.p.dx * STUB, y: a.p.y + a.p.dy * STUB };
      const sb = { x: b.p.x + b.p.dx * STUB, y: b.p.y + b.p.dy * STUB };

      if (Math.abs(sa.y - sb.y) < 1) {
        wires.push({ net: net.name, cls: net.class, points: [sa, sb] });
        continue;
      }
      if (Math.abs(sa.x - sb.x) < 1) {
        wires.push({ net: net.name, cls: net.class, points: [sa, sb] });
        continue;
      }

      if (a.lc.column === b.lc.column) {
        // 同列：走两者之间的水平通道
        const my = nextLane(Math.round((a.lc.y + a.lc.h / 2 + b.lc.y - b.lc.h / 2) / 2));
        wires.push({
          net: net.name,
          cls: net.class,
          points: [sa, { x: sa.x, y: my }, { x: sb.x, y: my }, sb],
        });
      } else {
        // 不同列：走列间竖直通道
        const base = Math.round((a.lc.x + a.lc.w / 2 + b.lc.x - b.lc.w / 2) / 2);
        const mx = nextLane(base);
        wires.push({
          net: net.name,
          cls: net.class,
          points: [sa, { x: mx, y: sa.y }, { x: mx, y: sb.y }, sb],
        });
      }
    }

    // 多节点网络在中转引脚处补 junction
    if (pts.length > 2) {
      for (let i = 1; i < pts.length - 1; i++) {
        const p = pts[i].p;
        junctions.push({ x: p.x + p.dx * STUB, y: p.y + p.dy * STUB });
      }
    }
  }

  return {
    components: placed,
    pinPts,
    wires,
    junctions,
    flags,
    labels,
    width: Math.max(pageW, 600),
    height: Math.max(pageH, 400),
  };
}

/** 按页布局：每页独立网格，互不影响 */
export function layoutSheets(sheets: SheetModel[], opts: LayoutOptions = {}): SheetLayout[] {
  return sheets.map((s) => ({
    id: s.id,
    board: s.board,
    name: s.name,
    title: s.title,
    model: s.model,
    layout: layoutSchematic(s.model, opts),
  }));
}

export { GRID, PIN_LEN };
