import { execFile } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

let cached: string | null | undefined;

/** 找到 kicad-cli：环境变量 > PATH > 常见安装目录 */
export function findKicadCli(): string | null {
  if (cached !== undefined) return cached;

  if (process.env.KICAD_CLI && existsSync(process.env.KICAD_CLI)) {
    cached = process.env.KICAD_CLI;
    return cached;
  }

  const candidates: string[] = [];
  const roots = ["C:\\Program Files\\KiCad", "C:\\Program Files (x86)\\KiCad", "/usr/bin", "/usr/local/bin"];
  for (const root of roots) {
    if (!existsSync(root)) continue;
    if (root.endsWith("KiCad")) {
      for (const ver of readdirSync(root)) {
        for (const exe of ["bin\\kicad-cli.exe", "kicad-cli.exe"]) {
          const p = join(root, ver, exe);
          if (existsSync(p)) candidates.push(p);
        }
      }
    } else {
      for (const exe of ["kicad-cli", "kicad-cli.exe"]) {
        const p = join(root, exe);
        if (existsSync(p)) candidates.push(p);
      }
    }
  }

  cached = candidates[0] ?? null;
  return cached;
}

export interface KiCadCheckResult {
  available: boolean;
  cliPath?: string;
  version?: string;
  ercPassed?: boolean;
  ercReport?: string;
  exportedSvg?: boolean;
  note?: string;
}

/** 用官方 CLI 做二级校验：解析原理图 + 跑 ERC + 导出 SVG */
export async function kicadVerify(schPath: string, outDir: string): Promise<KiCadCheckResult> {
  const cli = findKicadCli();
  if (!cli) {
    return {
      available: false,
      note: "未检测到 kicad-cli，跳过官方 ERC 校验（安装 KiCad 后自动启用）",
    };
  }

  const result: KiCadCheckResult = { available: true, cliPath: cli };

  try {
    const v = await run(cli, ["version"], { timeout: 20000 });
    result.version = v.stdout.trim();
  } catch {
    /* 版本失败不影响后续 */
  }

  try {
    await run(cli, ["sch", "export", "svg", "--output", join(outDir, "kicad"), schPath], {
      timeout: 120000,
    });
    result.exportedSvg = true;
  } catch (e) {
    const err = e as { stderr?: string; stdout?: string; message?: string };
    result.exportedSvg = false;
    result.note = `KiCad 解析原理图失败：${(err.stderr || err.stdout || err.message || "").slice(0, 800)}`;
    return result;
  }

  try {
    const erc = await run(
      cli,
      ["sch", "erc", "--output", join(outDir, "erc.rpt"), "--severity-all", "--exit-code-violations", schPath],
      { timeout: 120000 },
    );
    result.ercPassed = true;
    result.ercReport = `${erc.stdout}\n${erc.stderr}`.trim();
  } catch (e) {
    const err = e as { stdout?: string; stderr?: string; code?: number };
    result.ercPassed = false;
    result.ercReport = `${err.stdout ?? ""}\n${err.stderr ?? ""}`.trim() || "ERC 报告见 erc.rpt";
  }

  return result;
}
