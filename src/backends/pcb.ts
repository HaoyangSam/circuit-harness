import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import type { DesignModel } from "../model.js";
import { buildPcbSpec, type PcbSpec } from "../emit/pcb.js";
import { buildDesignEpro2 } from "../emit/epro2-design.js";
import { writeEpro2 } from "../emit/epru.js";
import { writeGeneratedFootprints } from "../emit/kicad-fp.js";
import { writeLcedaBundle } from "../emit/lceda.js";
import { findKicadCli, findKicadPython, officialFootprintExists } from "./kicad.js";
import { findFreerouting } from "./freerouting.js";
import { checkBoardIrSource } from "../pcb/board-ir.js";
import { collectToolchain } from "../util/toolchain.js";
import { buildIso } from "../util/clock.js";

export { findFreerouting } from "./freerouting.js";

/**
 * PCB 后端：复用 KiCad 自带的 pcbnew（Python 绑定）与 Freerouting。
 * 我们不自己画焊盘、不自己写布线算法。
 */

function run(cmd: string, args: string[], timeoutMs = 120000) {
  const r = spawnSync(cmd, args, { encoding: "utf8", timeout: timeoutMs });
  return {
    ok: r.status === 0,
    out: `${r.stdout ?? ""}${r.stderr ?? ""}`.trim(),
    status: r.status,
  };
}

export interface FabResult {
  drcPath?: string;
  drcOk?: boolean;
  /** DRC 规则错误数（不含未连接焊盘） */
  drcErrors?: number;
  /** DRC 警告数（丝印压焊盘等，不阻断下单） */
  drcWarnings?: number;
  /** 未连接焊盘数；布线后应为 0 */
  unconnected?: number;
  gerberDir?: string;
  log: string[];
}

function parseDrcReport(path: string): {
  errors?: number;
  warnings?: number;
  unconnected?: number;
  footprintErrors?: number;
} {
  if (!existsSync(path)) return {};
  const text = readFileSync(path, "utf8");
  const count = (re: RegExp) => (text.match(re) ?? []).length;
  const num = (re: RegExp) => {
    const m = re.exec(text);
    return m ? Number(m[1]) : undefined;
  };
  return {
    errors: count(/;\s*error\s*$/gm),
    warnings: count(/;\s*warning\s*$/gm),
    unconnected: num(/^\*\* Found (\d+) unconnected pads \*\*$/m),
    footprintErrors: num(/^\*\* Found (\d+) Footprint errors \*\*$/m),
  };
}

/** 出板文件：DRC + Gerber + 钻孔，全部调用 kicad-cli */
export function exportFabrication(pcbPath: string, outDir: string): FabResult {
  const log: string[] = [];
  const cli = findKicadCli();
  if (!cli) {
    log.push("未检测到 kicad-cli，跳过着 Gerber 导出");
    return { log };
  }

  const drcPath = join(outDir, "drc.rpt");
  const drc = run(cli, ["pcb", "drc", "--severity-all", "--output", drcPath, pcbPath], 180000);
  const report = parseDrcReport(drcPath);
  const footprintErrors = report.footprintErrors ?? 0;
  const unconnected = report.unconnected ?? 0;
  const ruleErrors = Math.max(0, (report.errors ?? 0) - unconnected);
  // kicad-cli 在只有 warning 时也返回非 0；能否下单看规则 error 和未连接，不看 warning
  const drcRan = existsSync(drcPath);
  const drcOk = drcRan && ruleErrors === 0 && footprintErrors === 0 && unconnected === 0;
  if (drcOk) {
    log.push(
      `PCB DRC：规则错误 0，警告 ${report.warnings ?? 0}，未连接 ${unconnected}`,
    );
  } else {
    log.push(
      `PCB DRC 未通过：规则错误 ${ruleErrors}，警告 ${report.warnings ?? "?"}，未连接 ${unconnected}（见 drc.rpt）`,
    );
  }

  const gerberDir = join(outDir, "gerbers");
  mkdirSync(gerberDir, { recursive: true });
  const g = run(cli, ["pcb", "export", "gerbers", "--output", gerberDir + "\\\\", pcbPath], 180000);
  log.push(g.ok ? `Gerber 已导出 → ${gerberDir}` : `Gerber 导出失败：${g.out.split("\n").slice(-2).join(" | ")}`);

  const d = run(cli, ["pcb", "export", "drill", "--output", gerberDir + "\\\\", pcbPath], 180000);
  log.push(d.ok ? "钻孔文件已导出" : `钻孔导出失败：${d.out.split("\n").slice(-2).join(" | ")}`);

  return {
    drcPath,
    drcOk,
    drcErrors: ruleErrors,
    drcWarnings: report.warnings,
    unconnected: report.unconnected,
    gerberDir,
    log,
  };
}

