/**
 * 黄金路径 PCB 回归：在固定版本工具链上把 examples/golden-path.json 完整跑一遍
 * （布局 → Freerouting 自动布线 → 收尾 → Gerber/DRC → 制造包 → .epro2/DFM/连通性），
 * 钉住 docs/GOLDEN_PATH.md 里那组数：板框 70.484×30.302、DRC 0 错误 0 警告 0 未连接、
 * 制造包 ready + assemblyReady、DFM/几何无红灯、天线净空 rule area 在位。
 *
 * 普通 `npm test` 不跑它（要真布线，约 2 分钟）；`npm run test:full` 和 CI 会跑，
 * 缺 KiCad/Freerouting 时严格模式直接失败，不允许 SKIP 蒙混。
 */
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { buildDesign } from "../src/pipeline.js";
import { buildPcb, exportFabrication, exportPcbEpro2, findFreerouting } from "../src/backends/pcb.js";
import { findKicadCli, findKicadPython } from "../src/backends/kicad.js";
import { writeFabPackage } from "../src/emit/fab.js";
import { collectToolchain } from "../src/util/toolchain.js";
import { skipOrFail } from "./_gate.js";

let failed = 0;

function run(name: string, fn: () => string[]): void {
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

const cli = findKicadCli();
const py = findKicadPython();
const jar = findFreerouting();
if (!cli || !py || !jar) {
  skipOrFail("黄金路径 PCB 回归", "KiCad CLI / KiCad Python（pcbnew）/ Freerouting jar");
  process.exit(process.exitCode ?? 0);
}

const OUT_DIR = "out/_check-golden-pcb";
rmSync(OUT_DIR, { recursive: true, force: true });
mkdirSync(OUT_DIR, { recursive: true });

const model = buildDesign(JSON.parse(readFileSync("examples/golden-path.json", "utf8")), { repair: true }).model;
const toolchain = collectToolchain();
console.log(
  `工具链：Node ${toolchain.node} · KiCad ${toolchain.kicad ?? "?"} · Freerouting ${toolchain.freerouting ?? "?"} · Java ${toolchain.java ?? "?"}`,
);

const pcb = buildPcb(model, OUT_DIR, { route: true });
const fab = exportFabrication(pcb.pcbPath, OUT_DIR);
const pkg = writeFabPackage({ model, pcb, fab, outDir: OUT_DIR });
const ep = exportPcbEpro2(model, OUT_DIR, pcb.pcbPath);

run("黄金路径：布局 70.484×30.302mm、0 警告、0 重叠/越界", () => {
  const p: string[] = [];
  if (!pcb.ok) p.push(...pcb.log.filter((l) => l.includes("失败") || l.includes("未通过")));
  if (!pcb.layout) return [...p, "没有布局评审报告"];
  if (!pcb.layout.ok) p.push(`布局评审未通过：${pcb.layout.violations.join("；")}`);
  if (pcb.layout.warnings.length) p.push(`布局警告：${pcb.layout.warnings.join("；")}`);
  if (pcb.layout.overlaps.length) p.push(`重叠 ${pcb.layout.overlaps.length} 处`);
  if (pcb.layout.outside.length) p.push(`越界 ${pcb.layout.outside.length} 个`);
  const w = pcb.layout.board.widthMm;
  const h = pcb.layout.board.heightMm;
  if (Math.abs(w - 70.484) > 0.01 || Math.abs(h - 30.302) > 0.01) {
    p.push(`板框 ${w}×${h}mm，期望 70.484×30.302mm（改了布局逻辑就同步更新本断言与 GOLDEN_PATH.md）`);
  }
  return p;
});

run("黄金路径：Freerouting 布线完成、收尾 0 锐角/0 压焊盘", () => {
  const p: string[] = [];
  if (!pcb.routed) p.push("未完成布线（routed=false）");
  if (!pcb.finish) return [...p, "没有收尾报告"];
  if (!pcb.finish.ok) p.push(`收尾未通过：${(pcb.finish.violations ?? []).join("；")}`);
  if ((pcb.finish.trackCorners?.sharp ?? 0) !== 0) p.push(`锐角 ${pcb.finish.trackCorners?.sharp} 处`);
  if ((pcb.finish.silkscreen?.overlaps ?? 0) !== 0) p.push(`丝印压焊盘 ${pcb.finish.silkscreen?.overlaps} 处`);
  if (pcb.finish.gndPour?.filled !== true) p.push("GND 铺铜未填充");
  return p;
});

run("黄金路径：KiCad DRC 0 错误 / 0 警告 / 0 未连接", () => {
  const p: string[] = [];
  if (fab.drcOk !== true) p.push("DRC 未通过");
  if (fab.drcErrors !== 0) p.push(`DRC 错误 ${fab.drcErrors}`);
  if (fab.drcWarnings !== 0) p.push(`DRC 警告 ${fab.drcWarnings}`);
  if (fab.unconnected !== 0) p.push(`未连接焊盘 ${fab.unconnected}`);
  return p;
});

run("黄金路径：制造包 ready + assemblyReady，manifest 记录工具链版本", () => {
  const p: string[] = [];
  if (!pkg.ready) p.push(`ready=false：${pkg.log.join("；")}`);
  if (!pkg.assemblyReady) p.push("assemblyReady=false");
  const manifest = JSON.parse(readFileSync(pkg.manifestPath, "utf8"));
  const tc = manifest.toolchain as Record<string, unknown> | undefined;
  if (!tc) return [...p, "manufacturing.json 缺 toolchain 字段"];
  if (tc.node !== toolchain.node) p.push(`toolchain.node=${String(tc.node)}，期望 ${toolchain.node}`);
  if (!tc.kicad) p.push("toolchain.kicad 为空");
  if (!tc.freerouting) p.push("toolchain.freerouting 为空");
  return p;
});

run("黄金路径：run manifest 记录输入/输出指纹与工具链", () => {
  const p: string[] = [];
  const runPath = pcb.runManifestPath;
  if (!runPath || !existsSync(runPath)) return ["没有生成 run-manifest.json"];
  const m = JSON.parse(readFileSync(runPath, "utf8"));
  if (m.schema !== "circuit-harness/run-manifest@1") p.push(`schema=${String(m.schema)}`);
  if (m.toolchain?.node !== toolchain.node) p.push("toolchain.node 不对");
  if (m.toolchain?.kicad !== toolchain.kicad) p.push("toolchain.kicad 不对");
  if (m.toolchain?.freerouting !== toolchain.freerouting) p.push("toolchain.freerouting 不对");
  if (!m.outputs?.pcb?.sha256) p.push("outputs.pcb 没有 sha256");
  if (!m.outputs?.layoutReport?.sha256) p.push("outputs.layoutReport 没有 sha256");
  return p;
});

run("黄金路径：.epro2 / DFM / 几何连通性通过", () => {
  const p: string[] = [];
  if (!ep.ok) p.push(...ep.log.filter((l) => l.includes("失败") || l.includes("未通过")));
  if (ep.dfmOk !== true) p.push(`DFM 未通过：${(ep.dfmBlockers ?? []).join("；")}`);
  if (ep.geomOk !== true) p.push(`几何连通性未通过：${(ep.geomBlockers ?? []).join("；")}`);
  return p;
});

const layout = pcb.layout;
console.log(
  `\n实测：板框 ${layout?.board.widthMm}×${layout?.board.heightMm}mm，DRC ${fab.drcErrors} 错误 / ${fab.drcWarnings} 警告 / ${fab.unconnected} 未连接，制造包 ready=${pkg.ready} assemblyReady=${pkg.assemblyReady}`,
);
console.log(failed === 0 ? "黄金路径 PCB 回归通过" : `${failed} 项黄金路径 PCB 回归不符合预期`);
if (failed > 0) process.exitCode = 1;