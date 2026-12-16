import { readFileSync } from "node:fs";
import { allParts } from "../src/library/parts.js";
import { footprintFor, isOfficialFootprint, sampledFootprints } from "../src/emit/footprints.js";
import { generatedFootprintName, footprintToKicadMod } from "../src/emit/kicad-fp.js";
import { buildDesign } from "../src/pipeline.js";

/**
 * 封装链路回归：
 *  1) 器件库里的封装能被解析成焊盘几何（手写核验表 / 样本几何）
 *  2) 解析出来的焊盘盖住器件所有引脚（否则 .epro2 和出板都会缺焊盘）
 *  3) 官方库没有的封装能生成合法 .kicad_mod
 *  4) examples 里的设计全部能走到 .epro2 导出
 */

let bad = 0;
const fail = (msg: string) => {
  bad++;
  console.log(`FAIL ${msg}`);
};
const pass = (msg: string) => console.log(`PASS ${msg}`);

const parts = allParts();
const resolved: Array<{ id: string; geom: ReturnType<typeof footprintFor> }> = [];
const unresolved: string[] = [];
const padMiss: string[] = [];

for (const p of parts) {
  let geom;
  try {
    geom = footprintFor(p.footprint, { pins: p.pins.map((x) => x.num), sourceName: p.footprintSource });
  } catch {
    unresolved.push(`${p.id} [${p.footprint || p.footprintSource || "无封装"}]`);
    continue;
  }
  resolved.push({ id: p.id, geom });
  const nums = new Set(geom.pads.map((pad) => pad.number));
  const missing = p.pins.map((x) => x.num).filter((n) => !nums.has(n));
  if (missing.length) padMiss.push(`${p.id} → ${geom.name} 缺焊盘 ${missing.join(",")}`);
}

const sampleCount = sampledFootprints().length;
console.log(
  `器件 ${parts.length}：可解析 ${resolved.length}，未收录 ${unresolved.length}；样本封装名 ${sampleCount}`,
);
if (resolved.length < 300) fail(`可解析封装少于 300（${resolved.length}），样本几何表可能没接进来`);
else pass(`封装解析覆盖 ${resolved.length}/${parts.length}`);

for (const m of padMiss.slice(0, 6)) fail(`焊盘不全：${m}`);
if (!padMiss.length) pass("所有可解析器件的引脚都有对应焊盘");

for (const u of unresolved.slice(0, 6)) console.log(`  · 未收录：${u}`);
if (unresolved.length > 80) fail(`未收录封装过多（${unresolved.length}），真实工程里的几何没有提取进来`);

