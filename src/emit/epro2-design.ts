import { buildSheetModels, type DesignModel, type SheetModel } from "../model.js";
import { layoutSchematic, GRID, type PinPt } from "../layout/schematic.js";
import { layoutA4Sheet } from "../layout/a4.js";
import { PIN_LEN } from "../library/symbols.js";
import { footprintFor, type FootprintSource } from "./footprints.js";
import type { EpruPart, NetWire } from "./epru.js";

/**
 * 把一份真实设计（Design IR 解析后的 DesignModel）装配成 .epro2 需要的原料：
 * 每个位号一份符号+器件、按封装去重的焊盘、排版坐标、以及按网络连好的导线。
 *
 * 多页设计按 sheet 拆成多页：每页独立排版、独立导线，页与页之间只靠同名网络
 * （立创的 NET 名称是工程级全局的）连接。这样导出后立创里就是真正的多页工程，
 * 而不是把几页器件堆在同一张图上。
 *
 * 与 v2 切片的区别只在「数据来源」：坐标和引脚都来自 layoutSchematic / 器件库，
 * 不再手写三个器件。为降低风险，符号只使用水平朝向（立创引脚方向只核验过左右）。
 */

export interface DesignEpro2Page {
  /** 页 id（IR 里的 sheet id） */
  id: string;
  /** 页名，立创页签上显示的文字 */
  title: string;
  parts: EpruPart[];
  placement: Array<{ name: string; x: number; y: number }>;
  nets: NetWire[];
  /** 功能块外框与块标题，画在原理图页上 */
  blocks?: Array<{ label: string; x0: number; y0: number; x1: number; y1: number }>;
  /** 没接任何网络的引脚（"U1.2"），导出时会挂非连接标识 */
  unusedPins: string[];
}

export interface DesignEpro2 {
  pages: DesignEpro2Page[];
  /** 所有页的器件（写 SYMBOL / FOOTPRINT / DEVICE 文档时用，按位号去重） */
  parts: EpruPart[];
  /** 单页兼容字段：等于第一页 */
  placement: Array<{ name: string; x: number; y: number }>;
  nets: NetWire[];
  unusedPins: string[];
  /** 每个位号用到的封装及其数据来源，供 CLI 提示哪些尺寸还要核对 */
  coverage: Array<{ ref: string; footprint: string; source: FootprintSource }>;
}

const snap = (v: number) => Math.round(v / GRID) * GRID;
const STUB = GRID;
const EPS = 0.5;

type Segment = [[number, number], [number, number]];

interface BuiltPage {
  page: DesignEpro2Page;
  coverage: DesignEpro2["coverage"];
}

/** 同一块板里页名重复时补序号，避免立创页签上分不清 */
function uniqueTitle(raw: string, seen: Map<string, number>): string {
  const base = raw.trim() || "P1";
  const n = (seen.get(base) ?? 0) + 1;
  seen.set(base, n);
  return n === 1 ? base : `${base} ${n}`;
}

export function buildDesignEpro2(model: DesignModel): DesignEpro2 {
  const board = model.components[0]?.board ?? "main";
  const sheets = buildSheetModels(model).filter((s) => s.board === board && s.model.components.length > 0);

  const seenTitles = new Map<string, number>();
  const built = sheets.map((sheet, i) => {
    // 隐式单页仍叫 P1；显式多页优先用页标题，其次页名
    const raw = sheet.id === "root" ? "P1" : sheet.title || sheet.name || `P${i + 1}`;
    return buildPageA4(sheet, uniqueTitle(raw, seenTitles));
  });

  const pages = built.map((b) => b.page);
  const first = pages[0];
  return {
    pages,
    parts: pages.flatMap((p) => p.parts),
    placement: first?.placement ?? [],
    nets: first?.nets ?? [],
    unusedPins: first?.unusedPins ?? [],
    coverage: built.flatMap((b) => b.coverage),
  };
}

