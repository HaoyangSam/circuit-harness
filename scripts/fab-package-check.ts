import { createHash } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { buildDesign } from "../src/pipeline.js";
import { buildPcb, exportFabrication, findFreerouting } from "../src/backends/pcb.js";
import { findKicadCli, findKicadPython } from "../src/backends/kicad.js";
import { missingLcscRefs, writeFabPackage } from "../src/emit/fab.js";
import { readZipEntries } from "../src/emit/zip.js";
import { skipOrFail } from "./_gate.js";

/**
 * 制造包回归：
 * - 20 器件双页板一键出 Gerber/钻孔/BOM/CPL/manifest/zip；
 * - BOM 覆盖全部 20 个位号，CPL 只含 17 个 SMD，THT 连接器不进 CPL；
 * - manifest 的 SHA-256 与 zip 内实际文件一致；
 * - 缺立创编号时 missingLcscRefs 能准确报出来。
 *
 * 没有 KiCad CLI/Python 的机器直接 SKIP。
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

const py = findKicadPython();
const cli = findKicadCli();

if (!py || !cli) {
  skipOrFail("制造包回归", "KiCad Python（pcbnew）或 kicad-cli");
} else {
  run("two-sheet：Gerber/钻孔/BOM/CPL/manifest/zip 一键出包", () => {
    const outDir = "out/_check-fab/regression-two-sheet";
    mkdirSync(outDir, { recursive: true });
    const model = buildDesign(JSON.parse(readFileSync("examples/real/two-sheet.json", "utf8")), {
      repair: false,
    }).model;
    const route = findFreerouting() !== null;
    const pcb = buildPcb(model, outDir, { route });
    const problems: string[] = [];
    if (!pcb.ok) problems.push(...pcb.log.filter((l) => l.includes("失败") || l.includes("未通过")));
    if (!pcb.layout) problems.push("没有布局评审报告");

    const fab = exportFabrication(pcb.pcbPath, outDir);
    const pkg = writeFabPackage({ model, pcb, fab, outDir });
    if (fab.drcOk !== true) problems.push("DRC 规则未通过");
    if (!pkg.ready) problems.push(`制造包未就绪：${pkg.log.join("；")}`);
    if (route) {
      if (fab.unconnected !== 0) problems.push(`已布线但仍有 ${fab.unconnected} 个未连接焊盘`);
      if (!pkg.assemblyReady) problems.push("已布线但 assemblyReady 不是 true");
    } else {
      if (pkg.assemblyReady) problems.push("没有 Freerouting、板子未布线，制造包却标记 assemblyReady");
      if (!(fab.unconnected && fab.unconnected > 0)) problems.push("未布线却没有报告未连接焊盘");
    }
    if (pkg.bomRows !== 13) problems.push(`BOM 行数 ${pkg.bomRows}，期望 13`);
    if (pkg.cplRows !== 17) problems.push(`CPL 行数 ${pkg.cplRows}，期望 17`);

    // BOM：四列表头 + 20 个位号全覆盖
    const bom = readFileSync(pkg.bomPath, "utf8").trim().split(/\r?\n/);
    if (bom[0] !== '"Comment","Designator","Footprint","LCSC Part Number"') {
      problems.push(`BOM 表头不对：${bom[0]}`);
    }
    const refs = new Set<string>();
    for (const line of bom.slice(1)) {
      const m = line.match(/^"([^"]*)","([^"]*)","([^"]*)","([^"]*)"$/);
      if (!m) {
        problems.push(`BOM 行格式不对：${line}`);
        continue;
      }
      for (const r of m[2].split(",")) refs.add(r);
      if (!/^C\d+$/.test(m[4])) problems.push(`BOM 行缺立创编号：${line}`);
    }
    if (refs.size !== 20) problems.push(`BOM 覆盖 ${refs.size} 个位号，期望 20`);
    for (const r of ["J1", "J2", "J3"]) {
      if (!refs.has(r)) problems.push(`BOM 漏了 ${r}`);
    }

    // CPL：五列表头 + 只含 SMD
    const cpl = readFileSync(pkg.cplPath, "utf8").trim().split(/\r?\n/);
    if (cpl[0] !== "Designator,Mid X,Mid Y,Layer,Rotation") {
      problems.push(`CPL 表头不对：${cpl[0]}`);
    }
    const cplRefs = cpl.slice(1).map((l) => l.split(",")[0]);
    for (const r of ["J1", "J2", "J3"]) {
      if (cplRefs.includes(r)) problems.push(`CPL 不应包含 THT 器件 ${r}`);
    }
    if (new Set(cplRefs).size !== cplRefs.length) problems.push("CPL 位号重复");

    // manifest 与 zip：文件清单、校验和、必需条目
    const manifest = JSON.parse(readFileSync(pkg.manifestPath, "utf8"));
    if (manifest.ready !== true) problems.push("manifest.ready 不是 true");
    if (manifest.assemblyReady !== route) {
      problems.push(`manifest.assemblyReady=${manifest.assemblyReady}，期望 ${route}`);
    }
    if (manifest.assembly?.smd !== 17) problems.push(`manifest.smd=${manifest.assembly?.smd}，期望 17`);
    if (manifest.assembly?.tht !== 3) problems.push(`manifest.tht=${manifest.assembly?.tht}，期望 3`);
    if (!Array.isArray(manifest.files) || manifest.files.length === 0) problems.push("manifest.files 为空");

    const entries = readZipEntries(pkg.zipPath);
    const byName = new Map(entries.map((e) => [e.name, e.data]));
    for (const required of ["bom-jlcpcb.csv", "cpl-jlcpcb.csv", "manufacturing.json", "drc.rpt"]) {
      if (!byName.has(required)) problems.push(`zip 缺 ${required}`);
    }
    for (const f of manifest.files ?? []) {
      const data = byName.get(f.name);
      if (!data) {
        problems.push(`zip 缺 manifest 条目 ${f.name}`);
        continue;
      }
      const hash = createHash("sha256").update(data).digest("hex");
      if (hash !== f.sha256) problems.push(`${f.name} 的 SHA-256 不一致`);
      if (data.length !== f.bytes) problems.push(`${f.name} 的字节数不一致`);
    }
    return problems;
  });

  run("缺立创编号：能定位到具体位号并拒绝就绪", () => {
    const model = buildDesign(JSON.parse(readFileSync("examples/real/two-sheet.json", "utf8")), {
      repair: false,
    }).model;
    const bad = model.components.find((c) => c.ref === "R1");
    if (!bad) return ["样本里没有 R1"];
    const saved = bad.lcsc;
    bad.lcsc = null;
    const missing = missingLcscRefs(model);
    bad.lcsc = saved;
    return missing.includes("R1") ? [] : ["缺料号列表没有 R1"];
  });
}

console.log(failed === 0 ? "\n制造包全部符合预期" : `\n${failed} 个制造包用例不符合预期`);
if (failed > 0) process.exitCode = 1;
