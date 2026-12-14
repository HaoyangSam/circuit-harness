import type { PinType } from "../ir/schema.js";
import type { PartDef, PartKind } from "./parts.js";

export const GRID = 20;
export const PIN_LEN = 20;
export const MIN_BODY_W = 160;

export type PinSide = "left" | "right" | "top" | "bottom";

export interface PinGeom {
  num: string;
  name: string;
  type: PinType;
  side: PinSide;
  /** 连接点（引脚外端），相对符号中心 */
  x: number;
  y: number;
  /** 指向元件外的单位向量 */
  dx: number;
  dy: number;
}

export interface SymbolGeom {
  kind: PartKind;
  /** 本体尺寸 */
  w: number;
  h: number;
  pins: PinGeom[];
  /** 含引脚的总包围盒 */
  bbox: { w: number; h: number };
}

const TWO_PIN_SIZE: Record<string, { w: number; h: number }> = {
  resistor: { w: 80, h: 20 },
  capacitor: { w: 40, h: 24 },
  inductor: { w: 80, h: 20 },
  diode: { w: 40, h: 24 },
  led: { w: 40, h: 24 },
};

/** 引脚纵向坐标必须落在 20px(=1.27mm) 栅格上，否则 KiCad ERC 会报 off_grid */
function verticalYs(count: number, pitch = GRID): number[] {
  const span = (count - 1) * pitch;
  let base = -span / 2;
  if (count % 2 === 0) base += pitch / 2;
  return Array.from({ length: count }, (_, i) => base + i * pitch);
}

export interface SymbolOptions {
  /** 引脚间距；原理图密集排版时可用 10（0.635mm）把大 IC 压矮 */
  pinPitch?: number;
  /** 本体最小宽度 */
  minBodyW?: number;
}

export function buildSymbol(part: PartDef, opts: SymbolOptions = {}): SymbolGeom {
  const kind = part.kind;
  const pitch = opts.pinPitch ?? GRID;
  const minBodyW = opts.minBodyW ?? MIN_BODY_W;

  if (TWO_PIN_SIZE[kind] && part.pins.length === 2) {
    const { w, h } = TWO_PIN_SIZE[kind];
    const [p1, p2] = part.pins;
    const pins: PinGeom[] = [
      { ...p1, side: "left", x: -w / 2 - PIN_LEN, y: 0, dx: -1, dy: 0 },
      { ...p2, side: "right", x: w / 2 + PIN_LEN, y: 0, dx: 1, dy: 0 },
    ];
    return { kind, w, h, pins, bbox: { w: w + PIN_LEN * 2, h } };
  }

  if (kind === "connector") {
    const n = part.pins.length;
    const h = n * pitch + pitch;
    const w = 120;
    const ys = verticalYs(n, pitch);
    const pins: PinGeom[] = part.pins.map((p, i) => ({
      ...p,
      side: "left" as PinSide,
      x: -w / 2 - PIN_LEN,
      y: ys[i],
      dx: -1,
      dy: 0,
    }));
    return { kind, w, h, pins, bbox: { w: w + PIN_LEN * 2, h: h + 20 } };
  }

  // ic / regulator / crystal(4pin) 走「矩形本体 + 左右出脚」
  const n = part.pins.length;
  const leftCount = Math.ceil(n / 2);
  const rightCount = n - leftCount;
  const rows = Math.max(leftCount, rightCount);
  const h = Math.max(part.kind === "crystal" ? 80 : 60, rows * pitch + pitch);
  const longest = Math.max(...part.pins.map((p) => p.name.length), 3);
  const w = Math.max(minBodyW, longest * 7 + 60);

  const leftYs = verticalYs(leftCount, pitch);
  const rightYs = verticalYs(rightCount, pitch);
  const pins: PinGeom[] = [];
  part.pins.forEach((p, i) => {
    if (i < leftCount) {
      pins.push({ ...p, side: "left", x: -w / 2 - PIN_LEN, y: leftYs[i], dx: -1, dy: 0 });
    } else {
      pins.push({ ...p, side: "right", x: w / 2 + PIN_LEN, y: rightYs[i - leftCount], dx: 1, dy: 0 });
    }
  });
  return { kind, w, h, pins, bbox: { w: w + PIN_LEN * 2, h: h + 20 } };
}