function buildPage(sheet: SheetModel, title: string): BuiltPage {
  const model = sheet.model;
  const layout = layoutSchematic(model, { verticalize: false });

  const parts: EpruPart[] = [];
  const placement: DesignEpro2Page["placement"] = [];
  const coverage: DesignEpro2["coverage"] = [];

  for (const lc of layout.components) {
    const comp = lc.comp;
    const fp = footprintFor(comp.footprint, {
      pins: comp.part.pins.map((p) => p.num),
      sourceName: comp.part.footprintSource,
    });
    coverage.push({ ref: comp.ref, footprint: fp.name, source: fp.source });

    const pins = lc.geom.pins.map((pin) => {
      if (pin.dy !== 0) throw new Error(`${comp.ref} 的引脚 ${pin.num} 不是水平朝向，暂不支持竖放符号`);
      return {
        number: pin.num,
        name: pin.name,
        x: pin.x,
        y: pin.y,
        length: PIN_LEN,
        rotation: (pin.dx < 0 ? 0 : 180) as 0 | 180,
      };
    });

    parts.push({
      name: comp.ref,
      designator: comp.ref,
      value: comp.value || comp.part.value || comp.part.mpn,
      mpn: comp.part.mpn,
      // 只有核验过的立创编号才写供应商字段；封装名用商城的写法，不能用本地封装名
      supplier:
        comp.lcscVerified && comp.lcsc
          ? { lcsc: comp.lcsc, mpn: comp.part.mpn, footprint: comp.lcscFootprint, manufacturer: comp.lcscManufacturer }
          : undefined,
      footprintName: fp.name,
      pins,
      pads: fp.pads,
      body: [-lc.geom.w / 2, -lc.geom.h / 2, lc.geom.w / 2, lc.geom.h / 2],
    });
    placement.push({ name: comp.ref, x: lc.x, y: lc.y });
  }

  const allPins = [...layout.pinPts.values()];
  const bodies = layout.components.map((c) => ({
    ref: c.ref,
    x0: c.x - c.w / 2,
    x1: c.x + c.w / 2,
    y0: c.y - c.h / 2,
    y1: c.y + c.h / 2,
  }));

  // 所有网络的通道排在页内器件下方，每条网络一层，互不重叠
  const baseY = snap(Math.max(...layout.components.map((c) => c.y + c.h / 2), 0) + 80);

  const nets: NetWire[] = [];
  /** 已占用的竖直干线：不同网络的线不得共线重叠，否则在立创里等于短路 */
  const verticals: Array<{ x: number; y0: number; y1: number }> = [];
  /** 引脚归属，用于判断竖线是否压在「别的网络」的引脚上（同网络压过去无所谓） */
  const pinOwner = new Map<string, string>();
  for (const n of model.nets) for (const nd of n.nodes) pinOwner.set(`${nd.ref}:${nd.pin}`, n.name);
  let corridorIdx = 0;

  for (const net of model.nets) {
    const pts = net.nodes
      .map((n) => layout.pinPts.get(`${n.ref}:${n.pin}`))
      .filter((p): p is PinPt => Boolean(p))
      .sort((a, b) => a.x - b.x || a.y - b.y);

    if (pts.length === 0) continue;

    // 跨页全局网络在本页可能只有一个引脚：拉一小段网标线即可，
    // 同名 NET 会在立创工程里与其它页合并。页内局部网络只有一个引脚才是真悬空。
    if (pts.length === 1) {
      if (net.local || net.sheets.length < 2) {
        throw new Error(`网络 ${net.name} 只有 1 个引脚，其余引脚会悬空；先补全连接再导出`);
      }
      const p = pts[0];
      const dir = p.dx >= 0 ? 1 : -1;
      nets.push({
        net: net.name,
        segments: [[[p.x, p.y], [snap(p.x + dir * STUB * 3), p.y]]],
      });
      continue;
    }

    if (pts.length === 2 && straightOk(pts[0], pts[1], allPins, bodies)) {
      nets.push({ net: net.name, segments: [[[pts[0].x, pts[0].y], [pts[1].x, pts[1].y]]] });
      continue;
    }

    const corridorY = baseY + corridorIdx++ * GRID * 2;

    // 同一根竖直干线的引脚分到一组（排针的多个脚会落在同一列）
    const groups = new Map<number, Array<{ p: PinPt; dir: number }>>();
    for (const p of pts) {
      const dir = p.dx < 0 ? -1 : 1;
      const key = p.x + dir * STUB;
      const list = groups.get(key) ?? [];
      list.push({ p, dir });
      groups.set(key, list);
    }

    const placedGroups: Array<{ x: number; list: Array<{ p: PinPt; dir: number }> }> = [];
    for (const [defaultX, list] of groups) {
      const topY = Math.min(...list.map((d) => d.p.y));
      const y0 = Math.min(topY, corridorY);
      const y1 = Math.max(topY, corridorY);
      const base = list[0].p.x;
      const dir = list[0].dir;
      let x: number | undefined;
      // 与别的网络的竖直干线（或别人家的引脚热端）撞上时，左右交替让格子。
      // 通道是有限的，让不动时必须报错，不能悄悄画一条重叠的线（那就是短路）。
      for (let k = 0; k < 120 && x === undefined; k++) {
        for (const sign of [dir, -dir]) {
          const cand = base + sign * (STUB + k * GRID);
          const clashLine = verticals.some(
            (v) => Math.abs(v.x - cand) < EPS && y0 < v.y1 - EPS && y1 > v.y0 + EPS,
          );
          const clashPin = allPins.some(
            (p) =>
              Math.abs(p.x - cand) < EPS &&
              p.y > y0 + EPS &&
              p.y < y1 - EPS &&
              pinOwner.get(`${p.ref}:${p.pin}`) !== net.name,
          );
          if (!clashLine && !clashPin) {
            x = cand;
            break;
          }
        }
      }
      if (x === undefined) {
        throw new Error(
          `网络 ${net.name} 在这一页找不到不冲突的竖直通道（${defaultX} 附近 120 格都被占用）；请拆页或减少这一页的器件`,
        );
      }
      verticals.push({ x, y0, y1 });
      placedGroups.push({ x, list });
    }

    const xs = [...new Set(placedGroups.map((g) => g.x))].sort((a, b) => a - b);
    const segments: Segment[] = [];
    if (xs.length > 1) segments.push([[xs[0], corridorY], [xs[xs.length - 1], corridorY]]);
    for (const g of placedGroups) {
      const topY = Math.min(...g.list.map((d) => d.p.y));
      segments.push([[g.x, topY], [g.x, corridorY]]);
      for (const d of g.list) segments.push([[d.p.x, d.p.y], [g.x, d.p.y]]);
    }

    nets.push({ net: net.name, segments: clean(segments) });
  }

  validate(nets, allPins, model);

  const used = new Set<string>();
  for (const net of model.nets) for (const n of net.nodes) used.add(`${n.ref}.${n.pin}`);
  const unusedPins: string[] = [];
  for (const part of parts) {
    for (const pin of part.pins) {
      const label = `${part.name}.${pin.number}`;
      if (!used.has(label)) unusedPins.push(label);
    }
  }

  return {
    page: { id: sheet.id, title, parts, placement, nets, unusedPins },
    coverage,
  };
}

