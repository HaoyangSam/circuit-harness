import { execFile, spawnSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

function cleanEnvPath(value: string | undefined): string | null {
  const v = value?.trim().replace(/^"(.*)"$/, "$1");
  return v ? v : null;
}

function addCandidate(list: string[], value: string | null | undefined): void {
  if (value && !list.includes(value)) list.push(value);
}

function safeReaddir(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function probe(cmd: string, args: string[], timeout: number): boolean {
  try {
    const r = spawnSync(cmd, args, { encoding: "utf8", timeout, windowsHide: true });
    return r.status === 0;
  } catch {
    return false;
  }
}

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function macAppRoots(): string[] {
  const roots: string[] = [];
  const home = process.env.HOME;
  for (const base of ["/Applications", home ? join(home, "Applications") : null]) {
    if (!base || !isDir(base)) continue;
    for (const entry of safeReaddir(base)) {
      const p = join(base, entry);
      if (entry.toLowerCase().endsWith(".app")) {
        if (entry.toLowerCase().startsWith("kicad")) roots.push(p);
      } else if (isDir(p)) {
        for (const child of safeReaddir(p)) {
          if (child.toLowerCase().startsWith("kicad") && child.toLowerCase().endsWith(".app")) {
            roots.push(join(p, child));
          }
        }
      }
    }
  }
  return roots;
}

function cliCandidates(): string[] {
  const out: string[] = [];
  addCandidate(out, cleanEnvPath(process.env.KICAD_CLI));

  // PATH 优先，允许用户把 KiCad 的 bin 加进 PATH
  addCandidate(out, process.platform === "win32" ? "kicad-cli.exe" : "kicad-cli");

  if (process.platform === "win32") {
    const roots = [
      "C:\\Program Files\\KiCad",
      "C:\\Program Files (x86)\\KiCad",
      process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, "Programs", "KiCad") : null,
    ];
    for (const root of roots) {
      if (!root || !isDir(root)) continue;
      for (const ver of safeReaddir(root).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))) {
        addCandidate(out, join(root, ver, "bin", "kicad-cli.exe"));
        addCandidate(out, join(root, ver, "kicad-cli.exe"));
      }
    }
  } else if (process.platform === "darwin") {
    for (const app of macAppRoots()) {
      addCandidate(out, join(app, "Contents", "MacOS", "kicad-cli"));
      addCandidate(out, join(app, "Contents", "MacOS", "kicad-cli.app", "Contents", "MacOS", "kicad-cli"));
    }
  } else {
    for (const dir of ["/usr/bin", "/usr/local/bin", "/snap/bin", "/opt/kicad/bin", "/usr/lib/kicad/bin"]) {
      addCandidate(out, join(dir, "kicad-cli"));
    }
  }

  return out;
}

let cached: string | null | undefined;

/** 找到 kicad-cli：环境变量 > PATH > 常见安装目录；会实际执行 version 验证。 */
export function findKicadCli(): string | null {
  if (cached !== undefined) return cached;
  for (const cmd of cliCandidates()) {
    if (probe(cmd, ["version"], 15000)) {
      cached = cmd;
      return cached;
    }
  }
  cached = null;
  return cached;
}

function pythonCandidates(): string[] {
  const out: string[] = [];
  addCandidate(out, cleanEnvPath(process.env.KICAD_PYTHON));

  // KICAD_CLI 指向 .../bin/kicad-cli，旁边通常就是 python.exe
  const cliEnv = cleanEnvPath(process.env.KICAD_CLI);
  if (cliEnv) {
    addCandidate(out, join(dirname(cliEnv), process.platform === "win32" ? "python.exe" : "python3"));
  }

  if (process.platform === "win32") {
    const roots = [
      "C:\\Program Files\\KiCad",
      "C:\\Program Files (x86)\\KiCad",
      process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, "Programs", "KiCad") : null,
    ];
    for (const root of roots) {
      if (!root || !isDir(root)) continue;
      for (const ver of safeReaddir(root).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))) {
        addCandidate(out, join(root, ver, "bin", "python.exe"));
        addCandidate(out, join(root, ver, "bin", "python3.exe"));
      }
    }
    addCandidate(out, "python.exe");
    addCandidate(out, "python3.exe");
  } else if (process.platform === "darwin") {
    for (const app of macAppRoots()) {
      const versions = join(app, "Contents", "Frameworks", "Python.framework", "Versions");
      addCandidate(out, join(versions, "Current", "bin", "python3"));
      for (const ver of safeReaddir(versions)) {
        addCandidate(out, join(versions, ver, "bin", "python3"));
      }
      addCandidate(out, join(app, "Contents", "Frameworks", "python3"));
    }
    addCandidate(out, "python3");
  } else {
    for (const dir of [
      "/usr/bin",
      "/usr/local/bin",
      "/snap/bin",
      "/opt/kicad/bin",
      "/usr/lib/kicad/bin",
    ]) {
      addCandidate(out, join(dir, "python3"));
      addCandidate(out, join(dir, "python"));
    }
    addCandidate(out, "python3");
    addCandidate(out, "python");
  }

  return out;
}