export interface PcbLayoutIssue {
  a?: string;
  b?: string;
  gapMm?: number;
}

export interface PcbDecapCheck {
  cap: string;
  kind?: "power" | "crystal" | "signal";
  net: string;
  nearestRef: string;
  nearestPad: string;
  distanceMm: number;
  limitMm: number;
  ok: boolean;
}

export interface PcbLayoutReport {
  ok: boolean;
  board: { widthMm: number; heightMm: number; copperLayers?: number; thicknessMm?: number };
  minClearanceMm: number;
  components: Array<{ ref: string; x: number; y: number; w: number; h: number; edgeMm: number }>;
  overlaps: PcbLayoutIssue[];
  tightSpacing?: PcbLayoutIssue[];
  outside: string[];
  connectors: Array<{ ref: string; edgeMm: number; ok: boolean }>;
  decoupling: PcbDecapCheck[];
  /** 关键网络布局约束的实测结果（晶振/复位/去耦/贴边） */
  constraints?: PcbConstraintCheck[];
  constraintNotes?: string[];
  violations: string[];
  warnings: string[];
}

export interface PcbConstraintCheck {
  kind: "near" | "edge";
  a?: string;
  b?: string;
  ref?: string;
  maxMm?: number;
  edgeMm?: number;
  nets?: string[];
  gapMm?: number;
  ok: boolean;
  moved?: boolean;
}

export interface PcbFinishReport {
  ok: boolean;
  board?: { widthMm: number; heightMm: number; copperLayers: number };
  silkscreen?: { moved: number; unresolved: number; overlaps: number; overlapRefs?: string[] };
  gndPour?: { zones: number; filled: boolean };
  stitchingVias?: number;
  viaInPad?: string[];
  widenedTracks?: number;
  chamferedCorners?: number;
  trackCorners?: { sharp: number; right: number };
  /** 收尾阶段自动补上的“差一点点就连上”的断头线数量 */
  stitchedTracks?: number;
  stitchSkipped?: Array<{ ref: string; pad: string; net: string; reason: string }>;
  /** 删掉的零长度碎线（<0.05mm） */
  prunedTracks?: number;
  /** 多支路汇点锐角分叉的自动改接记录 */
  acuteJunctionFixes?: Array<{ net: string; at: number[]; to: number[]; mode: string }>;
  violations?: string[];
  warnings?: string[];
}

export interface PcbResult {  specPath: string;
  pcbPath: string;
  dsnPath: string;
  sesPath?: string;
  routed: boolean;
  /** 未满足的 layoutHints 约束 */
  constraintViolations: string[];
  /** 布局评审报告；pcb_layout.py 未产出时为 undefined */
  layout?: PcbLayoutReport;
  layoutPath?: string;
  /** 出板收尾报告（丝印/铺铜/缝合孔/走线审计）；pcb_finish.py 未产出时为 undefined */
  finish?: PcbFinishReport;
  finishPath?: string;
  /** 布局评审的非阻断警告（连接器贴边、去耦距离） */
  layoutWarnings?: string[];
  /** 本次运行的 provenance manifest（工具链版本、输入/输出指纹） */
  runManifestPath?: string;
  /** 板子是否真的建出来了；false 时下游绝不能导 Gerber */
  ok: boolean;
  log: string[];
}

