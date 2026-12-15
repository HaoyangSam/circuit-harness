import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { buildDesign } from "../src/pipeline.js";
import { buildPcbSpec, PCB_SPEC_SCHEMA } from "../src/emit/pcb.js";
import { BOARD_IR_SCHEMA } from "../src/pcb/board-ir.js";
import { buildPcb, exportPcbEpro2 } from "../src/backends/pcb.js";
import { skipOrFail } from "./_gate.js";

/**
 * 跨语言契约测试：TS 声明的字段、磁盘上的 JSON、Python 里读的键，三者必须一致。
 *
 * 为什么要这道门禁：`pcb-spec.json` 和 `board-ir.json` 是 TS 与 Python 之间仅有的
 * 数据通道，但它们的「契约」一直只是两份**互相看不见**的代码：
 *   - `src/pcb/board-ir.ts` 是一份照着 Python 输出手抄的类型，抄错没人知道，
 *     实际上直到今天它都没被任何代码 import 过；
 *   - `tools/pcb_layout.py` 里 `spec.get("某个键")` 读的键，TS 侧可能压根没声明，
 *     于是那个参数永远取默认值，改 TS 也不会生效，还查不出来。
 * 这道门禁做三件事：
 *   1. 从 TS 源码里把接口字段名抠出来，与真实落盘的 JSON 键对账（双向）；
 *   2. 从 Python 源码里把 `spec.get("x")` / `spec["x"]` 的键抠出来，要求每个都在 TS 契约里；
 *   3. 两端的 schema 版本常量必须逐字相同。
 *
 * 抽取是文本级的（正则 + 花括号配对），不是 AST。够用，也不会为了一个门禁引入编译器依赖。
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

function findPython(): string | null {
  for (const p of [
    "C:\\Program Files\\KiCad\\10.0\\bin\\python.exe",
    "C:\\Program Files\\KiCad\\9.0\\bin\\python.exe",
    "python",
    "python3",
  ]) {
    const probe = spawnSync(p, ["-c", "import sys;print(sys.version)"], { encoding: "utf8" });
    if (probe.status === 0) return p;
  }
  return null;
}

interface Field {
  name: string;
  optional: boolean;
}

/**
 * 从源码里取出 `export interface <name> { ... }` 的顶层字段。
 * 只统计花括号深度为 0 的那一层，所以内联的对象类型（board、stackup）不会被误收；
 * 内联类型的字段一致性目前没人管，这是已知边界。
 */
function interfaceFields(src: string, name: string): Field[] {
  const head = src.indexOf(`export interface ${name} {`);
  if (head < 0) throw new Error(`源码里找不到 interface ${name}`);
  const open = src.indexOf("{", head);
  let depth = 0;
  let close = -1;
  for (let i = open; i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}") {
      depth--;
      if (depth === 0) {
        close = i;
        break;
      }
    }
  }
  if (close < 0) throw new Error(`interface ${name} 的大括号没闭合`);

  const body = src.slice(open + 1, close);
  const fields: Field[] = [];
  let d = 0;
  for (const line of body.split("\n")) {
    const t = line.trim().replace(/^\/\*+.*$/, "");
    if (d === 0 && t) {
      const m = /^(\w+)(\?)?:/.exec(t);
      if (m) fields.push({ name: m[1], optional: Boolean(m[2]) });
    }
    d += (line.match(/\{/g) ?? []).length - (line.match(/\}/g) ?? []).length;
  }
  return fields;
}

/** 双向对账：JSON 里不许有契约没声明的键，契约里必填的键也不许缺 */
function reconcile(
  label: string,
  fields: Field[],
  actual: Record<string, unknown>,
): string[] {
  const want = new Set(fields.map((f) => f.name));
  const got = new Set(Object.keys(actual));
  const problems: string[] = [];
  const extra = [...got].filter((k) => !want.has(k));
  if (extra.length) {
    problems.push(`${label} 多出契约没声明的字段：${extra.join(", ")}`);
  }
  const missing = fields.filter((f) => !f.optional && !got.has(f.name)).map((f) => f.name);
  if (missing.length) {
    problems.push(`${label} 缺必填字段：${missing.join(", ")}`);
  }
  return problems;
}

