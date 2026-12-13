import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { DesignModel } from "../model.js";
import { buildPcbSpec } from "../emit/pcb.js";

/**
 * PCB 后端：复用 KiCad 自带的 pcbnew（Python 绑定）与 Freerouting。
 * 我们不自己画焊盘、不自己写布线算法。
 */

export function findKicadPython(): string | null {
  const roots = ["C:\\Program Files\\KiCad", "C:\\Program Files (x86)\\KiCad"];
  for (const root of roots) {
    if (!existsSync(root)) continue;
    const versions = readdirSync(root).sort().reverse();
    for (const v of versions) {
      const p = join(root, v, "bin", "python.exe");
      if (existsSync(p)) return p;
    }
  }
  return null;
}

export function findFreerouting(): string | null {
  const candidates = [
    process.env.FREEROUTING_JAR ?? "",
    resolve("tools", "freerouting.jar"),
  ].filter(Boolean);
  for (const p of candidates) if (existsSync(p)) return p;
  return null;
}

function run(cmd: string, args: string[], timeoutMs = 120000) {
  const r = spawnSync(cmd, args, { encoding: "utf8", timeout: timeoutMs });
  return {
    ok: r.status === 0,
    out: `${r.stdout ?? ""}${r.stderr ?? ""}`.trim(),
    status: r.status,
  };
}

export interface PcbResult {
  specPath: string;
  pcbPath: string;
  dsnPath: string;
  sesPath?: string;
  routed: boolean;
  log: string[];
}

export function buildPcb(model: DesignModel, outDir: string, opts: { route?: boolean } = {}): PcbResult {
  const log: string[] = [];
  const spec = buildPcbSpec(model);
  const specPath = join(outDir, "pcb-spec.json");
  const pcbPath = join(outDir, "design.kicad_pcb");
  const dsnPath = join(outDir, "design.dsn");
  const sesPath = join(outDir, "design.ses");
  writeFileSync(specPath, JSON.stringify(spec, null, 2), "utf8");

  const py = findKicadPython();
  if (!py) {
    log.push("未检测到 KiCad Python（pcbnew），跳过 PCB 生成");
    return { specPath, pcbPath, dsnPath, routed: false, log };
  }

  const build = run(py, [resolve("tools", "pcb_layout.py"), specPath, pcbPath, dsnPath], 180000);
  log.push(build.ok ? "建板与 DSN 导出成功" : `建板失败：${build.out.split("\n").slice(-3).join(" | ")}`);
  if (!build.ok) return { specPath, pcbPath, dsnPath, routed: false, log };

  if (!opts.route) return { specPath, pcbPath, dsnPath, routed: false, log };

  const jar = findFreerouting();
  if (!jar) {
    log.push("未找到 freerouting.jar（tools/freerouting.jar），跳过布线");
    return { specPath, pcbPath, dsnPath, routed: false, log };
  }

  const route = run(
    "java",
    ["-jar", jar, "-de", dsnPath, "-do", sesPath, "-mp", "100"],
    600000,
  );
  log.push(route.ok ? "Freerouting 布线完成" : `布线失败：${route.out.split("\n").slice(-3).join(" | ")}`);
  if (!route.ok || !existsSync(sesPath)) return { specPath, pcbPath, dsnPath, routed: false, log };

  const imp = run(py, [resolve("tools", "pcb_import_ses.py"), pcbPath, sesPath], 180000);
  log.push(imp.ok ? `SES 回导成功：${imp.out.split("\n").filter((l) => l.startsWith("tracks") || l.startsWith("vias")).join(" ")}` : `SES 回导失败：${imp.out}`);

  return { specPath, pcbPath, dsnPath, sesPath, routed: imp.ok, log };
}