export interface PcbEpro2Result {
  ok: boolean;
  path?: string;
  irPath?: string;
  dfmPath?: string;
  dfmOk?: boolean;
  dfmBlockers?: string[];
  geomPath?: string;
  geomOk?: boolean;
  geomBlockers?: string[];
  log: string[];
}

/**
 * 把已经布好的 KiCad 板写成真正的立创 .epro2（不是只有层栈的空壳）。
 * 先复用原理图发射器生成带封装/器件的工程壳，再由 Python 的 pcbnew
 * 适配器写入 BoardIR 与 PCB 记录。
 */
export function exportPcbEpro2(model: DesignModel, outDir: string, pcbPath: string): PcbEpro2Result {
  const log: string[] = [];
  const py = findKicadPython();
  if (!py) return { ok: false, log: ["未检测到 KiCad Python（pcbnew），无法写回 .epro2"] };

  let basePath = "";
  try {
    const d = buildDesignEpro2(model);
    const title = `lceda-${basename(outDir)}`;
    const base = writeEpro2(outDir, { title, pages: d.pages });
    basePath = base.zipPath;
    log.push(`原理图工程壳：${basePath}`);
  } catch (e) {
    return { ok: false, log: [`生成 .epro2 工程壳失败：${e instanceof Error ? e.message : String(e)}`] };
  }

  const outPath = join(outDir, `lceda-${basename(outDir)}-pcb.epro2`);
  const irPath = join(outDir, "board-ir.json");
  const r = spawnSync(
    py,
    [
      resolve("tools", "kicad_pcb_ir.py"),
      "--pcb", pcbPath,
      "--base", basePath,
      "--out", outPath,
      "--ir", irPath,
      "--corner-radius", "2.0",
    ],
    { cwd: resolve("."), encoding: "utf8", timeout: 180000 },
  );
  const text = `${r.stdout ?? ""}${r.stderr ?? ""}`.trim();
  for (const line of text.split("\n").filter(Boolean)) log.push(line);
  if (r.status !== 0) {
    log.push(`写回 .epro2 失败（退出码 ${r.status ?? "?"}）`);
    return { ok: false, log };
  }

  // 写回成功不等于这份 board-ir.json 说的是这块板：核对源文件指纹，
  // 对不上（板子在流水线中途被重写、或 IR 是上一版留下的）就必须当场拒绝，
  // 否则后面所有基于 IR 的结论都是对着旧板说的。
  const srcCheck = checkBoardIrSource(irPath, pcbPath);
  log.push(`BoardIR 来源核对：${srcCheck.message}`);
  if (srcCheck.status === "stale" || srcCheck.status === "no-ir") return { ok: false, log };

  // 写回成功不等于能出板：立刻跑同一套 DFM。红灯（blocker）会作为
  // dfmOk=false 返回，CLI 据此拒绝把这块板当成“可交付”。
  const dfmPath = join(outDir, "dfm.json");
  const dfm = spawnSync(
    py,
    [resolve("tools", "pcb_dfm.py"), outPath, "--json", dfmPath, "--keepouts", irPath],
    { cwd: resolve("."), encoding: "utf8", timeout: 120000 },
  );
  const dfmText = `${dfm.stdout ?? ""}${dfm.stderr ?? ""}`.trim();
  for (const line of dfmText.split("\n").filter(Boolean)) log.push(line);
  let dfmOk = dfm.status === 0;
  let dfmBlockers: string[] = [];
  try {
    const report = JSON.parse(readFileSync(dfmPath, "utf8")) as {
      findings?: Array<{ severity?: string; rule?: string; title?: string }>;
    };
    dfmBlockers = (report.findings ?? [])
      .filter((f) => f.severity === "blocker")
      .map((f) => `${f.rule ?? "?"} ${f.title ?? ""}`.trim());
    dfmOk = dfmBlockers.length === 0;
  } catch {
    log.push("DFM 报告读取失败；按未通过处理");
    dfmOk = false;
    dfmBlockers = ["DFM 报告不可读"];
  }
  log.push(dfmOk ? "DFM 通过（无红灯）" : `DFM 未通过：${dfmBlockers.join("；")}`);

  // DFM 只能说明“做出来像不像一块板”，说明不了“连没连上”。坐标写回
  // 层一旦偏了，板子看着完整、实际是断的，所以再加一道结构级连通性门禁。
  const geomPath = join(outDir, "geom.json");
  const geom = spawnSync(
    py,
    [resolve("tools", "pcb_geom_check.py"), outPath, "--json", geomPath, "--own"],
    { cwd: resolve("."), encoding: "utf8", timeout: 120000 },
  );
  for (const line of `${geom.stdout ?? ""}${geom.stderr ?? ""}`.trim().split("\n").filter(Boolean)) {
    log.push(line);
  }
  let geomOk = geom.status === 0;
  let geomBlockers: string[] = [];
  try {
    const report = JSON.parse(readFileSync(geomPath, "utf8")) as {
      blockers?: Array<{ rule?: string; title?: string }>;
    };
    geomBlockers = (report.blockers ?? []).map((b) => `${b.rule ?? "?"} ${b.title ?? ""}`.trim());
    geomOk = geomBlockers.length === 0;
  } catch {
    log.push("几何连通性报告读取失败；按未通过处理");
    geomOk = false;
    geomBlockers = ["几何检查报告不可读"];
  }
  log.push(geomOk ? "几何连通性通过（无悬空端点/短路/空铺铜）" : `几何连通性未通过：${geomBlockers.join("；")}`);
  return { ok: true, path: outPath, irPath, dfmPath, dfmOk, dfmBlockers, geomPath, geomOk, geomBlockers, log };
}


