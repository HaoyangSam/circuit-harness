/**
 * 器件库不变量检查
 *
 * 这个脚本不测「功能」，只测「数据本身有没有自相矛盾」。库是生成出来的
 * （`npm run import:parts`），一旦导入脚本或来源工程出问题，坏数据会静默
 * 流到每一块板子上，而且表现为「焊盘莫名其妙偏了」这种极难排查的现象。
 *
 * 硬性不变量（违反即 FAIL）：
 *   1. part.id 唯一；
 *   2. 同一个器件的引脚号唯一；
 *   3. lcsc 要么是 null（未核验），要么形如 C12345；
 *   4. lcscVerified 为 true 时不能没有 lcsc；
 *   5. 同名封装的多个几何变体，挑选结果与导入顺序无关（否则同一份设计
 *      在不同机器上会出不同的焊盘坐标，属于不可复现）。
 *
 * 软性提示（不 FAIL，但每次都会打印，供人工核对）：
 *   A. 同名封装存在多个几何版本 —— 打印差异，便于判断哪一版是错的；
 *   B. 焊盘包围盒中心离原点超过 5mil 的封装版本 —— 这类封装不能当作
 *      「原点=几何中心」直接贴板。
 */
import { allParts } from "../src/library/parts.js";
import { IMPORTED_FOOTPRINTS } from "../src/library/imported-footprints.js";
import { pickSampleVariant } from "../src/emit/footprints.js";
import type { EpruPad } from "../src/emit/epru.js";

const MIL_CENTER_TOL = 5;

let failed = 0;

