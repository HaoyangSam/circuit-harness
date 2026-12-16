#!/usr/bin/env node
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { basename, dirname, join, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { buildDesign, verifyWithKicad, writeFiles } from "./pipeline.js";
import { modelForBoard, type DesignModel } from "./model.js";
import { describeParseError } from "./ir/schema.js";
import { allParts, getPart } from "./library/parts.js";
import { currentBindings, isValidCnum, setBinding } from "./library/lcsc.js";
import { findKicadCli, findKicadPython } from "./backends/kicad.js";
import { writeLcedaBundle } from "./emit/lceda.js";
import { checkEpru, sliceParts, writeEpro2 } from "./emit/epru.js";
import { buildDesignEpro2 } from "./emit/epro2-design.js";
import { buildPcb, exportFabrication, exportPcbEpro2 } from "./backends/pcb.js";
import { writeFabPackage } from "./emit/fab.js";

const C = {
  reset: "\x1b[0m",
  dim: "\x1b[2m",
  bold: "\x1b[1m",
  green: "\x1b[32m",
  red: "\x1b[31m",
  yellow: "\x1b[33m",
  blue: "\x1b[34m",
  cyan: "\x1b[36m",
};

function loadSpec(path: string): unknown {
  const raw = readFileSync(path, "utf8");
  if (path.endsWith(".json")) return JSON.parse(raw);
  return parseYaml(raw);
}

function parseArgs(argv: string[]) {
  const flags = new Map<string, string | boolean>();
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith("--")) {
        flags.set(key, next);
        i++;
      } else {
        flags.set(key, true);
      }
    } else {
      positional.push(a);
    }
  }
  return { flags, positional };
}

function banner(text: string) {
  console.log(`\n${C.bold}${C.cyan}${text}${C.reset}`);
}

/** 多板设计按板拆成独立产出：每块板一个子目录与一份 model；单板保持原路径 */
function boardTargets(
  model: DesignModel,
  baseDir: string,
): Array<{ board: string; model: DesignModel; dir: string }> {
  const boards = model.design.boards;
  if (!boards.length) return [{ board: "", model, dir: baseDir }];
  return boards.map((b) => ({ board: b.id, model: modelForBoard(model, b.id), dir: join(baseDir, b.id) }));
}

function usage() {
  console.log(`
${C.bold}circuit-harness${C.reset} — 从设计意图生成多目标 EDA 产物

${C.bold}用法${C.reset}
  circuit build <spec.json|spec.yaml> [--out DIR] [--no-repair] [--kicad]
  circuit gen "<需求描述>" [--out DIR] [--kicad]
  circuit check <spec.json|spec.yaml>
  circuit parts [关键字]
  circuit pcb <设计文件> [--out 目录] [--route]   生成 PCB + Gerber/钻孔/BOM/CPL 制造包
  circuit lcsc                      查看料号绑定状态
  circuit epru [--out DIR] [--name 工程名]  生成立创EDA 原生工程最小切片并自检
  circuit epro2 <设计文件> [--out DIR] [--name 工程名]  按真实设计生成立创EDA 原生工程并自检
  circuit import <工程.epro2|.epru> [--out FILE]  把立创工程导回 Design IR
  circuit board-ir <board-ir.json> [--pcb 板文件]  看这份板级 IR 说的是哪块板、还对不对得上
  circuit lcsc set <器件id> <C编号>  记录立创编号（--price / --stock 可选）
  circuit doctor
  circuit serve [--port 5178]
  circuit auto  "<需求>" [--out 目录] [--no-route]   # 需求一路做到制造包

${C.bold}说明${C.reset}
  build   生成 SVG 原理图 / 框图 / KiCad 文件 / BOM / 引脚表 / 复刻手册
  check   只跑自检，输出问题清单
  parts   查看本地器件库
  doctor  检查 KiCad / Python / Java 等外部后端

${C.bold}模型${C.reset}
  在网页右上角「模型设置」里填供应商 / 模型 / 思考等级 / 密钥，写入 data/models.json（不入 git）；
  也可以直接用环境变量 CIRCUIT_PROVIDER / CIRCUIT_API_BASE / CIRCUIT_MODEL / CIRCUIT_API_KEY / CIRCUIT_THINKING。
`);
}