/**
 * A4 版排版：功能块 2×2 / 3×2 网格，块内双列，块标题画在框下方。
 * 线只画「同块、同高、中间没有器件」的两脚网络，其余全部用网标连接 ——
 * 这是参考工程的做法，也是 A4 上唯一能同时保证密度和可读性的做法。
 */
function buildPageA4(sheet: SheetModel, title: string): BuiltPage {
  const model = sheet.model;
  const layout = layoutA4Sheet(sheet);

  const parts: EpruPart[] = [];
  const placement: DesignEpro2Page["placement"] = [];
  const coverage: DesignEpro2["coverage"] = [];

  for (const lc of layout.components) {
    const comp = lc.comp;
    const fp = footprintFor(comp.footprint, {
      pins: comp.part.pins.map((p) => p.num),
      sourceName: comp.part.footprintSource,
    });
    coverage.push({ ref: comp.ref, footprint: fp.name, source: fp.source });

    const pins = lc.geom.pins.map((pin) => {
      if (pin.dy !== 0) throw new Error(`${comp.ref} 的引脚 ${pin.num} 不是水平朝向，暂不支持竖放符号`);
      return {
        number: pin.num,
        name: pin.name,
        x: pin.x,
        y: pin.y,
        length: PIN_LEN,
        rotation: (pin.dx < 0 ? 0 : 180) as 0 | 180,
      };
    });

    parts.push({
      name: comp.ref,
      designator: comp.ref,
      value: comp.value || comp.part.value || comp.part.mpn,
      mpn: comp.part.mpn,
      supplier:
        comp.lcscVerified && comp.lcsc
          ? { lcsc: comp.lcsc, mpn: comp.part.mpn, footprint: comp.lcscFootprint, manufacturer: comp.lcscManufacturer }
          : undefined,
      footprintName: fp.name,
      pins,
      pads: fp.pads,
      body: [-lc.geom.w / 2, -lc.geom.h / 2, lc.geom.w / 2, lc.geom.h / 2],
    });
    placement.push({ name: comp.ref, x: lc.x, y: lc.y });
  }

  const pinPts = new Map<string, { ref: string; pin: string; x: number; y: number; dx: number; dy: number }>();
  for (const lc of layout.components) {
    for (const pin of lc.geom.pins) {
      pinPts.set(`${lc.ref}:${pin.num}`, {
        ref: lc.ref,
        pin: pin.num,
        x: lc.x + pin.x,
        y: lc.y + pin.y,
        dx: pin.dx,
        dy: pin.dy,
      });
    }
  }

  const blockOf = new Map(layout.components.map((c) => [c.ref, c.blockId]));
  const bodies = layout.components.map((c) => ({
    ref: c.ref,
    x0: c.x - c.w / 2,
    x1: c.x + c.w / 2,
    y0: c.y - c.h / 2,
    y1: c.y + c.h / 2,
  }));

  const nets: NetWire[] = [];
  const label = (name: string, p: { x: number; y: number; dx: number }) => {
    const dir = p.dx >= 0 ? 1 : -1;
    let endX = p.x + dir * GRID * 2;
    if (endX < 44 || endX > 1130) endX = p.x - dir * GRID * 2;
    nets.push({ net: name, segments: [[[p.x, p.y], [endX, p.y]]] });
  };

  for (const net of model.nets) {
    const pts = net.nodes
      .map((n) => pinPts.get(`${n.ref}:${n.pin}`))
      .filter((p): p is NonNullable<typeof p> => Boolean(p));
    if (!pts.length) continue;

    if (pts.length === 1) {
      if (net.local || net.sheets.length < 2) {
        throw new Error(`网络 ${net.name} 只有 1 个引脚，其余引脚会悬空；先补全连接再导出`);
      }
      label(net.name, pts[0]);
      continue;
    }

    if (pts.length === 2 && blockOf.get(pts[0].ref) === blockOf.get(pts[1].ref) && straightOkA4(pts[0], pts[1], bodies)) {
      nets.push({ net: net.name, segments: [[[pts[0].x, pts[0].y], [pts[1].x, pts[1].y]]] });
      continue;
    }

    for (const p of pts) label(net.name, p);
  }

  const used = new Set<string>();
  for (const net of model.nets) for (const n of net.nodes) used.add(`${n.ref}.${n.pin}`);
  const unusedPins: string[] = [];
  for (const part of parts) {
    for (const pin of part.pins) {
      const label = `${part.name}.${pin.number}`;
      if (!used.has(label)) unusedPins.push(label);
    }
  }

  return {
    page: {
      id: sheet.id,
      title,
      parts,
      placement,
      nets,
      blocks: layout.blocks.map((b) => ({ label: b.label, x0: b.x0, y0: b.y0, x1: b.x1, y1: b.y1 })),
      unusedPins,
    },
    coverage,
  };
}

