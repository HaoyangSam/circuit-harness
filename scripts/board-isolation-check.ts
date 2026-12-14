import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildDesign } from "../src/pipeline.js";
import { resolveDesign, modelForBoard } from "../src/model.js";
import { buildDesignEpro2 } from "../src/emit/epro2-design.js";
import { writeEpro2 } from "../src/emit/epru.js";
import { buildPcbSpec } from "../src/emit/pcb.js";

/**
 * 多板隔离回归：
 * - 自动修复只改目标板（缺去耦 / 缺上拉不会塞进第一块板）；
 * - 总线展开只补在 bus.sheet 所属板；
 * - 同名网络不跨板合并，也不跨板误判（ERC030 之类）；
 * - .epro2 / PCB 规格按板拆分。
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

/** 两块板：A 板有去耦；B 板 5V 上只有一个电源脚且没有去耦，修复必须落在 B 板 */
const decouplingSpec = {
  meta: { name: "多板去耦隔离", rev: 1, targets: ["kicad"] },
  requirements: { title: "去耦隔离", summary: "两块板各自一套 5V/GND", vin: 5, rails: [{ name: "5V", voltage: 5 }] },
  boards: [
    {
      id: "a",
      name: "板 A",
      sheets: [
        {
          id: "a1",
          name: "A 页",
          components: [
            { ref: "U1", part: "AMS1117-3.3" },
            { ref: "C1", part: "C-0402-100N" },
            { ref: "J1", part: "HDR-1X02" },
          ],
          nets: [
            { name: "5V", class: "power", voltage: 5, nodes: [{ ref: "U1", pin: "3" }, { ref: "C1", pin: "1" }] },
            {
              name: "GND",
              class: "ground",
              nodes: [{ ref: "U1", pin: "1" }, { ref: "C1", pin: "2" }, { ref: "J1", pin: "2" }],
            },
            { name: "3V3", class: "power", voltage: 3.3, nodes: [{ ref: "U1", pin: "2" }, { ref: "J1", pin: "1" }] },
          ],
        },
      ],
    },
    {
      id: "b",
      name: "板 B",
      sheets: [
        {
          id: "b1",
          name: "B 页",
          components: [{ ref: "U2", part: "AMS1117-3.3" }, { ref: "J2", part: "HDR-1X02" }],
          nets: [
            { name: "5V", class: "power", voltage: 5, nodes: [{ ref: "U2", pin: "3" }] },
            { name: "GND", class: "ground", nodes: [{ ref: "U2", pin: "1" }, { ref: "J2", pin: "2" }] },
            { name: "3V3", class: "power", voltage: 3.3, nodes: [{ ref: "U2", pin: "2" }, { ref: "J2", pin: "1" }] },
          ],
        },
      ],
    },
  ],
};

run("缺去耦只在目标板补", () => {
  const result = buildDesign(decouplingSpec, { repair: true });
  const model = resolveDesign(result.design);
  const problems: string[] = [];
  if (!result.repairs.some((r) => r.code === "ERC010" || r.code === "ERC029")) {
    problems.push("没有产生去耦修复动作");
  }
  const capsA = model.components.filter((c) => c.board === "a" && c.part.kind === "capacitor");
  const capsB = model.components.filter((c) => c.board === "b" && c.part.kind === "capacitor");
  if (capsA.length !== 1) problems.push(`A 板电容 ${capsA.map((c) => c.ref).join("/") || "0"}，期望只有 C1`);
  if (capsB.length === 0) problems.push("B 板没有补去耦电容");
  if (capsB.some((c) => c.sheet !== "b1")) problems.push("补的电容没有落在 B 板的页上");
  return problems;
});