function buildPcbInner(model: DesignModel, outDir: string, opts: { route?: boolean } = {}): PcbResult {
  const log: string[] = [];
  const specPath = join(outDir, "pcb-spec.json");
  const pcbPath = join(outDir, "design.kicad_pcb");
  const dsnPath = join(outDir, "design.dsn");
  const sesPath = join(outDir, "design.ses");

  let spec: PcbSpec;
  try {
    // 传真实的官方库检查：封装名对得上、库里也真有这个件，才交给 pcbnew
    spec = buildPcbSpec(model, { footprintExists: officialFootprintExists });
  } catch (e) {
    log.push(`封装解析失败：${e instanceof Error ? e.message : String(e)}`);
    return { specPath, pcbPath, dsnPath, routed: false, ok: false, log, constraintViolations: [] };
  }

  for (const note of spec.fallbackNotes ?? []) log.push(`! ${note}`);

  // 官方库里没有的封装用样本几何生成本地 .kicad_mod，pcb_layout.py 优先从这里加载
  const { generated, ...body } = spec;
  if (generated?.length) {
    const libs = writeGeneratedFootprints(outDir, generated);
    body.footprintLibs = libs;
    log.push(`本地生成封装 ${generated.length} 个 → ${libs.gen}`);
  }
  writeFileSync(specPath, JSON.stringify(body, null, 2), "utf8");

  const py = findKicadPython();
  if (!py) {
    log.push("未检测到 KiCad Python（pcbnew），跳过 PCB 生成");
    return { specPath, pcbPath, dsnPath, routed: false, ok: false, log, constraintViolations: [] };
  }

  const layoutPath = join(outDir, "pcb-layout-report.json");
  rmSync(layoutPath, { force: true });

  const build = run(py, [resolve("tools", "pcb_layout.py"), specPath, pcbPath, dsnPath], 180000);
  log.push(build.ok ? "建板与 DSN 导出成功" : `建板失败：${build.out.split("\n").slice(-3).join(" | ")}`);
  // 布局约束由 pcb_layout.py 执行并复核，违反的会以 CONSTRAINT_FAIL 打印出来
  const constraintViolations = build.out
    .split("\n")
    .filter((l) => l.startsWith("CONSTRAINT_FAIL:"))
    .map((l) => l.replace("CONSTRAINT_FAIL:", "").trim());
  for (const v of constraintViolations) log.push(`布局约束未满足：${v}`);
  const fixed = build.out
    .split("\n")
    .filter((l) => l.startsWith("constraint_fix:"))
    .map((l) => l.replace("constraint_fix:", "").trim());
  for (const f of fixed) log.push(`按约束调整布局：${f}`);
  if (!build.ok) return { specPath, pcbPath, dsnPath, routed: false, ok: false, log, constraintViolations };

  let layout: PcbLayoutReport | undefined;
  if (existsSync(layoutPath)) {
    try {
      layout = JSON.parse(readFileSync(layoutPath, "utf8")) as PcbLayoutReport;
    } catch (e) {
      log.push(`布局评审报告解析失败：${e instanceof Error ? e.message : String(e)}`);
    }
  }
  const layoutWarnings = layout?.warnings ?? [];
  if (layout) {
    log.push(
      `布局评审：板框 ${layout.board.widthMm}×${layout.board.heightMm}mm，重叠 ${layout.overlaps.length}，越界 ${layout.outside.length}，警告 ${layout.warnings.length}`,
    );
    for (const w of layout.warnings) log.push(`布局警告：${w}`);
    if (!layout.ok) log.push(`布局评审未通过：${layout.violations.join("；")}`);
  }

  if (layout && !layout.ok) {
    return { specPath, pcbPath, dsnPath, routed: false, ok: false, log, constraintViolations, layout, layoutPath, layoutWarnings };
  }

  if (!opts.route)
    return {
      specPath,
      pcbPath,
      dsnPath,
      routed: false,
      ok: true,
      log,
      constraintViolations,
      layout,
      layoutPath,
      layoutWarnings,
    };

  const jar = findFreerouting();
  if (!jar) {
    log.push("未找到 freerouting.jar（tools/freerouting.jar），跳过布线");
    return {
      specPath,
      pcbPath,
      dsnPath,
      routed: false,
      ok: true,
      log,
      constraintViolations,
      layout,
      layoutPath,
      layoutWarnings,
    };
  }

  // 参数不是随手写的，每个都是踩过坑之后定的：
  //   -Xmx2g  —— Freerouting 曾经在 12 核机器上跑到 4.4GB、烧 12 分钟 CPU 还不出结果，
  //              把整台机器拖死。给个硬上限，宁可它早失败。
  //   -mt 2    —— 默认线程数是「逻辑核数/2」，12 核就是 6 线程，内存随线程数涨。
  //              这块板不到 200 段线，2 线程足够，行为也更稳定。
  //   -mp 30   —— 之前是 100 遍。这个尺寸的板 30 遍早就收敛了，多出来的只有时间。
  const route = run(
    "java",
    ["-Xmx2g", "-jar", jar, "-de", dsnPath, "-do", sesPath, "-mp", "30", "-mt", "2"],
    240000,
  );
  log.push(
    route.ok
      ? "Freerouting 布线完成"
      : `布线失败或超时（${Math.round(240000 / 1000)}s）：${route.out.split("\n").slice(-3).join(" | ") || "无输出"}`,
  );
  if (!route.ok || !existsSync(sesPath)) return { specPath, pcbPath, dsnPath, routed: false, ok: true, log, constraintViolations };

  const imp = run(py, [resolve("tools", "pcb_import_ses.py"), pcbPath, sesPath], 180000);
  log.push(imp.ok ? `SES 回导成功：${imp.out.split("\n").filter((l) => l.startsWith("tracks") || l.startsWith("vias")).join(" ")}` : `SES 回导失败：${imp.out}`);

  // 布线后收尾：位号丝印、GND 铺铜/缝合孔、盘中孔与走线角度审计
  const finishPath = join(outDir, "pcb-finish-report.json");
  rmSync(finishPath, { force: true });
  let finish: PcbFinishReport | undefined;
  if (imp.ok) {
    const fin = run(py, [resolve("tools", "pcb_finish.py"), pcbPath, outDir, specPath], 180000);
    log.push(fin.ok ? "PCB 收尾完成（丝印 / GND 铺铜 / 走线审计）" : `PCB 收尾失败：${fin.out.split("\n").slice(-3).join(" | ")}`);
    if (existsSync(finishPath)) {
      try {
        finish = JSON.parse(readFileSync(finishPath, "utf8")) as PcbFinishReport;
        log.push(
          `收尾报告：丝印移动 ${finish.silkscreen?.moved ?? 0}，压焊盘 ${finish.silkscreen?.overlaps ?? 0}，` +
            `GND 区 ${finish.gndPour?.zones ?? 0}（${finish.gndPour?.filled ? "已填充" : "未填充"}），` +
            `缝合孔 ${finish.stitchingVias ?? 0}，盘中孔 ${finish.viaInPad?.length ?? 0}，` +
            `直角/锐角 ${finish.trackCorners?.right ?? 0}/${finish.trackCorners?.sharp ?? 0}`,
        );
        for (const v of finish.violations ?? []) log.push(`收尾未通过：${v}`);
      } catch (e) {
        log.push(`收尾报告解析失败：${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }

  // 原理图与 PCB 同包导入，立创EDA 才会自动关联封装（官方文档明确说明）
  const bundle = writeLcedaBundle(outDir);
  if (bundle) log.push(`立创EDA 导入包：${bundle.path}（含 ${bundle.included.length} 个文件，原理图+PCB 同包可自动关联封装）`);

  return {
    specPath,
    pcbPath,
    dsnPath,
    sesPath,
    routed: imp.ok,
    ok: imp.ok && (finish?.ok ?? true),
    log,
    constraintViolations,
    layout,
    layoutPath,
    finish,
    finishPath: existsSync(finishPath) ? finishPath : undefined,
    layoutWarnings,
  };
}

function fileSha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/**
 * Run manifest：一次 PCB 运行的 provenance（输入指纹、输出文件、工具链版本）。
 * 写到 outDir/run-manifest.json，失败也写，方便定位「是哪套环境跑出的结果」。
 * 与制造包里的 manufacturing.json 互补：后者是给下单用的，这份是给复现用的。
 */
function writeRunManifest(outDir: string, model: DesignModel, opts: { route?: boolean }, result: PcbResult): string {
  mkdirSync(outDir, { recursive: true });
  const manifestPath = join(outDir, "run-manifest.json");
  const sources: Record<string, string | undefined> = {
    spec: result.specPath,
    pcb: result.pcbPath,
    dsn: result.dsnPath,
    ses: result.sesPath,
    layoutReport: result.layoutPath,
    finishReport: result.finishPath,
  };
  const outputs: Record<string, { file: string; bytes: number; sha256: string }> = {};
  for (const [key, p] of Object.entries(sources)) {
    if (p && existsSync(p)) outputs[key] = { file: basename(p), bytes: statSync(p).size, sha256: fileSha256(p) };
  }
  const manifest = {
    schema: "circuit-harness/run-manifest@1",
    generatedAt: buildIso(),
    command: "pcb",
    options: { route: Boolean(opts.route) },
    design: {
      name: model.design.meta.name,
      title: model.design.requirements.title,
      rev: model.design.meta.rev,
    },
    result: {
      ok: result.ok,
      routed: result.routed,
      layoutOk: result.layout?.ok ?? null,
      finishOk: result.finish?.ok ?? null,
      drcWarnings: result.layoutWarnings?.length ?? null,
    },
    toolchain: collectToolchain(),
    outputs,
  };
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");
  return manifestPath;
}

export function buildPcb(model: DesignModel, outDir: string, opts: { route?: boolean } = {}): PcbResult {
  const result = buildPcbInner(model, outDir, opts);
  try {
    result.runManifestPath = writeRunManifest(outDir, model, opts, result);
  } catch (e) {
    result.log.push(`run manifest 写入失败：${e instanceof Error ? e.message : String(e)}`);
  }
  return result;
}
