import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import type { DesignModel, ResolvedComponent } from "../model.js";
import type { FabResult, PcbResult } from "../backends/pcb.js";
import { writeZip } from "./zip.js";
import { buildIso } from "../util/clock.js";

/**
 * 一键制造包：把 Gerber / 钻孔 / JLCPCB BOM / CPL / 清单打成一个目录 + zip。
 *
 * 约定：
 * - BOM 用 JLCPCB 四列格式，包含全部器件（THT 也要采购，只是不贴片）。
 * - CPL 只含 SMD 器件，由 tools/pcb_layout.py 从 pcbnew 直接写出。
 * - 坐标沿用 KiCad `pcb export pos` 的 Y 负向约定，符合 JLCPCB 官方 KiCad 教程。
 * - 缺立创编号、DRC 未过、布局评审未过、Gerber/CPL 缺失时仍出包，但 ready=false。
 */

export interface FabBomRow {
  comment: string;
  footprint: string;
  refs: string[];
  lcsc: string | null;
}

export interface FabPackageResult {
  dir: string;
  bomPath: string;
  cplPath: string;
  manifestPath: string;
  zipPath: string;
  ready: boolean;
  /** 全部网络已连接，SMT 贴片可直接下单；未布线时为 false */
  assemblyReady: boolean;
  missingLcsc: string[];
  bomRows: number;
  cplRows: number;
  log: string[];
}

const SMD_LCSC = /^C\d+$/;

function csvCell(value: string | number): string {
  return `"${String(value).replace(/"/g, '""')}"`;
}

function refKey(ref: string): [string, number] {
  const m = /^([A-Za-z]+)(\d+)$/.exec(ref);
  return m ? [m[1], Number(m[2])] : [ref, 0];
}

function compareRefs(a: string, b: string): number {
  const [ap, an] = refKey(a);
  const [bp, bn] = refKey(b);
  return ap === bp ? an - bn : ap.localeCompare(bp, "en");
}

function componentComment(c: ResolvedComponent): string {
  return c.value || c.part.mpn || c.part.id;
}

function componentFootprint(c: ResolvedComponent): string {
  return c.lcscFootprint || c.footprint.split(":").pop() || c.footprint;
}

/** JLCPCB BOM：Comment,Designator,Footprint,LCSC Part Number */
export function bomJlcpcbRows(model: DesignModel): FabBomRow[] {
  const map = new Map<string, FabBomRow>();
  for (const c of model.components) {
    const comment = componentComment(c);
    const footprint = componentFootprint(c);
    const lcsc = c.lcsc?.toUpperCase() ?? null;
    const key = `${lcsc ?? ""}|${footprint}|${comment}`;
    const row = map.get(key) ?? { comment, footprint, refs: [], lcsc };
    row.refs.push(c.ref);
    map.set(key, row);
  }
  const rows = [...map.values()];
  for (const r of rows) r.refs.sort(compareRefs);
  rows.sort((a, b) => compareRefs(a.refs[0], b.refs[0]));
  return rows;
}

export function bomJlcpcbCsv(model: DesignModel): string {
  const head = ["Comment", "Designator", "Footprint", "LCSC Part Number"];
  const rows = bomJlcpcbRows(model).map((r) =>
    [r.comment, r.refs.join(","), r.footprint, r.lcsc ?? ""].map(csvCell).join(","),
  );
  return [head.map(csvCell).join(","), ...rows].join("\n") + "\n";
}

export function missingLcscRefs(model: DesignModel): string[] {
  return model.components
    .filter((c) => !c.lcsc || !SMD_LCSC.test(c.lcsc.toUpperCase()))
    .map((c) => c.ref)
    .sort(compareRefs);
}

function walkFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, ent.name);
    if (ent.isDirectory()) out.push(...walkFiles(p));
    else if (ent.isFile()) out.push(p);
  }
  return out.sort((a, b) => a.localeCompare(b, "en"));
}

/** 制造包只带下单需要的层：铜/阻焊/字符/钢网/板框/钻孔/job。 */
const FAB_EXT = /\.(gtl|gbl|g\d+|gts|gbs|gto|gbo|gtp|gbp|gm1|gko|drl|gbrjob)$/i;

function fabGerberFiles(dir: string): string[] {
  return walkFiles(dir).filter((f) => FAB_EXT.test(f));
}

function sha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function countCsvRows(path: string): { rows: number; header: string } {
  if (!existsSync(path)) return { rows: 0, header: "" };
  const lines = readFileSync(path, "utf8")
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0);
  return { rows: Math.max(0, lines.length - 1), header: lines[0] ?? "" };
}

interface PayloadFile {
  /** zip 内路径 */
  name: string;
  /** 本地绝对路径 */
  path: string;
}

