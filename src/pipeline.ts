import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Design } from "./ir/schema.js";
import { normalizeDesign } from "./ir/schema.js";
import { resolveDesign, buildSheetModels, modelForBoard, type DesignModel } from "./model.js";
import { runChecks, summarize } from "./check/rules.js";
import { checkLayout } from "./check/layout.js";
import { autoRepair, type RepairLogEntry, type RepairViolation } from "./check/repair.js";
import { layoutSheets, type SchematicLayout, type SheetLayout } from "./layout/schematic.js";
import { layoutBlocks } from "./layout/block.js";
import { renderSchematic } from "./render/schematic.js";
import { renderBlock } from "./render/block.js";
import {
  emitKiCadNetlist,
  emitKiCadProject,
  emitKiCadSch,
  emitKiCadSymLib,
  SYM_LIB_TABLE,
} from "./emit/kicad.js";
import { emitSpiceNetlist } from "./emit/spice.js";
import {
  bomCsv,
  bomMarkdown,
  buildGuide,
  issueMarkdown,
  lcscMapCsv,
  netTableMarkdown,
  pinTableMarkdown,
} from "./emit/artifacts.js";
import type { Issue } from "./ir/issues.js";
import { kicadVerify, type KiCadCheckResult } from "./backends/kicad.js";
import { buildReportHtml } from "./emit/report.js";

export interface BuildOptions {
  repair?: boolean;
  maxRepairRounds?: number;
}

export interface BuildResult {
  design: Design;
  model: DesignModel;
  /** 第 1 页的布局（单页兼容） */
  layout: SchematicLayout;
  /** 按页布局，多页时每页一份 */
  sheets: SheetLayout[];
  issuesBefore: Issue[];
  issuesAfter: Issue[];
  repairs: RepairLogEntry[];
  /** 被安全策略拒绝的自动修复（不会执行，只报告） */
  skippedRepairs: RepairViolation[];
  files: Record<string, string>;
}

