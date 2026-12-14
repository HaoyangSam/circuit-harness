import { readFileSync } from "node:fs";
import { buildDesign } from "../src/pipeline.js";
import { buildDesignEpro2 } from "../src/emit/epro2-design.js";
import { checkEpru, parseEpru, writeEpro2, type EpruPart, type Epro2Page } from "../src/emit/epru.js";

/**
 * .epro2 多页回归：
 * - 两个 sheet 必须出两个 SCH_PAGE，页名、页序、器件归属正确；
 * - 跨页同名网络在每一页都保留同一个 NET 名称（立创工程级全局网）；
 * - 每页只有一个引脚的跨页网络要拉网标短线，不能报悬空；
 * - 位号跨页重复、页数丢失必须被自检拦住。
 */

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
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : " -> " + problems.join("；")}`);
}

function buildFrom(file: string) {
  return buildDesign(JSON.parse(readFileSync(file, "utf8")), { repair: false });
}

/** 设计里所有网络节点都必须落在导线端点上；没进网络的引脚才算本来就没接 */
function requiredOf(model: ReturnType<typeof buildFrom>["model"]) {
  return new Set(model.nets.flatMap((n) => n.nodes.map((nd) => `${nd.ref}.${nd.pin}`)));
}

interface PageInfo {
  title: string;
  zIndex: number;
  refs: string[];
  nets: string[];
  wires: number;
}

function pagesOf(text: string): PageInfo[] {
  return parseEpru(text)
    .filter((d) => d.docType === "SCH_PAGE")
    .map((p) => {
      const meta = (p.records.find((r) => r.type === "META")?.payload ?? {}) as any;
      const refs = p.records
        .filter((r) => r.type === "COMPONENT")
        .map(
          (c) =>
            p.records.find(
              (r) => r.type === "ATTR" && r.payload?.parentId === c.id && r.payload.key === "Designator",
            )?.payload.value as string,
        );
      const nets = [
        ...new Set(
          p.records
            .filter((r) => r.type === "ATTR" && r.payload?.key === "NET")
            .map((r) => r.payload.value as string),
        ),
      ];
      return {
        title: meta.title,
        zIndex: meta.zIndex,
        refs: refs.filter(Boolean),
        nets,
        wires: p.records.filter((r) => r.type === "WIRE").length,
      };
    })
    .sort((a, b) => a.zIndex - b.zIndex);
}

run("two-sheet：两页、器件不串页、3V3/GND 跨页同名", () => {
  const built = buildFrom("examples/real/two-sheet.json");
  const d = buildDesignEpro2(built.model);
  const out = writeEpro2("out/_check-multipage/regression-two-sheet", { title: "two-sheet", pages: d.pages });
  const problems: string[] = [];

  if (d.pages.length !== 2) problems.push(`build 出 ${d.pages.length} 页`);
  const pages = pagesOf(out.text);
  if (pages.length !== 2) problems.push(`epru 里 ${pages.length} 页`);
  if (pages[0]?.title !== "5V 输入与 3.3V 稳压") problems.push(`第 1 页页名是 ${pages[0]?.title}`);
  if (pages[1]?.title !== "STM32F103 最小系统与 I2C 接口") problems.push(`第 2 页页名是 ${pages[1]?.title}`);
  if (pages[0]?.zIndex !== 1 || pages[1]?.zIndex !== 2) problems.push("页序 zIndex 不是 1/2");

  const page1 = new Set(pages[0]?.refs);
  const page2 = new Set(pages[1]?.refs);
  for (const ref of ["J1", "U2", "C1", "C2"]) if (!page1.has(ref)) problems.push(`电源页缺 ${ref}`);
  for (const ref of ["U1", "Y1", "J2", "J3"]) if (!page2.has(ref)) problems.push(`主控页缺 ${ref}`);
  for (const ref of page1) if (page2.has(ref)) problems.push(`${ref} 同时出现在两页`);

  for (const p of pages) {
    for (const net of ["3V3", "GND"]) if (!p.nets.includes(net)) problems.push(`页 ${p.title} 缺跨页网络 ${net}`);
  }

  const check = checkEpru(out.text, { expectedPages: 2, required: requiredOf(built.model) });
  if (!check.ok) problems.push(...check.problems);
  if (check.stats.pages !== 2) problems.push(`自检统计页数 ${check.stats.pages}`);
  return problems;
});

run("单页剩一个引脚的跨页网络：每页拉网标短线", () => {
  const built = buildFrom("examples/epro2-multipage.json");
  const d = buildDesignEpro2(built.model);
  const out = writeEpro2("out/_check-multipage/regression-stub", { title: "stub", pages: d.pages });
  const pages = pagesOf(out.text);
  const problems: string[] = [];

  if (pages.length !== 2) problems.push(`页数 ${pages.length}`);
  for (const p of pages) {
    if (!p.nets.includes("SIG")) problems.push(`页 ${p.title} 缺 SIG`);
    const sigWires = p.wires; // 每条网络在每个引脚处拉一段网标短线
    if (sigWires < 3) problems.push(`页 ${p.title} 只有 ${sigWires} 条导线，至少要有 5V/GND/SIG 三条`);
  }
  const check = checkEpru(out.text, { expectedPages: 2, required: requiredOf(built.model) });
  if (!check.ok) problems.push(...check.problems);
  if (check.unconnected.length) problems.push(`有 ${check.unconnected.length} 个引脚被当成悬空`);
  return problems;
});

run("单页设计仍是一页，页名 P1", () => {
  const built = buildFrom("examples/stm32-min.json");
  const d = buildDesignEpro2(built.model);
  const out = writeEpro2("out/_check-multipage/regression-single", { title: "single", pages: d.pages });
  const pages = pagesOf(out.text);
  const problems: string[] = [];
  if (pages.length !== 1) problems.push(`页数 ${pages.length}`);
  if (pages[0]?.title !== "P1") problems.push(`页名 ${pages[0]?.title}`);
  const check = checkEpru(out.text, { expectedPages: 1, required: requiredOf(built.model) });
  if (!check.ok) problems.push(...check.problems);
  return problems;
});

run("四脚轻触开关：封装焊盘号必须能对上符号引脚", () => {
  const built = buildFrom("examples/templates-stm32.json");
  const d = buildDesignEpro2(built.model);
  const problems: string[] = [];
  let found = false;
  for (const page of d.pages) {
    for (const part of page.parts) {
      if (!part.name.startsWith("SW")) continue;
      found = true;
      const pinNums = new Set(part.pins.map((p) => p.number));
      for (const pad of part.pads) {
        if (!pinNums.has(pad.number)) {
          problems.push(`${part.name} 焊盘 ${pad.number} 没有对应引脚（符号脚：${[...pinNums].join("/")}）`);
        }
      }
    }
  }
  if (!found) problems.push("templates-stm32 里没有找到 SW 器件，用例失去意义");
  return problems;
});

run("PCB 层栈：顶/底层、丝印、阻焊、锡膏、装配、外形、焊接悬空", () => {
  const built = buildFrom("examples/stm32-min.json");
  const d = buildDesignEpro2(built.model);
  const out = writeEpro2("out/_check-multipage/regression-pcb-layers", { title: "pcb-layers", pages: d.pages });
  const docs = parseEpru(out.text);
  const problems: string[] = [];
  const pcb = docs.find((x) => x.docType === "PCB");
  if (!pcb) return ["没有生成 PCB 文档"];
  const layers = pcb.records.filter((r) => r.type === "LAYER");
  if (layers.length !== 60) problems.push(`PCB 层数 ${layers.length}，期望 60`);
  const names = new Set(layers.map((r) => r.payload?.layerName));
  for (const name of [
    "Top Layer",
    "Bottom Layer",
    "Top Silkscreen Layer",
    "Bottom Silkscreen Layer",
    "Top Solder Mask Layer",
    "Bottom Solder Mask Layer",
    "Top Paste Mask Layer",
    "Bottom Paste Mask Layer",
    "Top Assembly Layer",
    "Bottom Assembly Layer",
    "Board Outline Layer",
    "Component Shape Layer",
    "Component Marking Layer",
    "Pin Soldering Layer",
    "Pin Floating Layer",
    "Hole Layer",
    "Ratline Layer",
  ]) {
    if (!names.has(name)) problems.push(`缺层 ${name}`);
  }
  return problems;
});

run("负例：位号跨页重复被拦住", () => {
  const built = buildFrom("examples/epro2-multipage.json");
  const d = buildDesignEpro2(built.model);
  const parts = d.pages[0].parts;
  const page2: Epro2Page = {
    title: "重复页",
    parts,
    placement: d.pages[0].placement.map((p) => ({ ...p, y: p.y - 400 })),
    nets: [],
    unusedPins: parts.flatMap((p: EpruPart) => p.pins.map((pin) => `${p.name}.${pin.number}`)),
  };
  const out = writeEpro2("out/_check-multipage/regression-dup", {
    title: "dup",
    pages: [d.pages[0], page2],
  });
  const check = checkEpru(out.text, { expectedPages: 2 });
  if (check.ok) return ["重复位号没有被发现"];
  if (!check.problems.some((p) => p.includes("同时出现在页"))) return [`报错不是位号重复：${check.problems[0]}`];
  return [];
});

run("负例：页数丢失被 expectedPages 拦住", () => {
  const built = buildFrom("examples/real/two-sheet.json");
  const d = buildDesignEpro2(built.model);
  const out = writeEpro2("out/_check-multipage/regression-pages", { title: "pages", pages: d.pages });
  const check = checkEpru(out.text, { expectedPages: 3 });
  if (check.ok) return ["期望 3 页但自检通过"];
  if (!check.problems.some((p) => p.includes("页数不符"))) return [`报错不是页数不符：${check.problems[0]}`];
  return [];
});

console.log(failed === 0 ? "\n多页 .epro2 全部符合预期" : `\n${failed} 个多页用例不符合预期`);
process.exitCode = failed === 0 ? 0 : 1;