let cachedPython: string | null | undefined;

/**
 * Linux 发行版把 pcbnew 放在 dist-packages，系统 Python 默认不查这里。
 * 把路径补进当前进程的 PYTHONPATH：既用于探测，也让后续 pcb_layout.py 继承。
 */
function ensureLinuxPcbnewPath(): void {
  if (process.platform !== "linux") return;
  const existing = (process.env.PYTHONPATH ?? "").split(":").filter(Boolean);
  const extra = [
    "/usr/lib/kicad/lib/python3/dist-packages",
    "/usr/lib/python3/dist-packages",
  ].filter((p) => isDir(p) && !existing.includes(p));
  if (extra.length) process.env.PYTHONPATH = [...existing, ...extra].join(":");
}

/** 找到能 import pcbnew 的 Python：KICAD_PYTHON > KiCad 自带 Python > 系统 Python。 */
export function findKicadPython(): string | null {
  if (cachedPython !== undefined) return cachedPython;
  ensureLinuxPcbnewPath();
  for (const py of pythonCandidates()) {
    if (probe(py, ["-c", "import pcbnew"], 30000)) {
      cachedPython = py;
      return cachedPython;
    }
  }
  cachedPython = null;
  return cachedPython;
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

/* ---------------- 官方封装库是否真的有这个件 ---------------- */

/**
 * KiCad 官方封装库根目录候选。
 *
 * 刻意不依赖 pcbnew：pcbnew 只在真建板时才可用，而这里要在
 * 「决定用官方封装还是自己生成」的那一刻就给出答案。
 */
function footprintRoots(): string[] {
  const out: string[] = [];
  addCandidate(out, cleanEnvPath(process.env.KICAD_FOOTPRINT_DIR));

  if (process.platform === "win32") {
    for (const root of ["C:\\Program Files\\KiCad", "C:\\Program Files (x86)\\KiCad"]) {
      if (!isDir(root)) continue;
      for (const ver of safeReaddir(root)) {
        addCandidate(out, join(root, ver, "share", "kicad", "footprints"));
      }
    }
    const local = process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, "Programs", "KiCad") : null;
    if (local && isDir(local)) {
      for (const ver of safeReaddir(local)) addCandidate(out, join(local, ver, "share", "kicad", "footprints"));
    }
  } else if (process.platform === "darwin") {
    for (const app of macAppRoots()) {
      addCandidate(out, join(app, "Contents", "SharedSupport", "footprints"));
    }
  } else {
    for (const dir of [
      "/usr/share/kicad/footprints",
      "/usr/local/share/kicad/footprints",
      "/snap/kicad/current/usr/share/kicad/footprints",
      "/opt/kicad/share/kicad/footprints",
    ]) {
      addCandidate(out, dir);
    }
  }
  return out.filter(isDir);
}

const fpExistsCache = new Map<string, boolean>();

/**
 * 官方封装名（`Lib:Name`）在这台机器的 KiCad 库里是否真的存在。
 *
 * 为什么需要：器件库里写的是「当年那版 KiCad 的封装名」。升级 KiCad 之后
 * 官方库会改名或删件——比如 `USB_C_Receptacle_USB2.0_16P` 在 KiCad 10 里
 * 就没有了。如果只看字符串像不像官方名就把名字丢给 pcbnew，会在建板时抛
 * 「封装未找到」，整块板直接出不来，而且报错点在 Python，很难定位到这里。
 *
 * 一个封装库根目录都找不到时返回 true：宁可维持旧行为（让 pcbnew 去报），
 * 也不要因为路径猜错把所有官方封装都降级成本地生成。
 */
export function officialFootprintExists(name: string): boolean {
  const hit = fpExistsCache.get(name);
  if (hit !== undefined) return hit;

  const roots = footprintRoots();
  if (!roots.length) {
    fpExistsCache.set(name, true);
    return true;
  }

  let ok = false;
  const idx = name.indexOf(":");
  if (idx > 0) {
    const lib = name.slice(0, idx);
    const fp = name.slice(idx + 1);
    for (const root of roots) {
      if (existsSync(join(root, `${lib}.pretty`, `${fp}.kicad_mod`))) {
        ok = true;
        break;
      }
    }
  }
  fpExistsCache.set(name, ok);
  return ok;
}