async function cmdBuild(path: string, flags: Map<string, string | boolean>) {
  const outDir = resolve(String(flags.get("out") ?? join("out", basename(path).replace(/\.[^.]+$/, ""))));
  const t0 = Date.now();

  banner("① 解析设计数据");
  const spec = loadSpec(path);

  banner("② 结构校验 + 电气自检 + 自动修复");
  const result = buildDesign(spec, { repair: flags.get("no-repair") ? false : true });
  const before = result.issuesBefore;
  console.log(
    `  首轮发现 ${before.filter((i) => i.severity === "error").length} 错误 / ${
      before.filter((i) => i.severity === "warning").length
    } 警告，自动修复 ${result.repairs.length} 处`,
  );
  if (result.repairs.length) {
    for (const r of result.repairs.slice(0, 8)) console.log(`   ${C.green}+${C.reset} ${r.label}`);
    if (result.repairs.length > 8) console.log(`   ${C.dim}… 其余 ${result.repairs.length - 8} 条见 repair-log.md${C.reset}`);
  }
  if (result.skippedRepairs.length) {
    for (const s of result.skippedRepairs.slice(0, 6)) {
      console.log(`   ${C.yellow}⛔ 拒绝自动修复${C.reset} ${s.label} ${C.dim}— ${s.reason}${C.reset}`);
    }
  }

  banner("③ 排版与渲染");
  console.log(
    `  画布 ${Math.round(result.layout.width)} × ${Math.round(result.layout.height)} · ${result.layout.components.length} 器件 · ${result.layout.wires.length} 条走线${
      result.sheets.length > 1 ? ` · ${result.sheets.length} 页（${result.sheets.map((s) => s.name).join(" / ")}）` : ""
    }`,
  );

  banner("④ 写出产物");
  const files = writeFiles(outDir, result.files);
  for (const f of files) console.log(`   ${C.dim}→${C.reset} ${f}`);
  const bundle = writeLcedaBundle(outDir);
  if (bundle) console.log(`   ${C.dim}→${C.reset} ${bundle.path} ${C.dim}（立创EDA 导入包：原理图，出板后会自动带上 PCB）${C.reset}`);

  // 顺手产一份立创原生工程；多板时按板各出一份。封装表还没覆盖的器件只跳过这一份产物，不影响其它产物
  for (const target of boardTargets(result.model, outDir)) {
    const tag = target.board ? `[${target.board}] ` : "";
    try {
      const d = buildDesignEpro2(target.model);
      const epro = writeEpro2(target.dir, {
        title: `lceda-${basename(target.dir)}`,
        pages: d.pages,
      });
      const check = checkEpru(readFileSync(epro.epruPath, "utf8"), {
        expectedPages: d.pages.length,
        required: new Set(
          target.model.nets.flatMap((n) => n.nodes.map((nd) => `${nd.ref}.${nd.pin}`)),
        ),
      });
      if (check.ok) {
        console.log(`   ${C.dim}→${C.reset} ${epro.zipPath} ${C.dim}（${tag}立创EDA 原生工程：${check.stats.pages} 页 / ${check.stats.components} 器件，结构自检通过）${C.reset}`);
      } else {
        console.log(`   ${C.yellow}!${C.reset} ${tag}立创原生工程自检未通过：${check.problems[0]}`);
      }
    } catch (e) {
      console.log(`   ${C.yellow}!${C.reset} ${tag}立创原生工程跳过：${(e as Error).message.split("\n")[0]}`);
    }
  }

  const after = result.issuesAfter;
  const errs = after.filter((i) => i.severity === "error");
  const infos = after.filter((i) => i.severity === "info");
  banner("⑤ 检查结果");
  if (errs.length) {
    for (const e of errs) console.log(`   ${C.red}✗ ${e.code}${C.reset} ${e.title} — ${e.detail}`);
  } else {
    console.log(`   ${C.green}✓ 0 个 error${C.reset}，${after.filter((i) => i.severity === "warning").length} 个警告`);
  }
  if (infos.length) {
    console.log(`   ${C.blue}ℹ ${infos.length} 项无法校验${C.reset} ${C.dim}（数据不足，不是通过）${C.reset}`);
    for (const i of infos) console.log(`     ${C.dim}${i.detail}${C.reset}`);
  }

  if (flags.get("kicad")) {
    banner("⑥ KiCad 官方校验");
    const k = await verifyWithKicad(outDir);
    if (!k.available) {
      console.log(`   ${C.yellow}!${C.reset} ${k.note}`);
    } else {
      console.log(`   kicad-cli: ${k.version ?? "?"} (${k.cliPath})`);
      console.log(`   解析原理图: ${k.exportedSvg ? "通过" : "失败"}`);
      if (k.ercPassed !== undefined) console.log(`   ERC: ${k.ercPassed ? "通过" : "有告警/失败"}`);
      if (k.note) console.log(`   ${C.yellow}${k.note}${C.reset}`);
    }
  }

  console.log(
    `\n${C.green}${C.bold}完成${C.reset} ${((Date.now() - t0) / 1000).toFixed(1)}s → ${outDir}`,
  );
  console.log(`打开 ${C.cyan}${join(outDir, "guide.md")}${C.reset} 查看复刻手册\n`);
  return result;
}