export function writeFabPackage(input: {
  model: DesignModel;
  pcb: PcbResult;
  fab: FabResult;
  outDir: string;
  board?: string;
}): FabPackageResult {
  const { model, pcb, fab, outDir } = input;
  const log: string[] = [];
  mkdirSync(outDir, { recursive: true });

  const bomPath = join(outDir, "bom-jlcpcb.csv");
  const cplPath = join(outDir, "cpl-jlcpcb.csv");
  const manifestPath = join(outDir, "manufacturing.json");
  const zipPath = join(outDir, "fab.zip");

  const bomRows = bomJlcpcbRows(model);
  writeFileSync(bomPath, bomJlcpcbCsv(model), "utf8");
  log.push(`JLCPCB BOM：${bomRows.length} 行 → ${bomPath}`);

  const cpl = countCsvRows(cplPath);
  if (!cpl.rows) log.push("CPL 缺失或为空，SMT 贴片无法直接下单");
  else log.push(`JLCPCB CPL：${cpl.rows} 行 → ${cplPath}`);

  const missingLcsc = missingLcscRefs(model);
  if (missingLcsc.length) log.push(`缺立创编号：${missingLcsc.join(", ")}`);

  const gerberDir = fab.gerberDir;
  const gerberFiles = gerberDir ? fabGerberFiles(gerberDir) : [];
  const hasGerber = gerberFiles.some((f) => /\.(gtl|gbl|g\d+)$/i.test(f));
  const hasDrill = gerberFiles.some((f) => /\.drl$/i.test(f));
  if (!hasGerber) log.push("Gerber 文件缺失");
  if (!hasDrill) log.push("钻孔文件缺失");

  const layoutOk = pcb.layout?.ok === true;
  const drcOk = fab.drcOk === true;
  const unconnected = fab.unconnected ?? 0;
  if (!layoutOk) log.push("布局评审未通过或缺失");
  if (!drcOk) log.push("DRC 未通过或缺失");
  if (unconnected > 0) log.push(`未连接焊盘 ${unconnected} 个：裸板可下单，SMT 贴片未就绪`);

  const payload: PayloadFile[] = [];
  for (const f of gerberFiles) {
    payload.push({ name: `gerbers/${relative(gerberDir!, f).replace(/\\/g, "/")}`, path: f });
  }
  payload.push({ name: "bom-jlcpcb.csv", path: bomPath });
  if (cpl.rows) payload.push({ name: "cpl-jlcpcb.csv", path: cplPath });
  if (fab.drcPath && existsSync(fab.drcPath)) payload.push({ name: "drc.rpt", path: fab.drcPath });
  if (pcb.layoutPath && existsSync(pcb.layoutPath)) {
    payload.push({ name: "pcb-layout-report.json", path: pcb.layoutPath });
  }

  const files = payload.map((f) => ({
    name: f.name,
    bytes: statSync(f.path).size,
    sha256: sha256(f.path),
  }));

  const components = model.components.length;
  const tht = Math.max(0, components - cpl.rows);
  const ready =
    pcb.ok &&
    layoutOk &&
    drcOk &&
    hasGerber &&
    hasDrill &&
    cpl.rows > 0 &&
    bomRows.length > 0 &&
    missingLcsc.length === 0;
  const assemblyReady = ready && unconnected === 0;

  const manifest = {
    schema: "circuit-harness/fab@1",
    generatedAt: buildIso(),
    design: {
      name: model.design.meta.name,
      title: model.design.requirements.title,
      rev: model.design.meta.rev,
      board: input.board || "main",
    },
    board: {
      widthMm: pcb.layout?.board.widthMm ?? null,
      heightMm: pcb.layout?.board.heightMm ?? null,
      copperLayers: pcb.layout?.board.copperLayers ?? null,
      thicknessMm: pcb.layout?.board.thicknessMm ?? null,
      surfaceFinish: "HASL lead-free",
      solderMask: "green",
      silkscreen: "white",
    },
    assembly: {
      components,
      smd: cpl.rows,
      tht,
      bomRows: bomRows.length,
      cplRows: cpl.rows,
    },
    checks: {
      pcbBuilt: pcb.ok,
      layoutOk,
      drcOk,
      drcErrors: fab.drcErrors ?? null,
      drcWarnings: fab.drcWarnings ?? null,
      unconnected: fab.unconnected ?? null,
      gerber: hasGerber,
      drill: hasDrill,
      missingLcsc,
      layoutWarnings: pcb.layout?.warnings ?? [],
    },
    files,
    ready,
    assemblyReady,
    notes: [
      "BOM 含全部器件；CPL 仅含 SMD，THT 连接器需手焊。",
      "CPL 坐标沿用 KiCad 的 Y 负向约定，按 JLCPCB 官方 KiCad 教程只改列名，不做额外翻转或 180° 旋转。",
      "板厚/表面处理/阻焊/字符颜色为默认假设，下单前请按实际工艺核对。",
      "ready 表示 Gerber/钻孔/BOM/CPL 齐全且 DRC 规则 0 error；assemblyReady 还要求 0 未连接焊盘。",
    ],
  };
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");

  const zipFiles = [
    ...payload.map((f) => ({ name: f.name, path: f.path })),
    { name: "manufacturing.json", path: manifestPath },
  ];
  const entries = writeZip(zipPath, zipFiles);
  log.push(`制造包：${entries.length} 个文件 → ${zipPath}`);

  return {
    dir: outDir,
    bomPath,
    cplPath,
    manifestPath,
    zipPath,
    ready,
    assemblyReady,
    missingLcsc,
    bomRows: bomRows.length,
    cplRows: cpl.rows,
    log,
  };
}