/** 同块两脚、同高、中间没有别的器件本体时，直接拉一条水平线 */
function straightOkA4(
  a: { ref: string; x: number; y: number },
  b: { ref: string; x: number; y: number },
  bodies: Array<{ ref: string; x0: number; x1: number; y0: number; y1: number }>,
): boolean {
  if (Math.abs(a.y - b.y) > 0.5) return false;
  const lo = Math.min(a.x, b.x);
  const hi = Math.max(a.x, b.x);
  for (const body of bodies) {
    if (body.ref === a.ref || body.ref === b.ref) continue;
    if (a.y > body.y0 && a.y < body.y1 && hi > body.x0 && lo < body.x1) return false;
  }
  return true;
}

function clean(segments: Segment[]): Segment[] {
  return segments.filter(([a, b]) => a[0] !== b[0] || a[1] !== b[1]);
}

/** 两个引脚同高、中间没有别的引脚和器件本体时，直接拉一条水平线 */
function straightOk(
  a: PinPt,
  b: PinPt,
  pins: PinPt[],
  bodies: Array<{ ref: string; x0: number; x1: number; y0: number; y1: number }>,
): boolean {
  if (Math.abs(a.y - b.y) > EPS) return false;
  const lo = Math.min(a.x, b.x);
  const hi = Math.max(a.x, b.x);

  for (const p of pins) {
    if (p === a || p === b) continue;
    if (Math.abs(p.y - a.y) < EPS && p.x > lo - EPS && p.x < hi + EPS) return false;
  }
  for (const body of bodies) {
    if (body.ref === a.ref || body.ref === b.ref) continue;
    if (a.y > body.y0 && a.y < body.y1 && hi > body.x0 && lo < body.x1) return false;
  }
  return true;
}