function cmdCheck(path: string) {
  banner("自检");
  const result = buildDesign(loadSpec(path), { repair: false });
  const issues = result.issuesAfter;
  const errors = issues.filter((i) => i.severity === "error");
  const warnings = issues.filter((i) => i.severity === "warning");
  const infos = issues.filter((i) => i.severity === "info");
  for (const i of [...errors, ...warnings]) {
    const mark = i.severity === "error" ? `${C.red}✗` : `${C.yellow}!`;
    const where = [i.anchor.ref, i.anchor.pin, i.anchor.net].filter(Boolean).join(".");
    console.log(`${mark} ${i.code}${C.reset} ${i.title}${where ? ` ${C.dim}(${where})${C.reset}` : ""}`);
    console.log(`   ${i.detail}`);
  }
  for (const i of infos) {
    console.log(`${C.blue}ℹ${C.reset} ${i.code} ${i.title}`);
    console.log(`   ${C.dim}${i.detail}${C.reset}`);
  }
  console.log(`\n${errors.length} 错误 · ${warnings.length} 警告 · ${C.blue}${infos.length} 项无法校验${C.reset}\n`);
}

function cmdParts(query?: string) {
  const parts = allParts().filter(
    (p) => !query || p.id.toLowerCase().includes(query.toLowerCase()) || p.mpn.toLowerCase().includes(query.toLowerCase()),
  );
  console.log(`\n${C.bold}本地器件库${C.reset} ${C.dim}(${parts.length} 个)${C.reset}\n`);
  for (const p of parts) {
    console.log(`  ${C.bold}${p.id.padEnd(18)}${C.reset} ${p.mpn.padEnd(24)} ${p.footprint}`);
  }
  console.log();
}

function javaVersion(): string | null {
  const candidates: string[] = [];
  if (process.env.JAVA_HOME) {
    candidates.push(join(process.env.JAVA_HOME, "bin", process.platform === "win32" ? "java.exe" : "java"));
  }
  candidates.push("java");
  for (const java of candidates) {
    try {
      const r = spawnSync(java, ["-version"], { encoding: "utf8", timeout: 10000, windowsHide: true });
      if (r.status === 0) {
        const line = `${r.stderr ?? ""}${r.stdout ?? ""}`.split(/\r?\n/).find((s) => s.trim());
        return line?.trim() || java;
      }
    } catch {
      // 继续尝试下一个
    }
  }
  return null;
}

function cmdDoctor() {
  const cli = findKicadCli();
  const py = findKicadPython();
  const java = javaVersion();
  console.log(`\n${C.bold}外部后端检测${C.reset}\n`);
  console.log(`  KiCad CLI   : ${cli ? `${C.green}${cli}${C.reset}` : `${C.yellow}未找到${C.reset}（官方 ERC / Gerber / DRC 需要）`}`);
  console.log(`  KiCad Python: ${py ? `${C.green}${py}${C.reset}` : `${C.yellow}未找到${C.reset}（PCB 布局 / 制造包需要，须能 import pcbnew）`}`);
  console.log(`  Java        : ${java ? `${C.green}${java}${C.reset}` : `${C.yellow}未找到${C.reset}（--route 自动布线需要，可选）`}`);
  console.log(`  Node        : ${C.green}${process.version}${C.reset}`);
  const envs = ["KICAD_CLI", "KICAD_PYTHON"]
    .filter((k) => process.env[k]?.trim())
    .map((k) => `${k}=${process.env[k]}`);
  if (envs.length) console.log(`  环境变量    : ${C.dim}${envs.join("  ")}${C.reset}`);
  if (!cli || !py) {
    console.log(`\n  ${C.dim}提示：非默认安装路径可设置 KICAD_CLI / KICAD_PYTHON 指向实际可执行文件。${C.reset}`);
  }
  console.log();
}

