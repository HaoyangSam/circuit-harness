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

function padToKicad(pad: EpruPad): string {
  const at = `(at ${mm(pad.x)} ${mm(-pad.y)})`;
  const size = `(size ${mm(pad.w)} ${mm(pad.h)})`;
  const tht = Boolean(pad.hole) || pad.layerId === 12;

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

/** 单个封装 → .kicad_mod 文本（KiCad 8 起的 s-expression 格式，新版本可直接读） */
export function footprintToKicadMod(geom: FootprintGeom): string {
  if (!geom.pads.length) throw new Error(`封装 ${geom.name} 没有任何焊盘，无法生成 .kicad_mod`);
  for (const p of geom.pads) {
    if (!(p.w > 0) || !(p.h > 0)) throw new Error(`封装 ${geom.name} 的焊盘 ${p.number} 尺寸非法（${p.w}×${p.h} mil）`);
  }
  const pads = geom.pads.map(padToKicad).join("\n");

  // 封装外形：丝印框、装配框（F.Fab）、 courtyard（F.CrtYd）各自留不同余量。
  // KiCad 的 y 轴向下，所以这里统一用 -y 后的坐标算包围盒。
  const xs = geom.pads.flatMap((p) => [p.x - p.w / 2, p.x + p.w / 2]);
  const ys = geom.pads.flatMap((p) => [-p.y - p.h / 2, -p.y + p.h / 2]);
  const x0 = Math.min(...xs);
  const x1 = Math.max(...xs);
  const y0 = Math.min(...ys);
  const y1 = Math.max(...ys);
  const outline = [
    rect("F.SilkS", x0 - 0.15, y0 - 0.15, x1 + 0.15, y1 + 0.15, 0.12),
    rect("F.Fab", x0, y0, x1, y1, 0.1),
    rect("F.CrtYd", x0 - 0.25, y0 - 0.25, x1 + 0.25, y1 + 0.25, 0.05),
  ].join("\n");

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