/**
 * 自检：导线不能穿过别人的引脚热端，不同网络的线段也不能共线重叠 ——
 * 这两种情况在立创里分别等于「误连」和「短路」，必须在导出前拦住。
 * 多页时每页单独校验（页与页没有共享坐标）。
 */
function validate(nets: NetWire[], pins: PinPt[], model: DesignModel): void {
  const problems: string[] = [];
  const netOfPin = new Map<string, string>();
  for (const net of model.nets) for (const n of net.nodes) netOfPin.set(`${n.ref}:${n.pin}`, net.name);

  const segs: Array<{ net: string; a: Segment[0]; b: Segment[1] }> = [];
  for (const n of nets) for (const [a, b] of n.segments) segs.push({ net: n.net, a, b });

  for (const seg of segs) {
    for (const p of pins) {
      if (p.x < Math.min(seg.a[0], seg.b[0]) + EPS || p.x > Math.max(seg.a[0], seg.b[0]) - EPS) continue;
      if (p.y < Math.min(seg.a[1], seg.b[1]) + EPS || p.y > Math.max(seg.a[1], seg.b[1]) - EPS) continue;
      if ((p.x === seg.a[0] && p.y === seg.a[1]) || (p.x === seg.b[0] && p.y === seg.b[1])) continue;
      const owner = netOfPin.get(`${p.ref}:${p.pin}`);
      if (owner !== seg.net) problems.push(`导线 ${seg.net} 穿过了 ${p.ref}.${p.pin}（属于 ${owner ?? "?"}）`);
    }
  }

  for (let i = 0; i < segs.length; i++) {
    for (let j = i + 1; j < segs.length; j++) {
      const a = segs[i];
      const b = segs[j];
      if (a.net === b.net) continue;

      // 一条线的端点落在另一条线的中间 = T 形连接，两个网络被直接短在一起
      for (const [one, other] of [
        [a, b],
        [b, a],
      ] as const) {
        for (const pt of [one.a, one.b]) {
          if (insideStrict(pt, other.a, other.b)) {
            problems.push(`网络 ${one.net} 的导线端点 (${pt[0]},${pt[1]}) 落在 ${other.net} 的导线上`);
          }
        }
      }

      const aVert = Math.abs(a.a[0] - a.b[0]) < EPS;
      const bVert = Math.abs(b.a[0] - b.b[0]) < EPS;
      if (aVert && bVert && Math.abs(a.a[0] - b.a[0]) < EPS) {
        const lo = Math.max(Math.min(a.a[1], a.b[1]), Math.min(b.a[1], b.b[1]));
        const hi = Math.min(Math.max(a.a[1], a.b[1]), Math.max(b.a[1], b.b[1]));
        if (hi - lo > EPS) problems.push(`网络 ${a.net} 与 ${b.net} 的竖直导线在 x=${a.a[0]} 处重叠`);
      }
      const aHorz = Math.abs(a.a[1] - a.b[1]) < EPS;
      const bHorz = Math.abs(b.a[1] - b.b[1]) < EPS;
      if (aHorz && bHorz && Math.abs(a.a[1] - b.a[1]) < EPS) {
        const lo = Math.max(Math.min(a.a[0], a.b[0]), Math.min(b.a[0], b.b[0]));
        const hi = Math.min(Math.max(a.a[0], a.b[0]), Math.max(b.a[0], b.b[0]));
        if (hi - lo > EPS) problems.push(`网络 ${a.net} 与 ${b.net} 的水平导线在 y=${a.a[1]} 处重叠`);
      }
    }
  }

  if (problems.length) {
    throw new Error(`导线自检未通过：\n  - ${problems.slice(0, 8).join("\n  - ")}`);
  }
}

/** 点是否严格落在某条线段内部（含共线判断），端点不算 */
function insideStrict(p: [number, number], a: [number, number], b: [number, number]): boolean {
  const cross = (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]);
  const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
  if (len < EPS || Math.abs(cross) / len > EPS) return false;
  const dot = (p[0] - a[0]) * (b[0] - a[0]) + (p[1] - a[1]) * (b[1] - a[1]);
  const l2 = (b[0] - a[0]) ** 2 + (b[1] - a[1]) ** 2;
  return dot > EPS && dot < l2 - EPS;
}
