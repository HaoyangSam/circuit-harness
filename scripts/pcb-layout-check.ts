import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { buildDesign } from "../src/pipeline.js";
import { buildPcb, type PcbResult } from "../src/backends/pcb.js";
import { findKicadPython } from "../src/backends/kicad.js";

/**
 * PCB 布局评审回归：
 * - 20 器件双页板必须建出来，且板框按内容收边，不再固定 90mm；
 * - 不允许重叠、越界、<0.8mm 的贴边间距；
 * - 连接器距板边 ≤2mm；
 * - 去耦电容按类别卡距离：电源 7mm、晶振 5mm、普通信号 15mm；
 * - 以上都写进 pcb-layout-report.json，供 CLI 与下游制造包复用。
 *
 * 没有 KiCad Python 的机器直接 SKIP，不把环境缺失算成用例失败。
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

function build(file: string, outDir: string): PcbResult {
  mkdirSync(outDir, { recursive: true });
  return buildPcb(buildFrom(file).model, outDir, { route: false });
}

function checkReport(r: PcbResult, expectedParts: number): string[] {
  const problems: string[] = [];
  if (!r.ok) problems.push(...r.log.filter((l) => l.includes("失败") || l.includes("未通过")));
  const layout = r.layout;
  if (!layout) {
    problems.push("没有生成 pcb-layout-report.json");
    return problems;
  }

  if (layout.components.length !== expectedParts) {
    problems.push(`评审器件数 ${layout.components.length}，期望 ${expectedParts}`);
  }
  if (layout.board.widthMm >= 60 || layout.board.heightMm >= 40) {
    problems.push(`板框 ${layout.board.widthMm}×${layout.board.heightMm}mm 没有按内容收边`);
  }
  if (layout.overlaps.length) problems.push(`有 ${layout.overlaps.length} 处重叠`);
  if (layout.tightSpacing?.length) problems.push(`有 ${layout.tightSpacing.length} 处 <0.8mm 间距`);
  if (layout.outside.length) problems.push(`有 ${layout.outside.length} 个器件越界`);

  for (const c of layout.connectors) {
    if (!c.ok) problems.push(`${c.ref} 距板边 ${c.edgeMm}mm > 2mm`);
  }
  for (const d of layout.decoupling) {
    if (!d.ok) {
      problems.push(`${d.cap}(${d.net}) 距 ${d.nearestRef}.${d.nearestPad} ${d.distanceMm}mm > ${d.limitMm}mm`);
    }
  }
  if (layout.violations.length) problems.push(...layout.violations);
  if (layout.warnings.length) problems.push(...layout.warnings);
  return problems;
}

const py = findKicadPython();
if (!py) {
  console.log("SKIP PCB 布局评审：本机没有 KiCad Python（pcbnew）");
} else {
  run("two-sheet：20 器件板框收边、无重叠/越界、连接器贴边、去耦达标", () => {
    const outDir = "out/_check-pcb/regression-two-sheet";
    const r = build("examples/real/two-sheet.json", outDir);
    const problems = checkReport(r, 20);

    // 报告必须是可机器读的，不能只在屏幕日志里
    const report = JSON.parse(readFileSync(join(outDir, "pcb-layout-report.json"), "utf8"));
    if (!Array.isArray(report.decoupling) || report.decoupling.length !== 9) {
      problems.push(`去耦条目 ${report.decoupling?.length}，期望 9 颗电容`);
    }
    const crystal = report.decoupling.filter((d: { kind?: string }) => d.kind === "crystal");
    if (crystal.length !== 2) problems.push(`晶振电容条目 ${crystal.length}，期望 2`);
    return problems;
  });

  run("stm32-min：单页小板也能出布局报告且不越界", () => {
    const outDir = "out/_check-pcb/regression-stm32";
    const model = buildFrom("examples/stm32-min.json").model;
    mkdirSync(outDir, { recursive: true });
    const r = buildPcb(model, outDir, { route: false });
    return checkReport(r, model.components.length);
  });
}

console.log(failed === 0 ? "\nPCB 布局评审全部符合预期" : `\n${failed} 个 PCB 布局用例不符合预期`);
process.exitCode = failed === 0 ? 0 : 1;