function artifactSet(
  model: DesignModel,
  sheets: SheetLayout[],
  issues: Issue[],
  before: Issue[],
  repairs: RepairLogEntry[],
  skipped: RepairViolation[],
) {
  const boardIds = model.design.boards.map((b) => b.id);
  const multiBoard = boardIds.length > 0;
  const multi = sheets.length > 1;
  const sheetSvg = (i: number) =>
    renderSchematic(
      sheets[i].model,
      sheets[i].layout,
      multi ? { name: sheets[i].name, index: i + 1, total: sheets.length } : undefined,
    );
  const sheetSvgs = sheets.map((_, i) => sheetSvg(i));
  const schematicSvg = sheetSvgs[0];
  const blockSvg = renderBlock(model, layoutBlocks(model));
  const guide = buildGuide({ model, layout: sheets[0].layout, fullSvg: schematicSvg, issues });

  const files: Record<string, string> = {
    "schematic.svg": schematicSvg,
    "block.svg": blockSvg,
    "design.json": JSON.stringify(model.design, null, 2),
    "bom.csv": bomCsv(model),
    "lcsc-map.csv": lcscMapCsv(model),
    "bom.md": bomMarkdown(model),
    "pin-table.md": pinTableMarkdown(model),
    "net-table.md": netTableMarkdown(model),
    "checks.json": JSON.stringify({ summary: summarize(issues), issues }, null, 2),
    "checks.md": `# 检查报告\n\n${summarize(issues).errors} 个错误 / ${summarize(issues).warnings} 个警告 / ${summarize(issues).infos} 条提示\n\n${issueMarkdown(issues)}`,
    "guide.md": guide.markdown,
    "report.html": buildReportHtml({
      model,
      schematicSvg,
      sheets: sheets.map((s, i) => ({ board: s.board, name: s.name, svg: sheetSvgs[i] })),
      blockSvg,
      steps: guide.steps,
      issues,
      repairs,
    }),
  };

  if (multiBoard) {
    // 多板按板拆分：BOM / 网表 / 原理图 / KiCad 工程各成一份，放在板 id 目录下
    for (const id of boardIds) {
      const bm = modelForBoard(model, id);
      const bs = sheets.filter((s) => s.board === id);
      const dir = `${id}/`;
      files[`${dir}bom.csv`] = bomCsv(bm);
      files[`${dir}bom.md`] = bomMarkdown(bm);
      files[`${dir}lcsc-map.csv`] = lcscMapCsv(bm);
      files[`${dir}pin-table.md`] = pinTableMarkdown(bm);
      files[`${dir}net-table.md`] = netTableMarkdown(bm);
      files[`${dir}design.net`] = emitKiCadNetlist(bm);
      files[`${dir}design.cir`] = emitSpiceNetlist(bm).netlist;
      files[`${dir}block.svg`] = renderBlock(bm, layoutBlocks(bm));
      bs.forEach((s, i) => {
        files[`${dir}schematic-${s.id}.svg`] = renderSchematic(
          s.model,
          s.layout,
          bs.length > 1 ? { name: s.name, index: i + 1, total: bs.length } : undefined,
        );
      });
      if (bs.length > 1) {
        Object.assign(files, prefixKeys(dir, emitKiCadProject(bm, bs)));
      } else if (bs.length === 1) {
        files[`${dir}design.kicad_sch`] = emitKiCadSch(bm, bs[0].layout);
      }
      files[`${dir}harness.kicad_sym`] = emitKiCadSymLib(bs.map((s) => s.layout));
      files[`${dir}sym-lib-table`] = SYM_LIB_TABLE;
      files[`${dir}design.kicad_pro`] = `{\n  "meta": { "filename": "design.kicad_pro", "version": 1 }\n}\n`;
    }
  } else {
    files["design.net"] = emitKiCadNetlist(model);
    files["design.cir"] = emitSpiceNetlist(model).netlist;
    files["harness.kicad_sym"] = emitKiCadSymLib(sheets.map((s) => s.layout));
    files["sym-lib-table"] = SYM_LIB_TABLE;
    files["design.kicad_pro"] = `{\n  "meta": { "filename": "design.kicad_pro", "version": 1 }\n}\n`;

    if (multi) {
      sheets.forEach((s, i) => {
        files[`schematic-${s.id}.svg`] = sheetSvgs[i];
      });
      Object.assign(files, emitKiCadProject(model, sheets));
    } else {
      files["design.kicad_sch"] = emitKiCadSch(model, sheets[0].layout);
    }
  }

  for (const [name, svg] of Object.entries(guide.steps)) files[name] = svg;

  if (repairs.length || skipped.length) {
    const fixed = repairs.length
      ? `首轮发现 ${before.length} 个问题，自动修复 ${repairs.length} 处。\n\n| 轮次 | 规则 | 修复动作 | 定位 |\n|---|---|---|---|\n${repairs
          .map(
            (r) =>
              `| ${r.round} | ${r.code} | ${r.label} | ${[r.anchor.ref, r.anchor.pin, r.anchor.net].filter(Boolean).join(".") || "—"} |`,
          )
          .join("\n")}\n`
      : "";
    const refused = skipped.length
      ? `\n## 被拒绝的修复（不会执行）\n\n安全策略只允许「补全连接」，不允许「删除已画出的东西」。\n\n| 规则 | 想做的动作 | 拒绝原因 |\n|---|---|---|\n${skipped
          .map((s) => `| ${s.code} | ${s.label} | ${s.reason} |`)
          .join("\n")}\n`
      : "";
    files["repair-log.md"] = `# 自动修复记录\n\n${fixed}${refused}`;
  }

  return files;
}

function prefixKeys(prefix: string, files: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(files).map(([name, content]) => [`${prefix}${name}`, content]));
}

export function buildDesign(input: unknown, opts: BuildOptions = {}): BuildResult {
  const parsed = normalizeDesign(input);
  const model0 = resolveDesign(parsed);
  const issuesBefore = runChecks(model0);

  let design = parsed;
  let repairs: RepairLogEntry[] = [];
  let skippedRepairs: RepairViolation[] = [];

  if (opts.repair !== false) {
    const rep = autoRepair(parsed, opts.maxRepairRounds ?? 5);
    design = rep.design;
    repairs = rep.log;
    skippedRepairs = rep.skipped;
  }

  const model = resolveDesign(design);
  const sheets = layoutSheets(buildSheetModels(model));
  const issuesAfter = [...runChecks(model), ...sheets.flatMap((s) => checkLayout(s.layout)).slice(0, 12)];
  const files = artifactSet(model, sheets, issuesAfter, issuesBefore, repairs, skippedRepairs);

  return { design, model, layout: sheets[0].layout, sheets, issuesBefore, issuesAfter, repairs, skippedRepairs, files };
}

export function writeFiles(dir: string, files: Record<string, string>): string[] {
  mkdirSync(dir, { recursive: true });
  const written: string[] = [];
  for (const [name, content] of Object.entries(files)) {
    const p = join(dir, name);
    mkdirSync(join(p, ".."), { recursive: true });
    writeFileSync(p, content, "utf8");
    written.push(p);
  }
  return written;
}

export async function verifyWithKicad(dir: string, schFile = "design.kicad_sch"): Promise<KiCadCheckResult> {
  return kicadVerify(join(dir, schFile), dir);
}