/** 从 Python 源码里抠出 `spec.get("x")` / `spec["x"]` 读到的键 */
function pythonSpecKeys(src: string): string[] {
  const keys = new Set<string>();
  for (const m of src.matchAll(/spec\.get\(\s*["'](\w+)["']/g)) keys.add(m[1]);
  for (const m of src.matchAll(/spec\[\s*["'](\w+)["']\s*\]/g)) keys.add(m[1]);
  return [...keys].sort();
}

/** 取 Python 源码里 `NAME = "..."` 形式的常量字符串 */
function pythonConst(src: string, name: string): string | null {
  const m = new RegExp(`${name}\\s*=\\s*["']([^"']+)["']`).exec(src);
  return m ? m[1] : null;
}

const root = resolve(".");
const emitSrc = readFileSync(join(root, "src", "emit", "pcb.ts"), "utf8");
const boardIrSrc = readFileSync(join(root, "src", "pcb", "board-ir.ts"), "utf8");
const layoutPy = readFileSync(join(root, "tools", "pcb_layout.py"), "utf8");
const pcbIrPy = readFileSync(join(root, "tools", "kicad_pcb_ir.py"), "utf8");

// ---------------------------------------------------------------- PcbSpec（不需要 KiCad）

run("PcbSpec：落盘 JSON 的字段与 TS 接口一致", () => {
  const model = buildDesign(JSON.parse(readFileSync("examples/golden-path.json", "utf8")), {
    repair: false,
  }).model;
  const spec = buildPcbSpec(model);
  // generated 是进程内用的封装几何，buildPcb 写盘前会剥掉，不算契约字段
  const { generated, ...body } = spec;
  if (!generated) return ["buildPcbSpec 没有产出 generated 字段，剥离逻辑可能与实际不符"];
  return reconcile("pcb-spec.json", interfaceFields(emitSrc, "PcbSpec"), body as Record<string, unknown>);
});

run("PcbSpec：Python 读的每个键都在 TS 契约里", () => {
  const declared = new Set(interfaceFields(emitSrc, "PcbSpec").map((f) => f.name));
  const read = pythonSpecKeys(layoutPy);
  if (read.length < 5) return [`只从 pcb_layout.py 里抠出 ${read.length} 个键，抽取规则可能失效`];
  const ghosts = read.filter((k) => !declared.has(k));
  if (ghosts.length) {
    return [
      `pcb_layout.py 读了 TS 没声明的键：${ghosts.join(", ")}` +
        "（这些参数永远取默认值，改 TS 也不会生效）",
    ];
  }
  return [];
});

run("PcbSpec：两端 schema 常量一致", () => {
  const py = pythonConst(layoutPy, "PCB_SPEC_SCHEMA");
  const problems: string[] = [];
  if (!py) problems.push("pcb_layout.py 里没有 PCB_SPEC_SCHEMA 常量");
  else if (py !== PCB_SPEC_SCHEMA) problems.push(`TS 是 ${PCB_SPEC_SCHEMA}，Python 是 ${py}`);
  // 常量定义了却没人校验，等于没定义
  if (!/spec\.get\(\s*["']schema["']\s*\)/.test(layoutPy)) {
    problems.push("pcb_layout.py 没有校验 spec 里的 schema 字段");
  }
  return problems;
});

// ---------------------------------------------------------------- BoardIR（要一块真板）

const py = findPython();
if (!py) {
  skipOrFail("BoardIR 契约对账（需要建一块板）", "可用的 KiCad Python（pcbnew）");
} else {
  const dir = join(root, "out", "_contract");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });

  run("BoardIR：TS 影子类型与 Python 实际输出逐层一致", () => {
    // 用最小工程出一块板，再用夹具补上走线/过孔/铺铜——空数组对不了账，
    // 而"没有样本就跳过"正是这道门禁最该避免的假绿。
    const model = buildDesign(JSON.parse(readFileSync("examples/stm32-min.json", "utf8")), {
      repair: false,
    }).model;
    const pcb = buildPcb(model, dir, { route: false });
    if (!pcb.ok || !pcb.pcbPath) return [`建板失败：${pcb.log.slice(-2).join("；")}`];

    const fixture = join(dir, "design-geom.kicad_pcb");
    const mk = spawnSync(py!, [join(root, "tools", "make_track_fixture.py"), pcb.pcbPath, fixture], {
      encoding: "utf8",
    });
    if (mk.status !== 0) return [`造夹具失败：${(mk.stderr || mk.stdout).trim()}`];

    const res = exportPcbEpro2(model, dir, fixture);
    if (!res.ok) return [`写回失败：${res.log.slice(-2).join("；")}`];

    const ir = JSON.parse(readFileSync(join(dir, "board-ir.json"), "utf8")) as Record<string, any>;
    const problems = reconcile("board-ir.json", interfaceFields(boardIrSrc, "BoardIr"), ir);

    // 再往下挖一层：最容易被两边改歪的是这几张表
    const layer = (label: string, iface: string, sample: any) => {
      if (!sample) {
        problems.push(`${label} 没有样本（空数组），无法对账`);
        return;
      }
      problems.push(...reconcile(label, interfaceFields(boardIrSrc, iface), sample));
    };
    layer("components[]", "BoardComponent", ir.components?.[0]);
    layer("components[].pads[]", "BoardPad", ir.components?.[0]?.pads?.[0]);
    layer("tracks[]", "BoardTrack", ir.tracks?.[0]);
    layer("vias[]", "BoardVia", ir.vias?.[0]);
    layer("pours[]", "BoardPour", ir.pours?.[0]);

    // TS 侧声明的 schema 常量必须与实际文件一致
    if (ir.schema !== BOARD_IR_SCHEMA) {
      problems.push(`board-ir.json 的 schema 是 ${ir.schema}，TS 常量是 ${BOARD_IR_SCHEMA}`);
    }
    return problems;
  });

  run("BoardIR：Python 写出的 schema 常量与 TS 一致", () => {
    const pySchema = pythonConst(pcbIrPy, "SCHEMA");
    if (!pySchema) return ["kicad_pcb_ir.py 里没有 SCHEMA 常量"];
    if (pySchema !== BOARD_IR_SCHEMA) return [`TS 是 ${BOARD_IR_SCHEMA}，Python 是 ${pySchema}`];
    return [];
  });
}

console.log(failed === 0 ? "跨语言契约全部一致" : `跨语言契约有 ${failed} 项不一致`);
if (failed > 0) process.exitCode = 1;