/** 两块板同名 SDA/SCL/3V3：B 板自己的上拉不应让 A 板跳过补上拉 */
const busSpec = {
  meta: { name: "多板总线隔离", rev: 1, targets: ["kicad"] },
  requirements: { title: "总线隔离", summary: "两块板各自一套 I2C 线", vin: 3.3, rails: [{ name: "3V3", voltage: 3.3 }] },
  boards: [
    {
      id: "a",
      name: "板 A",
      sheets: [
        {
          id: "a1",
          name: "A 页",
          components: [{ ref: "J1", part: "HDR-1X04" }],
          nets: [
            { name: "3V3", class: "power", voltage: 3.3, nodes: [{ ref: "J1", pin: "1" }] },
            { name: "GND", class: "ground", nodes: [{ ref: "J1", pin: "4" }] },
            { name: "SDA", class: "signal", nodes: [{ ref: "J1", pin: "2" }] },
            { name: "SCL", class: "signal", nodes: [{ ref: "J1", pin: "3" }] },
          ],
        },
      ],
    },
    {
      id: "b",
      name: "板 B",
      sheets: [
        {
          id: "b1",
          name: "B 页",
          components: [{ ref: "J2", part: "HDR-1X04" }, { ref: "R9", part: "R-0402-4K7", value: "4.7k" }],
          nets: [
            { name: "3V3", class: "power", voltage: 3.3, nodes: [{ ref: "J2", pin: "1" }, { ref: "R9", pin: "1" }] },
            { name: "GND", class: "ground", nodes: [{ ref: "J2", pin: "4" }] },
            { name: "SDA", class: "signal", nodes: [{ ref: "J2", pin: "2" }, { ref: "R9", pin: "2" }] },
            { name: "SCL", class: "signal", nodes: [{ ref: "J2", pin: "3" }] },
          ],
        },
      ],
    },
  ],
  buses: [{ type: "i2c", id: "i2c-a", sheet: "a1", rail: "3V3", members: [{ ref: "J1" }] }],
};

run("总线只补在声明的板", () => {
  const result = buildDesign(busSpec, { repair: false });
  const model = resolveDesign(result.design);
  const problems: string[] = [];
  const resA = model.components.filter((c) => c.board === "a" && c.part.kind === "resistor");
  const resB = model.components.filter((c) => c.board === "b" && c.part.kind === "resistor");
  if (resA.length !== 2) problems.push(`A 板补了 ${resA.length} 颗上拉，期望 2 颗`);
  if (resB.length !== 1) problems.push(`B 板电阻变成 ${resB.length} 颗，期望保持 1 颗（R9）`);
  const onLines = new Set(["SDA", "SCL"]);
  for (const r of resA) {
    const nets = model.nets.filter((n) => n.nodes.some((x) => x.ref === r.ref));
    if (!nets.some((n) => onLines.has(n.name))) problems.push(`${r.ref} 没有接到 SDA/SCL`);
  }
  return problems;
});

/** 两块板同名 3V3、电压不同：不能合并，也不能报跨页冲突 */
const railSpec = {
  meta: { name: "多板同名异压", rev: 1, targets: ["kicad"] },
  requirements: { title: "同名异压", summary: "A 板 3V3，B 板把同名网络标 5V", vin: 5, rails: [{ name: "3V3", voltage: 3.3 }] },
  boards: [
    {
      id: "a",
      name: "板 A",
      sheets: [
        {
          id: "a1",
          name: "A 页",
          components: [{ ref: "J1", part: "HDR-1X02" }],
          nets: [
            { name: "3V3", class: "power", voltage: 3.3, nodes: [{ ref: "J1", pin: "1" }] },
            { name: "GND", class: "ground", nodes: [{ ref: "J1", pin: "2" }] },
          ],
        },
      ],
    },
    {
      id: "b",
      name: "板 B",
      sheets: [
        {
          id: "b1",
          name: "B 页",
          components: [{ ref: "J2", part: "HDR-1X02" }],
          nets: [
            { name: "3V3", class: "power", voltage: 5, nodes: [{ ref: "J2", pin: "1" }] },
            { name: "GND", class: "ground", nodes: [{ ref: "J2", pin: "2" }] },
          ],
        },
      ],
    },
  ],
};

run("同名网络不跨板合并", () => {
  const result = buildDesign(railSpec, { repair: false });
  const model = resolveDesign(result.design);
  const problems: string[] = [];
  const rails = model.nets.filter((n) => n.name === "3V3");
  if (rails.length !== 2) problems.push(`3V3 有 ${rails.length} 条，期望 2 条（每板一条）`);
  if (result.issuesAfter.some((i) => i.code === "ERC031")) problems.push("跨板同名网络被当成跨页冲突（ERC031）");
  return problems;
});