async function main() {
  const { flags, positional } = parseArgs(process.argv.slice(2));
  const [cmd, arg] = positional;

  switch (cmd) {
    case "build":
      if (!arg) return usage();
      await cmdBuild(arg, flags);
      break;
    case "check":
      if (!arg) return usage();
      cmdCheck(arg);
      break;
    case "parts":
      cmdParts(arg);
      break;
    case "pcb": {
      const outDir = resolve(String(flags.get("out") ?? join("out", "pcb")));
      mkdirSync(outDir, { recursive: true });
      banner("PCB 生成（pcbnew + Freerouting）");
      const built = buildDesign(loadSpec(arg), { repair: true });
      const blocking = built.issuesAfter.filter((i) => i.severity === "error");
      if (blocking.length && !flags.get("force")) {
        console.log(`   ${C.red}✗ 有 ${blocking.length} 个未解决的 error，拒绝出板${C.reset}`);
        for (const e of blocking.slice(0, 5)) console.log(`     ${e.code} ${e.title} — ${e.detail}`);
        console.log(`   ${C.dim}修好后重跑，或加 --force 强制出板${C.reset}\n`);
        break;
      }
      // 多板时每块板独立出板：各自一个目录、一份 design.kicad_pcb
      const targets = boardTargets(built.model, outDir);
      let pcbFailed = false;
      for (const t of targets) {
        const tag = t.board ? `[${t.board}] ` : "";
        mkdirSync(t.dir, { recursive: true });
        const r = buildPcb(t.model, t.dir, { route: Boolean(flags.get("route")) });
        for (const l of r.log) console.log(`   ${tag}${l.startsWith("未") || l.includes("失败") ? C.yellow + "!" : C.green + "✓"}${C.reset} ${l}`);
        console.log(`\n   ${tag}板文件: ${r.pcbPath}`);
        console.log(`   DSN   : ${r.dsnPath}`);
        if (r.sesPath) console.log(`   SES   : ${r.sesPath}`);
        if (r.layoutPath) console.log(`   布局报告: ${r.layoutPath}`);
        if (!r.ok) {
          console.log(`\n${C.red}✗ ${tag}建板失败，未导出 Gerber / 钻孔${C.reset}\n`);
          pcbFailed = true;
          break;
        }
        // 邻近约束（晶振贴 MCU、去耦电容贴电源脚…）算“质量项”，不算“能不能造”：
        // 达不到就报出来并写进布局报告，但板子照样出，免得一条 1mm 的偏差卡住整条线。
        if (r.constraintViolations.length) {
          console.log(`\n${C.yellow}! ${tag}有 ${r.constraintViolations.length} 条布局邻近约束没达到（不影响出板，记在布局报告里）${C.reset}`);
          for (const v of r.constraintViolations) console.log(`   ${C.yellow}·${C.reset} ${v}`);
          console.log();
        }
        const fab = exportFabrication(r.pcbPath, t.dir);
        for (const l of fab.log) console.log(`   ${tag}${l.includes("失败") || l.includes("违规") || l.includes("未通过") || l.includes("缺失") ? C.yellow + "!" : C.green + "✓"}${C.reset} ${l}`);
        const pkg = writeFabPackage({ model: t.model, pcb: r, fab, outDir: t.dir, board: t.board });
        for (const l of pkg.log) console.log(`   ${tag}${l.includes("缺失") || l.includes("未") || l.includes("缺") ? C.yellow + "!" : C.green + "✓"}${C.reset} ${l}`);
        console.log(`   ${tag}制造包: ${pkg.zipPath}`);
        if (!flags.get("no-epro2")) {
          const ep = exportPcbEpro2(t.model, t.dir, r.pcbPath);
          for (const l of ep.log) {
            const bad = l.includes("失败") || l.includes("未检测");
            console.log(`   ${tag}${bad ? C.yellow + "!" : C.green + "✓"}${C.reset} ${l}`);
          }
          if (ep.ok) console.log(`   ${tag}立创工程: ${ep.path}`);
          else pcbFailed = true;
          if (ep.ok && ep.dfmOk === false) {
            pcbFailed = true;
            console.log(`   ${C.red}✗${C.reset} ${tag}DFM 红灯：${(ep.dfmBlockers ?? []).join("；")}`);
          }
          if (ep.ok && ep.geomOk === false) {
            pcbFailed = true;
            console.log(`   ${C.red}✗${C.reset} ${tag}几何连通性红灯：${(ep.geomBlockers ?? []).join("；")}`);
          }
          if (ep.dfmPath) console.log(`   ${C.dim}${tag}DFM 报告: ${ep.dfmPath}${C.reset}`);
          if (ep.geomPath) console.log(`   ${C.dim}${tag}几何报告: ${ep.geomPath}${C.reset}`);
        }
        if (!pkg.ready) {
          pcbFailed = true;
          console.log(`   ${C.yellow}!${C.reset} ${tag}制造包未就绪：${pkg.missingLcsc.length ? `缺料号 ${pkg.missingLcsc.join(", ")}` : "检查 DRC / 布局 / Gerber / CPL"}`);
        } else if (!pkg.assemblyReady) {
          console.log(`   ${C.yellow}!${C.reset} ${tag}裸板文件已就绪；SMT 未就绪（${fab.unconnected ?? "?"} 个未连接焊盘），加 --route 布线`);
        }
      }
      if (pcbFailed) {
        process.exitCode = 1;
        break;
      }
      console.log(`   ${C.dim}用 KiCad 打开 design.kicad_pcb 查看${C.reset}\n`);
      break;
    }
    case "lcsc": {
      const sub = positional[1];
      const partId = positional[2];
      const cnum = positional[3];
      if (sub === "set" && partId && cnum) {
        if (!isValidCnum(cnum)) {
          console.log(`${C.red}✗${C.reset} "${cnum}" 不是合法立创编号（应形如 C12345）`);
          break;
        }
        if (!getPart(partId)) {
          console.log(`${C.red}✗${C.reset} 器件库没有 ${partId}`);
          break;
        }
        setBinding(partId, {
          lcsc: cnum.toUpperCase(),
          verified: true,
          source: "manual",
          verifiedAt: new Date().toISOString(),
          price: flags.get("price") ? Number(flags.get("price")) : undefined,
          stock: flags.get("stock") ? Number(flags.get("stock")) : undefined,
        });
        console.log(`${C.green}✓${C.reset} ${partId} → ${cnum.toUpperCase()}`);
        break;
      }
      const rows = currentBindings(allParts());
      const done = rows.filter((r) => r.verified).length;
      console.log(`\n${C.bold}立创料号绑定${C.reset} ${C.dim}(${done}/${rows.length} 已核验)${C.reset}\n`);
      for (const r of rows) {
        const mark = r.verified ? `${C.green}✓` : `${C.yellow}·`;
        const extra = [r.price ? `$${r.price}` : "", r.stock ? `库存${r.stock}` : ""].filter(Boolean).join(" ");
        console.log(
          `  ${mark}${C.reset} ${r.partId.padEnd(18)} ${r.mpn.padEnd(26)} ${(r.lcsc ?? "—").padEnd(10)} ${C.dim}${extra}${C.reset}`,
        );
      }
      console.log(`\n${C.dim}补录：circuit lcsc set <partId> <C编号> [--price 1.2] [--stock 5000]${C.reset}\n`);
      break;
    }
    case "gen": {
      const prompt = positional.slice(1).join(" ");
      if (!prompt) return usage();
      const outDir = resolve(String(flags.get("out") ?? "out/generated"));
      banner("① 调用模型把需求转成 Design IR（带错误回环）");
      const { generateConverged } = await import("./agent/index.js");
      const maxRounds = Number(flags.get("rounds") ?? 4);
      const g = await generateConverged(prompt, {
        maxRounds,
        onRound: (r) => {
          const errs = r.errors.filter((e) => e.severity === "error");
          if (errs.length === 0) {
            console.log(`   ${C.green}✓${C.reset} 第 ${r.round} 轮：0 error（自动修复 ${r.repaired} 处）`);
          } else {
            console.log(`   ${C.yellow}!${C.reset} 第 ${r.round} 轮：${errs.length} 个 error，回灌模型`);
            for (const e of errs.slice(0, 3)) console.log(`     ${C.dim}${e.code} ${e.title}${C.reset}`);
          }
        },
      });
      if (!g.ok) {
        console.log(`\n   ${C.red}✗ ${g.rounds} 轮后仍有未解决 error，未出图${C.reset}\n`);
        mkdirSync(outDir, { recursive: true });
        writeFileSync(join(outDir, "spec.json"), JSON.stringify(g.design, null, 2));
        break;
      }
      mkdirSync(outDir, { recursive: true });
      const specPath = join(outDir, "spec.json");
      writeFileSync(specPath, JSON.stringify(g.design, null, 2));
      console.log(`   ${C.dim}→${C.reset} ${specPath}`);
      await cmdBuild(specPath, flags);
      break;
    }
    case "auto": {
      const prompt = positional.slice(1).join(" ");
      if (!prompt) return usage();
      const outDir = resolve(String(flags.get("out") ?? "out/auto"));
      banner("① 需求 → Design IR（带错误回环）");
      const { generateConverged } = await import("./agent/index.js");
      const g = await generateConverged(prompt, {
        maxRounds: Number(flags.get("rounds") ?? 4),
        onRound: (r) => {
          const errs = r.errors.filter((e) => e.severity === "error");
          console.log(
            errs.length === 0
              ? `   ${C.green}✓${C.reset} 第 ${r.round} 轮：0 error`
              : `   ${C.yellow}!${C.reset} 第 ${r.round} 轮：${errs.length} 个 error，回灌模型`,
          );
          for (const e of errs.slice(0, 3)) console.log(`     ${C.dim}${e.code} ${e.title}${C.reset}`);
        },
      });
      if (!g.ok) {
        mkdirSync(outDir, { recursive: true });
        writeFileSync(join(outDir, "spec.json"), JSON.stringify(g.design, null, 2));
        console.log(`\n   ${C.red}✗ ${g.rounds} 轮后仍有未解决 error，未出图${C.reset}\n`);
        process.exitCode = 1;
        break;
      }
      mkdirSync(outDir, { recursive: true });
      const specPath = join(outDir, "spec.json");
      writeFileSync(specPath, JSON.stringify(g.design, null, 2));
      console.log(`   ${C.dim}→${C.reset} ${specPath}`);

      const built = await cmdBuild(specPath, flags);
      if (!built) break;
      if (built.issuesAfter.some((i) => i.severity === "error")) {
        console.log(`${C.red}✗ 自检未通过，拒绝出板${C.reset}\n`);
        process.exitCode = 1;
        break;
      }

      banner("⑥ 出板（pcbnew + Freerouting + Gerber）");
      let autoFailed = false;
      const pcbTargets = boardTargets(built.model, outDir);
      for (const t of pcbTargets) {
        const tag = t.board ? `[${t.board}] ` : "";
        const pcb = buildPcb(t.model, t.dir, { route: !flags.get("no-route") });
        for (const l of pcb.log) console.log(`   ${tag}${l.includes("失败") || l.includes("未") ? C.yellow + "!" : C.green + "✓"}${C.reset} ${l}`);
        if (!pcb.ok) {
          console.log(`\n${C.red}✗ ${tag}建板失败，未导出 Gerber${C.reset}\n`);
          autoFailed = true;
          break;
        }
        if (pcb.constraintViolations.length) {
          console.log(`\n${C.yellow}! ${tag}${pcb.constraintViolations.length} 条布局邻近约束没达到（照常出板，记在报告里）${C.reset}`);
          for (const v of pcb.constraintViolations) console.log(`   ${C.yellow}·${C.reset} ${v}`);
          console.log();
        }
        const fab = exportFabrication(pcb.pcbPath, t.dir);
        for (const l of fab.log) {
          const bad = l.includes("失败") || l.includes("违规") || l.includes("未通过") || l.includes("缺失");
          console.log(`   ${tag}${bad ? C.yellow + "!" : C.green + "✓"}${C.reset} ${l}`);
        }
        const pkg = writeFabPackage({ model: t.model, pcb, fab, outDir: t.dir, board: t.board });
        for (const l of pkg.log) {
          const bad = l.includes("缺失") || l.includes("未") || l.includes("缺");
          console.log(`   ${tag}${bad ? C.yellow + "!" : C.green + "✓"}${C.reset} ${l}`);
        }
        console.log(`   ${C.dim}${tag}板文件 ${pcb.pcbPath} · 制造包 ${pkg.zipPath}${C.reset}`);
        if (!flags.get("no-epro2")) {
          const ep = exportPcbEpro2(t.model, t.dir, pcb.pcbPath);
          for (const l of ep.log) {
            const bad = l.includes("失败") || l.includes("未检测");
            console.log(`   ${tag}${bad ? C.yellow + "!" : C.green + "✓"}${C.reset} ${l}`);
          }
          if (ep.ok) console.log(`   ${C.dim}${tag}立创工程 ${ep.path}${C.reset}`);
          else autoFailed = true;
          if (ep.ok && ep.dfmOk === false) {
            autoFailed = true;
            console.log(`   ${C.red}✗${C.reset} ${tag}DFM 红灯：${(ep.dfmBlockers ?? []).join("；")}`);
          }
          if (ep.ok && ep.geomOk === false) {
            autoFailed = true;
            console.log(`   ${C.red}✗${C.reset} ${tag}几何连通性红灯：${(ep.geomBlockers ?? []).join("；")}`);
          }
          if (ep.dfmPath) console.log(`   ${C.dim}${tag}DFM 报告 ${ep.dfmPath}${C.reset}`);
          if (ep.geomPath) console.log(`   ${C.dim}${tag}几何报告 ${ep.geomPath}${C.reset}`);
        }
        if (!pkg.ready) {
          autoFailed = true;
          console.log(`   ${C.yellow}!${C.reset} ${tag}制造包未就绪：${pkg.missingLcsc.length ? `缺料号 ${pkg.missingLcsc.join(", ")}` : "检查 DRC / 布局 / Gerber / CPL"}`);
        } else if (!pkg.assemblyReady) {
          console.log(`   ${C.yellow}!${C.reset} ${tag}裸板文件已就绪；SMT 未就绪（${fab.unconnected ?? "?"} 个未连接焊盘）`);
        }
      }
      if (autoFailed) {
        process.exitCode = 1;
        break;
      }
      console.log(`\n${C.green}${C.bold}全链路完成${C.reset} → ${outDir}`);
      console.log(`  原理图 ${C.cyan}${join(outDir, "report.html")}${C.reset}`);
      console.log(
        `  板文件 ${C.cyan}${pcbTargets.map((t) => join(t.dir, "design.kicad_pcb")).join(" / ")}${C.reset}\n`,
      );
      break;
    }
    case "epru": {
      const outDir = resolve(String(flags.get("out") ?? join("out", "epru")));
      const name = String(flags.get("name") ?? "circuit-slice");
      banner(`立创EDA 原生工程最小切片（.epro2 · ${name}）`);
      const result = writeEpro2(outDir, { title: name, parts: sliceParts() });
      console.log(`   ${C.dim}→${C.reset} ${result.zipPath}`);
      console.log(`   ${C.dim}→${C.reset} ${result.epruPath}`);
      const check = checkEpru(readFileSync(result.epruPath, "utf8"));
      const s = check.stats;
      console.log(
        `   文档 ${s.docs}（符号 ${s.symbols} / 封装 ${s.footprints} / 器件 ${s.devices}）· 组件 ${s.components} · 导线 ${s.nets}`,
      );
      if (check.ok) {
        console.log(
          `   ${C.green}✓ 结构自检通过${C.reset}：${s.pins} 个引脚全部落在导线端点上，每个组件的封装都指向工程内的 FOOTPRINT 文档`,
        );
      } else {
        for (const p of check.problems) console.log(`   ${C.red}✗${C.reset} ${p}`);
        process.exitCode = 1;
      }
      console.log(`\n   ${C.dim}把这个 .epro2 拖进立创EDA 专业版，再点「原理图 → 转 PCB」验证封装是否报错${C.reset}\n`);
      break;
    }
    case "epro2": {
      if (!arg) return usage();
      const outDir = resolve(String(flags.get("out") ?? join("out", "epro2")));
      const name = String(flags.get("name") ?? `lceda-${basename(arg).replace(/\.[^.]+$/, "")}`);
      banner(`立创EDA 原生工程（.epro2 · ${name}）`);

      const built = buildDesign(loadSpec(arg), { repair: flags.get("no-repair") ? false : true });
      const blocking = built.issuesAfter.filter((i) => i.severity === "error");
      if (blocking.length) {
        console.log(`   ${C.red}✗ 有 ${blocking.length} 个未解决的 error，拒绝导出${C.reset}`);
        for (const e of blocking.slice(0, 5)) console.log(`     ${e.code} ${e.title} — ${e.detail}`);
        console.log(`   ${C.dim}先修好设计再导出${C.reset}\n`);
        process.exitCode = 1;
        break;
      }

      // 多板时每块板各出一份 .epro2（各自独立 PCB，不能拍扁成一张原理图）
      for (const t of boardTargets(built.model, outDir)) {
        const tag = t.board ? `[${t.board}] ` : "";
        const title = t.board ? `${name}-${t.board}` : name;
        const d = buildDesignEpro2(t.model);
        const result = writeEpro2(t.dir, {
          title,
          pages: d.pages,
        });
        console.log(`   ${C.dim}→${C.reset} ${result.zipPath}`);
        console.log(`   ${C.dim}→${C.reset} ${result.epruPath}`);

        const check = checkEpru(readFileSync(result.epruPath, "utf8"), {
          expectedPages: d.pages.length,
          required: new Set(t.model.nets.flatMap((n) => n.nodes.map((nd) => `${nd.ref}.${nd.pin}`))),
        });
        const s = check.stats;
        console.log(
          `   ${tag}文档 ${s.docs}（符号 ${s.symbols} / 封装 ${s.footprints} / 器件 ${s.devices}）· ${s.pages} 页 · 组件 ${s.components} · 导线 ${s.nets} · 引脚 ${s.pins}`,
        );

        const bySource = new Map<string, string[]>();
        for (const c of d.coverage) {
          const key = `${c.source}|${c.footprint}`;
          const list = bySource.get(key) ?? [];
          list.push(c.ref);
          bySource.set(key, list);
        }
        for (const [key, refs] of bySource) {
          const [source, footprint] = key.split("|");
          const mark = source === "verified" || source === "lceda-sample" ? C.green + "✓" : C.yellow + "·";
          console.log(`   ${tag}${mark}${C.reset} ${footprint.padEnd(18)} ${C.dim}${source}${C.reset}  ${refs.join(" ")}`);
        }

        if (check.ok) {
          const un = check.unconnected.length;
          console.log(
            `   ${tag}${C.green}✓ 结构自检通过${C.reset}：${s.pins} 个引脚中 ${s.pins - un} 个按设计连到导线${
              un ? `，${un} 个本来就没接网络（已放 ${d.pages.reduce((n, p) => n + p.unusedPins.length, 0)} 个非连接标识）` : ""
            }`,
          );
        } else {
          for (const p of check.problems) console.log(`   ${tag}${C.red}✗${C.reset} ${p}`);
          process.exitCode = 1;
        }
      }
      console.log(
        `\n   ${C.dim}导入立创EDA 专业版后用新工程名打开，再点「原理图 → 转 PCB」；标 · 的封装尺寸还没在立创核对${C.reset}\n`,
      );
      break;
    }
    case "import": {
      if (!arg) return usage();
      const { importEpro2 } = await import("./import/epro2.js");
      const out = resolve(String(flags.get("out") ?? join("out", "import", `${basename(arg).replace(/\.[^.]+$/, "")}.json`)));
      banner(`导入立创工程（${basename(arg)}）`);
      const { design, report } = importEpro2(arg);
      mkdirSync(dirname(out), { recursive: true });
      writeFileSync(out, `${JSON.stringify(design, null, 2)}\n`, "utf8");

      console.log(`   ${report.pages} 页 · ${report.components} 器件 · ${report.nets} 网络 · ${report.nodes} 个连接点`);
      console.log(
        `   引脚命中率 ${(report.hitRate * 100).toFixed(1)}%（${report.connectedPins}/${report.pins - report.declaredNc}${
          report.declaredNc ? `，另有 ${report.declaredNc} 个脚明确不接` : ""
        }）${report.floatingPins.length ? `，悬空 ${report.floatingPins.length}` : ""}`,
      );
      const how = Object.entries(report.matched)
        .map(([k, n]) => `${k} ${n}`)
        .join(" / ");
      console.log(`   器件匹配：${how || "无"}`);
      if (report.unmatched.length) {
        console.log(`   ${C.yellow}${report.unmatched.length} 个未命中本地库${C.reset}：${report.unmatched.map((u) => `${u.ref}(${u.value || u.mpn || "?"})`).join(" ")}`);
        console.log(`   ${C.dim}这些器件写成 MISSING-xxx，check 会以 ERC002 点名；用补丁 setPart 换成库里的料号即可${C.reset}`);
      }
      for (const w of report.warnings.slice(0, 6)) console.log(`   ${C.yellow}!${C.reset} ${w}`);
      if (report.warnings.length > 6) console.log(`   ${C.dim}… 其余 ${report.warnings.length - 6} 条见报告${C.reset}`);
      console.log(`\n   ${C.dim}→${C.reset} ${out}`);
      console.log(`   ${C.dim}下一步：circuit check 看导入后还剩哪些问题，或直接 build 出原理图${C.reset}\n`);
      break;
    }
    case "board-ir": {
      if (!arg) return usage();
      const { checkBoardIrSource } = await import("./pcb/board-ir.js");
      const irPath = resolve(arg);
      banner(`板级 IR（${basename(irPath)}）`);
      let ir: {
        schema?: string;
        title?: string;
        board?: { width?: number; height?: number };
        stackup?: { copperLayers?: number };
        components?: unknown[];
        tracks?: unknown[];
        vias?: unknown[];
        pours?: unknown[];
        nets?: unknown[];
        source?: { kind?: string; path?: string; bytes?: number; sha256?: string };
        warnings?: string[];
      };
      try {
        ir = JSON.parse(readFileSync(irPath, "utf8"));
      } catch {
        console.log(`${C.red}✗${C.reset} 读不出 ${irPath}（不是 JSON 或文件不存在）`);
        process.exitCode = 1;
        break;
      }
      console.log(
        `   ${C.dim}${ir.schema ?? "(无 schema)"}${C.reset} · ${ir.title ?? "(无标题)"} · ` +
          `${ir.board?.width ?? 0}×${ir.board?.height ?? 0}mm · ${ir.stackup?.copperLayers ?? "?"} 层`,
      );
      console.log(
        `   ${ir.components?.length ?? 0} 器件 · ${ir.tracks?.length ?? 0} 走线 · ${ir.vias?.length ?? 0} 过孔 · ` +
          `${ir.pours?.length ?? 0} 铺铜 · ${ir.nets?.length ?? 0} 网络`,
      );
      if (ir.warnings?.length) console.log(`   ${C.yellow}!${C.reset} ${ir.warnings.length} 条生成告警`);

      const boardPath = resolve(String(flags.get("pcb") ?? ir.source?.path ?? ""));
      if (!ir.source?.path && !flags.get("pcb")) {
        console.log(`\n   ${C.dim}这份 IR 没记源文件路径，给 --pcb <板文件> 才能核对${C.reset}\n`);
        break;
      }
      const check = checkBoardIrSource(irPath, boardPath);
      const label =
        check.status === "ok"
          ? `${C.green}✓ 来源对得上${C.reset}`
          : check.status === "stale"
            ? `${C.red}✗ 来源对不上${C.reset}`
            : `${C.yellow}? 无法确认${C.reset}`;
      console.log(`\n   ${label} ${check.message}`);
      if (check.status === "stale") {
        console.log(`   ${C.dim}这份 board-ir.json 是旧板留下的，基于它的检查结论不能用在当前板上；重新出一遍 pcb 即可${C.reset}`);
        process.exitCode = 1;
      }
      console.log("");
      break;
    }
    case "doctor":
      cmdDoctor();
      break;
    case "serve": {
      const port = Number(flags.get("port") ?? 5178);
      process.env.PORT = String(port);
      await import("./server.js");
      break;
    }
    default:
      usage();
  }
}

main().catch((e) => {
  console.error(`${C.red}失败${C.reset}: ${describeParseError(e)}`);
  process.exitCode = 1;
});