// 生成的 .kicad_mod：文件名唯一、焊盘数与几何一致
const names = new Map<string, string>();
let modChecked = 0;
let silkCovered = 0;
let ringChecked = 0;
const ringBad: string[] = [];
for (const r of resolved) {
  const file = generatedFootprintName(r.geom.name);
  const prev = names.get(file);
  if (prev && prev !== r.geom.name) fail(`生成封装撞名：${prev} / ${r.geom.name} → ${file}`);
  names.set(file, r.geom.name);

  // 孔环比数：钻孔在任何一轴上都不能 ≥ 铜皮（否则孔环 0，DRC 报 annular_width，
  // 真下单也做不出来）。立创样本里外壳脚常画成孔比铜大，导出时必须撑开铜皮。
  for (const p of r.geom.pads) {
    if (!p.hole) continue;
    ringChecked++;
    if (p.hole.w >= p.w || p.hole.h >= p.h) {
      ringBad.push(`${r.geom.name} 焊盘 ${p.number}：铜皮 ${p.w}×${p.h} mil，钻孔 ${p.hole.w}×${p.hole.h} mil`);
    }
  }

  if (modChecked >= 40) continue;
  const mod = footprintToKicadMod(r.geom);
  const pads = (mod.match(/\(pad /g) ?? []).length;
  if (pads !== r.geom.pads.length) fail(`${r.geom.name} 生成的 .kicad_mod 焊盘数 ${pads} ≠ ${r.geom.pads.length}`);
  if (/NaN|undefined/.test(mod)) fail(`${r.geom.name} 生成的 .kicad_mod 含非法数值`);
  for (const layer of ["F.Fab", "F.CrtYd"]) {
    if (!new RegExp(`\\(fp_rect[^\\n]*\\(layer "${layer.replace(".", "\\.")}"\\)`).test(mod)) {
      fail(`${r.geom.name} 生成的 .kicad_mod 缺少 ${layer} 外框`);
    }
  }
  // 丝印不许压焊盘：这条以前没查，结果 USB-C 一个件在 DRC 里报了 44 条 silk_over_copper。
  // 这里从**生成的文本**里读坐标复核，不复用生成逻辑，免得自己验自己。
  const silk = [...mod.matchAll(/\(fp_line \(start ([-\d.]+) ([-\d.]+)\) \(end ([-\d.]+) ([-\d.]+)\).*?F\.SilkS/g)]
    .map((m) => ({ x0: Number(m[1]), y0: Number(m[2]), x1: Number(m[3]), y1: Number(m[4]) }));
  const padBoxes = [...mod.matchAll(/\(pad "[^"]*" \w+ \w+ \(at ([-\d.]+) ([-\d.]+)\) \(size ([\d.]+) ([\d.]+)\)/g)]
    .map((m) => {
      const [cx, cy, w, h] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
      const e = 0.1; // 阻焊外扩
      return { x0: cx - w / 2 - e, x1: cx + w / 2 + e, y0: cy - h / 2 - e, y1: cy + h / 2 + e };
    });
  for (const s of silk) {
    const band = {
      x0: Math.min(s.x0, s.x1) - 0.06,
      x1: Math.max(s.x0, s.x1) + 0.06,
      y0: Math.min(s.y0, s.y1) - 0.06,
      y1: Math.max(s.y0, s.y1) + 0.06,
    };
    for (const p of padBoxes) {
      if (p.x0 < band.x1 && p.x1 > band.x0 && p.y0 < band.y1 && p.y1 > band.y0) {
        fail(`${r.geom.name} 丝印压在焊盘上（silk ${s.x0},${s.y0}→${s.x1},${s.y1}）`);
        break;
      }
    }
  }
  if (silk.length) silkCovered++;
  modChecked++;
}
pass(`生成 .kicad_mod 抽查 ${modChecked} 个`);
if (silkCovered < modChecked * 0.7) {
  fail(`只有 ${silkCovered}/${modChecked} 个封装画出了丝印，丝印裁剪可能裁过头了`);
} else {
  pass(`丝印覆盖 ${silkCovered}/${modChecked} 个封装，且没有一条压焊盘`);
}

// 样本封装（从立创工程抄来的那批）单独全量查一次：它们的焊盘坐标是 mil、丝印留边是 mm，
// 混了单位会整体放大 1550 倍——生成的 kicad_mod 里丝印线跑到 ±15112 mm，KiCad 存盘截到
// ±2147 mm，顶层丝印 Gerber 里出现 ±2.1 米的线。丝印只能贴在封装自己身上：坐标必须落在
// 焊盘外接框外扩 3mm 以内。
{
  const bad: string[] = [];
  let n = 0;
  for (const name of sampledFootprints()) {
    let g: ReturnType<typeof footprintFor>;
    try {
      g = footprintFor(name);
    } catch {
      continue;
    }
    const mod = footprintToKicadMod(g);
    const mm = (mil: number) => mil * 0.0254;
    const xs = g.pads.flatMap((p) => [mm(p.x - p.w / 2), mm(p.x + p.w / 2)]);
    const ys = g.pads.flatMap((p) => [mm(-p.y - p.h / 2), mm(-p.y + p.h / 2)]);
    const lo = Math.min(...xs, ...ys) - 3;
    const hi = Math.max(...xs, ...ys) + 3;
    const coords = [...mod.matchAll(/\(fp_line \(start ([-\d.]+) ([-\d.]+)\) \(end ([-\d.]+) ([-\d.]+)\).*?F\.SilkS/g)].flatMap((m) =>
      [m[1], m[2], m[3], m[4]].map(Number),
    );
    if (coords.some((v) => v < lo || v > hi)) bad.push(`${name}（丝印坐标跑到 ${Math.max(...coords.map(Math.abs))} mm）`);
    n++;
  }
  if (bad.length) fail(`样本封装丝印坐标越界 ${bad.length} 个：${bad.slice(0, 3).join("；")}`);
  else pass(`样本封装全量（${n} 个）生成的丝印都在焊盘外接框 ±3mm 内`);
}

// 生成的文本层面也要复核：thru_hole 的 drill 必须真的小于 size
for (const r of resolved.slice(0, 40)) {
  const mod = footprintToKicadMod(r.geom);
  for (const m of mod.matchAll(/\(pad "([^"]*)" thru_hole [^\n]*?\(size ([\d.]+) ([\d.]+)\).*?\(drill (?:oval )?([\d.]+) ?([\d.]*)\)/g)) {
    const [, num, sw, sh, dw, dh] = m;
    const dx = Number(dw);
    const dy = dh ? Number(dh) : dx;
    if (dx >= Number(sw) || dy >= Number(sh)) {
      fail(`${r.geom.name} 焊盘 ${num} 导出的 drill(${dx}×${dy}) ≥ size(${sw}×${sh})`);
    }
  }
}

if (ringBad.length) {
  for (const m of ringBad.slice(0, 6)) fail(`孔环为 0：${m}`);
  fail(`共 ${ringBad.length} 个焊盘钻孔大于等于铜皮`);
} else {
  pass(`孔环检查 ${ringChecked} 个 PTH 焊盘：钻孔全部小于铜皮`);
}

// examples 全部能导出 .epro2（这是「真能导出」的底线）
const examples = ["stm32-min", "led-indicator", "usb-c-power", "usb-c-24p", "bus-i2c-spi", "templates-stm32", "reuse-led", "boards-two"];
for (const name of examples) {
  try {
    const spec = JSON.parse(readFileSync(`examples/${name}.json`, "utf8"));
    const built = buildDesign(spec, { repair: true });
    const n = built.model.components.length;
    const unofficial = built.model.components.filter((c) => !isOfficialFootprint(c.footprint));
    for (const c of built.model.components) {
      footprintFor(c.footprint, { pins: c.part.pins.map((p) => p.num), sourceName: c.part.footprintSource });
    }
    pass(`examples/${name}.json 可导出（${n} 个器件，其中 ${unofficial.length} 个非官方封装）`);
  } catch (e) {
    fail(`examples/${name}.json 导出失败：${e instanceof Error ? e.message : String(e)}`);
  }
}

console.log(bad === 0 ? "\n封装链路全部符合预期" : `\n${bad} 项不符合预期`);
process.exitCode = bad === 0 ? 0 : 1;