/** A 板 VBUS 有二极管保护、B 板没有：检查必须按板看，B 板要报 ERC030 */
const vbusSpec = {
  meta: { name: "多板 VBUS 保护", rev: 1, targets: ["kicad"] },
  requirements: { title: "VBUS 隔离", summary: "两块板各一个 USB-C 口", vin: 5, rails: [{ name: "VBUS", voltage: 5 }] },
  boards: [
    {
      id: "a",
      name: "板 A",
      sheets: [
        {
          id: "a1",
          name: "A 页",
          components: [
            { ref: "J1", part: "USB-C-16P", value: "USB-C" },
            { ref: "D1", part: "D-SCH-B5817W", value: "B5817W" },
          ],
          nets: [
            {
              name: "VBUS",
              class: "power",
              voltage: 5,
              nodes: [{ ref: "J1", pin: "2" }, { ref: "J1", pin: "11" }, { ref: "D1", pin: "2" }],
            },
          ],
        },
      ],
    },
    {
      id: "b",
      name: "板 B",
      sheets: [
        {
          id: "b1",
          name: "B 页",
          components: [{ ref: "J2", part: "USB-C-16P", value: "USB-C" }],
          nets: [
            { name: "VBUS", class: "power", voltage: 5, nodes: [{ ref: "J2", pin: "2" }, { ref: "J2", pin: "11" }] },
          ],
        },
      ],
    },
  ],
};

run("VBUS 保护按板判定", () => {
  const result = buildDesign(vbusSpec, { repair: false });
  const erc030 = result.issuesAfter.filter((i) => i.code === "ERC030");
  const problems: string[] = [];
  if (!erc030.some((i) => i.anchor.ref === "J2")) problems.push("B 板 J2 的 VBUS 没报 ERC030");
  if (erc030.some((i) => i.anchor.ref === "J1")) problems.push("A 板 J1 有二极管保护却报了 ERC030");
  return problems;
});

run("epro2 / PCB 规格按板拆分", () => {
  // 多板正例：主控板 + 传感器板，两份产物必须互不混入对方器件
  const spec = JSON.parse(readFileSync("examples/boards-two.json", "utf8"));
  const result = buildDesign(spec, { repair: false });
  const model = resolveDesign(result.design);
  const boards = result.model.design.boards.map((b) => b.id);
  const problems: string[] = [];

  for (const id of boards) {
    if (!result.files[`${id}/bom.csv`]) problems.push(`缺少 ${id}/bom.csv`);
  }
  if (!result.files["main/schematic-mcu.svg"]) problems.push("缺少 main/schematic-mcu.svg");
  if (!result.files["sensor/schematic-sensor.svg"]) problems.push("缺少 sensor/schematic-sensor.svg");

  const tmp = mkdtempSync(join(tmpdir(), "circuit-board-"));
  try {
    for (const id of boards) {
      const bm = modelForBoard(model, id);
      const refs = new Set(bm.components.map((c) => c.ref));
      const d = buildDesignEpro2(bm);
      const names = new Set(d.pages.flatMap((p) => p.parts.map((x) => x.name)));
      if (names.size !== refs.size || [...names].some((n) => !refs.has(n))) {
        problems.push(`${id} 的 .epro2 器件与板不对应：${[...names].join(",")}`);
      }
      const pageOf = new Map<string, string>();
      for (const p of d.pages) {
        for (const part of p.parts) {
          const prev = pageOf.get(part.name);
          if (prev) problems.push(`${id} 的 ${part.name} 同时出现在 ${prev} 与 ${p.title}`);
          else pageOf.set(part.name, p.title);
        }
      }
      writeEpro2(join(tmp, id), {
        title: `check-${id}`,
        pages: d.pages,
      });

      const pcbRefs = buildPcbSpec(bm).components.map((c) => c.ref);
      if (pcbRefs.some((r) => !refs.has(r))) problems.push(`${id} 的 PCB 规格混入了别的板的器件`);
    }
    const mainRefs = new Set(modelForBoard(model, "main").components.map((c) => c.ref));
    const sensorRefs = modelForBoard(model, "sensor").components.map((c) => c.ref);
    if (sensorRefs.some((r) => mainRefs.has(r))) problems.push("两块板的位号集合有重叠");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  return problems;
});

console.log(failed === 0 ? "\n多板隔离全部符合预期" : `\n${failed} 个隔离用例不符合预期`);
process.exitCode = failed === 0 ? 0 : 1;
