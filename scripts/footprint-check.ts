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
for (const r of resolved) {
  const file = generatedFootprintName(r.geom.name);
  const prev = names.get(file);
  if (prev && prev !== r.geom.name) fail(`生成封装撞名：${prev} / ${r.geom.name} → ${file}`);
  names.set(file, r.geom.name);
  if (modChecked >= 40) continue;
  const mod = footprintToKicadMod(r.geom);
  const pads = (mod.match(/\(pad /g) ?? []).length;
  if (pads !== r.geom.pads.length) fail(`${r.geom.name} 生成的 .kicad_mod 焊盘数 ${pads} ≠ ${r.geom.pads.length}`);
  if (/NaN|undefined/.test(mod)) fail(`${r.geom.name} 生成的 .kicad_mod 含非法数值`);
  for (const layer of ["F.SilkS", "F.Fab", "F.CrtYd"]) {
    if (!new RegExp(`\\(fp_rect[^\\n]*\\(layer "${layer.replace(".", "\\.")}"\\)`).test(mod)) {
      fail(`${r.geom.name} 生成的 .kicad_mod 缺少 ${layer} 外框`);
    }
  }
  modChecked++;
}
pass(`生成 .kicad_mod 抽查 ${modChecked} 个`);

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
