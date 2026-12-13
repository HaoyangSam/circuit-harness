import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Design } from "./ir/schema.js";
import { normalizeDesign } from "./ir/schema.js";
import { resolveDesign, type DesignModel } from "./model.js";
import { runChecks, summarize } from "./check/rules.js";
import { checkLayout } from "./check/layout.js";
import { autoRepair, type RepairLogEntry } from "./check/repair.js";
import { layoutSchematic, type SchematicLayout } from "./layout/schematic.js";
import { layoutBlocks } from "./layout/block.js";
import { renderSchematic } from "./render/schematic.js";
import { renderBlock } from "./render/block.js";
import { emitKiCadNetlist, emitKiCadSch, emitKiCadSymLib, SYM_LIB_TABLE } from "./emit/kicad.js";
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
  layout: SchematicLayout;
  issuesBefore: Issue[];
  issuesAfter: Issue[];
  repairs: RepairLogEntry[];
  files: Record<string, string>;
}

function artifactSet(model: DesignModel, layout: SchematicLayout, issues: Issue[], before: Issue[], repairs: RepairLogEntry[]) {
  const schematicSvg = renderSchematic(model, layout);
  const blockSvg = renderBlock(model, layoutBlocks(model));
  const guide = buildGuide({ model, layout, fullSvg: schematicSvg, issues });

  const files: Record<string, string> = {
    "schematic.svg": schematicSvg,
    "block.svg": blockSvg,
    "design.json": JSON.stringify(model.design, null, 2),
    "design.kicad_sch": emitKiCadSch(model, layout),
    "design.net": emitKiCadNetlist(model),
    "design.cir": emitSpiceNetlist(model).netlist,
    "harness.kicad_sym": emitKiCadSymLib(layout),
    "sym-lib-table": SYM_LIB_TABLE,
    "design.kicad_pro": `{\n  "meta": { "filename": "design.kicad_pro", "version": 1 }\n}\n`,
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
      blockSvg,
      steps: guide.steps,
      issues,
      repairs,
    }),
  };
  for (const [name, svg] of Object.entries(guide.steps)) files[name] = svg;

  if (repairs.length) {
    files["repair-log.md"] = `# 自动修复记录\n\n首轮发现 ${before.length} 个问题，自动修复 ${repairs.length} 处。\n\n| 轮次 | 规则 | 修复动作 | 定位 |\n|---|---|---|---|\n${repairs
      .map(
        (r) =>
          `| ${r.round} | ${r.code} | ${r.label} | ${[r.anchor.ref, r.anchor.pin, r.anchor.net].filter(Boolean).join(".") || "—"} |`,
      )
      .join("\n")}\n`;
  }

  return files;
}

export function buildDesign(input: unknown, opts: BuildOptions = {}): BuildResult {
  const parsed = normalizeDesign(input);
  const model0 = resolveDesign(parsed);
  const issuesBefore = runChecks(model0);

  let design = parsed;
  let repairs: RepairLogEntry[] = [];

  if (opts.repair !== false) {
    const rep = autoRepair(parsed, opts.maxRepairRounds ?? 5);
    design = rep.design;
    repairs = rep.log;
  }

  const model = resolveDesign(design);
  const layout = layoutSchematic(model);
  const issuesAfter = [...runChecks(model), ...checkLayout(layout).slice(0, 12)];
  const files = artifactSet(model, layout, issuesAfter, issuesBefore, repairs);

  return { design, model, layout, issuesBefore, issuesAfter, repairs, files };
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
