import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { EpruPad } from "./epru.js";
import type { FootprintGeom } from "./footprints.js";

/**
 * 把立创封装几何（mil）写成 KiCad 的 .kicad_mod，放进输出目录里的本地封装库。
 *
 * 为什么不直接依赖 KiCad 官方库：导入器件里有大量 LCSC 封装（QFN/SOP/FPC 座等）
 * 在官方库里没有同名封装，pcb_layout.py 会直接「封装未找到」。与其给每个封装
 * 手写一张映射表，不如用真实工程里的焊盘几何生成一个本地库，出板时优先加载它。
 *
 * 坐标：立创 y 轴向上，KiCad y 轴向下，写盘时取反。
 */

const MIL = 0.0254;
const EPS = 1e-6;

const mm = (mil: number): string => String(Math.round(mil * MIL * 1000) / 1000);

function hash6(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193) >>> 0;
  return h.toString(16).padStart(8, "0").slice(0, 6);
}

/**
 * 封装名 → .kicad_mod 文件名。
 * 只做「够用」的清洗：立创名里常有逗号、括号、中文，KiCad 认不了；
 * 末尾带名字哈希，保证清洗后撞名的两个封装不会互相覆盖。
 */
export function generatedFootprintName(name: string): string {
  const base = name
    .replace(/[^A-Za-z0-9_.+-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 48);
  return `${base || "FP"}_${hash6(name)}`;
}

function drillOf(pad: EpruPad): string {
  if (!pad.hole) return "";
  const { w, h } = pad.hole;
  return Math.abs(w - h) < EPS ? `(drill ${mm(w)})` : `(drill oval ${mm(w)} ${mm(h)})`;
}

/**
 * PTH 焊盘最小孔环兜底。
 *
 * 正常路径上 `footprintFor()` 已经用 legalPads() 把铜皮撑开过了；
 * 这里再算一遍是防止有人拿原始 EpruPad 直接来生成封装，
 * 或者以后绕过 footprintFor 加新几何源。幂等，多算一次没有副作用。
 */
const MIN_ANNULAR_MIL = 0.15 / MIL; // 0.15mm 换算成 mil

function withAnnularRing(w: number, h: number, hole: { w: number; h: number }): { w: number; h: number } {
  return {
    w: Math.max(w, hole.w + 2 * MIN_ANNULAR_MIL),
    h: Math.max(h, hole.h + 2 * MIN_ANNULAR_MIL),
  };
}

function padToKicad(pad: EpruPad): string {
  const at = `(at ${mm(pad.x)} ${mm(-pad.y)})`;
  const tht = Boolean(pad.hole) || pad.layerId === 12;
  const sizeOf = pad.hole ? withAnnularRing(pad.w, pad.h, pad.hole) : { w: pad.w, h: pad.h };
  const size = `(size ${mm(sizeOf.w)} ${mm(sizeOf.h)})`;

  let shape: string;
  if (pad.shape === "RECT") shape = "rect";
  else if (pad.shape === "ELLIPSE") shape = Math.abs(pad.w - pad.h) < EPS ? "circle" : "oval";
  else shape = "oval";

  if (tht) {
    return `  (pad ${JSON.stringify(pad.number)} thru_hole ${shape} ${at} ${size} ${drillOf(pad)} (layers "*.Cu" "*.Mask"))`;
  }
  const bottom = pad.layerId === 2;
  const layers = bottom ? `"B.Cu" "B.Paste" "B.Mask"` : `"F.Cu" "F.Paste" "F.Mask"`;
  return `  (pad ${JSON.stringify(pad.number)} smd ${shape} ${at} ${size} (layers ${layers}))`;
}

function rect(layer: string, x0: number, y0: number, x1: number, y1: number, width: number): string {
  return `  (fp_rect (start ${mm(x0)} ${mm(y0)}) (end ${mm(x1)} ${mm(y1)}) (stroke (width ${width}) (type solid)) (fill none) (layer "${layer}"))`;
}

/** 丝印线宽（mm）与阻焊外扩（mm）：DRC 的 silk_over_copper 就是拿这两个数比出来的 */
const SILK_WIDTH_MM = 0.12;
const MASK_EXPANSION_MM = 0.1;
const SILK_TO_MASK_MM = 0.05;

export interface SilkLine {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/**
 * 生成封装的丝印线（mm，y 已翻成 KiCad 方向）。
 *
 * 踩过的坑：以前固定画一整圈在焊盘包围盒外 0.15mm，线宽 0.12 → 丝印内沿离焊盘
 * 只有 0.09mm，比阻焊外扩（0.1mm）还小。DRC 于是报一屏 `silk_over_copper`
 * （USB-C 一个件就 44 条），真警告全被淹了，印出来也是白线糊在焊盘上。
 *
 * 现在按边分开算：每条边从 0.2mm 起逐档往外试，压到焊盘就换下一档，
 * 全都不行这条边就不画（0402 这种小件只有上下两条，正是官方库的样子）。
 * 宁可少画一条，也不画一条压在焊盘上的。
 */
export function silkLines(geom: FootprintGeom): SilkLine[] {
  if (!geom.pads.length) return [];
  // 注意单位：geom.pads 是 mil，后面留边量（0.2、0.05…）是 mm。
  // 以前这里写的是 /MIL，两头一起放大 39.37 倍，比较时看着还"自洽"，
  // 写进 kicad_mod 就成了 ±15112 mm 的丝印线（KiCad 存盘时被截到 ±2147 mm），
  // 顶层丝印 Gerber 跑到 ±2.1 米。必须 *MIL 换成 mm。
  const xs = geom.pads.flatMap((p) => [p.x - p.w / 2, p.x + p.w / 2]).map((v) => v * MIL);
  const ys = geom.pads.flatMap((p) => [-p.y - p.h / 2, -p.y + p.h / 2]).map((v) => v * MIL);
  const x0 = Math.min(...xs);
  const x1 = Math.max(...xs);
  const y0 = Math.min(...ys);
  const y1 = Math.max(...ys);

  const pads = geom.pads.map((p) => ({
    x0: (p.x - p.w / 2) * MIL - MASK_EXPANSION_MM,
    x1: (p.x + p.w / 2) * MIL + MASK_EXPANSION_MM,
    y0: (-p.y - p.h / 2) * MIL - MASK_EXPANSION_MM,
    y1: (-p.y + p.h / 2) * MIL + MASK_EXPANSION_MM,
  }));
  const half = SILK_WIDTH_MM / 2 + SILK_TO_MASK_MM;

  const sides = ["top", "bottom", "left", "right"] as const;
  const out: SilkLine[] = [];
  for (const side of sides) {
    for (const marginMm of [0.2, 0.3, 0.4, 0.5]) {
      const m = marginMm;
      const band =
        side === "top"
          ? { x0: x0 - m, x1: x1 + m, y0: y0 - m - half, y1: y0 - m + half }
          : side === "bottom"
            ? { x0: x0 - m, x1: x1 + m, y0: y1 + m - half, y1: y1 + m + half }
            : side === "left"
              ? { x0: x0 - m - half, x1: x0 - m + half, y0: y0 - m, y1: y1 + m }
              : { x0: x1 + m - half, x1: x1 + m + half, y0: y0 - m, y1: y1 + m };
      const clash = pads.some(
        (p) => p.x0 < band.x1 && p.x1 > band.x0 && p.y0 < band.y1 && p.y1 > band.y0,
      );
      if (clash) continue;
      out.push(
        side === "top"
          ? { x0: x0 - m, y0: y0 - m, x1: x1 + m, y1: y0 - m }
          : side === "bottom"
            ? { x0: x0 - m, y0: y1 + m, x1: x1 + m, y1: y1 + m }
            : side === "left"
              ? { x0: x0 - m, y0: y0 - m, x1: x0 - m, y1: y1 + m }
              : { x0: x1 + m, y0: y0 - m, x1: x1 + m, y1: y1 + m },
      );
      break;
    }
  }
  return out;
}

const fmtMm = (v: number): string => String(Math.round(v * 1000) / 1000);

function silkToKicad(lines: SilkLine[]): string {
  return lines
    .map(
      (l) =>
        `  (fp_line (start ${fmtMm(l.x0)} ${fmtMm(l.y0)}) (end ${fmtMm(l.x1)} ${fmtMm(l.y1)}) ` +
        `(stroke (width ${SILK_WIDTH_MM}) (type solid)) (layer "F.SilkS"))`,
    )
    .join("\n");
}

/** 单个封装 → .kicad_mod 文本（KiCad 8 起的 s-expression 格式，新版本可直接读） */
export function footprintToKicadMod(geom: FootprintGeom): string {
  if (!geom.pads.length) throw new Error(`封装 ${geom.name} 没有任何焊盘，无法生成 .kicad_mod`);
  for (const p of geom.pads) {
    if (!(p.w > 0) || !(p.h > 0)) throw new Error(`封装 ${geom.name} 的焊盘 ${p.number} 尺寸非法（${p.w}×${p.h} mil）`);
  }
  const pads = geom.pads.map(padToKicad).join("\n");

  // 封装外形：丝印（按边裁剪，见 silkLines）、装配框（F.Fab）、courtyard（F.CrtYd）。
  // KiCad 的 y 轴向下，所以这里统一用 -y 后的坐标算包围盒。
  const xs = geom.pads.flatMap((p) => [p.x - p.w / 2, p.x + p.w / 2]);
  const ys = geom.pads.flatMap((p) => [-p.y - p.h / 2, -p.y + p.h / 2]);
  const x0 = Math.min(...xs);
  const x1 = Math.max(...xs);
  const y0 = Math.min(...ys);
  const y1 = Math.max(...ys);

  const silk = silkToKicad(silkLines(geom));
  const outline = [
    silk,
    rect("F.Fab", x0, y0, x1, y1, 0.1),
    rect("F.CrtYd", x0 - 0.25, y0 - 0.25, x1 + 0.25, y1 + 0.25, 0.05),
  ]
    .filter(Boolean)
    .join("\n");

  return [
    `(footprint ${JSON.stringify(geom.name)}`,
    "  (version 20240108)",
    '  (generator "circuit-harness")',
    '  (layer "F.Cu")',
    '  (fp_text reference "REF**" (at 0 0) (layer "F.SilkS") (effects (font (size 1 1) (thickness 0.15))))',
    '  (fp_text value "VAL" (at 0 0) (layer "F.Fab") (effects (font (size 1 1) (thickness 0.15))))',
    outline,
    pads,
    ")",
    "",
  ].join("\n");
}

/**
 * 把需要的封装写进 `<outDir>/gen.pretty/`，返回 KiCad 侧的库映射
 * （lib 名 → 目录），供 pcb_layout.py 按 `gen:<文件名>` 加载。
 */
export function writeGeneratedFootprints(outDir: string, geoms: FootprintGeom[]): Record<string, string> {
  const libDir = join(outDir, "gen.pretty");
  mkdirSync(libDir, { recursive: true });
  const seen = new Set<string>();
  for (const geom of geoms) {
    const file = generatedFootprintName(geom.name);
    if (seen.has(file)) continue;
    seen.add(file);
    writeFileSync(join(libDir, `${file}.kicad_mod`), footprintToKicadMod(geom), "utf8");
  }
  return { gen: libDir };
}