function run(name: string, fn: () => string[]) {
  let problems: string[];
  try {
    problems = fn();
  } catch (e) {
    problems = [`抛出异常：${(e as Error).message}`];
  }
  const ok = problems.length === 0;
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : " -> " + problems.slice(0, 6).join("；")}`);
}

const parts = allParts();
console.log(`库内器件 ${parts.length} 个，封装几何 ${IMPORTED_FOOTPRINTS.length} 条\n`);

run("part.id 唯一", () => {
  const seen = new Map<string, number>();
  for (const p of parts) seen.set(p.id, (seen.get(p.id) ?? 0) + 1);
  return [...seen.entries()]
    .filter(([, n]) => n > 1)
    .map(([id, n]) => `${id} 出现 ${n} 次`);
});

run("同一器件的引脚号唯一", () => {
  const bad: string[] = [];
  for (const p of parts) {
    const seen = new Set<string>();
    for (const pin of p.pins) {
      if (seen.has(pin.num)) bad.push(`${p.id} 引脚 ${pin.num} 重复`);
      seen.add(pin.num);
    }
  }
  return bad;
});

run("lcsc 格式合法", () => {
  const bad: string[] = [];
  for (const p of parts) {
    if (p.lcsc === null) continue;
    if (typeof p.lcsc !== "string" || !/^C\d{4,}$/.test(p.lcsc)) {
      bad.push(`${p.id} 的 lcsc=${JSON.stringify(p.lcsc)} 不像立创编号`);
    }
  }
  return bad;
});

run("lcscVerified 不能空口无凭", () => {
  return parts
    .filter((p) => p.lcscVerified && !p.lcsc)
    .map((p) => `${p.id} 声称已核验但没有编号`);
});

/* ---------------- 变体挑选必须与顺序无关 ---------------- */

const variants = new Map<string, EpruPad[][]>();
for (const f of IMPORTED_FOOTPRINTS) {
  const list = variants.get(f.name) ?? [];
  list.push(f.pads);
  variants.set(f.name, list);
}

/** 固定种子的伪随机洗牌，避免每次跑用不同顺序导致偶发通过 */
function shuffled<T>(arr: T[], seed: number): T[] {
  const a = [...arr];
  let s = seed || 1;
  for (let i = a.length - 1; i > 0; i--) {
    s = (s * 1103515245 + 12345) & 0x7fffffff;
    const j = s % (i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

run("同名封装的变体挑选与导入顺序无关", () => {
  const bad: string[] = [];
  for (const [name, list] of variants) {
    if (list.length < 2) continue;
    const pinSets = [undefined, [...new Set(list[0].map((p) => p.number))].sort()];
    for (const pins of pinSets) {
      const baseline = JSON.stringify(pickSampleVariant(list, pins));
      for (const seed of [1, 7, 42, 1234]) {
        const got = JSON.stringify(pickSampleVariant(shuffled(list, seed), pins));
        if (got !== baseline) {
          bad.push(`${name} 在打乱顺序后挑出了不同的几何`);
          break;
        }
      }
    }
  }
  return bad;
});

/* ---------------- 软性提示 ---------------- */

function pinSet(pads: { number: string }[]): string {
  return [...new Set(pads.map((p) => p.number))].sort().join(",");
}
function bbox(pads: { x: number; y: number; w: number; h: number }[]) {
  const xs = pads.map((p) => p.x - p.w / 2);
  const xe = pads.map((p) => p.x + p.w / 2);
  const ys = pads.map((p) => p.y - p.h / 2);
  const ye = pads.map((p) => p.y + p.h / 2);
  return {
    cx: (Math.min(...xs) + Math.max(...xe)) / 2,
    cy: (Math.min(...ys) + Math.max(...ye)) / 2,
  };
}

const dupNames = [...variants.entries()].filter(([, list]) => list.length > 1);
let tieCount = 0;
const tieExamples: string[] = [];
for (const [name, list] of dupNames) {
  const byPins = new Map<string, EpruPad[][]>();
  for (const pads of list) {
    const key = pinSet(pads);
    const arr = byPins.get(key) ?? [];
    arr.push(pads);
    byPins.set(key, arr);
  }
  for (const [key, arr] of byPins) {
    if (arr.length < 2) continue;
    if (arr.every((p) => JSON.stringify(p) === JSON.stringify(arr[0]))) continue;
    tieCount++;
    if (tieExamples.length < 5) {
      const centers = arr.map((p) => {
        const { cx, cy } = bbox(p);
        return `(${cx.toFixed(0)},${cy.toFixed(0)})`;
      });
      tieExamples.push(`${name}（引脚 ${key}）${arr.length} 版，包围盒中心 ${centers.join(" / ")} mil`);
    }
  }
}

console.log("");
if (dupNames.length) console.log(`提示：同名封装多版本 ${dupNames.length} 组，按「引脚齐全 + 原点居中」确定性挑选`);
if (tieCount) {
  console.log(`提示：其中 ${tieCount} 组是「引脚相同、几何不同」——挑中的那版会决定成品尺寸：`);
  for (const s of tieExamples) console.log(`  - ${s}`);
}

const offCenter: string[] = [];
for (const f of IMPORTED_FOOTPRINTS) {
  if (!f.pads.length) continue;
  const { cx, cy } = bbox(f.pads);
  if (Math.abs(cx) > MIL_CENTER_TOL || Math.abs(cy) > MIL_CENTER_TOL) {
    offCenter.push(`${f.name} (${cx.toFixed(1)}, ${cy.toFixed(1)})`);
  }
}
console.log("");
if (offCenter.length) {
  console.log(`提示：${offCenter.length} 个封装版本的焊盘包围盒中心不在原点附近（>${MIL_CENTER_TOL}mil）：`);
  for (const s of offCenter.slice(0, 6)) console.log(`  - ${s}`);
  if (offCenter.length > 6) console.log(`  …… 还有 ${offCenter.length - 6} 个`);
  console.log("  这些不能当「原点=几何中心」直接用，挑变体时已按这条规则降权。");
} else {
  console.log("提示：所有封装版本的焊盘包围盒都大致以原点为中心");
}

console.log("");
if (failed === 0) console.log("器件库不变量全部成立");
else console.log(`${failed} 项不变量被违反`);
if (failed > 0) process.exitCode = 1;
